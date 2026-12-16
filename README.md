# There Was This

A self-hosted RSS reader with a newspaper look. Built to replace a paid Feedly subscription.

## What it does

- **Feeds and folders:** add or remove feeds, move them between folders, rename either, and import/export OPML (Feedly exports work directly).
- **Story list:** all stories, unread, starred, or any feed or folder. Mark read individually or in bulk.
- **Reader view:** each story is extracted with Mozilla Readability and cleaned with DOMPurify, so you read the article rather than the site's chrome. Extractions are cached.
- **Share:** uses the device share sheet where available, otherwise copies the original link.
- **Related coverage:** other sources' stories from the past four days whose headlines share the key words.
- **Mute filters:** hide stories by word or phrase, across all feeds or for one source. Whole-word matching is the default. Matching stories are marked read as they arrive, so unread counts stay accurate.
- **Light and dark:** Auto mode follows sunrise and sunset at the device's location, computed in the browser. Without a location it switches at 7am and 7pm. You can also pin Light or Dark. Location is kept only in that browser.

## Setup

Requires Node.js 22.13 or newer.

```bash
npm install
npm start   # runs start.js
```

Open http://localhost:8080, then choose **Manage feeds → Import OPML** and select your Feedly export.

### Options (environment variables)

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8080` | Port to listen on |
| `DATA_DIR` | `./data` | Where the SQLite database is kept |
| `REFRESH_MINUTES` | `30` | How often every feed is fetched |
| `RETENTION_DAYS` | `120` | Unstarred stories older than this are removed |
| `READER_PASSWORD` | unset | If set, the site asks for a password (any username) |

## Deploying to GoDaddy (therewasthis.com)

1. **Check Node version first.** The app needs Node 22.13+ (it uses the built-in SQLite). In cPanel > *Setup Node.js App*, see whether 22 is in the version list. If the newest is older, tell me and I'll switch the database to a package that works on older Node.
2. Upload this folder (without `node_modules` or `data`) to e.g. `~/therewasthis`.
3. In *Setup Node.js App* > Create Application: Node 22, mode Production, application root `therewasthis`, application URL `therewasthis.com`, startup file `start.js`.
4. Add environment variables: `READER_PASSWORD` (required, the site is public), `CRON_TOKEN` (any long random string), and optionally `DATA_DIR` (a folder outside `public_html`).
5. Click *Run NPM Install*, then *Restart*.
6. Make sure HTTPS is on for the domain (AutoSSL), since the password is sent with each request.
7. Optional cron job (cPanel > Cron Jobs, every 30 minutes) so feeds refresh while nobody is visiting:
   `curl -s "https://therewasthis.com/cron/refresh?token=YOUR_CRON_TOKEN" > /dev/null`
   Without it, feeds refresh in the background whenever you open the site and the last refresh is stale.

## Hosting it yourself

- **Dropbox:** keep `node_modules/` and the database out of synced folders. SQLite's journal files do not sync safely. Run it with `DATA_DIR` pointing somewhere local, for example:
  `DATA_DIR="$HOME/Library/Application Support/therewasthis" npm start`
- **Remote access:** the app holds your subscriptions, and some feeds (such as Plex watchlists) carry private tokens in their URLs. Set `READER_PASSWORD` and serve it over HTTPS, or reach it through a private network such as Tailscale, before exposing it to the internet.
- **Keeping it running:** a launch agent on macOS, or systemd on Linux, will restart it after reboots.

## Notes on feeds

- Feedly "alert" feeds (`feedly.com/f/alert/...`) only work inside Feedly. They will show an error. Replace them with Google Alerts RSS links if you still need them.
- Feeds that have gone offline show their error in red in the sidebar and in Manage feeds. The rest keep working.
- Exporting (`Export OPML`) includes every feed URL, including any private tokens.

## Tests

```bash
npm test
```
