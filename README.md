# There Was This

A self-hosted RSS reader with a newspaper look, mute filters, reader view and related stories.

## Screenshot

![There Was This home screen](docs/screenshots/there-was-this-home.png)

## Features

**Library**

- Add, rename, move and remove feeds; organise them into sections (called folders in the code); import and export OPML
- Discover a feed from any site address, and fill in missing headlines
- Individual accounts, each with its own private library and read state
- Optional invite-code sign-up, or sign-up can be closed entirely

**Reading**

- Reader view for each article, with links to the original
- Unread, Starred and All views, plus a Mark all read button for folders, feeds and All
- Related coverage: other feeds carrying the same story
- Top Stories: the five most-covered unread stories from the last two days in each section, with section headers
- Stories dated in the future are hidden, and a story that appears through two feeds shows once
- Refresh on demand, and automatically every few minutes

**Mute filters**

- Hide words and phrases everywhere, or only in one feed or section, matching titles, summaries and article text
- Muted stories stay unread and out of your unread counts, and come back if you remove the filter
- A Muted view shows what your filters are holding back, and a feed's or section's own muted stories can be opened from its hidden-stories link
- Opening a muted story marks it read; the Muted list itself has no Mark all read

**Search**

- Quoted phrases match the exact words, straight or curly quotes; unquoted words match anywhere
- Search Title, Content, or All (the default)
- Choose whether muted stories are included
- Matches are highlighted in the list and the article
- Save a search under Sections; it re-runs when tapped, and the saved list collapses

**Look and feel**

- Newspaper typefaces to choose from, and text sizes
- Twelve three-color palettes from the work of Japanese artist and color researcher Sanzo Wada (*A Dictionary of Color Combinations*), alongside the Classic paper and ink; each has a light and a dark version, with text colors chosen to meet WCAG AA contrast
- Light, dark and Auto themes; Auto follows sunrise and sunset once you share your location
- Layout that works on a phone, with one pane at a time
- Version number shown in the sidebar and the Account dialog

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
| `MAX_USERS` | Maximum number of accounts (default `200`) |
| `MAX_FEEDS_PER_USER` | Maximum feeds in one library (default `1000`) |

More options are available in the source for refresh timing and proxy setup.

## Notes

- Use HTTPS if you expose it to the internet.
- Keep the data folder out of synced folders such as Dropbox.
- There is no email-based password reset.
