# Cockpit Jellyfin

A [Cockpit](https://cockpit-project.org/) page that monitors a Jellyfin server: what
needs your attention, what is playing, who connects and from where, and what was
played or added recently. It has two actions: disconnect a device, and restart
Jellyfin when it asks for it. It uses Jellyfin's HTTP API on the Cockpit host or
another reachable machine. There is no background service, and nothing to build.

Built for my own Linux NAS, and shared in case it helps with yours.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshot-dark.png">
  <img src="docs/screenshot-light.png" alt="The Jellyfin page in Cockpit: server health, live playback, users and library">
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

Optional, on Debian and its derivatives: `sudo apt install geoip-bin geoip-database`
lets the page show the country of public addresses. The lookup happens on the
server; no address is sent anywhere.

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
number of recently played movies and episodes fetched per user (10 to 15 are used).
After a change, run
`./deploy config-check` and reload the page. The check applies the page's own rules
and also verifies the file's owner and mode. It does not contact Jellyfin, so it
cannot tell whether the key is accepted.

Create an API key in Jellyfin's Dashboard (API Keys). The dashboard needs a key
that may access sessions, users, libraries, tasks, plugins and the activity log,
revoke devices and restart the server. **The key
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
Monitoring requests use GET. The only others are `DELETE /Devices?id=...`
(Disconnect) and `POST /System/Restart` (Restart).

## The page

- **Header:** API status, server name and version, and the last refresh.
- **Server health:** four checks. Click one with an issue to highlight its details
  below, which say what to do. A check that cannot be read says so.

  | Check | Becomes an issue when |
  | --- | --- |
  | Server | Jellyfin has changes waiting for a restart |
  | Scheduled tasks | the last run of a task failed |
  | Plugins | a plugin malfunctions or is not supported |
  | Sign-ins | in 24 hours, 5 failures for one account, or 3 accounts tried from one address |

- **Live playback:** recently reported sessions, including paused ones, with the
  progress and stream quality.
- **Users:** one row per account, with its activity, devices and addresses. `LAN` is
  a private address, `VPN` one of Tailscale's, and a country code a public one;
  `WAN` means the country is unknown. Countries are estimates. A greyed address is
  the last one Jellyfin logged for someone who is not connected.
- **Library:** the number of movies, series and albums, then what was recently played
  (by everyone or one user) and recently added. Songs are grouped by album, under
  the album artist, and the episodes of a season added within a day share a row.

Jellyfin keeps only the last play of each item and user, so the played list is not a
complete history. Account names are found in the text of failed sign-ins, because
Jellyfin logs no account with them.

Sessions refresh every 15 seconds; health and users every minute; the library and
the last known addresses every 5 minutes. Polling pauses when the page is hidden,
and nothing is recorded or sent while it is closed. Per-user history queries are
capped at 30 accounts with 3 concurrent requests.

## Testing and removal

The tests check the package structure, configuration, installer, health rules, and
that the only write actions are the device disconnection and the restart. They use
made-up data, so they do not guarantee compatibility with every Jellyfin release.

`./deploy remove` keeps `/etc/cockpit/jellyfin.toml`. Delete it yourself if you no
longer need the API key, and revoke the key in Jellyfin.

## The two actions

**Disconnect** appears for a session with a usable `DeviceId`. It immediately sends
`DELETE /Devices?id=<DeviceId>`; **there is no confirmation dialog.** It revokes
*the device's* authentication, which may affect other Jellyfin users signed in on
that same device, but does not delete accounts. Clients may take time to notice, and
playback may not stop immediately. Someone who knows the password can sign in again:
change it in Jellyfin if you suspect misuse.

**Restart Jellyfin** appears only when Jellyfin reports a pending restart. It asks
for confirmation and says how many streams it interrupts, then waits up to two
minutes for the server to come back.

If the API key is not allowed to do either, the page reports the error.

## License

[GPL-3.0-or-later](LICENSE)
