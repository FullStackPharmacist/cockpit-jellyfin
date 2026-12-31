"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const sandbox = {window: {}};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../cockpit/jellyfin-logs.js"), "utf8"), sandbox);
const L = sandbox.window.JellyfinLogs;
const plain = value => JSON.parse(JSON.stringify(value));

// The log list: one file per FFmpeg job, the rest is the server's own log.
const listed = L.files([
  {Name: "FFmpeg.Remux-2026-12-19_21-29-55_3d5b00b4e428e22f74043a0c7174fa6a_c048e78c.log", Size: 62000,
    DateCreated: "2026-12-19T20:29:55Z", DateModified: "2026-12-19T20:32:00Z"},
  {Name: "FFmpeg.Transcode-2026-11-21_09-06-26__2f4e6aba.log", Size: 9000, DateModified: "2026-11-21T08:06:40Z"},
  {Name: "FFmpeg.DirectStream-2026-12-01_10-00-00_ABCDEF_12345678.log", Size: 1},
  {Name: "jellyfin20261219.log", Size: 180000, DateModified: "2026-12-19T22:58:00Z"}, {Name: "log_20261219.txt", Size: 1},
  {Name: "upload_Jellyfin Web_12.4.0_20261219120000_0123456789abcdef0123456789abcdef.log", Size: 1},
  {Name: "../escape.log"}, {Name: "notes.md"}, null]);
assert.deepEqual(plain(listed.ffmpeg.map(job => [job.kind, job.id, job.size])),
  [["Repackaging", "3d5b00b4e428e22f74043a0c7174fa6a", 62000], ["Conversion", "", 9000], ["Audio conversion", "abcdef", 1]]);
assert.equal(listed.ffmpeg[0].created, Date.parse("2026-12-19T20:29:55Z"));
assert.equal(listed.ffmpeg[1].created, new Date(2026, 10, 21, 9, 6, 26).getTime(), "the name gives the time when the list does not");
assert.deepEqual(plain(listed.main.map(file => file.name)), ["jellyfin20261219.log", "log_20261219.txt"]);
assert.deepEqual(plain(L.files(null)), {ffmpeg: [], main: []});

// One FFmpeg log: the media description, the command, then FFmpeg's own messages.
const source = JSON.stringify({Id: "ABC123", Name: "Sintel", Path: "/media/films/Sintel.mkv", MediaStreams: [{Type: "Video"}, {Type: "Audio"}]});
const job = (messages, command = "/usr/lib/jellyfin-ffmpeg/ffmpeg -init_hw_device vaapi=va:/dev/dri/renderD128 -i file:\"/media/films/Sintel.mkv\" -codec:v:0 h264_vaapi out.m3u8") =>
  L.ffmpeg([source, "", command, "", "ffmpeg version 7.1.2-Jellyfin", ...messages].join("\n"));
let result = job(["Device creation failed: -22.",
  "Failed to set value 'vaapi=va:/dev/dri/renderD128' for option 'init_hw_device': Invalid argument",
  "Error parsing global options: Invalid argument"]);
assert.equal(result.failed, true);
assert.equal(result.cause.key, "hwaccel");
assert.equal(result.hw, "vaapi");
assert.deepEqual(plain(result.source), {id: "abc123", name: "Sintel", path: "/media/films/Sintel.mkv", video: true});
assert.equal(result.line, "Error parsing global options: Invalid argument");

result = job(["frame= 2400 fps=180 q=-1.0 size=  20480kB time=00:01:40.00 bitrate=1677.7kbits/s speed=7.5x",
  "No such file or directory: /usr/share/fonts/extra", "[q] command received. Exiting."]);
assert.equal(result.failed, false, "stopping is normal, and a message alone is no failure");
assert.equal(result.cause, null);

result = job(["[aac @ 0x5581c3e2] Input contains (near) NaN/+-Inf",
  "[aost#0:1/aac @ 0x5581c3f0] Error submitting audio frame to the encoder", "frame=  10 fps=0.0 speed=1x", "Conversion failed!"]);
assert.equal(result.failed, true);
assert.equal(result.cause, null, "an unknown message is not guessed");
assert.equal(result.line, "[aost#0:1/aac @ 0x5581c3f0] Error submitting audio frame to the encoder");

result = job(["[Parsed_subtitles_0 @ 0x55d] Unable to open /var/cache/jellyfin/subtitles/x.ass", "Error reinitializing filters!",
  "Conversion failed!"]);
assert.equal(result.cause.key, "subtitles");
result = job(["[libass] fontselect: failed to find any fallback with glyph 0x4E00 for font: (Arial, 400, 0)",
  "[q] command received. Exiting."]);
assert.equal(result.failed, false);
assert.equal(result.cause.key, "fonts", "a warning, on a job that worked");
// Messages FFmpeg gives and then carries on: the conversion ended normally.
for (const message of ["[h264 @ 0x5581] error while decoding MB 53 20, bytestream -7", "[opus @ 0x5581] Error parsing Opus packet header.",
  "Error while decoding stream #0:1: Invalid data found when processing input", "[Parsed_subtitles_0 @ 0x55d] Error opening memory font: 'Arial'"]) {
  result = job([message, "frame= 2400 fps=180 speed=7.5x", "[q] command received. Exiting."]);
  assert.deepEqual([result.failed, result.cause], [false, null], message);
  assert.equal(job([message, "Conversion failed!"]).failed, true, "unless it did end the job");
}
for (const message of ["Error parsing options for output file out.m3u8.", "Error opening input: No such file or directory", "Error opening output files: Invalid argument",
  "[in#0 @ 0x55d] Error opening input: Permission denied", "[vf#0:0 @ 0x55d] Error reinitializing filters!", "[vost#0:0/h264_nvenc @ 0x55d] Error while opening encoder - maybe incorrect parameters"])
  assert.equal(job([message]).failed, true, message);
assert.equal(L.ffmpeg("").failed, false);
assert.equal(L.ffmpeg("{not json\nffmpeg -i x").source, null);

for (const code of ["404 Not Found", "4XX Client Error, but not one of 40{0,1,3,4}", "5XX Server Error reply"])
  assert.equal(job([`Error opening input: Server returned ${code}`]).cause.key, "network", code);

// Conversions slower than what they play. rate(elapsed): how many seconds of video each second gives.
const clock = s => `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${(s % 60).toFixed(2).padStart(5, "0")}`;
const progress = (duration, rate, older) => { const lines = []; let time = 0;
  for (let e = .5; e <= duration; e += .5) { time += rate(e) / 2;
    lines.push(`frame=${Math.round(time * 24)} fps= 14 q=-0.0 size=N/A time=${clock(time)} bitrate=N/A dup=2 drop=0 speed=${(time / e).toPrecision(3)}x${older ? "" : ` elapsed=${clock(e)}`}    `); }
  return [...lines, "[q] command received. Exiting."]; };
const slowness = lines => { const {failed, cause, lag} = job(lines); return failed ? "failed" : cause ? [cause.key, Math.round(lag.behind), Number(lag.speed.toFixed(2))] : null; };
for (const older of [false, true]) for (const [what, expected, duration, rate] of [
  ["five times faster", null, 600, () => 5], ["slow to start, then fast", null, 600, e => e < 6 ? 0 : 3], ["exactly as fast", null, 1800, () => 1],
  ["a little slower, for a short time", null, 100, () => .9], ["slower", ["slow", 48, .6], 120, () => .6], ["a little slower, for long", ["slow", 60, .9], 600, () => .9],
  ["given up on early", ["slow", 28, .3], 40, () => .3], ["a heavy scene, caught up later", ["slow", 36, .4], 600, e => e <= 60 ? .4 : 5]])
  assert.deepEqual(slowness(progress(duration, rate, older)), expected, `${what}${older ? ", FFmpeg before 7.1" : ""}`);
const slow = progress(120, () => .6);
result = job(slow, "/usr/lib/jellyfin-ffmpeg/ffmpeg -i file:\"/media/films/Sintel.mkv\" -codec:v:0 libx264 out.m3u8");
assert.match(result.cause.advice(result.hw), /^Turn on hardware acceleration/);
assert.match(job(slow).cause.advice("vaapi"), /graphics card could not keep up/);
result = job(slow, "ffmpeg -i file:\"/media/films/Sintel.mkv\" -codec:v:0 copy -codec:a:0 aac out.m3u8");
assert.deepEqual([result.cause.key, /disk or network share/.test(result.cause.advice)], ["slow-copy", true], "no graphics card is involved");
// Live television, and a file read at the speed it plays, cannot go faster. A log with pauses in it cannot tell.
for (const more of [{IsInfiniteStream: true}, {ReadAtNativeFramerate: true}])
  assert.equal(L.ffmpeg([JSON.stringify({Id: "tv", ...more}), "ffmpeg -i http://tuner/1 -codec:v:0 libx264 out.m3u8", ...slow].join("\n")).cause, null);
assert.equal(job(slow, "ffmpeg -re -i x -codec:v:0 libx264 out.m3u8").cause, null);
assert.equal(job(["Enter command: <target>|all <time>|-1 <command>[ <argument>]", ...slow]).cause, null);
assert.equal(slowness([...slow, "Conversion failed!"]), "failed", "an error matters more");
assert.equal(slowness(["[libass] Glyph 0x4E00 not found, selecting one more font", ...slow])[0], "slow", "and slowness more than a missing character");
const slowReport = n => { const {checked, failed, slow: count, warnings, groups} = L.report(Array.from({length: n}, (_, i) => ({name: String(i), created: i, result: job(slow)})), 0);
  return [checked, failed, count, warnings, groups.map(group => [group.level, group.title, group.items.length])]; };
assert.deepEqual(plain(slowReport(2)), [2, 0, 2, 0, [["warn", "Too slow to play smoothly", 2]]]);
assert.deepEqual(plain(slowReport(3)), [3, 0, 3, 0, [["bad", "Too slow to play smoothly", 3]]]);

// Library folders that a scan left out, and how far back the log goes.
const scanned = L.server(['[2026-12-29 03:00:00.000 +01:00] [INF] [22] Emby.Server.Implementations.ScheduledTasks.TaskManager: Executing Scan Media Library',
  '[2026-12-29 03:00:01.120 +01:00] [WRN] [22] MediaBrowser.Controller.Entities.BaseItem: Library folder "/media/series" is inaccessible or empty, skipping',
  '[2026-12-29 03:00:02.000 +01:00] [WRN] [22] MediaBrowser.Controller.Entities.BaseItem: Library folder /media/my films is inaccessible or empty, skipping',
  '[2026-12-29 03:00:03.000 +01:00] [INF] [22] Jellyfin.X: Authentication request for "Library folder "/x" is inaccessible or empty, skipping" has been denied (IP: "203.0.113.9").'].join("\n"));
assert.deepEqual(plain(scanned.skipped), [{stamp: Date.parse("2026-12-29T02:00:01.120Z"), path: "/media/series"},
  {stamp: Date.parse("2026-12-29T02:00:02Z"), path: "/media/my films"}]);
assert.equal(scanned.since, Date.parse("2026-12-29T02:00:00Z"));
assert.deepEqual([L.server("").since, L.server("").skipped.length], [0, 0]);

// The server log: request and database errors, and FFmpeg's exit codes.
const server = [
  "[2026-12-20 08:51:00.123 +01:00] [ERR] [42] Jellyfin.Api.Middleware.ExceptionMiddleware: Error processing request. URL \"POST\" \"/Items/0123456789abcdef0123456789abcdef/PlaybackInfo\".",
  "System.ArgumentNullException: Value cannot be null. (Parameter 'source')",
  "   at Jellyfin.Api.Controllers.MediaInfoController.GetPostedPlaybackInfo()",
  "[2026-12-20 08:52:00.000 +01:00] [ERR] [43] Jellyfin.Api.Middleware.ExceptionMiddleware: Error processing request. URL GET /Users/12/Views?x=1.",
  "[2026-12-20 08:53:00.000 +01:00] [ERR] [43] Jellyfin.Api.Middleware.ExceptionMiddleware: Error processing request: The client disconnected. URL \"GET\" \"/Videos/x/stream\".",
  "[2026-12-20 08:54:00.000 +01:00] [ERR] [44] Microsoft.EntityFrameworkCore.Database.Command: Failed executing DbCommand (5ms)",
  "Microsoft.Data.Sqlite.SqliteException (0x80004005): SQLite Error 5: 'database is locked'.",
  "[2026-12-20 08:55:00.000 +01:00] [WRN] [44] Jellyfin.Database.Implementations.Locking.OptimisticLockBehavior: Operation failed retry 1",
  "[2026-12-20 09:00:00.000 +01:00] [INF] [45] MediaBrowser.MediaEncoding.Transcoding.TranscodeManager: FFmpeg exited with code 0",
  "[2026-12-20 09:10:00.000 +01:00] [INF] [45] MediaBrowser.MediaEncoding.Transcoding.TranscodingJob: Killing FFmpeg process for \"/cache/x.m3u8\"",
  "[2026-12-20 09:10:01.000 +01:00] [ERR] [45] MediaBrowser.MediaEncoding.Transcoding.TranscodeManager: FFmpeg exited with code 137",
  "[2026-12-20 09:20:00.000 +01:00] [ERR] [45] MediaBrowser.MediaEncoding.Transcoding.TranscodeManager: FFmpeg exited with code 139",
  "[2026-12-20 09:21:00.000 +01:00] [ERR] [45] MediaBrowser.MediaEncoding.Transcoding.TranscodeManager: FFmpeg exited with code 1"].join("\n");
const lines = L.entries(server);
assert.equal(lines.length, 10);
assert.equal(lines[0].stamp, Date.parse("2026-12-20T07:51:00.123Z"));
assert.deepEqual(plain(L.httpErrors(lines).map(e => [e.method, e.path, e.reason])), [
  ["POST", "/Items/…/PlaybackInfo", "System.ArgumentNullException: Value cannot be null. (Parameter 'source')"],
  ["GET", "/Users/…/Views", ""]], "dropped connections are not the server's fault");
assert.equal(L.httpErrors(L.entries('[2026-12-21 11:24:21.819 +01:00] [ERR] Error processing request. URL "GET" "/Users/0123456789abcdef0123456789abcdef/Items".'))[0].user,
  "0123456789abcdef0123456789abcdef", "the address says who");
assert.equal(L.httpErrors(lines)[0].user, "");
// Refused sign-ins, in the forms Jellyfin writes, with or without quotes.
const refusals = ['Authentication request for "demo" has been denied (IP: "198.51.100.23").', 'Authentication request for al ice has been denied (IP: 2001:db8::1).',
  'Authentication request for "carol" has been denied because this account is currently disabled (IP: "203.0.113.7").',
  'Authentication request without username has been denied (IP: "203.0.113.7").',
  'Authentication request for "x has been denied (IP: "1.1.1.1")." has been denied (IP: "203.0.113.9").',
  'Authentication request for "bob" has succeeded.', 'Invalid user'].map(message => `[2026-12-22 14:09:36.031 +01:00] [INF] ${message}`).join("\n");
assert.deepEqual(plain(L.server(refusals).denied).map(d => [d.name, d.address]), [["demo", "198.51.100.23"], ["al ice", "2001:db8::1"], ["carol", "203.0.113.7"],
  ["", "203.0.113.7"], ['x has been denied (IP: "1.1.1.1").', "203.0.113.9"]], "a made-up name cannot blame another address");
assert.equal(L.server(refusals).denied[0].stamp, Date.parse("2026-12-22T13:09:36.031Z"));
assert.equal(L.server(refusals).http.length, 0);
// A typed name can hold line breaks and imitate other entries. Jellyfin's default format quotes it, and escapes its quotes.
const at = (time, message, level = "INF") => `[2026-12-22 ${time}.000 +01:00] [${level}] [7] Jellyfin.Server.Users.UserManager: ${message}`;
const quoted = (time, name, ip) => at(time, `Authentication request for "${name.replaceAll('"', '\\"')}" has been denied (IP: "${ip}").`);
const literal = (time, name, ip) => at(time, `Authentication request for ${name} has been denied (IP: ${ip}).`);
const read = (...entries) => { const {denied, http, database} = L.server(entries.join("\n")); return plain([denied.map(d => d.address), http.length, database.length]); };
const forged = ["x", literal("10:00:00", "Alice", "192.0.2.77"), quoted("10:00:00", "Alice", "192.0.2.77"), at("10:00:00", "database is locked", "ERR"),
  at("10:00:00", 'Error processing request. URL "GET" "/x".', "ERR"), at("10:00:00", 'Authentication request for "bob" has succeeded.'), at("10:00:00", "end")];
const genuine = [quoted("11:00:00", "demo", "203.0.113.1"), at("11:00:01", "database is locked", "ERR")];
for (const eol of ["\n", "\r\n"])
  assert.deepEqual(read(genuine[0], quoted("11:00:00", forged.join(eol), "203.0.113.9"), genuine[1]), [["203.0.113.1", "203.0.113.9"], 0, 1], "only what Jellyfin wrote");
assert.match(L.server(quoted("11:00:00", "x\ny", "203.0.113.9")).denied[0].name, /^x y$/);
for (const name of ["x\\", "x\\\ny\\", 'bob" has succeeded.\ny', "x\ry", "x\u2028y", "Authentication request for \"\nx"])
  assert.deepEqual(read(quoted("11:00:00", name, "203.0.113.9"), ...genuine), [["203.0.113.9", "203.0.113.1"], 0, 1], `${JSON.stringify(name)} hides nothing`);
assert.deepEqual(read(at("11:00:00", 'Authentication request for "bob" has succeeded.'), ...genuine), [["203.0.113.1"], 0, 1]);
assert.deepEqual(read(at("11:00:00", 'Authentication request for "bob" forbidden: remote access disabled and user not in local network (IP: "203.0.113.9").'), ...genuine), [["203.0.113.1"], 0, 1]);
// Without quotes typed text cannot be told apart, but imitating the quoted format must not hide the entries in between.
assert.deepEqual(read(literal("11:00:00", '"x\ny', "203.0.113.9"), literal("11:00:01", "demo", "203.0.113.1"), genuine[1],
  literal("11:00:02", 'z" has been denied (IP: "192.0.2.1").\n', "203.0.113.9")).slice(1), [0, 1]);
assert.ok(read(literal("11:00:00", '"x\ny', "203.0.113.9"), literal("11:00:01", "demo", "203.0.113.1"),
  literal("11:00:02", `z" has been denied (IP: "192.0.2.1").\n${at("11:00:02", 'Authentication request for "q')}`, "203.0.113.9"))[0].includes("203.0.113.1"));
assert.deepEqual(plain(L.databaseErrors(lines).map(e => e.reason)),
  ["Failed executing DbCommand (5ms) Microsoft.Data.Sqlite.SqliteException (0x80004005): SQLite Error 5: 'database is locked'."]);
const crashes = L.crashes(lines);
assert.deepEqual(plain(crashes.map(c => c.code)), [139], "Jellyfin's own kill, and ordinary errors, are no crash");

// The same log without threads and sources, as some logging settings write it.
const bare = L.server(server.replace(/^(\[[^\]]*\] \[[A-Z]{3}\]) \[\d+\] [\w.]+: /gm, "$1 "));
assert.match(server.replace(/^(\[[^\]]*\] \[[A-Z]{3}\]) \[\d+\] [\w.]+: /gm, "$1 "), /^\[2026-12-20 08:51:00\.123 \+01:00\] \[ERR\] Error processing/);
assert.deepEqual(plain(bare), plain(L.server(server)));
assert.equal(bare.understood, true);
assert.equal(L.server("[2026-12-22 14:09:36.031 +01:00] [INF] Watching directory \"/media\"").understood, true);
assert.deepEqual(["08:51:00 ERROR something else", "", "\n \n"].map(log => [L.server(log).understood, L.server(log).empty]), [[false, false], [false, true], [false, true]]);

// A crash belongs to the one job whose log ended then.
const done = {failed: false, cause: null, line: "", hw: null, source: null};
const jobs = [{created: 0, modified: crashes[0].stamp - 2000, result: done}, {created: 0, modified: crashes[0].stamp - 600000, result: done}];
L.attachCrashes(jobs, crashes);
assert.equal(jobs[0].result.cause.title, "FFmpeg stopped unexpectedly");
assert.equal(jobs[0].result.cause.detail, "Exit code 139: it crashed.");
assert.equal(jobs[1].result.failed, false);
const twins = [0, 1].map(() => ({created: 0, modified: crashes[0].stamp, result: done}));
assert.ok(L.attachCrashes(twins, crashes).every(j => !j.result.failed), "two candidates: no guess");

// The card: grouped by cause, three times turns red, warnings apart.
const now = Date.parse("2026-12-20T20:00:00Z"), hours = n => now - n * 3600000;
const hw = job(["Device creation failed: -22.", "Error parsing global options: Invalid argument"]);
const unknown = n => L.ffmpeg(`[aac @ 0x${n}] Error submitting audio frame to the encoder\nConversion failed!`);
const fonts = L.ffmpeg("[libass] Glyph 0x4E00 not found, selecting one more font\n[q] command received. Exiting.");
const all = [[hw, 1], [hw, 5], [hw, 20], [unknown("aa"), 2], [unknown("bb"), 30], [fonts, 3], [done, 4], [hw, 60]]
  .map(([result, h], i) => ({name: String(i), created: hours(h), result}));
let report = L.report(all, now - L.DAY);
assert.equal(report.checked, 6);
assert.equal(report.failed, 4);
assert.equal(report.warnings, 1);
assert.deepEqual(plain(report.groups.map(g => [g.level, g.title, g.items.length])), [
  ["bad", "The graphics card could not be used", 3], ["warn", "Unrecognised error", 1],
  ["warn", "Some subtitle characters may not show", 1]]);
assert.match(report.groups[0].advice, /\/dev\/dri/, "advice for the acceleration in use");
assert.deepEqual(plain(report.groups[0].items.map(j => j.name)), ["0", "1", "2"], "newest first");
assert.equal(report.groups[1].line, "[aac @ 0xaa] Error submitting audio frame to the encoder");
report = L.report(all, now - 3 * L.DAY);
assert.equal(report.groups.find(g => g.title === "Unrecognised error").items.length, 2, "the same message, addresses aside");
assert.equal(report.groups[0].items.length, 4);
assert.deepEqual(plain(L.report([], 0)), {checked: 0, failed: 0, slow: 0, warnings: 0, groups: []});

// Who watched: only when it can only be one person.
const start = (UserId, ItemId, h) => ({Type: "VideoPlayback", UserId, ItemId, Date: new Date(hours(h)).toISOString()});
const watched = {itemId: "abc", created: hours(1)};
assert.equal(L.viewer(watched, [start("alice", "ABC", 1.5), start("alice", "abc", 1)]), "alice", "a seek starts a new job later");
assert.equal(L.viewer(watched, [start("alice", "abc", 1.5), start("bob", "abc", 2)]), null);
assert.equal(L.viewer(watched, [start("alice", "abc", 9), start("bob", "other", 1)]), null);
assert.equal(L.viewer({itemId: "", created: 0}, []), null);
console.log("Log tests passed: files, FFmpeg failures, server errors and the report.");
