# Cockpit Jellyfin

A read-mostly [Cockpit](https://cockpit-project.org/) page for a Jellyfin server:
what is playing, the library, recent activity, and users, with one action to
disconnect a device. It uses Jellyfin's HTTP API on the Cockpit host or another
reachable machine. There is no background service, and nothing to build.

Built for my own Linux NAS, and shared in case it helps with yours.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshot-dark.png">
  <img src="docs/screenshot-light.png" alt="The Jellyfin page in Cockpit: live playback, library inventory with recent activity, and users">
</picture>

*Shown with made-up data. The page follows Cockpit's light or dark theme.*

## Installation

Needs Cockpit 300 or later, and a browser that supports CSS `light-dark()`
(Chrome or Edge 123, Firefox 120, Safari 17.5, or later).

```sh
./deploy install
sudoedit /etc/cockpit/jellyfin.toml
./deploy config-check
```

| Command | What it does |
| --- | --- |
| `./deploy install` | Installs or updates the page. |
| `./deploy status` | Says whether the installed page matches this checkout. |
| `./deploy config-check [file]` | Checks the installed configuration, or the given file. Needs Node.js. |
| `./deploy remove` | Removes the page and keeps the configuration. |
| `./deploy test` | Runs the tests. Needs Python 3 and Node.js. |

`install`, `remove` and `config-check` (without a file) ask for `sudo` themselves. The page is installed in
`/usr/local/share/cockpit/jellyfin/`. Each install replaces that whole directory,
so don't keep your own files there.

## Configuration

The first install creates `/etc/cockpit/jellyfin.toml`, owned by root with mode
`0600`. Later installs keep its contents.

```toml
[server]
url = "http://127.0.0.1:8096"
allow_insecure_connections = false
allow_untrusted_certificates = false

[authentication]
api_key = "REPLACE_WITH_JELLYFIN_API_KEY"

[display]
active_within_seconds = 300
recent_limit = 12
```

`active_within_seconds` is the playback activity window and `recent_limit` the
number of recent items fetched per query. After a change, run
`./deploy config-check` and reload the page. The check applies the page's own rules
and also verifies the file's owner and mode. It does not contact Jellyfin, so it
cannot tell whether the key is accepted.

Create an API key in Jellyfin's Dashboard (API Keys). The dashboard needs a key
that may access global sessions, users, libraries and device revocation. **The key
has administrative capabilities**, so protect it and rotate it if exposed.

The Cockpit page must be opened by an administrator able to elevate privilege:
`cockpit.file(..., {superuser: 'require'})` reads the root-owned configuration.
The key is retained in the admin browser session memory and passed in the
`Authorization: MediaBrowser ... Token="..."` header to Jellyfin through
`cockpit.http` (the legacy `X-Emby-Token` header is not used). It is never
embedded in the static package, URLs, localStorage, or logs. Because it is present
in the admin browser's memory, a browser compromise or malicious Cockpit
extension with equivalent privileges could expose it. This is the explicit
trade-off of a direct-API/no-backend design.

`cockpit/jellyfin-config.js` reads the simple TOML values shown above.
Invalid optional numeric values revert to defaults with a visible warning;
a missing/invalid API key prevents connection and is reported in the page.

`url` is mandatory, for example `url = "http://127.0.0.1:8096"`. It must be an
`http://` or `https://` server address, optionally including a port, with no
embedded username/password, query, fragment, or non-root path. Without a port, the
standard 80/443 applies. The Cockpit host must be able to reach Jellyfin;
this connection is not initiated by the browser.

Security policy:

- Local HTTP to `127.0.0.1`, `[::1]`, or `localhost` works with both flags false.
- HTTP to any other address is refused unless `allow_insecure_connections = true`;
  this sends the administrator API key without transport encryption and produces
  a visible warning in the dashboard.
- HTTPS always verifies the server's TLS certificate by default, including on
  loopback. `allow_untrusted_certificates = true` bypasses certificate checks for
  HTTPS and produces a visible warning. It has no effect on HTTP.
- Invalid URLs, invalid boolean settings, and disallowed remote HTTP fail
  closed before creating a connection.

`active_within_seconds` (60–3600), and `recent_limit` (3–30) are validated.
Monitoring requests use GET. Disconnect uses DELETE /Devices?id=... only.

## The page

The dashboard uses three full-width panels in operational order: Live
playback, Library inventory (including Media activity), and Users.

- **Header:** authenticated API status, server name and version from read-only
  `/System/Info`, most recent successful session refresh, and Refresh button.
- **Live playback:** only recently reported playback sessions, including paused
  items. Each entry shows user/device, media title, playback progress and a compact
  stream-quality line. The one-click **Disconnect** action applies to that
  device and has no confirmation dialog.
- **Library inventory:** an inset metric row showing movies, series/episodes
  and albums/tracks from `/Items/Counts`. Registered accounts are counted in Users.
- **Media activity (within Library inventory):** a single compact activity list with **All activity / Played /
  Added** filters. Played shows a right-aligned **Overall / [user names]** selector
  on a compact second filter row directly beneath the right-aligned activity
  type controls. User choices come from
  the registered accounts whose history is queried (up to 30); the row
  scrolls horizontally if necessary. Selecting a name filters only that user's
  recorded plays. All three views display five activity entries in the same
  fixed-height canvas with identical vertical alignment, without content jumping
  when switching filters. Each entry has one title line and one contextual line,
  sorted newest-first, with long titles available on hover.
  A played item is represented by its most recent `LastPlayedDate` for that
  user, not a complete playback-event ledger. Added items use `DateCreated`
  and the admin-scoped `/Items/Latest` query.
- **Users:** one row per registered account with conservatively interpreted
  Playing / Paused / Recently active / No recent session / Never active status,
  compact relative last-seen time, and the *same* per-device Disconnect action
  for each eligible session (one user can have several devices). Last seen is
  based on Jellyfin activity, not verified online presence.
  Click a column header to sort by it, and again to reverse the order.

Sessions refresh every 15 seconds; user metadata every minute; library, recent
content and watched items every 5 minutes. Polling pauses when the page is hidden.
Per-user history queries are capped at 30 accounts with 3 concurrent requests.

The only modifying API operation is per-device access revocation. The extension
never modifies Jellyfin configuration, media files, ZFS storage, or Nginx.

## Testing and removal

The tests check the package structure, configuration, installer, and that the only
write action is the device disconnection. They use made-up data, so they do not
guarantee compatibility with every Jellyfin release.

`./deploy remove` keeps `/etc/cockpit/jellyfin.toml`. Delete it yourself if you no
longer need the API key, and revoke the key in Jellyfin.

## Disconnect behaviour

The dashboard offers **Disconnect** in Live playback and Users only
when the API exposes an active session with a usable `DeviceId`. Clicking it
immediately sends `DELETE /Devices?id=<DeviceId>` through the configured Cockpit
HTTP bridge, using the configured administrator API key. **There is no
confirmation dialog.** The button is disabled while the request is pending,
and the session list is refreshed after a successful response. The action
revokes *the device's* authentication, possibly affecting other Jellyfin users
signed in on that same device, but does not delete Jellyfin user accounts.
Clients may take time to notice revocation or disappear from session listings;
existing playback is not guaranteed to stop immediately.

This is the only write action. If the API key is not allowed to do it, the page
reports the 401/403 error.

## License

[GPL-3.0-or-later](LICENSE)
