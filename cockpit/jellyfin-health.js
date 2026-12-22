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
  // Jellyfin logs no account ID for a failure, and its text follows the server's language:
  // look for a known name in it, and otherwise tell accounts apart by the whole text.
  function failedSignIns(entries, users, now) {
    const names = (users || []).map(user => String(user.Name || "")).filter(Boolean)
      .sort((a, b) => b.length - a.length)
      .map(name => [name, new RegExp(`(?<![\\p{L}\\p{N}_])${name.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&")}(?![\\p{L}\\p{N}_])`, "iu")]);
    return (entries || []).filter(entry => entry && entry.Type === "AuthenticationFailed" && epoch(entry.Date) > now - DAY)
      .map(entry => {
        const text = String(entry.Name || "");
        const known = names.find(([, pattern]) => pattern.test(text));
        return {name: known ? known[0] : null, account: known ? `known ${known[0]}` : `text ${text}`,
          ip: address(entry.ShortOverview), stamp: epoch(entry.Date)};
      });
  }
  function groupBy(items, key) {
    const groups = new Map();
    for (const item of items) {
      const value = key(item);
      if (value) groups.set(value, [...(groups.get(value) || []), item]);
    }
    return [...groups.values()];
  }
  function signInIssues(failures, {ago, place}) {
    const issues = [];
    const last = group => Math.max(...group.map(failure => failure.stamp));
    for (const group of groupBy(failures, failure => failure.account)) {
      if (group.length < PER_ACCOUNT) continue;
      const name = group[0].name, from = [...new Set(group.map(failure => failure.ip).filter(Boolean))];
      const source = from.length === 1 ? `All from ${place(from[0])}` : from.length ? `From ${from.length} addresses` : "Address unknown";
      issues.push({check: "signins", level: "bad", stamp: last(group),
        title: `${group.length} failed sign-ins for ${name || "an account that does not exist"}`,
        detail: `${source}, the last one ${ago(last(group))}.`,
        advice: name ? `If it isn't ${name}, change the password in Jellyfin.` : "If you don't recognise the address, block it in your firewall."});
    }
    for (const group of groupBy(failures, failure => failure.ip)) {
      const accounts = new Set(group.map(failure => failure.account)).size;
      if (accounts < ACCOUNTS_PER_ADDRESS) continue;
      issues.push({check: "signins", level: "bad", stamp: last(group),
        title: `${accounts} accounts tried from one address`,
        detail: `${group.length} failed sign-ins from ${place(group[0].ip)}, the last one ${ago(last(group))}.`,
        advice: "If you don't recognise the address, block it in your firewall."});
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
  /* data: {info, tasks, plugins, failures, database: {healthy, errors}, http}, each null when it could not
   * be read, and database and http undefined while they are still being read.
   * show: {ago(stamp), place(ip), user(id), streams}. Issues come most serious first. */
  function review(data, show) {
    const issues = [], checks = [];
    const add = (key, label, source, value) => {
      const own = issues.filter(issue => issue.check === key);
      const level = own.some(issue => issue.level === "bad") ? "bad" : own.length ? own[0].level : "ok";
      checks.push({key, label, level: !source ? "unknown" : level,
        value: source ? value(own.length) : source === undefined ? "Checking…" : "Could not check"});
    };
    const database = data.database && (data.database.healthy != null || data.database.errors) ? data.database : data.database && null;
    if (data.failures) issues.push(...signInIssues(data.failures, show));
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
    add("server", "Server", data.info, bad => bad ? "Restart needed" : "Running normally");
    add("database", "Database", database, () => database.healthy === false ? "Not responding" :
      database.errors && database.errors.length ? count(database.errors.length, "error") :
        database.healthy ? "Responding" : "No errors");
    // Jellyfin's own check alone doesn't tell whether its log has errors.
    if (database && database.healthy && !database.errors) Object.assign(checks.at(-1), {level: "unknown", value: "Log not checked"});
    add("http", "HTTP errors", data.http, () => data.http.length ? String(data.http.length) : "None");
    add("tasks", "Scheduled tasks", data.tasks, bad => bad ? `${bad} failed` : "No failures");
    add("plugins", "Plugins", data.plugins, bad => bad ? `${bad} not working` :
      `${data.plugins.filter(plugin => plugin && plugin.Status === "Active").length} active`);
    add("signins", "Sign-ins", data.failures, () => data.failures.length ? `${data.failures.length} failed` : "No failures");
    const rank = {bad: 0, warn: 1};
    // Restart needed stays last: its button belongs at the end.
    issues.sort((a, b) => Boolean(a.restart) - Boolean(b.restart) || (rank[a.level] ?? 2) - (rank[b.level] ?? 2));
    return {checks, issues};
  }
  root.JellyfinHealth = Object.freeze({address, network, country, lastAddresses, failedSignIns, review, sameId, count, PER_ACCOUNT});
})(window);
