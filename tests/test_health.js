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

// Someone who browses is there, whether they last played something long ago or never: Jellyfin then writes the year 1.
const status = session => M.currentUserStatus({Id: "a"}, [{UserId: "a", LastActivityDate: at(0), ...session}], 300, now);
const film = {NowPlayingItem: {Name: "Film"}}, never = "0001-01-01T00:00:00.0000000Z";
assert.equal(M.epoch(never), 0);
for (const LastPlaybackCheckIn of [never, at(60), undefined]) assert.equal(status({LastPlaybackCheckIn}), "Recently active");
assert.equal(status({LastPlaybackCheckIn: at(1), LastActivityDate: at(60)}), "Recently active");
assert.equal(status({LastPlaybackCheckIn: at(60), LastActivityDate: at(60)}), "Inactive");
assert.equal(status({...film, LastPlaybackCheckIn: at(1)}), "Playing");
assert.equal(status({...film, LastPlaybackCheckIn: at(1), PlayState: {IsPaused: true}}), "Paused");
assert.equal(status({...film, LastPlaybackCheckIn: at(60)}), "Recently active", "a player that went silent plays nothing");

// Failed sign-ins, in any language of the server's log.
const users = [{Name: "Al"}, {Name: "Alice"}, {Name: "a.b"}];
const failed = (text, ip, minutes = 10) => ({Type: "AuthenticationFailed", Name: text, ShortOverview: `IP: ${ip}`, Date: at(minutes)});
const names = entries => [...H.failedSignIns(entries, null, users, now)].map(entry => entry.name);
assert.deepEqual(names([failed("Failed login try from Alice", "8.8.8.8"), failed("Échec de connexion de « al »", "8.8.8.8"),
  failed("Failed login try from aXb", "8.8.8.8"), failed("Failed login try from Alicia", "8.8.8.8")]), ["Alice", "Al", null, null]);
// Every character that Jellyfin allows in a name, some of which mean something in a regular expression.
for (const name of ["jean-paul", "o'neil", "a.b_c", "x@y+z", "two words", "Zoé"])
  assert.deepEqual(plain(H.failedSignIns([failed(`Failed login try from ${name}`, "8.8.8.8")], null, [{Name: "Al"}, {Name: name}], now)).map(f => f.name), [name]);
assert.equal(names([failed("Alice", "8.8.8.8", 1441), {...failed("Alice", "8.8.8.8"), Type: "Other"}]).length, 0);

// Jellyfin's activity log leaves out unknown and disabled accounts: its server log has every refusal.
const refused = (name, ip, minutes, seconds = 0) => ({name, address: ip, stamp: now - minutes * 60000 + seconds * 1000});
const both = (entries, denied, period) => plain(H.failedSignIns(entries, denied, users, now, period)).map(f => [f.name, f.account, f.ip, (now - f.stamp) / 60000]);
assert.deepEqual(both([failed("Failed login try from Alice", "8.8.8.8", 10)], [refused("alice", "::ffff:8.8.8.8", 10, 1), refused("demo", "8.8.8.8", 9)]).map(f => f.slice(0, 3)),
  [["Alice", "known Alice", "8.8.8.8"], [null, "text demo", "8.8.8.8"]], "recorded twice, counted once; demo is in the server log only");
assert.equal(both([failed("Failed login try from Alice", "8.8.8.8", 10), failed("Failed login try from Alice", "8.8.8.8", 10)], [refused("Alice", "8.8.8.8", 10)]).length, 2, "one for one");
assert.equal(both([failed("Failed login try from Alice", "8.8.8.8", 10)], [refused("Alice", "8.8.8.8", 12), refused("Alice", "9.9.9.9", 10)]).length, 3);
assert.equal(both([failed("Failed login try from Alice", "8.8.8.8", 10)], null).length, 1, "the activity log alone");
assert.equal(both(null, [refused("al", "8.8.8.8", 10)])[0][0], "Al", "the server log alone");
assert.equal(H.failedSignIns(null, null, users, now), null, "neither could be read");
assert.equal(both([], [refused("x", "8.8.8.8", 1441)]).length, 0);
assert.equal(both([], [refused("x", "8.8.8.8", 1441)], 2 * 86400000).length, 1);

// Someone who tries for days: grouped at once, however many there are.
const flood = H.failedSignIns(null, Array.from({length: 150000}, (_, i) => ({name: "admin", address: "8.8.8.8", stamp: now - i})), users, now);
assert.deepEqual(plain(H.review({failures: flood}, {ago: stamp => String(now - stamp), place: ip => ip})).issues.map(issue => [issue.title, issue.detail]),
  [["150000 failed sign-ins for an account that does not exist", "All from 8.8.8.8, the last one 0."]]);

const times = (n, make) => Array.from({length: n}, (_, i) => make(i));
const show = {ago: stamp => `${Math.round((now - stamp) / 60000)}m ago`, place: ip => `${ip} (X)`, streams: 2};
const well = {info: {HasPendingRestart: false}, tasks: [{Name: "New"}, {LastExecutionResult: {Status: "Completed"}}],
  plugins: [{Status: "Active"}, {Status: "Disabled"}], failures: [], database: {healthy: true, errors: []}, http: [], libraries: []};
const review = (data, options) => plain(H.review({...well, ...data}, {...show, ...options}));
const signIns = entries => review({failures: H.failedSignIns(entries, null, users, now)});
const value = (result, key) => { const check = result.checks.find(c => c.key === key); return `${check.level}: ${check.value}`; };

let result = review({});
assert.equal(result.issues.length, 0);
assert.deepEqual(result.checks.map(c => `${c.level}: ${c.value}`),
  ["ok: Running", "ok: Responding", "ok: None", "ok: No failures", "ok: All reachable", "ok: 1 active", "ok: No failures"]);
assert.deepEqual(result.checks.map(c => c.label), ["Server", "Database", "HTTP errors", "Scheduled tasks", "Libraries", "Plugins", "Sign-ins"]);
result = review({info: null, tasks: null, plugins: null, failures: null, database: null, http: null, libraries: null});
assert.deepEqual(result.checks.map(c => c.level), Array(7).fill("unknown"), "never reported as healthy");
assert.deepEqual(result.checks.map(c => c.value), Array(7).fill("Could not check"));
assert.deepEqual(review({database: undefined, http: undefined}).checks.slice(1, 3).map(c => c.value), ["Checking…", "Checking…"]);
assert.equal(value(review({database: {healthy: null, errors: null}}), "database"), "unknown: Could not check");
assert.equal(value(review({database: {healthy: null, errors: []}}), "database"), "ok: No errors", "the log alone is enough");

assert.equal(value(review({database: {healthy: true, errors: null}}), "database"), "unknown: Log not checked", "never reported as healthy");
assert.equal(value(review({database: {healthy: false, errors: null}}), "database"), "bad: Not responding");

// Database: Jellyfin's own check, then errors in its log.
result = review({database: {healthy: false, errors: []}});
assert.equal(value(result, "database"), "bad: Not responding");
assert.equal(result.issues[0].title, "The database is not responding");
const dbError = minutes => ({stamp: now - minutes * 60000, reason: "SQLite Error 5: 'database is locked'."});
result = review({database: {healthy: true, errors: [dbError(30), dbError(10)]}});
assert.equal(value(result, "database"), "warn: 2 errors");
assert.equal(result.issues[0].title, "2 database errors");
assert.equal(result.issues[0].detail, "The last one 10m ago: SQLite Error 5: 'database is locked'.");
assert.equal(value(review({database: {healthy: true, errors: [dbError(1)]}}), "database"), "warn: 1 error");
assert.equal(value(review({database: {healthy: true, errors: [dbError(3), dbError(2), dbError(1)]}}), "database"), "bad: 3 errors");

// HTTP errors: counted, but only a request failing again and again is an issue.
const request = (path, minutes, reason = "System.ArgumentNullException: Value cannot be null.") =>
  ({stamp: now - minutes * 60000, method: "POST", path, reason});
result = review({http: [request("/Items/…/PlaybackInfo", 50), request("/Items/…/PlaybackInfo", 20), request("/Sessions", 5)]});
assert.equal(value(result, "http"), "ok: 3");
assert.equal(result.issues.length, 0);
result = review({http: [request("/Items/…/PlaybackInfo", 50), request("/Items/…/PlaybackInfo", 20),
  request("/Items/…/PlaybackInfo", 12), request("/Sessions", 5)]});
assert.equal(value(result, "http"), "warn: 4");
assert.equal(result.issues[0].title, "The same request keeps failing");
assert.equal(result.issues[0].detail,
  "3 of 4 errors were POST /Items/…/PlaybackInfo, the last one 12m ago: “System.ArgumentNullException: Value cannot be null.”");
// One missing library asked for in two ways, as seen on a real server: one issue, naming who when the address says.
const gone = (method, path, n, user = "", id = "5e1aff96-135d-5e13-105f-021e6bea2793") => times(n, i =>
  ({stamp: now - (i + 5) * 60000, method, path, user, reason: `System.ArgumentException: Invalid parent id: ${id}`}));
const known = {user: id => ({u1: "Alice", u2: "Bob"})[id] || ""};
result = review({http: [...gone("GET", "/Artists", 3), ...gone("GET", "/Users/…/Items", 10, "u1")]}, known);
assert.deepEqual(result.issues.map(i => i.title), ["The same error keeps coming back"]);
assert.equal(result.issues[0].detail, "All 13 errors were GET /Users/…/Items (10, for Alice) · GET /Artists (3), the last one 5m ago: “System.ArgumentException: Invalid parent id: 5e1aff96-135d-5e13-105f-021e6bea2793”");
assert.match(result.issues[0].advice, /library or folder that Jellyfin no longer has/);
result = review({http: [...gone("GET", "/Users/…/Items", 2, "u1"), ...gone("GET", "/Users/…/Items", 1, "gone")]}, known);
assert.doesNotMatch(result.issues[0].detail, /for /, "one unknown user: nobody is named");
result = review({http: [0, 1, 2].flatMap(n => gone("GET", "/Artists", 1, "", `5e1aff96-135d-5e13-105f-02000000000${n}`))});
assert.deepEqual(result.issues.map(i => i.title), ["The same request keeps failing"], "different IDs are still the same request");
result = review({http: [request("/A", 1), request("/A", 2), request("/B", 3), request("/B", 4)]});
assert.equal(result.issues.length, 0, "a general message does not make two requests one cause");
const tries = (name, ips) => H.failedSignIns(ips.map((ip, i) => failed(`Failed login try from ${name}`, ip, 10 + i)), null, users, now);
assert.equal(value(review({failures: [], signInLog: false}), "signins"), "unknown: Log not checked", "never reported as no failures");
assert.equal(value(review({failures: tries("Alice", ["8.8.8.8"]), signInLog: false}), "signins"), "ok: 1 failed");
assert.equal(value(review({failures: undefined}), "signins"), "unknown: Checking…");
// Sign-ins already dealt with: amber when the address is banned by Jellyfin's jail, or the account disabled.
const issue = (failures, options) => { const {issues} = review({failures}, options); return [issues[0].level, issues[0].detail, issues[0].advice]; };
const own = {banned: ip => ip === "8.8.8.8" ? {own: true} : ip === "9.9.9.9" ? {jails: ["sshd"]} : null};
const five = ip => Array(5).fill(ip), change = "If it isn't Alice, change the password in Jellyfin.";
assert.deepEqual(issue(tries("Alice", five("8.8.8.8")), own), ["warn", "All from 8.8.8.8 (X), the last one 10m ago. The address is banned.", change]);
assert.deepEqual(issue(tries("Alice", five("9.9.9.9")), own), ["bad", "All from 9.9.9.9 (X), the last one 10m ago. Banned by another jail (sshd).", change],
  "another jail may block other ports only");
assert.deepEqual(issue(tries("Alice", five("1.1.1.1")), own), ["bad", "All from 1.1.1.1 (X), the last one 10m ago.", change]);
assert.deepEqual(issue(tries("Alice", ["8.8.8.8", "8.8.8.8", "8.8.8.8", "1.1.1.1", "9.9.9.9"]), own),
  ["bad", "From 3 addresses, the last one 10m ago. 1 of them is banned. 1 banned by another jail (sshd).", change]);
assert.equal(issue(tries("Alice", ["8.8.8.8", "8.8.8.8", "8.8.8.8", "8.8.8.8", "none"]), own)[0], "bad", "an unknown address is not known to be banned");
assert.deepEqual(issue(tries("nobody", five("8.8.8.8")), own).slice(0, 3),
  ["warn", "All from 8.8.8.8 (X), the last one 10m ago. The address is banned.", "Nothing to do while the ban lasts."]);
assert.deepEqual(issue(tries("Alice", five("1.1.1.1")), {disabled: name => name === "Alice"}),
  ["warn", "All from 1.1.1.1 (X), the last one 10m ago. The account is disabled.",
    "If it was Alice, enable the account again in Jellyfin. If not, leave it disabled and change the password first."]);
const spray = H.failedSignIns(["Alice", "Al", "zed"].map(name => failed(`Failed login try from ${name}`, "8.8.8.8")), null, users, now);
assert.deepEqual(issue(spray, own), ["warn", "3 failed sign-ins from 8.8.8.8 (X), the last one 10m ago. The address is banned.", "Nothing to do while the ban lasts."]);
assert.equal(issue(spray, {})[0], "bad");
result = review({failures: tries("Alice", five("8.8.8.8")), tasks: [{Name: "Scan", LastExecutionResult: {Status: "Failed"}}]}, own);
assert.deepEqual(result.issues.map(i => i.level), ["bad", "warn"], "what is dealt with comes after what is not");
assert.equal(value(result, "signins"), "warn: 5 failed");
// The most serious come first, and Restart needed stays last, with its button.
result = review({info: {HasPendingRestart: true}, database: {healthy: false, errors: []},
  http: [1, 2, 3].map(n => request("/Sessions", n))});
assert.deepEqual(result.issues.map(i => i.title), ["The database is not responding", "The same request keeps failing", "Restart needed"]);

result = signIns(times(4, i => failed("by Alice", "8.8.8.8", i + 1)));
assert.equal(result.issues.length, 0, "a few mistakes are not an issue");
assert.equal(value(result, "signins"), "ok: 4 failed");
result = signIns(times(5, i => failed("by Alice", "8.8.8.8", i + 18)));
assert.equal(result.issues[0].title, "5 failed sign-ins for Alice");
assert.equal(result.issues[0].detail, "All from 8.8.8.8 (X), the last one 18m ago.");
assert.match(result.issues[0].advice, /change the password/);
assert.equal(value(result, "signins"), "bad: 5 failed");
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

// A sign-in that worked after failures: red from an address new to this person, amber from their own.
const entered = (name, ip, minutes) => ({name, ip, stamp: now - minutes * 60000});
const followed = (failures, signedIn, visits = signedIn, options = {}) =>
  review({failures, signedIn, visits}, options).issues.map(i => [i.level, i.title, i.detail, i.advice]);
const [mine, other] = ["8.8.8.8", "9.9.9.9"], guesses = tries("Alice", five(mine));
assert.deepEqual(followed(guesses, [entered("Alice", mine, 5)]), [["bad", "Alice signed in after 5 failed sign-ins",
  "All from 8.8.8.8 (X), an address Alice had not used before. Signed in 5m ago.",
  "If it wasn't Alice, change the password in Jellyfin, then disconnect the device under Users."]]);
assert.deepEqual(followed(guesses, [entered("Alice", mine, 5), entered("Alice", mine, 9000)]), [["warn", "Alice signed in after 5 failed sign-ins",
  "All from 8.8.8.8 (X), an address Alice has used before. Signed in 5m ago.", "Probably a mistyped password: nothing to do if it was Alice."]]);
assert.equal(followed(guesses, [entered("Alice", mine, 5)], [entered("Alice", mine, 5), entered("Alice", mine, 9000)])[0][0], "warn", "an app that stayed signed in tells too");
assert.equal(followed(guesses, [entered("Alice", mine, 5)], [entered("Alice", mine, 5), entered("Al", mine, 9000)])[0][0], "bad", "someone else's visits do not");
const usual = followed(guesses, []);
assert.equal(usual[0][1], "5 failed sign-ins for Alice");
for (const [why, signedIn] of [["before the failures", entered("Alice", mine, 20)], ["after too few of them", entered("Alice", mine, 11.5)],
  ["from an address that did not fail", entered("Alice", other, 5)], ["as someone else", entered("Al", mine, 5)]]) assert.deepEqual(followed(guesses, [signedIn]), usual, why);
assert.deepEqual(followed(guesses, [entered("Alice", other, 5)], []), usual, "whatever is known of that address");
// Their own mistakes explain only the failures from their own address.
const mixed = [...guesses, ...tries("Alice", five(other))];
assert.deepEqual(followed(mixed, [entered("Alice", mine, 5), entered("Alice", mine, 9000)]).map(i => i.slice(0, 3)), [
  ["bad", "5 failed sign-ins for Alice", "All from 9.9.9.9 (X), the last one 10m ago."],
  ["warn", "Alice signed in after 5 failed sign-ins", "All from 8.8.8.8 (X), an address Alice has used before. Signed in 5m ago."]]);
assert.deepEqual(followed(mixed, [entered("Alice", other, 5)]).map(i => i.slice(0, 3)), [
  ["bad", "Alice signed in after 10 failed sign-ins", "Signed in 5m ago from 9.9.9.9 (X), an address Alice had not used before."]], "whichever address it was");
// A ban comes too late, unlike a disabled account.
assert.deepEqual(followed(guesses, [entered("Alice", mine, 5)], undefined, own).map(i => [i[0], /The address is banned\.$/.test(i[2])]), [["bad", true]]);
assert.deepEqual(followed(guesses, [entered("Alice", mine, 5)], undefined, {disabled: name => name === "Alice"}).map(i => [i[0], i[3]]),
  [["warn", "If it wasn't Alice, change the password before you enable the account again."]]);
// Several accounts tried from one address, then a way in.
assert.deepEqual(followed(spray, [entered("Al", mine, 5)]), [["bad", "3 accounts tried from one address, then a sign-in as Al",
  "3 failed sign-ins from 8.8.8.8 (X). Signed in as Al 5m ago.", "If it wasn't Al, change the password in Jellyfin, then disconnect the device under Users."]]);
assert.deepEqual(followed(spray, [entered("Al", mine, 5)], undefined, own).map(i => i[0]), ["bad"], "even from an address that is banned now");
assert.match(followed(spray, [entered("Al", mine, 4), entered("Alice", mine, 5)])[0][1], /then a sign-in as Al, Alice$/);
for (const signedIn of [entered("Al", mine, 15), entered("Al", other, 5)]) assert.equal(followed(spray, [signedIn])[0][1], "3 accounts tried from one address");
assert.deepEqual([H.suspicious(guesses), H.suspicious(spray), H.suspicious(guesses.slice(1)), H.suspicious(spray.slice(1)), H.suspicious(undefined)], [true, true, false, false, false]);
assert.deepEqual(plain(H.visits([started("AB-12", "10.0.0.1", 50), {...started("c", "8.8.8.8", 5), Type: "AuthenticationSucceeded"}, started("d", "none", 1),
  {...started("e", "8.8.4.4", 1), Type: "SessionEnded"}, null])), [{id: "c", ip: "8.8.8.8", stamp: now - 5 * 60000}, {id: "ab12", ip: "10.0.0.1", stamp: now - 50 * 60000}]);
assert.deepEqual(plain(H.visits(null)), []);

// Library folders: missing until a scan of all libraries that went to its end no longer leaves them out.
const scan = (minutes, Status = "Completed") => H.lastScan([{Key: "Other"}, {Key: "RefreshLibrary", LastExecutionResult: {Status, StartTimeUtc: at(minutes)}}]);
assert.deepEqual(plain(scan(60)), {start: now - 3600000, completed: true});
assert.equal(H.lastScan([{Key: "RefreshLibrary"}]), null);
const shelves = [{Name: "Series", Locations: ["/media/series/"], CollectionType: "tvshows", ItemId: "s"},
  {Name: "Films", Locations: ["/media/films", "/media/more"], CollectionType: "movies", ItemId: "f"}];
const skipped = (path, minutes) => ({path, stamp: now - minutes * 60000}), gonePaths = (list, last) => plain(H.missingFolders(list, shelves, last)).map(folder => folder.path);
assert.deepEqual(gonePaths([skipped("/media/series", 59)], scan(60)), ["/media/series"]);
assert.deepEqual(gonePaths([skipped("/media/series", 800)], scan(60)), [], "back since");
assert.deepEqual(gonePaths([skipped("/media/series", 800)], scan(60, "Cancelled")), ["/media/series"], "that scan may not have got there");
assert.deepEqual(gonePaths([skipped("/media/series", 800)], null), ["/media/series"]);
assert.deepEqual(gonePaths([skipped("/media/old", 59)], scan(60)), [], "no library uses it any more");
const lost = (minutes, held, ...paths) => H.missingFolders(paths.map(path => skipped(path, minutes)), shelves, null).map(folder => ({...folder, held}));
result = review({libraries: lost(180, 1264, "/media/series")});
assert.equal(value(result, "libraries"), "bad: 1 missing");
assert.deepEqual([result.issues[0].title, result.issues[0].detail, result.issues[0].advice], ["Series: a library folder is empty or unreachable",
  "The last scan, 180m ago, skipped /media/series. Its 1,264 episodes are still listed, but may not play.",
  "Check that the disk with this folder is mounted, then scan all libraries again."]);
assert.match(review({libraries: lost(1, 1, "/media/series")}).issues[0].detail, /Its 1 episode is still listed, but may not play\.$/);
assert.match(review({libraries: lost(1, null, "/media/series")}).issues[0].detail, /What it held is still listed, but may not play\.$/);
assert.match(review({libraries: lost(1, 12, "/media/more")}).issues[0].detail, /Some of the library's 12 movies may not play\.$/, "its other folder is there");
result = review({libraries: lost(2, 12, "/media/series", "/media/films")});
assert.deepEqual([value(result, "libraries"), result.issues.length, result.issues[0].title, result.issues[0].detail], ["bad: 2 missing", 1, "2 library folders are empty or unreachable",
  "The last scan, 2m ago, skipped /media/series (Series), /media/films (Films). What they held is still listed, but may not play."]);
assert.equal(value(review({libraries: undefined}), "libraries"), "unknown: Checking…");
assert.equal(value(review({unscanned: "No scan yet"}), "libraries"), "unknown: No scan yet", "never reported as reachable");
assert.equal(value(review({unscanned: "Scan unfinished", libraries: lost(1, 5, "/media/series")}), "libraries"), "bad: 1 missing");

// The menu: silent unless something is red.
const red = title => ({level: "bad", title}), amber = {level: "warn", title: "Meh"};
for (const [issues, errors, expected] of [[[], [], ""], [[amber], [amber], ""], [[red("One")], [], "One"], [[], [red("Two")], "Two"],
  [[red("One"), amber], [], "2 issues"], [[amber], [red("Two")], "1 issue, 1 playback error"], [[], [red("Two"), amber], "2 playback errors"]])
  assert.equal(H.warning(issues, errors), expected);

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
