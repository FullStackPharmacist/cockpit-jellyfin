# Changelog

## 1.2.0 (2026-12-31)

- **Warning in Cockpit's menu:** a red mark next to Jellyfin when something needs your attention, also on the Overview page from Cockpit 375. Until you open the Jellyfin page, it only tells whether Jellyfin answers, and the API key is not read. After updating, log out of Cockpit and back in.
- **Libraries:** a new check for library folders that the last scan found empty or unreachable, such as a disk that isn't mounted.
- **Conversions too slow to keep up** are listed under Playback errors, with how far each one fell behind.
- **Sign-ins:** the page says when someone signed in after several failed attempts, and whether they had used that address before.
- **Fixed:** the page kept asking Jellyfin every 15 seconds after you went to another page of Cockpit. It now checks every ten minutes, for the warning in the menu, and catches up when you come back.
- **Fixed:** after a configuration error, correcting the file was not enough: the whole page had to be reloaded. **Refresh** now reads the file again, also when Jellyfin rejected the API key or could not be reached.
- **Fixed:** the page didn't notice when administrator access was turned on or off in Cockpit. It now reloads by itself.
- **Live playback:** "Output frame rate" is now "Conversion speed". It was never the video's frame rate, but how many images Jellyfin converts per second.

## 1.1.2 (2026-12-25)

- **Configuration errors** say what is wrong and where: the line or setting to correct, wrong permissions, or a missing file.
- **Fixed:** the reason why Jellyfin can't be read, such as a rejected API key, no longer disappears behind "No users returned". Everything is read again as soon as Jellyfin is back.
- **Fixed:** the database, HTTP and sign-in checks could report no errors when the page didn't understand the latest server log.
- **Fixed:** logs that apps upload to Jellyfin were read as if the server had written them.
- **Fixed:** a conversion that failed because its network source answered with an error was "unrecognised".
- **Back on the tab,** whatever is out of date is refreshed at once.
- **Keyboard:** the focus stays on the same button when the page refreshes.
- **Faster** when there are tens of thousands of failed sign-ins.
- **README:** how to install, update and uninstall by hand, without the script.

## 1.1.1 (2026-12-23)

- **Fixed:** with a hyphen in any user name, the database, HTTP and sign-in checks stayed on "Checking…" and playback errors never appeared.
- **Fixed:** someone who had not played anything in the last few minutes was shown without their device, address and Disconnect button.
- **Fixed:** when Jellyfin stopped answering, the page still said "Connected". It now says so within a minute, and tries again every two minutes.
- **Fixed:** conversions that worked were reported as failed after some harmless FFmpeg messages.
- **Security:** a user name typed with line breaks could add made-up entries to the failed sign-ins and the database and HTTP errors. The page now recognises this in Jellyfin's default log format.

## 1.1.0 (2026-12-23)

- **Failed sign-ins:** a new table with the addresses that failed to sign in during the past 24 hours and the accounts tried. It appears only when there are some.
- **Bans:** the table also shows the bans of the fail2ban jail named in the configuration, and when they end. Without this setting, the page never calls fail2ban. It needs fail2ban on the same machine:

  ```toml
  [fail2ban]
  jail = "jellyfin"
  ```

- **Sign-in issues** say when the address is banned or the account disabled, and turn from red to amber.
- **Fixed:** failed sign-ins for accounts that don't exist or are disabled were not counted. Jellyfin records them only in its server log, which is now read too.

## 1.0.0 (2026-12-22)

First release.

- **Server health:** server, database, HTTP errors, scheduled tasks, plugins and sign-ins, each issue with what to do.
- **Live playback:** who is watching what, on which device, and whether it is converted.
- **Playback errors:** failed conversions and repackagings of the past 1, 2 or 3 days, grouped by cause.
- **Users and library:** activity, failed sign-ins, connected devices, and what was recently played or added.
- **Two actions only:** disconnect a device, and restart Jellyfin when it needs it.

Needs Cockpit 300 or later. Tested with Jellyfin 12.4.x and Cockpit 374 on one Debian 13 system.

Known limit: no conversion has failed on the test system yet, so playback errors were tested only with made-up failures. If one is described wrongly or as unrecognised, please open an issue with the message shown.
