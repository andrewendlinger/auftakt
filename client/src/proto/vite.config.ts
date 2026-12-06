/**
 * Dev-server config for the core-v2 click-mockup — the app's own config plus three overrides:
 *
 * - `root` pinned to `client/`, so the command works from the repository root as well (plain
 *   `npm --prefix client exec -- vite` runs in the *caller's* directory and serves the repo root);
 * - its own port (5340), so it never competes with the app's :5317;
 * - its own dependency-optimizer cache in the OS temp dir. The default lives in
 *   `client/node_modules/.vite`, and in a worktree whose node_modules is a symlink into the main
 *   checkout, two dev servers with different roots would keep invalidating each other's cache.
 *
 *   npm --prefix client exec -- vite --config client/src/proto/vite.config.ts
 *   → http://localhost:5340/proto.html
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, mergeConfig } from 'vite';
import base from '../../vite.config.ts';

export default mergeConfig(
  base,
  defineConfig({
    root: fileURLToPath(new URL('../..', import.meta.url)),
    cacheDir: join(tmpdir(), 'auftakt-core-v2-proto-vite'),
    server: { port: 5340, strictPort: true },
  }),
);
