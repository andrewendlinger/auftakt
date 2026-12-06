import { isAbsolute, resolve } from 'node:path';

/**
 * Why a folder cannot be the backup target, as a German message (null = fine).
 *
 * UNC paths (`\\host\share`) are rejected explicitly because isAbsolute() accepts them: a hijacked
 * backup_dir must not turn the silent startup backup into an SMB write that leaks the NTLM hash
 * (LEG-01). Runs at pick time too, so a NAS share is refused where the user sees it (ELP-03).
 * Whether the folder still exists is `runBackup`'s question (`server/src/routes/backup.ts`, WP-65).
 */
export function backupDirProblem(backupDir: string): string | null {
  if (/^(\\\\|\/\/)/.test(backupDir)) {
    return 'Netzwerkordner (\\\\Server\\Freigabe) können nicht als Backup-Ordner verwendet werden. Bitte einen lokalen Ordner wählen — z. B. einen Cloud-Ordner wie Google Drive, Dropbox oder OneDrive, der auf diesem Rechner liegt.';
  }
  if (!isAbsolute(backupDir)) return 'Ungültiger Backup-Ordner: relative Pfade sind nicht erlaubt.';
  return null;
}

/**
 * The server takes the backup: it owns the SQLite connections and is the only side that can
 * snapshot a WAL database consistently. Electron only picks the folder and starts the run.
 */
export async function runStartupBackup(origin: string, backupDir: string): Promise<void> {
  if (!backupDir) return;
  const problem = backupDirProblem(backupDir);
  if (problem) throw new Error(problem);
  const dir = resolve(backupDir);
  // `origin` is main.ts's ORIGIN, passed in so there is no second copy here to drift.
  const r = await fetch(`${origin}/api/backup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dir }),
  });
  if (!r.ok) {
    const { error } = (await r.json().catch(() => ({ error: r.statusText }))) as { error?: string };
    throw new Error(error ?? 'Backup fehlgeschlagen');
  }
}
