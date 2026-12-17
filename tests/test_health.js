"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const sandbox = {window: {}, URL};
for (const name of ["jellyfin-model.js", "jellyfin-health.js"])
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../cockpit", name), "utf8"), sandbox);
const H = sandbox.window.JellyfinHealth, M = sandbox.window.JellyfinModel;
const plain = value => JSON.parse(JSON.stringify(value));

// Addresses, with or without a port, and texts that only look like one.
for (const [text, expected] of [["IP address: 203.0.113.24", "203.0.113.24"], ["203.0.113.24:5512.", "203.0.113.24"],
  ["[2001:DB8:0:0::1]:443", "2001:db8::1"], ["::ffff:192.168.1.9", "192.168.1.9"], ["fe80::1", "fe80::1"],
  ["at 12:30:45", null], ["S01E02: 300.1.1.1", null], ["", null], [null, null]])
  assert.equal(H.address(text), expected, String(text));
for (const [ip, expected] of [["192.168.1.2", "LAN"], ["10.0.0.1", "LAN"], ["172.31.0.1", "LAN"], ["172.32.0.1", "WAN"],
  ["127.0.0.1", "LAN"], ["100.64.0.9", "VPN"], ["100.128.0.1", "WAN"], ["8.8.8.8", "WAN"], ["::1", "LAN"],
  ["fd7a:115c:a1e0::5", "VPN"], ["fd00::5", "LAN"], ["fe80::1", "LAN"], ["2001:db8::1", "WAN"]])
  assert.equal(H.network(ip), expected, ip);
assert.deepEqual(plain(H.country("GeoIP Country Edition: FR, France\n")), {code: "FR", name: "France"});
assert.deepEqual(plain(H.country("GeoIP Country V6 Edition: KR, Korea, Republic of")), {code: "KR", name: "Korea, Republic of"});
assert.equal(H.country("GeoIP Country Edition: IP Address not found").code, null, "a working lookup without an answer");
assert.equal(H.country("Error Opening file /usr/share/GeoIP/GeoIP.dat"), null);
assert.equal(H.country(""), null);

const now = Date.parse("2026-11-06T20:00:00Z"), at = minutes => new Date(now - minutes * 60000).toISOString();
const started = (UserId, ip, minutes) => ({Type: "SessionStarted", UserId, ShortOverview: `IP address: ${ip}`, Date: at(minutes)});
const last = H.lastAddresses([started("AB-12", "10.0.0.1", 50), started("ab12", "8.8.8.8", 5), started("c", "none", 1),
  {...started("d", "8.8.4.4", 1), Type: "SessionEnded"}]);
assert.deepEqual([...last.entries()].map(([id, seen]) => [id, seen.ip]), [["ab12", "8.8.8.8"]]);

// Failed sign-ins, in any language of the server's log.
const users = [{Name: "Al"}, {Name: "Alice"}, {Name: "a.b"}];
const failed = (text, ip, minutes = 10) => ({Type: "AuthenticationFailed", Name: text, ShortOverview: `IP: ${ip}`, Date: at(minutes)});
const names = entries => [...H.failedSignIns(entries, users, now)].map(entry => entry.name);
assert.deepEqual(names([failed("Failed login try from Alice", "8.8.8.8"), failed("Échec de connexion de « al »", "8.8.8.8"),
  failed("Failed login try from aXb", "8.8.8.8"), failed("Failed login try from Alicia", "8.8.8.8")]), ["Alice", "Al", null, null]);
assert.equal(names([failed("Alice", "8.8.8.8", 1441), {...failed("Alice", "8.8.8.8"), Type: "Other"}]).length, 0);

const show = {ago: stamp => `${Math.round((now - stamp) / 60000)}m ago`, place: ip => `${ip} (X)`, streams: 2};
const well = {info: {HasPendingRestart: false}, tasks: [{Name: "New"}, {LastExecutionResult: {Status: "Completed"}}],
  plugins: [{Status: "Active"}, {Status: "Disabled"}], failures: []};
const review = (data, options) => plain(H.review({...well, ...data}, {...show, ...options}));
const signIns = entries => review({failures: H.failedSignIns(entries, users, now)});
const value = (result, key) => { const check = result.checks.find(c => c.key === key); return `${check.level}: ${check.value}`; };

let result = review({});
assert.equal(result.issues.length, 0);
assert.deepEqual(result.checks.map(c => `${c.level}: ${c.value}`),
  ["ok: Running normally", "ok: No failures", "ok: 1 active", "ok: No failures"]);
result = review({info: null, tasks: null, plugins: null, failures: null});
assert.deepEqual(result.checks.map(c => c.level), ["unknown", "unknown", "unknown", "unknown"], "never reported as healthy");

const times = (n, make) => Array.from({length: n}, (_, i) => make(i));
result = signIns(times(4, i => failed("by Alice", "8.8.8.8", i + 1)));
assert.equal(result.issues.length, 0, "a few mistakes are not an issue");
assert.equal(value(result, "signins"), "ok: 4 failed in 24h");
result = signIns(times(5, i => failed("by Alice", "8.8.8.8", i + 18)));
assert.equal(result.issues[0].title, "5 failed sign-ins for Alice");
assert.equal(result.issues[0].detail, "All from 8.8.8.8 (X), the last one 18m ago.");
assert.match(result.issues[0].advice, /change the password/);
assert.equal(value(result, "signins"), "bad: 5 failed in 24h");
result = signIns(times(5, i => failed("by root", `8.8.8.${i}`)));
assert.match(result.issues[0].title, /account that does not exist/);
assert.match(result.issues[0].detail, /^From 5 addresses/);
result = signIns(["Alice", "Al", "root"].map(name => failed(`by ${name}`, "8.8.8.8")));
assert.deepEqual(result.issues.map(i => i.title), ["3 accounts tried from one address"]);
assert.equal(signIns(["Alice", "Al", "Alice"].map(name => failed(`by ${name}`, "8.8.8.8"))).issues.length, 0);

result = review({info: {HasPendingRestart: true}, tasks: [{Name: "Scan", LastExecutionResult: {Status: "Failed",
  EndTimeUtc: at(180), ErrorMessage: "Access\n denied"}}], plugins: [{Name: "Broken", Version: "1.2", Status: "Malfunctioned"}]});
assert.deepEqual(result.issues.map(i => i.title), ["Task failed: Scan", "Plugin not working: Broken", "Restart needed"]);
assert.equal(result.issues[0].detail, "180m ago · Access denied");
assert.match(result.issues[2].advice, /2 active streams now/);
assert.equal(value(result, "server"), "warn: Restart needed");
assert.match(review({info: {HasPendingRestart: true}}, {streams: 0}).issues[0].advice, /Nobody is watching/);

// Library rows: songs by album, episodes of a season together.
const song = (Id, minutes, more = {}) => ({Id, Type: "Audio", Name: `Song ${Id}`, Album: "Night Ferry", AlbumId: "n",
  AlbumArtist: "Various Artists", Artists: ["Someone"], UserData: {LastPlayedDate: at(minutes)}, ...more});
const people = [{Id: "1", Name: "Alice"}, {Id: "2", Name: "Bob"}];
const played = plain(M.playedRows(people, {1: [song("a", 9), song("b", 5), song("a", 20),
  song("c", 30, {Album: "", AlbumId: "", AlbumArtist: ""})], 2: [song("a", 7),
  {Id: "e", Type: "Episode", Name: "Low Tide", SeriesName: "Harbour Lights", ParentIndexNumber: 2, IndexNumber: 3,
    UserData: {LastPlayedDate: at(60)}}, {Id: "m", Type: "Movie", Name: "Sintel", UserData: {}}]}, 5));
assert.deepEqual(played.map(r => `${r.kind} | ${r.title} | ${r.detail}`), [
  "Music | Night Ferry | Various Artists · 2 tracks · Alice", "Music | Night Ferry | Various Artists · 1 track · Bob",
  "Music | Song c | Someone · Alice", "TV | Harbour Lights | Bob · S02E03 · Low Tide"]);
assert.equal(played[0].stamp, now - 5 * 60000, "an album is as recent as its last song");
const episode = (n, minutes, season = 2) => ({Type: "Episode", Name: `Part ${n}`, SeriesName: "Harbour Lights", SeriesId: "h",
  SeasonId: `s${season}`, ParentIndexNumber: season, IndexNumber: n, DateCreated: at(minutes)});
const added = plain(M.addedRows([episode(1, 100), episode(2, 90), episode(9, 5000), episode(1, 95, 3),
  {Type: "MusicAlbum", Name: "Night Ferry", AlbumArtist: "Various Artists", ChildCount: 14, DateCreated: at(50)},
  {Type: "Movie", Name: "Metropolis", ProductionYear: 1927, DateCreated: at(70)}, {Type: "Movie", Name: "Undated"}], 5));
assert.deepEqual(added.map(r => `${r.kind} | ${r.title} | ${r.detail}`), ["Music | Night Ferry | Various Artists · 14 tracks",
  "Movie | Metropolis | 1927", "TV | Harbour Lights | Season 2 · 2 episodes", "TV | Harbour Lights | S03E01 · Part 1",
  "TV | Harbour Lights | S02E09 · Part 9"]);
console.log("Health, origin and library row tests passed.");
