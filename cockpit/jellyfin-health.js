"use strict";
/* What needs attention, and where people connect from. Pure functions: no network calls. */
(function (root) {
  const epoch = root.JellyfinModel.epoch;
  const DAY = 86400000;
  // Failed sign-ins within a day before they become an issue.
  const PER_ACCOUNT = 5, ACCOUNTS_PER_ADDRESS = 3;
  const sameId = value => String(value || "").replaceAll("-", "").toLowerCase();

  function ipv4(text) {
    const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
    return match && match.slice(1).every(part => Number(part) < 256) ? match.slice(1).map(Number).join(".") : null;
  }
  function ipv6(text) {
    if (!/^[0-9a-f:.]+$/i.test(text) || text.split(":").length < 3) return null;
    // The URL parser validates an IPv6 address and writes it in its shortest form.
    try { return new URL(`http://[${text}]/`).hostname.slice(1, -1); } catch (_) { return null; }
  }
  // The first IP address in a text such as "IP address: 192.0.2.1", without any port.
  function address(text) {
    for (const found of String(text || "").match(/[0-9a-f:.]{3,45}/gi) || []) {
      const value = found.replace(/^\.+|\.+$/g, "");
      const plain = ipv4(value) || ipv4(value.replace(/^::ffff:/i, "")) || ipv4(value.replace(/:\d+$/, "")) || ipv6(value);
      if (plain) return plain;
    }
    return null;
  }
  // LAN, VPN (Tailscale's own ranges) or WAN.
  function network(ip) {
    if (ip.includes(":"))
      return ip.startsWith("fd7a:115c:a1e0:") ? "VPN" : ip === "::1" || /^(?:f[cd]|fe[89ab])[0-9a-f]{0,2}:/.test(ip) ? "LAN" : "WAN";
    const [a, b] = ip.split(".").map(Number);
    if (a === 100 && b >= 64 && b < 128) return "VPN";
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) ||
      (a === 169 && b === 254) ? "LAN" : "WAN";
  }
  // Output of geoiplookup: a country, {code: null} when it knows none, or null when it does not work.
  function country(output) {
    const match = /:\s*([A-Z][A-Z0-9]),\s*(\S.*)$/m.exec(String(output || ""));
    if (match) return {code: match[1], name: match[2].trim()};
    return /address not found/i.test(String(output || "")) ? {code: null, name: null} : null;
  }
  // The newest address of each account, from the log of started sessions.
  function lastAddresses(entries) {
    const newest = new Map();
    for (const entry of entries || []) {
      if (!entry || entry.Type !== "SessionStarted") continue;
      const id = sameId(entry.UserId), stamp = epoch(entry.Date), ip = address(entry.ShortOverview);
      if (id && ip && stamp > (newest.get(id)?.stamp || 0)) newest.set(id, {ip, stamp});
    }
    return newest;
  }
  /* Failed sign-ins, newest or not, from Jellyfin's two sources. entries: its activity log, which has no
   * account ID and follows the server's language: look for a known name in the text, and otherwise tell
   * accounts apart by the whole text. denied: its server log, with every refusal and the exact name.
   * What both recorded counts once. Either can be null; null when both are. */
  function failedSignIns(entries, denied, users, now, period = DAY) {
    if (!entries && !denied) return null;
    const names = (users || []).map(user => String(user.Name || "")).filter(Boolean)
      .sort((a, b) => b.length - a.length)
      .map(name => [name, new RegExp(`(?<![\\p{L}\\p{N}_])${name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}(?![\\p{L}\\p{N}_])`, "iu")]);
    const failure = (name, text, ip, stamp) => ({name: name || null, account: name ? `known ${name}` : `text ${text}`, ip, stamp});
    const refused = (denied || []).filter(entry => entry.stamp > now - period).map(entry => {
      const known = names.find(([name]) => name.toLowerCase() === entry.name.toLowerCase());
      // typed: a name that matches no account, as it was entered. Only the server log has it.
      return {...failure(known && known[0], entry.name.toLowerCase(), address(entry.address), entry.stamp), ...(known ? {} : {typed: entry.name})};
    });
    const left = new Map();
    for (const entry of refused) {
      if (!left.has(entry.ip)) left.set(entry.ip, []);
      left.get(entry.ip).push(entry.stamp);
    }
    const others = (entries || []).filter(entry => entry && entry.Type === "AuthenticationFailed" && epoch(entry.Date) > now - period)
      .map(entry => {
        const text = String(entry.Name || ""), known = names.find(([, pattern]) => pattern.test(text));
        return failure(known && known[0], text, address(entry.ShortOverview), epoch(entry.Date));
      }).filter(entry => {
        // Jellyfin writes both within moments.
        const stamps = left.get(entry.ip) || [], same = stamps.findIndex(stamp => Math.abs(stamp - entry.stamp) <= 5000);
        if (same >= 0) stamps.splice(same, 1);
        return same < 0;
      });
    return [...refused, ...others];
  }
  function groupBy(items, key) {
    const groups = new Map();
    for (const item of items) {
      const value = key(item);
      if (!value) continue;
      if (!groups.has(value)) groups.set(value, []);
      groups.get(value).push(item);
    }
    return [...groups.values()];
  }
  // Whether the addresses of these failures are banned. Only the jail made for Jellyfin settles it:
  // another one may block other ports only.
  function banState(group, banned) {
    const ips = [...new Set(group.map(failure => failure.ip))], bans = ips.map(ip => ip && banned ? banned(ip) : null);
    const own = bans.filter(ban => ban && ban.own).length, others = bans.filter(ban => ban && !ban.own), one = ips.length === 1;
    const jails = [...new Set(others.flatMap(ban => ban.jails))].join(", ");
    return {settled: own === ips.length, text: [
      own === ips.length ? (one ? "The address is banned." : "All are banned.") : own ? `${own} of them ${own === 1 ? "is" : "are"} banned.` : "",
      others.length ? `${one ? "Banned" : `${others.length} banned`} by another jail (${jails}).` : ""].filter(Boolean).join(" ")};
  }
  // Who came from where, from the log of started sessions or of successful sign-ins, the newest first.
  function visits(entries) {
    return (entries || []).filter(entry => entry && /^(SessionStarted|AuthenticationSucceeded)$/.test(entry.Type))
      .map(entry => ({id: sameId(entry.UserId), ip: address(entry.ShortOverview), stamp: epoch(entry.Date)}))
      .filter(visit => visit.id && visit.ip && visit.stamp).sort((a, b) => b.stamp - a.stamp);
  }
  // Whether there are enough failures to look for a sign-in that worked after them.
  const suspicious = failures => groupBy(failures || [], failure => failure.account).some(group => group.length >= PER_ACCOUNT) ||
    groupBy(failures || [], failure => failure.ip).some(group => new Set(group.map(failure => failure.account)).size >= ACCOUNTS_PER_ADDRESS);
  // The time of the last of these failures.
  const last = group => group.reduce((latest, failure) => Math.max(latest, failure.stamp), 0);
  /* signedIn: the sign-ins that worked, and visits: those and the sessions started, both [{name, ip, stamp}],
   * the newest first. Empty when they are not known: the failures are then reported alone. */
  function signInIssues(failures, {ago, place, banned, disabled}, signedIn = [], visits = []) {
    const until = (group, stamp) => group.filter(failure => failure.stamp <= stamp);
    const issues = [], block = "If you don't recognise the address, block it in your firewall.", wait = "Nothing to do while the ban lasts.";
    for (const all of groupBy(failures, failure => failure.account)) {
      if (all.length < PER_ACCOUNT) continue;
      const name = all[0].name;
      let group = all;
      const after = name ? signedIn.filter(entry => entry.name === name && all.some(failure => failure.ip === entry.ip) &&
        until(all, entry.stamp).length >= PER_ACCOUNT) : [];
      // Known to this person before the first of these failures from it.
      const familiar = ip => {
        const start = all.reduce((first, failure) => failure.ip === ip ? Math.min(first, failure.stamp) : first, Infinity);
        return visits.some(visit => visit.name === name && visit.ip === ip && visit.stamp < start);
      };
      const signedInIssue = (entry, failed, known) => {
        const one = failed.every(failure => failure.ip === entry.ip), off = Boolean(disabled && disabled(name));
        const address = `${place(entry.ip)}, an address ${name} ${known ? "has" : "had not"} used before`;
        issues.push({check: "signins", level: known || off ? "warn" : "bad", stamp: entry.stamp, title: `${name} signed in after ${failed.length} failed sign-ins`,
          detail: [one ? `All from ${address}. Signed in ${ago(entry.stamp)}.` : `Signed in ${ago(entry.stamp)} from ${address}.`,
            banState(failed, banned).text, off ? "The account is disabled." : ""].filter(Boolean).join(" "),
          advice: known ? `Probably a mistyped password: nothing to do if it was ${name}.` :
            off ? `If it wasn't ${name}, change the password before you enable the account again.` :
              `If it wasn't ${name}, change the password in Jellyfin, then disconnect the device under Users.`});
      };
      const stranger = after.find(entry => !familiar(entry.ip));
      if (stranger) { signedInIssue(stranger, until(all, stranger.stamp), false); continue; }
      // Someone's own mistakes, from their own address, explain only the failures from there.
      for (const ip of new Set(after.map(entry => entry.ip))) {
        const own = all.filter(failure => failure.ip === ip), entry = after.find(entry => entry.ip === ip && until(own, entry.stamp).length >= PER_ACCOUNT);
        if (!entry) continue;
        const explained = new Set(until(own, entry.stamp));
        signedInIssue(entry, [...explained], true);
        group = group.filter(failure => !explained.has(failure));
      }
      if (group.length < PER_ACCOUNT) continue;
      const from = [...new Set(group.map(failure => failure.ip).filter(Boolean))];
      const source = from.length === 1 ? `All from ${place(from[0])}` : from.length ? `From ${from.length} addresses` : "Address unknown";
      const ban = banState(group, banned), off = Boolean(name && disabled && disabled(name));
      issues.push({check: "signins", level: ban.settled || off ? "warn" : "bad", stamp: last(group),
        title: `${group.length} failed sign-ins for ${name || "an account that does not exist"}`,
        detail: [`${source}, the last one ${ago(last(group))}.`, ban.text, off ? "The account is disabled." : ""].filter(Boolean).join(" "),
        advice: off ? `If it was ${name}, enable the account again in Jellyfin. If not, leave it disabled and change the password first.` :
          name ? `If it isn't ${name}, change the password in Jellyfin.` : ban.settled ? wait : block});
    }
    for (const group of groupBy(failures, failure => failure.ip)) {
      const accounts = new Set(group.map(failure => failure.account)).size;
      if (accounts < ACCOUNTS_PER_ADDRESS) continue;
      const ban = banState(group, banned), tried = entry => new Set(until(group, entry.stamp).map(failure => failure.account)).size;
      const inside = signedIn.filter(entry => entry.ip === group[0].ip && tried(entry) >= ACCOUNTS_PER_ADDRESS);
      if (inside.length) {
        const names = [...new Set(inside.map(entry => entry.name || "a deleted account"))], who = names.join(", ");
        issues.push({check: "signins", level: "bad", stamp: inside[0].stamp, title: `${tried(inside[0])} accounts tried from one address, then a sign-in as ${who}`,
          detail: [`${count(until(group, inside[0].stamp).length, "failed sign-in")} from ${place(group[0].ip)}. Signed in as ${who} ${ago(inside[0].stamp)}.`, ban.text].filter(Boolean).join(" "),
          advice: names.length > 1 ? "If it wasn't them, change their passwords in Jellyfin, then disconnect the devices under Users." :
            `If it wasn't ${who}, change the password in Jellyfin, then disconnect the device under Users.`});
        continue;
      }
      issues.push({check: "signins", level: ban.settled ? "warn" : "bad", stamp: last(group),
        title: `${accounts} accounts tried from one address`,
        detail: [`${group.length} failed sign-ins from ${place(group[0].ip)}, the last one ${ago(last(group))}.`, ban.text].filter(Boolean).join(" "),
        advice: ban.settled ? wait : block});
    }
    return issues.sort((a, b) => b.stamp - a.stamp);
  }
  const count = (n, noun) => `${n} ${noun}${n === 1 ? "" : "s"}`;
  const brief = text => {
    const line = String(text || "").replace(/\s+/g, " ").trim();
    return line.length > 240 ? `${line.slice(0, 239)}…` : line;
  };
  // Errors the server log recorded in the last 24 hours.
  function databaseIssues(database, show) {
    const issues = [];
    if (database.healthy === false)
      issues.push({check: "database", level: "bad", title: "The database is not responding",
        detail: "Jellyfin's own health check reports its database as unhealthy.",
        advice: "Check free space and errors on the disk that holds Jellyfin's data, then restart Jellyfin."});
    const errors = database.errors || [];
    if (errors.length) {
      const latest = errors.reduce((a, b) => b.stamp > a.stamp ? b : a);
      issues.push({check: "database", level: errors.length >= 3 ? "bad" : "warn", stamp: latest.stamp,
        title: count(errors.length, "database error"),
        detail: `The last one ${show.ago(latest.stamp)}${latest.reason ? `: ${latest.reason}` : "."}`,
        advice: "Often a full or slow disk, or a database locked by another program. Check free space where Jellyfin keeps its data."});
    }
    return issues;
  }
  // A request or a cause coming back again and again is worth a look; an odd error now and then is not.
  function httpIssues(errors, show) {
    const often = groups => groups.filter(group => group.length >= 3);
    const request = error => `${error.method} ${error.path}`;
    // The same message about the same ID is one cause, whatever was requested. Other messages
    // are too general to say so ("Value cannot be null"): those are grouped by request.
    const sameCause = often(groupBy(errors, error =>
      /[0-9a-f]{32}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/i.test(error.reason) && error.reason));
    const explained = new Set(sameCause.flat());
    const groups = [...sameCause, ...often(groupBy(errors.filter(error => !explained.has(error)), request))];
    const all = count(errors.length, "error");
    return groups.map(group => {
      const latest = group.reduce((a, b) => b.stamp > a.stamp ? b : a);
      const requests = groupBy(group, request).sort((a, b) => b.length - a.length);
      const described = requests.slice(0, 3).map(list => {
        // Named only when the address of every one of these requests says who.
        const names = [...new Set(list.map(error => error.user && show.user ? show.user(error.user) : ""))];
        const who = names.every(Boolean) ? `for ${names.join(", ")}` : "";
        const notes = [requests.length > 1 && String(list.length), who].filter(Boolean).join(", ");
        return `${request(list[0])}${notes ? ` (${notes})` : ""}`;
      });
      if (requests.length > 3) described.push(count(requests.length - 3, "other request"));
      return {check: "http", level: "warn", stamp: latest.stamp,
        title: requests.length > 1 ? "The same error keeps coming back" : "The same request keeps failing",
        detail: `${group.length === errors.length ? `All ${all}` : `${group.length} of ${all}`} were ${described.join(" · ")}, the last one ${show.ago(latest.stamp)}${latest.reason ? `: “${latest.reason}”` : "."}`,
        advice: /Invalid parent id/i.test(latest.reason) ?
          "An app is asking for a library or folder that Jellyfin no longer has. Refresh the libraries in that app, or sign in again." :
          "Often a bug in an app or a plugin: see whether it began after an update, and update the app that sends it."};
    });
  }
  // The last scan of all libraries: {start, completed}, or null when there was none.
  function lastScan(tasks) {
    const result = (tasks || []).find(task => task && task.Key === "RefreshLibrary")?.LastExecutionResult;
    return result && epoch(result.StartTimeUtc) ? {start: epoch(result.StartTimeUtc), completed: result.Status === "Completed"} : null;
  }
  /* The library folders that scans found empty or unreachable. skipped: [{path, stamp}], from the server log.
   * A folder is back once a later scan of all libraries went to its end without leaving it out. */
  function missingFolders(skipped, libraries, scan) {
    const clean = path => String(path || "").replace(/(.)[\\/]+$/, "$1"), newest = new Map();
    for (const {path, stamp} of skipped || [])
      if (!(scan && scan.completed && stamp < scan.start)) newest.set(clean(path), Math.max(stamp, newest.get(clean(path)) || 0));
    return [...newest].flatMap(([path, stamp]) => {
      const library = (libraries || []).find(item => item && Array.isArray(item.Locations) && item.Locations.some(location => clean(location) === path));
      return library ? [{path, stamp, id: String(library.ItemId || ""), name: String(library.Name || "Unnamed library"), type: String(library.CollectionType || ""), shared: library.Locations.length > 1}] : [];
    });
  }
  // What a library holds: its type in Jellyfin's API, and its name here.
  const CONTENTS = {movies: ["Movie", "movie"], tvshows: ["Episode", "episode"], music: ["Audio", "track"]};
  const contents = type => Object.hasOwn(CONTENTS, type) ? CONTENTS[type] : ["", "item"];
  // One issue for all: a disk that is not mounted often holds several libraries. held: how much a library lists, or null.
  function libraryIssues(missing, show) {
    if (!missing.length) return [];
    const [{path, name, type, held, shared}] = missing, stamp = last(missing);
    const items = held ? `${held.toLocaleString()} ${contents(type)[1]}${held === 1 ? "" : "s"}` : "";
    const one = missing.length === 1, still = "still listed, but may not play";
    return [{check: "libraries", level: "bad", stamp,
      title: one ? `${name}: a library folder is empty or unreachable` : `${missing.length} library folders are empty or unreachable`,
      detail: one ? `The last scan, ${show.ago(stamp)}, skipped ${path}. ${!items ? `What it held is ${still}.` :
        shared ? `Some of the library's ${items} may not play.` : `Its ${items} ${held === 1 ? "is" : "are"} ${still}.`}` :
        `The last scan, ${show.ago(stamp)}, skipped ${missing.map(folder => `${folder.path} (${folder.name})`).join(", ")}. What they held is ${still}.`,
      advice: `Check that the disk with ${one ? "this folder" : "these folders"} is mounted, then scan all libraries again.`}];
  }
  // What Cockpit's menu and Overview say about this page: nothing, unless something is red.
  function warning(issues, errors) {
    const all = [...issues, ...errors];
    if (!all.some(item => item.level === "bad")) return "";
    return all.length === 1 ? all[0].title : [issues.length && count(issues.length, "issue"),
      errors.length && count(errors.length, "playback error")].filter(Boolean).join(", ");
  }
  /* data: {info, tasks, plugins, failures, database: {healthy, errors}, http, libraries: the missing folders}, each
   * null when it could not be read, and failures, database, http and libraries undefined while they are still being
   * read. signInLog: false when the server log was not read. unscanned: why finding no missing folder proves nothing.
   * signedIn and visits: see signInIssues.
   * show: {ago(stamp), place(ip), user(id), disabled(name), banned(ip), streams}. Issues come most serious first. */
  function review(data, show) {
    const issues = [], checks = [];
    const add = (key, label, source, value) => {
      const own = issues.filter(issue => issue.check === key);
      const level = own.some(issue => issue.level === "bad") ? "bad" : own.length ? own[0].level : "ok";
      checks.push({key, label, level: !source ? "unknown" : level,
        value: source ? value(own.length) : source === undefined ? "Checking…" : "Could not check"});
    };
    const database = data.database && (data.database.healthy != null || data.database.errors) ? data.database : data.database && null;
    if (data.failures) issues.push(...signInIssues(data.failures, show, data.signedIn, data.visits));
    if (data.libraries) issues.push(...libraryIssues(data.libraries, show));
    for (const task of data.tasks || []) {
      const result = task && task.LastExecutionResult;
      if (!result || result.Status !== "Failed") continue;
      const when = epoch(result.EndTimeUtc), reason = brief(result.ErrorMessage);
      issues.push({check: "tasks", level: "bad", title: `Task failed: ${task.Name || "unnamed task"}`,
        detail: [when ? show.ago(when) : "", reason || "No reason was given."].filter(Boolean).join(" · "),
        advice: "Fix the cause, then run the task again in Jellyfin."});
    }
    for (const plugin of data.plugins || []) {
      if (!plugin || !["Malfunctioned", "NotSupported"].includes(plugin.Status)) continue;
      issues.push({check: "plugins", level: "bad", title: `Plugin not working: ${plugin.Name || "unnamed plugin"}`,
        detail: `${plugin.Status === "NotSupported" ? "Not supported by this Jellyfin version" : "Malfunctioned"}${plugin.Version ? ` · v${plugin.Version}` : ""}`,
        advice: "Update or remove it in Jellyfin."});
    }
    if (data.info && data.info.HasPendingRestart === true)
      issues.push({check: "server", level: "warn", restart: true, title: "Restart needed",
        detail: "Jellyfin has changes waiting for a restart.",
        advice: show.streams ? `Restart it when nobody is watching (${count(show.streams, "active stream")} now).` : "Nobody is watching: this is a good time."});
    if (database) issues.push(...databaseIssues(database, show));
    if (data.http) issues.push(...httpIssues(data.http, show));
    add("server", "Server", data.info, bad => bad ? "Restart needed" : "Running");
    add("database", "Database", database, () => database.healthy === false ? "Not responding" :
      database.errors && database.errors.length ? count(database.errors.length, "error") :
        database.healthy ? "Responding" : "No errors");
    // Jellyfin's own check alone doesn't tell whether its log has errors.
    if (database && database.healthy && !database.errors) Object.assign(checks.at(-1), {level: "unknown", value: "Log not checked"});
    add("http", "HTTP errors", data.http, () => data.http.length ? String(data.http.length) : "None");
    add("tasks", "Scheduled tasks", data.tasks, bad => bad ? `${bad} failed` : "No failures");
    add("libraries", "Libraries", data.libraries, () => data.libraries.length ? `${data.libraries.length} missing` : "All reachable");
    if (data.libraries && !data.libraries.length && data.unscanned) Object.assign(checks.at(-1), {level: "unknown", value: data.unscanned});
    add("plugins", "Plugins", data.plugins, bad => bad ? `${bad} not working` :
      `${data.plugins.filter(plugin => plugin && plugin.Status === "Active").length} active`);
    add("signins", "Sign-ins", data.failures, () => data.failures.length ? `${data.failures.length} failed` : "No failures");
    // The activity log alone misses unknown and disabled accounts: no failures needs the server log too.
    if (data.failures && !data.failures.length && data.signInLog === false) Object.assign(checks.at(-1), {level: "unknown", value: "Log not checked"});
    const rank = {bad: 0, warn: 1};
    // Restart needed stays last: its button belongs at the end.
    issues.sort((a, b) => Boolean(a.restart) - Boolean(b.restart) || (rank[a.level] ?? 2) - (rank[b.level] ?? 2));
    return {checks, issues};
  }
  root.JellyfinHealth = Object.freeze({address, network, country, lastAddresses, failedSignIns, visits, suspicious, lastScan, missingFolders, contents, warning, review, last, sameId, count, PER_ACCOUNT});
})(window);
