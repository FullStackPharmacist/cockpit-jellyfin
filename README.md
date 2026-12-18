# Cockpit Jellyfin

A [Cockpit](https://cockpit-project.org/) page that shows what needs your attention on a Jellyfin server, who is watching, and what was recently played or added.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshot-dark.png">
  <img src="docs/screenshot-light.png" alt="The Jellyfin page in Cockpit: server health, live playback, users and library">
</picture>

*Shown with made-up data.*

## Why

I manage my NAS with Cockpit, and wanted to see there whether Jellyfin needs anything from me. This page is for monitoring, not another place to manage Jellyfin.

## How

The page calls Jellyfin's API through Cockpit. There is no background service, so nothing is checked while the page is closed.

| Check | Becomes an issue when |
|---|---|
| Server | Jellyfin is waiting for a restart |
| Scheduled tasks | a task's last run failed |
| Plugins | a plugin malfunctions or isn't supported |
| Sign-ins | in 24 hours, one account has 5 failures, or one address tries 3 accounts |

It can change only two things:

- **Disconnect** signs a device out, immediately and without confirmation. Someone who knows the password can sign in again.
- **Restart Jellyfin** appears only when a restart is needed, and asks first.

To start or stop Jellyfin or read its logs, the **Service** button opens it in Cockpit's Services page. It appears when `jellyfin.service` exists on that machine.

Limits:

- It needs a Jellyfin API key, which has full administrator rights. The key is stored in a file only root can read, and is held in your browser's memory while the page is open.
- Only Cockpit users with administrator access can use the page.
- Jellyfin keeps only the last play of each item, so "Recently played" isn't a full history.
- Countries are estimates, looked up on the server. No address is sent elsewhere.

## Install

You need Cockpit 300 or later and a recent browser (Chrome or Edge 123, Firefox 120, Safari 17.5).

```sh
git clone https://github.com/FullStackPharmacist/cockpit-jellyfin.git
cd cockpit-jellyfin
./deploy install
```

Create an API key in Jellyfin's Dashboard, under API Keys, and add it to the configuration:

```sh
sudoedit /etc/cockpit/cockpit-jellyfin.toml
```

The file explains each setting, including the base URL if your Jellyfin has one. If Jellyfin runs on another machine, use HTTPS: plain HTTP is refused unless you allow it, because it would expose the key.

If Jellyfin is behind a reverse proxy, add the proxy to **Known proxies** in Jellyfin's networking settings. Jellyfin then reports the real address of each client instead of the proxy's.

Then open Jellyfin in Cockpit's menu. The page reports invalid settings.

Optional:

```sh
sudo apt install geoip-bin geoip-database   # old GeoIP database, shows the country of public addresses
./deploy config-check                       # checks the configuration, needs Node.js
./deploy test                               # runs the tests, needs Node.js and Python 3
```

To update, run `git pull`, then `./deploy install`. Your configuration is kept.

## Uninstall

```sh
./deploy remove
sudo rm /etc/cockpit/cockpit-jellyfin.toml
```

Then delete the API key in Jellyfin.

## Status

Written with AI assistance. Tested with Jellyfin 12.4.x and Cockpit 374 on one Debian 13 system so far; reports from other systems are welcome.

Licensed under [GPL-3.0-or-later](LICENSE).
