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
  /* data: {info, tasks, plugins, failures}, each null when it could not be read.
   * show: {ago(stamp), place(ip), streams}. Issues come most serious first. */
  function review(data, show) {
    const issues = [], checks = [];
    const add = (key, label, source, value) => {
      const own = issues.filter(issue => issue.check === key);
      checks.push({key, label, level: !source ? "unknown" : own.length ? own[0].level : "ok",
        value: source ? value(own.length) : "Could not check"});
    };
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
    add("server", "Server", data.info, bad => bad ? "Restart needed" : "Running normally");
    add("tasks", "Scheduled tasks", data.tasks, bad => bad ? `${bad} failed` : "No failures");
    add("plugins", "Plugins", data.plugins, bad => bad ? `${bad} not working` :
      `${data.plugins.filter(plugin => plugin && plugin.Status === "Active").length} active`);
    add("signins", "Sign-ins", data.failures, () => data.failures.length ? `${data.failures.length} failed in 24h` : "No failures");
    return {checks, issues};
  }
  root.JellyfinHealth = Object.freeze({address, network, country, lastAddresses, failedSignIns, review, sameId, count, PER_ACCOUNT});
})(window);
