# There Was This

A small, self-hosted RSS reader with a newspaper look.

## Features

- Add, remove, rename and organize feeds into folders; import and export OPML
- Reader view for articles
- Related coverage across your feeds
- Mute filters for words and phrases
- Star stories and share links
- Light and dark themes that follow the time of day, plus a choice of typefaces
- Individual accounts, each with its own private library

## Running it

Requires Node.js 22 or newer.

```bash
npm install
npm start
```

Then open http://localhost:8080.

## Configuration

Set these as environment variables if you need to change the defaults.

| Variable | Purpose |
| --- | --- |
| `PORT` | Port to listen on (default `8080`) |
| `DATA_DIR` | Where the database is stored (default `./data`) |
| `SIGNUP_CODE` | Require a code to create an account |
| `SIGNUPS_CLOSED` | Set to `1` to stop new accounts |
| `ADMIN_USERS` | Comma-separated usernames that get the Admin screen |

More options are available in the source for refresh timing, limits and proxy setup.

## Notes

- Use HTTPS if you expose it to the internet.
- Keep the data folder out of synced folders such as Dropbox.
- There is no email-based password reset.

## Tests

```bash
npm test
```
