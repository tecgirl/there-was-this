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

// Where the database lives: DATA_DIR if set, else the host's durable private storage (/private on
// Airo, which survives deploys), else ./data. If the chosen folder is not writable, fall back to a
// temp folder so the app still starts.
let dataDir = process.env.DATA_DIR || (fs.existsSync('/private') ? '/private' : path.join(here, 'data'));
try {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.accessSync(dataDir, fs.constants.W_OK);
} catch (e) {
  const alt = path.join(os.tmpdir(), 'therewasthis');
  console.error(`Cannot write to ${dataDir} (${e.message}). Using ${alt}: data will NOT survive a restart.`);
  dataDir = alt;
}
console.log(`Database folder: ${dataDir}`);

const dbFile = path.join(dataDir, 'reader.sqlite');
const existed = fs.existsSync(dbFile);
const db = openDb(dbFile);
const users = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
console.log(existed ? `Existing database found with ${users} account(s).` : 'No database found: created a new, empty one. If this appears after every deploy, the host is not keeping this folder.');
const admins = (process.env.ADMIN_USERS || '').split(',').filter((x) => x.trim()).length;
console.log(admins ? `Admin usernames configured: ${admins}` : 'No ADMIN_USERS set, so nobody has the Admin screen.');
const app = createApp(db);
app.listen(PORT, '0.0.0.0', () => console.log(`Ready on port ${PORT}`));
const mins = Number(process.env.REFRESH_MINUTES || 30);
setInterval(() => app.locals.refresh().catch((e) => console.error('Refresh failed', e)), mins * 60_000);

process.on('unhandledRejection', (e) => console.error('Unhandled rejection', e));
