"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const sandbox = {window: {}, URL};
for (const name of ["jellyfin-model.js", "jellyfin-health.js", "jellyfin-bans.js"])
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../cockpit", name), "utf8"), sandbox);
const B = sandbox.window.JellyfinBans;
const plain = value => JSON.parse(JSON.stringify(value));

// The jail's bans, as fail2ban 1.1 prints them: in the server's time zone, the most recent first here.
const output = ["203.0.113.7 \t2026-12-23 10:00:00 + 600 = 2026-12-23 10:10:00",
  "2001:DB8:0:0::1 \t2026-12-23 11:00:00 + 86400 = 2026-12-24 11:00:00",
  "198.51.100.0/24 \t2026-12-01 08:00:00 + -1 = 9999-12-31 23:59:59"].join("\n");
const list = B.jail(output, "+0100\n");
assert.deepEqual(plain(list.map(ban => [ban.text, ban.ip])), [["2001:db8::1", "2001:db8::1"], ["203.0.113.7", "203.0.113.7"], ["198.51.100.0/24", null]]);
assert.equal(list[1].until, Date.parse("2026-12-23T09:10:00Z"));
assert.equal(B.jail(output, "-0330")[1].until, Date.parse("2026-12-23T13:40:00Z"));
assert.equal(list[2].until, Infinity, "a permanent ban");
assert.equal(B.jail("", "+0100").length, 0, "nobody is banned");
assert.equal(B.jail("\n", "+0100").length, 0);
for (const [text, zone] of [["203.0.113.7", "+0100"], ["Sorry but the jail does not exist", "+0100"], [output, ""], [output, "CET"]])
  assert.equal(B.jail(text, zone), null, "not understood is not the same as nobody");

// The other jails, as Python prints a list.
const everywhere = "[{'sshd': ['203.0.113.7', '192.0.2.9']}, {'jellyfin-auth': ['203.0.113.7']}, {'recidive': ['192.0.2.9', '2001:db8::1']}, {'empty': []}]";
assert.deepEqual(plain([...B.otherJails(everywhere, "jellyfin-auth")]),
  [["203.0.113.7", ["sshd"]], ["192.0.2.9", ["sshd", "recidive"]], ["2001:db8::1", ["recidive"]]]);
assert.equal(B.otherJails("[]", "x").size, 0);
assert.equal(B.otherJails("[{'x': []}]\n", "x").size, 0);
for (const text of ["", "Invalid command", "[[]]"]) assert.equal(B.otherJails(text, "x"), null, text);

// The rows: one per address, the most recent first.
const failure = (ip, name, stamp, account = name ? `known ${name}` : "text ?") => ({ip, name, account, stamp});
const recent = [failure("203.0.113.7", "Bob", 5), failure("203.0.113.7", "Alice", 9), failure("203.0.113.7", "Alice", 7),
  failure("203.0.113.7", null, 3, "text hunter2"), failure("203.0.113.7", null, 4, "text admin"), failure("203.0.113.7", null, 2, "text admin"),
  failure("192.0.2.77", "Bob", 8), failure(null, "Bob", 1)];
assert.deepEqual(plain(B.rows(recent, null)), [
  {ip: "203.0.113.7", text: "203.0.113.7", ban: null, tried: {count: 6, last: 9, accounts: "Alice, Bob, 2 unknown accounts"}},
  {ip: "192.0.2.77", text: "192.0.2.77", ban: null, tried: {count: 1, last: 8, accounts: "Bob"}},
  {ip: null, text: "Unknown address", ban: null, tried: {count: 1, last: 1, accounts: "Bob"}}], "without a jail: the failed sign-ins alone");
assert.doesNotMatch(JSON.stringify(B.rows(recent, null)), /hunter2/, "the activity log has no exact name: only counted");
assert.equal(B.rows([], null).length, 0);
const others = B.otherJails(everywhere.replace("'192.0.2.9']", "'192.0.2.9', '192.0.2.200']"), "jellyfin-auth");
const bans = {list, others, failures: [...recent, failure("203.0.113.7", "Bob", -50), failure("192.0.2.9", null, -60)], complete: true};
const rows = B.rows(recent, bans);
assert.deepEqual(plain(rows.map(row => [row.text, row.ban && row.ban.jails || Boolean(row.ban), row.tried.count])), [["2001:db8::1", true, 0], ["203.0.113.7", true, 7],
  ["198.51.100.0/24", true, 0], ["192.0.2.77", false, 1], ["Unknown address", false, 1], ["192.0.2.9", ["sshd", "recidive"], 1]],
  "each address once, all that is recorded for a banned one, and no other jail's ban that does not concern Jellyfin");
assert.equal(rows[2].ban.until, Infinity);
const partly = B.rows(recent, {...bans, failures: null, complete: false});
assert.equal(partly.find(row => row.text === "2001:db8::1").tried, null, "not checked is not the same as no record");
assert.equal(partly.find(row => row.ip === "203.0.113.7").tried.count, 6, "the last day is known");
// Names that match no account: as typed, the most tried first, and never a wall of text.
const typed = (...names) => B.rows(names.map(name => ({...failure("203.0.113.7", null, 1, `text ${name.toLowerCase()}`), typed: name})), null)[0].tried.accounts;
assert.equal(typed("demo"), "demo (unknown)");
assert.equal(typed("root", "Admin", "admin", "x", "y", "z"), "Admin (unknown), root (unknown), x (unknown) and 2 more");
assert.equal(typed(""), "no name (unknown)");
assert.equal(typed("a\u202eb\u0007"), "ab (unknown)", "no invisible characters");
assert.equal(typed("k".repeat(500)), `${"k".repeat(32)}… (unknown)`);
assert.equal(B.rows([failure("203.0.113.7", "Bob", 1), {...failure("203.0.113.7", null, 2, "text demo"), typed: "demo"}], null)[0].tried.accounts, "Bob, demo (unknown)");
// Someone who tries for days: grouped at once, however many there are.
const flood = B.rows(Array.from({length: 150000}, (_, i) => ({name: null, typed: "admin", account: "text admin", ip: "8.8.8.8", stamp: 200000 - i})), null);
assert.deepEqual([flood.length, flood[0].tried.count, flood[0].tried.last], [1, 150000, 200000]);
console.log("Bans tests passed.");
