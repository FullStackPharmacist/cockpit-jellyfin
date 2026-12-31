# Cockpit Jellyfin

A [Cockpit](https://cockpit-project.org/) plugin for monitoring a [Jellyfin](https://jellyfin.org/) server: what needs your attention, who is watching, which playback failed and why, failed sign-ins and [fail2ban](https://github.com/fail2ban/fail2ban) bans, and what was recently played or added.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshot-dark.png">
  <img src="docs/screenshot-light.png" alt="The Jellyfin page in Cockpit: server health, live playback, playback errors, users, failed sign-ins and library">
</picture>

*Shown with made-up data.*

## Why

I manage my NAS with Cockpit, and wanted to see there whether Jellyfin needs anything from me. This page is for monitoring, not another place to manage Jellyfin.

## How

The page calls Jellyfin's API through Cockpit. There is no background service: nothing is checked while Cockpit is closed or behind another browser tab.

| Check | Becomes an issue when |
|---|---|
| Server | Jellyfin is waiting for a restart |
| Database | Jellyfin's own check fails, or its log has database errors in the last 24 hours |
| HTTP errors | in 24 hours, the same request failed 3 times, or the same error came back 3 times |
| Scheduled tasks | a task's last run failed |
| Libraries | the last scan found a library folder empty or unreachable, such as a disk that isn't mounted, while Jellyfin still lists what it held |
| Plugins | a plugin malfunctions or isn't supported |
| Sign-ins | in 24 hours, one account has 5 failures, or one address tries 3 accounts. Amber instead of red once the account is disabled or the address banned. If a sign-in then worked, the page says so: red from an address new to that person, amber from one they used before |

**A warning in Cockpit** appears next to Jellyfin in the menu when something is red, and on the Overview page from Cockpit 375. After you log in to Cockpit and until you open the Jellyfin page, it only tells whether Jellyfin answers: this needs no API key. Once you have opened the page, it covers everything the page checks. While you are on another page of Cockpit, it is updated every ten minutes.

**Playback errors** lists the conversions and repackagings that failed in the past 1, 2 or 3 days, grouped by cause, each with what to do. It also lists those that worked but were too slow: they fell at least 15 seconds behind, so playback had to stop and wait. A cause turns red after 3 times. It names who was watching only when one person alone played that item. It covers only what Jellyfin converted or repackaged: direct play happens on the device, so its errors don't reach the server. Stopping or skipping is never counted.

The database, HTTP, library, sign-in and playback checks read Jellyfin's own logs through its API, so no file access is needed and a Jellyfin on another machine works too. A log is read once, and again only if it changes. If a server log is over 20 MB or in a format the page doesn't know, the page says it could not be checked. Jellyfin deletes old logs after the number of days set in its logging settings.

If Jellyfin stops answering, the page says so within a minute, then tries again every two minutes. **Refresh** tries at once.

**Failed sign-ins** lists the addresses that failed to sign in during the past 24 hours, with the accounts tried. It appears only when there are some. Names that match no account are shown as they were typed, marked "unknown". One may be a password entered in the wrong field, so check before sharing a screenshot.

If you use fail2ban, name the jail that protects Jellyfin in the configuration: the table then adds that jail's current bans and when they end. It also says when another jail bans an address that failed to sign in to Jellyfin. The page never bans or unbans.

It can change only two things:

- **Disconnect** signs a device out, immediately and without confirmation. Someone who knows the password can sign in again.
- **Restart Jellyfin** appears only when a restart is needed, and asks first.

To start or stop Jellyfin or read its logs, the **Service** button opens it in Cockpit's Services page. It appears when `jellyfin.service` exists on that machine.

Limits:

- It needs a Jellyfin API key, which has full administrator rights. The key is stored in a file only root can read. Your browser gets it when you open the Jellyfin page, not when you log in to Cockpit, and holds it in memory until you close or reload Cockpit.
- Only Cockpit users with administrator access can use the page.
- Jellyfin keeps only the last play of each item, so "Recently played" isn't a full history.
- Bans are read from fail2ban (0.11.1 or later) on the machine Cockpit manages, not from another proxy or firewall.
- Countries are estimates, looked up on the server. No address is sent elsewhere.
- Jellyfin logs what people type as a user name, line breaks included, so anyone who can reach the sign-in page can try to imitate other log entries. The page recognises this in Jellyfin's default log format, but not if you changed the format to leave out the quotes.

## Install

You need Cockpit 300 or later and a recent browser (Chrome or Edge 123, Firefox 120, Safari 17.5).

The plugin is a folder of static files and one settings file. Nothing is compiled, and no service is added. Install it by hand, or with the script that does the same.

### By hand

```sh
git clone https://github.com/FullStackPharmacist/cockpit-jellyfin.git
cd cockpit-jellyfin

# The page
sudo install -d /usr/local/share/cockpit/jellyfin
sudo install -m 644 cockpit/* /usr/local/share/cockpit/jellyfin/

# Its settings, the first time only: this replaces an existing file
sudo install -m 600 config.example.toml /etc/cockpit/cockpit-jellyfin.toml
```

The settings file will hold your API key: the page refuses it unless it belongs to root with mode 600.

To update, run `git pull`, then the two commands under "The page" again.

### With the script

[`deploy`](deploy) is a short shell script that automates these steps. It downloads nothing and changes only the page's folder and the settings file above, except that it renames a settings file from before 1.0. It asks for `sudo` itself, so read it before you run it.

```sh
./deploy install   # installs or updates the page, and keeps existing settings
./deploy status    # says whether the installed page matches this folder
```

To update, run `git pull`, then `./deploy install`.

### Settings

Create an API key in Jellyfin's Dashboard, under API Keys, and add it to the configuration:

```sh
sudoedit /etc/cockpit/cockpit-jellyfin.toml
```

The file explains each setting, including the base URL if your Jellyfin has one. If Jellyfin runs on another machine, use HTTPS: plain HTTP is refused unless you allow it, because it would expose the key.

If Jellyfin is behind a reverse proxy, add the proxy to **Known proxies** in Jellyfin's networking settings. Jellyfin then reports the real address of each client instead of the proxy's.

To show fail2ban's bans, add your own jail's name:

```toml
[fail2ban]
jail = "jellyfin"
```

Then open Jellyfin in Cockpit's menu. The page reports invalid settings: correct the file, then press **Refresh**.

Optional:

```sh
sudo apt install geoip-bin geoip-database   # old GeoIP database, shows the country of public addresses
./deploy config-check                       # checks the configuration, needs Node.js
./deploy test                               # runs the tests, needs Node.js and Python 3
```

The [changelog](CHANGELOG.md) lists what changed in each release.

## Uninstall

By hand:

```sh
sudo rm -r /usr/local/share/cockpit/jellyfin
```

Or with the script, which removes the same folder: `./deploy remove`.

Either way, your settings are kept. To remove them too:

```sh
sudo rm /etc/cockpit/cockpit-jellyfin.toml
```

Then delete the API key in Jellyfin.

## Status

The causes of failed conversions are adapted from [Jellyfin-Transcoding-Diag](https://github.com/phillipstr/Jellyfin-Transcoding-Diag), under the MIT licence kept in `cockpit/jellyfin-logs.js`.

Written with AI assistance. Tested with Jellyfin 12.4.x and Cockpit 374 and 375 on one Debian 13 system so far; reports from other systems are welcome.

Licensed under [GPL-3.0-or-later](LICENSE).
