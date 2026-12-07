import { Router } from 'express';
import ExcelJS from 'exceljs';
import { getDb } from '../db';
import { legacyListTasks as listTasks } from '../lib/queries';
import { numParam as num, scopeParam } from '../lib/query';

export const exportRouter = Router();

interface TaskRow {
  title: string;
  artist_name: string | null;
  project_code: string | null;
  priority: string;
  status: string;
  due_date: string | null;
  erledigt_am: string | null;
  comment: string | null;
  custom_values: string;
}

interface Col {
  id: number;
  name: string;
  type: string;
  options: string | null;
  enabled: number;
}

/**
 * One page's task-column overrides (WP-59), read off `artists.task_columns` /
 * `projects.task_columns`. Keyed by the client's `colId` spelling — `custom:<id>` for a custom
 * column — which is restated here rather than shared, the way `TASK_ORDER` and
 * `SERVER_DEFAULT_RULES` are: `shared/` is dependency-free by design and the REST boundary is the
 * boundary. Only custom columns are consulted below, so only that half of the spelling is needed.
 *
 * Defensive like its client twin (`parseColumnOverrides`): a hand-edited or foreign value reads as
 * „no override", so the sheet falls back to the season default rather than failing the download.
 */
function columnOverrides(table: 'artists' | 'projects', id: number | undefined): Record<string, boolean> {
  if (id === undefined) return {};
  const row = getDb()
    .prepare(`SELECT task_columns FROM ${table} WHERE id = ?`)
    .get(id) as { task_columns: string | null } | undefined;
  if (!row?.task_columns) return {};
  try {
    const parsed: unknown = JSON.parse(row.task_columns);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'boolean') out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * `YYYY-MM-DD…` → `DD.MM.YYYY`. Slicing the day out is only correct because every stored
 * timestamp is naive local (see shared/time.ts): the same slice over a UTC stamp reported
 * "Erledigt am" a day early for anything completed after local midnight (SDL-07).
 */
function isoDay(s: string | null): string {
  return s ? s.slice(0, 10).split('-').reverse().join('.') : '';
}

/** GET /api/export/tasks.xlsx — the (optionally filtered) task table as an .xlsx download. */
exportRouter.get('/tasks.xlsx', async (req, res) => {
  const db = getDb();
  const projectId = num(req.query.project_id);
  const artistId = num(req.query.artist_id);
  const resolvedArtistId = num(req.query.resolved_artist_id);
  const tasks = listTasks(db, {
    projectId,
    artistId,
    resolvedArtistId,
    scope: scopeParam(req.query.scope),
    // The sheet has a Fällig column and spans every list, so it wants deadlines, not the
    // per-list drag order the task table is returned in (WP-32).
    order: 'due',
  }) as TaskRow[];

  // One arm per scope, in the order compareColumns puts them in on screen (WP-51). The artist
  // arm accepts `resolved_artist_id` too, because that is what the artist page's own export
  // button sends (PGS-31) — a sheet holding that artist's tasks should carry that artist's
  // columns. Project columns still need an explicit project_id: an artist-wide sheet spans
  // several projects, and one project's columns are meaningless on another's rows.
  const scoped = (sql: string, ...params: number[]): Col[] =>
    db
      .prepare(`SELECT id, name, type, options, enabled FROM custom_columns
                 WHERE deleted_at IS NULL AND kind = 'custom' AND ${sql} ORDER BY sort_order`)
      .all(...params) as unknown as Col[];
  const owningArtist = artistId ?? resolvedArtistId;
  /*
   * The sheet shows what the page shows (WP-59). It filtered nothing at all before — a column
   * hidden in Einstellungen still landed in the .xlsx, which `PrintProject` already did not do,
   * and once visibility became per page that gap would have exported a column the project
   * deliberately hides. The overrides come from the same entity the column set is assembled for:
   * a project sheet is a project page, an artist sheet (`resolved_artist_id`, PGS-31) an artist
   * page. A sheet naming neither is the Übersicht, i.e. the global scope, and has no page to
   * depart from.
   *
   * **The fixed block above is not filtered**, exactly as on the print sheet: Aufgabe … Kommentar
   * are the sheet's identity, and two projects' exports have to stay comparable column for
   * column. Per-page visibility governs the custom block, which is where „this project has these
   * columns" actually lives.
   */
  const overrides = projectId
    ? columnOverrides('projects', projectId)
    : columnOverrides('artists', owningArtist);
  const visible = (c: Col): boolean => overrides[`custom:${c.id}`] ?? c.enabled !== 0;
  const customCols = [
    ...scoped("scope = 'global'"),
    ...(owningArtist ? scoped("scope = 'artist' AND artist_id = ?", owningArtist) : []),
    ...(projectId ? scoped("scope = 'project' AND project_id = ?", projectId) : []),
  ].filter(visible);

  const wb = new ExcelJS.Workbook();
  wb.creator = 'Auftakt';
  const ws = wb.addWorksheet('Aufgaben');
  ws.columns = [
    { header: 'Aufgabe', key: 'title', width: 50 },
    { header: 'Künstler', key: 'artist', width: 20 },
    { header: 'Projekt', key: 'project', width: 12 },
    { header: 'Priorität', key: 'priority', width: 12 },
    { header: 'Status', key: 'status', width: 10 },
    { header: 'Fällig', key: 'due', width: 12 },
    { header: 'Erledigt am', key: 'done', width: 14 },
    ...customCols.map((c) => ({ header: c.name, key: `c${c.id}`, width: 18 })),
    { header: 'Kommentar', key: 'comment', width: 60 },
  ];

  for (const t of tasks) {
    let cv: Record<string, unknown> = {};
    try {
      cv = JSON.parse(t.custom_values || '{}');
    } catch {
      cv = {};
    }
    const row: Record<string, unknown> = {
      title: t.title,
      artist: t.artist_name ?? '',
      project: t.project_code ?? '',
      priority: t.priority,
      status: t.status,
      due: isoDay(t.due_date),
      done: isoDay(t.erledigt_am),
      comment: t.comment ?? '',
    };
    for (const c of customCols) {
      const v = cv[String(c.id)];
      row[`c${c.id}`] = c.type === 'checkbox' ? (v === true || v === 'true' ? 'ja' : '') : v == null ? '' : String(v);
    }
    ws.addRow(row);
  }

  ws.getRow(1).font = { bold: true };
  ws.getRow(1).alignment = { vertical: 'middle' };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  // Skip row 1: the header's comment cell was just styled (bold, vertical middle) above, and
  // wrapText/top would overwrite that (SRV-14).
  ws.eachRow((r, n) => {
    if (n > 1) r.getCell('comment').alignment = { wrapText: true, vertical: 'top' };
  });

  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  );
  res.setHeader('Content-Disposition', 'attachment; filename="auftakt-aufgaben.xlsx"');
  await wb.xlsx.write(res);
  res.end();
});
