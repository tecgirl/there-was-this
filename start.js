// Entry point (Airo, cPanel, or `npm start`).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './lib/db.js';
import { createApp } from './server.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8080);
console.log(`Starting There Was This on Node ${process.version}, port ${PORT}`);

// Use DATA_DIR if it is writable; otherwise fall back to a temp folder so the app still starts.
let dataDir = process.env.DATA_DIR || path.join(here, 'data');
try {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.accessSync(dataDir, fs.constants.W_OK);
} catch (e) {
  const alt = path.join(os.tmpdir(), 'therewasthis');
  console.error(`Cannot write to ${dataDir} (${e.message}). Using ${alt}: data will NOT survive a restart.`);
  dataDir = alt;
}
console.log(`Database folder: ${dataDir}`);

const db = openDb(path.join(dataDir, 'reader.sqlite'));
const app = createApp(db);
app.listen(PORT, '0.0.0.0', () => console.log(`Ready on port ${PORT}`));
const mins = Number(process.env.REFRESH_MINUTES || 30);
setInterval(() => app.locals.refresh().catch((e) => console.error('Refresh failed', e)), mins * 60_000);

process.on('unhandledRejection', (e) => console.error('Unhandled rejection', e));
