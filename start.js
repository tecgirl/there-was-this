// Entry point. On GoDaddy (cPanel > Setup Node.js App) set this as the application startup file.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './lib/db.js';
import { createApp } from './server.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(here, 'data');
const PORT = Number(process.env.PORT || 8080);

const db = openDb(path.join(DATA_DIR, 'reader.sqlite'));
const app = createApp(db);
app.listen(PORT, () => console.log(`There Was This is running on port ${PORT}`));
const mins = Number(process.env.REFRESH_MINUTES || 30);
setInterval(() => app.locals.refresh().catch((e) => console.error('Refresh failed', e)), mins * 60_000);
