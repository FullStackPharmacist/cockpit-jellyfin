"use strict";
/* Addresses banned by fail2ban, and what Jellyfin knows about them. Pure functions: the page runs
 * the commands, which only read. */
(function (root) {
  const H = root.JellyfinHealth, epoch = root.JellyfinModel.epoch;
  // fail2ban can also ban a range: it is shown, but never matched with an address.
  const banned = id => ({text: id.includes("/") ? id : H.address(id) || id, ip: id.includes("/") ? null : H.address(id)});

  /* "fail2ban-client get JAIL banip --with-time": one ban per line, in the server's time zone.
   * zone: what "date +%z" answers there. Returns null when the text is not understood. */
  function jail(output, zone) {
    const offset = /^([+-]\d\d)(\d\d)$/.exec(String(zone || "").trim());
    if (!offset) return null;
    const stamp = (day, time) => epoch(`${day}T${time}${offset[1]}:${offset[2]}`);
    const out = [];
    for (const line of String(output || "").split(/\r?\n/).filter(text => text.trim())) {
      const ban = /^(\S+)\s+(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) \+ (-?\d+) = (\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)\s*$/.exec(line);
      if (!ban) return null;
      out.push({...banned(ban[1]), since: stamp(ban[2], ban[3]),
        until: Number(ban[4]) < 0 || ban[5].startsWith("9999") ? Infinity : stamp(ban[5], ban[6])});
    }
    return out.sort((a, b) => b.since - a.since);
  }
  /* "fail2ban-client banned": every jail with its addresses, as [{'sshd': ['192.0.2.1']}, {'other': []}].
   * Returns the jails of each address, without the one already read; null when not understood. */
  function otherJails(output, own) {
    const text = String(output || "").trim(), found = new Map();
    if (!/^\[.*\]$/s.test(text)) return null;
    const jails = [...text.matchAll(/\{(['"])([^'"]+)\1:\s*\[([^\]]*)\]\}/g)];
    if (!jails.length && text !== "[]") return null;
    for (const [, , name, list] of jails) {
      if (name === own) continue;
      for (const item of list.split(",")) {
        const {ip} = banned(item.trim().replace(/^['"]|['"]$/g, ""));
        if (ip) found.set(ip, [...(found.get(ip) || []), name]);
      }
    }
    return found;
  }
  // What anyone can type as a name: without invisible characters, and never long.
  function typedName(text) {
    const clean = text.replace(/\p{C}/gu, "").trim(), letters = [...clean];
    return !clean ? "no name" : letters.length > 32 ? `${letters.slice(0, 32).join("")}…` : clean;
  }
  // The accounts tried from an address, then the names that match no account: the most tried, at most NAMES.
  const NAMES = 3;
  function tried(failures) {
    const known = new Map(), typed = new Map(), unknown = new Set();
    for (const failure of failures) {
      if (failure.name) known.set(failure.name, (known.get(failure.name) || 0) + 1);
      else if (failure.typed === undefined) unknown.add(failure.account);
      else {
        const entry = typed.get(failure.account) || {text: typedName(failure.typed), count: 0};
        entry.count++;
        typed.set(failure.account, entry);
      }
    }
    const names = [...known].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name]) => name);
    if (typed.size) {
      const list = [...typed.values()].sort((a, b) => b.count - a.count || a.text.localeCompare(b.text)).slice(0, NAMES).map(entry => `${entry.text} (unknown)`);
      names.push(`${list.join(", ")}${typed.size > NAMES ? ` and ${typed.size - NAMES} more` : ""}`);
    }
    // Known from the activity log alone, which has no exact name.
    if (unknown.size) names.push(H.count(unknown.size, "unknown account"));
    return {count: failures.length, last: H.last(failures), accounts: names.join(", ")};
  }
  /* The rows of the table: one per address, the most recent first. recent: the failed sign-ins of the last day.
   * bans: null without a jail, or {list: the jail's bans, others: from otherJails, failures: everything
   * Jellyfin still records, complete: false when part of it could not be read}. A ban by another jail
   * counts only for an address that failed to sign in. */
  function rows(recent, bans) {
    const group = failures => {
      const groups = new Map();
      for (const failure of failures || []) {
        if (!groups.has(failure.ip)) groups.set(failure.ip, []);
        groups.get(failure.ip).push(failure);
      }
      return groups;
    };
    const today = group(recent), all = group(bans && bans.failures), out = [], done = new Set();
    // tried: null when it could not be checked.
    const row = (ip, text, ban, failures) => out.push({ip, text, ban, tried: failures ? tried(failures) : bans && bans.complete ? {count: 0} : null});
    for (const ban of bans ? bans.list : []) {
      row(ban.ip, ban.text, {until: ban.until, since: ban.since}, ban.ip && (all.get(ban.ip) || today.get(ban.ip)));
      if (ban.ip) done.add(ban.ip);
    }
    for (const [ip, jails] of bans && bans.others || []) {
      const failures = all.get(ip) || today.get(ip);
      if (done.has(ip) || !failures) continue;
      row(ip, ip, {jails}, failures);
      done.add(ip);
    }
    for (const [ip, failures] of today) if (!done.has(ip)) row(ip, ip || "Unknown address", null, failures);
    const latest = item => Math.max(item.ban && item.ban.since || 0, item.tried && item.tried.last || 0);
    return out.sort((a, b) => latest(b) - latest(a));
  }
  root.JellyfinBans = Object.freeze({jail, otherJails, rows});
})(window);
