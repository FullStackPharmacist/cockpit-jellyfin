# Changelog

## 1.0.0 (2026-12-22)

First release.

- **Server health:** server, database, HTTP errors, scheduled tasks, plugins and sign-ins, each issue with what to do.
- **Live playback:** who is watching what, on which device, and whether it is converted.
- **Playback errors:** failed conversions and repackagings of the past 1, 2 or 3 days, grouped by cause.
- **Users and library:** activity, failed sign-ins, connected devices, and what was recently played or added.
- **Two actions only:** disconnect a device, and restart Jellyfin when it needs it.

Needs Cockpit 300 or later. Tested with Jellyfin 12.4.x and Cockpit 374 on one Debian 13 system.

Known limit: no conversion has failed on the test system yet, so playback errors were tested only with made-up failures. If one is described wrongly or as unrecognised, please open an issue with the message shown.
