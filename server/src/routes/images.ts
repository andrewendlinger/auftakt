import { createHash } from 'node:crypto';
import { Router } from 'express';
import { getDb } from '../db';

/**
 * Images pasted into flowing text (WP-37): store the bytes, serve the bytes. Not `crudRouter`: its
 * `SELECT *` list would stream every blob, its `writable` cannot say „all server-computed", its
 * DELETE is the foot-gun `db.ts` keeps this table out of `DELETE_ORDER` for, and it has no binary
 * response. No list endpoint at all — reaching an image takes its token (see the GET handler).
 */
export const imagesRouter = Router();

/** sha256 truncated to 32 hex chars — 128 bits, and the exact shape `imageRef.ts` validates. */
const TOKEN_RE = /^[0-9a-f]{32}$/;
/** Every 404 here, malformed token included: the picture is not in this season. */
const NOT_HERE = 'Das Bild gibt es in dieser Saison nicht.';

/**
 * Response `Content-Type` comes from this map, never from the stored string — today always
 * `image/jpeg`, but an importer writing rows this route did not create must not set a header.
 */
const SERVEABLE: Record<string, string> = { 'image/jpeg': 'image/jpeg' };

/**
 * One decoded image, 1.5 MB: a guard at ~4× what the client's resize produces (150–350 KB), which
 * keeps a request inside the 4 MB `express.json` cap after base64's +33 %. Do not raise that cap
 * instead.
 */
const MAX_IMAGE_BYTES = 1_500_000;

/** JPEG's SOI + marker. The bytes must be what the mime claims before either is stored. */
function isJpeg(buf: Buffer): boolean {
  return buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

interface ImageRow {
  token: string;
  mime: string;
  bytes: Buffer;
}

/**
 * GET /api/images/:token — the bytes. **No authentication, on purpose:** the server binds
 * 127.0.0.1 and `index.ts` rejects off-loopback `Host`s and off-allowlist `Origin`s; an `<img>`
 * sends no `Origin`, so it takes the trusted-local arm, whose caller could read the `.db` anyway.
 *
 * A hostile page *can* point an `<img>` here, but cannot read the pixels (canvas taint), and a
 * 128-bit content token with no list endpoint leaves nothing to enumerate — a sequential id would
 * be an existence oracle via `naturalWidth`, which is also why `:token` is validated. A missing or
 * malformed token is a 404: „that picture is not in this season".
 */
imagesRouter.get('/:token', (req, res) => {
  const token = req.params.token;
  if (!TOKEN_RE.test(token)) return res.status(404).json({ error: NOT_HERE });

  // Metadata first, blob second: the ETag is the token, so a 304 — the common answer, since ⌘R
  // revalidates each `<img>` despite `immutable` — never touches `bytes`.
  const meta = getDb().prepare('SELECT token, mime FROM images WHERE token = ?').get(token) as
    | Pick<ImageRow, 'token' | 'mime'>
    | undefined;
  if (!meta) return res.status(404).json({ error: NOT_HERE });

  const contentType = SERVEABLE[meta.mime];
  if (!contentType) return res.status(404).json({ error: NOT_HERE });

  res.setHeader('Content-Type', contentType);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // As with SERVEABLE: bytes this route did not create must never become same-origin HTML.
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  // `immutable` is honest because the token is derived from the bytes, even across a restore. Our
  // own ETag also drives conditional requests: `req.fresh` reads the one we set.
  res.setHeader('ETag', `"${meta.token}"`);
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  if (req.fresh) return res.status(304).end();

  const row = getDb().prepare('SELECT bytes FROM images WHERE token = ?').get(token) as
    | Pick<ImageRow, 'bytes'>
    | undefined;
  if (!row) return res.status(404).json({ error: NOT_HERE });
  return res.send(row.bytes);
});

/**
 * POST /api/images — store bytes, return the reference the client writes into the Markdown. The
 * server builds the URL, so the stored form (root-relative, season-free) is decided in one place.
 */
imagesRouter.post('/', (req, res) => {
  const raw = typeof req.body?.data === 'string' ? req.body.data : '';
  if (!raw) return res.status(400).json({ error: 'Kein Bild empfangen.' });

  // Accept a data URL or bare base64; the client sends what its canvas produced.
  const base64 = raw.startsWith('data:') ? (raw.split(',')[1] ?? '') : raw;
  let bytes: Buffer;
  try {
    bytes = Buffer.from(base64, 'base64');
  } catch {
    return res.status(400).json({ error: 'Bild konnte nicht gelesen werden.' });
  }
  if (!bytes.length) return res.status(400).json({ error: 'Bild konnte nicht gelesen werden.' });
  if (bytes.length > MAX_IMAGE_BYTES) {
    return res.status(400).json({ error: 'Das Bild ist zu groß (max. 1,5 MB).' });
  }
  if (!isJpeg(bytes)) {
    return res.status(400).json({ error: 'Nur JPEG-Bilder werden gespeichert.' });
  }

  const token = createHash('sha256').update(bytes).digest('hex').slice(0, 32);
  const width = Number.isSafeInteger(req.body?.width) ? (req.body.width as number) : null;
  const height = Number.isSafeInteger(req.body?.height) ? (req.body.height as number) : null;
  const name = typeof req.body?.name === 'string' ? req.body.name.slice(0, 200) : null;

  // Same bytes twice is one row (a re-upload after an undo finds its own). Stamps are explicit, not
  // the column DEFAULT, per the house rule for a new insert path.
  getDb()
    .prepare(
      `INSERT INTO images (token, mime, bytes, byte_size, width, height, name, created_at, updated_at)
       VALUES (?, 'image/jpeg', ?, ?, ?, ?, ?, datetime('now', 'localtime'), datetime('now', 'localtime'))
       ON CONFLICT(token) DO NOTHING`,
    )
    .run(token, bytes, bytes.length, width, height, name);

  return res.status(201).json({
    token,
    url: `/api/images/${token}`,
    width,
    height,
    bytes: bytes.length,
  });
});
