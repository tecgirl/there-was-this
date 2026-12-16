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
| `SIGNUP_CODE` | unset | If set, creating an account needs this invitation code |
| `SIGNUPS_CLOSED` | unset | Set to `1` to stop new accounts (existing people can still sign in) |
| `MAX_USERS` | `200` | Cap on accounts |
| `MAX_FEEDS_PER_USER` | `1000` | Cap on feeds each person can follow |
| `TRUST_PROXY` | `1` | Number of proxies in front of the app (so rate limits and secure cookies see the real visitor) |
| `CRON_TOKEN` | unset | Enables `/cron/refresh?token=...` to refresh everyone's feeds |
| `ALLOW_PRIVATE_FETCH` | unset | Testing only. Lets the app fetch from private addresses; leave unset on a public site |

## Deploying to GoDaddy (therewasthis.com)

1. **Check Node version first.** The app needs Node 22.13+ (it uses the built-in SQLite). In cPanel > *Setup Node.js App*, see whether 22 is in the version list. If the newest is older, tell me and I'll switch the database to a package that works on older Node.
2. Upload this folder (without `node_modules` or `data`) to e.g. `~/therewasthis`.
3. In *Setup Node.js App* > Create Application: Node 22, mode Production, application root `therewasthis`, application URL `therewasthis.com`, startup file `start.js`.
4. Add environment variables: `CRON_TOKEN` (any long random string), and optionally `DATA_DIR` (a folder outside `public_html`).
5. Click *Run NPM Install*, then *Restart*.
6. Make sure HTTPS is on for the domain (AutoSSL), since the password is sent with each request.
7. Optional cron job (cPanel > Cron Jobs, every 30 minutes) so feeds refresh while nobody is visiting:
   `curl -s "https://therewasthis.com/cron/refresh?token=YOUR_CRON_TOKEN" > /dev/null`
   Without it, feeds refresh in the background whenever you open the site and the last refresh is stale.

## Hosting it yourself

- **Dropbox:** keep `node_modules/` and the database out of synced folders. SQLite's journal files do not sync safely. Run it with `DATA_DIR` pointing somewhere local, for example:
  `DATA_DIR="$HOME/Library/Application Support/therewasthis" npm start`
- **Remote access:** the app holds your subscriptions, and some feeds (such as Plex watchlists) carry private tokens in their URLs. Serve it over HTTPS, or reach it through a private network such as Tailscale, before exposing it to the internet.
- **Keeping it running:** a launch agent on macOS, or systemd on Linux, will restart it after reboots.

## Notes on feeds

- Feedly "alert" feeds (`feedly.com/f/alert/...`) only work inside Feedly. They will show an error. Replace them with Google Alerts RSS links if you still need them.
- Feeds that have gone offline show their error in red in the sidebar and in Manage feeds. The rest keep working.
- Exporting (`Export OPML`) includes every feed URL, including any private tokens.

## Tests

```bash
npm test
```

## Accounts and privacy

Everyone signs in with their own username and password. Each person's folders, feeds, read and starred stories and mute filters are private to them. Stories themselves are shared, so a feed that several people follow is fetched once.

- Passwords are stored as salted scrypt hashes; sessions are random tokens kept as hashes, in HttpOnly cookies.
- There is **no password reset by email**. A forgotten password cannot be recovered; the person makes a new account (they can re-import their OPML).
- Anyone can delete their own account from the Account button; that removes all of their data.
- The server only fetches public web addresses. Feeds or links that resolve to private or internal networks are refused.
- Set `SIGNUP_CODE` if you only want invited people to join.
- The database is the single file `data/reader.sqlite`. Back it up if the host keeps data between deploys.
