"use strict";
// Exercise the actual Jellyfin UI script with a minimal DOM and mocked API.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const elements = new Map();
function element(tag = "div") {
  const handlers = new Map();
  const attributes = new Map();
  return {
    tagName: tag, children: [], textContent: "", hidden: false, disabled: false,
    className: "", style: {}, dataset: {}, classList: {contains: () => false},
    append(...nodes) { this.children.push(...nodes); },
    // As in a browser: an element that is removed loses the focus, and a disabled one cannot get it.
    replaceChildren(...nodes) { if (this.contains(document.activeElement)) document.activeElement = null; this.children = nodes; },
    contains(other) { return find(this, item => item === other).length > 0; },
    querySelectorAll(name) { return find(this, item => item.tagName === name); },
    focus() { if (!this.disabled) document.activeElement = this; },
    setAttribute(name, value) { attributes.set(name, String(value)); },
    getAttribute(name) { return attributes.get(name); },
    addEventListener(name, handler) { handlers.set(name, handler); },
    click() { return handlers.get("click")?.(); },
    change() { return handlers.get("change")?.(); }
  };
}
const document = {
  // The browser's tab: leaving the page for another of Cockpit's changes only cockpit.hidden.
  hidden: false,
  createElement: tag => element(tag),
  getElementById(id) {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  },
  activeElement: null,
  addEventListener() {}
};
const returning = [], permissions = [], keys = [];
const $ = id => document.getElementById(id);
const text = item => typeof item === "string" ? item : item.textContent + (item.children || []).map(text).join("|");
const find = (item, match) => [item, ...(item.children || []).flatMap(child => find(child, match))].filter(match);
const buttons = (id, label) => find($(id), item => item.tagName === "button" && text(item).includes(label));

const ago = minutes => new Date(Date.now() - minutes * 60000).toISOString();
let users = [
  {Id: "alice", Name: "Alice", Policy: {IsAdministrator: true}, LastActivityDate: ago(0)},
  {Id: "bob", Name: "Bob", LastActivityDate: ago(300), Policy: {InvalidLoginAttemptCount: 6}},
  {Id: "carol", Name: "carol", LastActivityDate: ago(9000), Policy: {IsDisabled: true}},
  {Id: "dan", Name: "Dan"}
];
const played = {
  alice: {"Movie,Episode": [{Id: "a", Name: "Sintel", Type: "Movie", UserData: {LastPlayedDate: ago(60)}}],
    Audio: [1, 2].map(n => ({Id: `s${n}`, Type: "Audio", Name: `Song ${n}`, Album: "Night Ferry", AlbumId: "n",
      AlbumArtist: "Various Artists", UserData: {LastPlayedDate: ago(n)}}))},
  bob: {"Movie,Episode": [{Id: "b", Name: "Nosferatu", Type: "Movie", UserData: {LastPlayedDate: ago(30)}}]}
};
const added = {Movie: Array.from({length: 7}, (_, i) => ({Type: "Movie", Name: `Film ${i}`, DateCreated: ago(100 + i)})),
  MusicAlbum: [{Type: "MusicAlbum", Name: "New album", AlbumArtist: "Quartet", ChildCount: 9, DateCreated: ago(5)}]};
let sessions = [
  {UserId: "alice", Id: "1", DeviceId: "tv", DeviceName: "TV", RemoteEndPoint: "100.64.0.9", IsActive: true,
    LastActivityDate: ago(0), NowPlayingItem: {Name: "Film"}},
  {UserId: "alice", Id: "2", DeviceId: "web", DeviceName: "Web", RemoteEndPoint: "8.8.4.4", IsActive: true, LastActivityDate: ago(1)}];
let info = {ServerName: "Test", Version: "1", HasPendingRestart: false}, plugins = [{Name: "One", Status: "Active"}];
let serviceState = "loaded", down = false, refused = 0, mode = "0:0 600\n", configText = "mock config";
const jumps = [];
let jail, jailBans = "", otherBans = "[]", asked = [], activityDown = false;
let failures = [], infoFailures = 0, geoip = true, restartError = null;
const requests = [], writes = [], spawned = [];
// Libraries, the last scan of them, and how much each lists; and who signed in.
let libraries = [], held = 0, successes = [], startedLog = [{Type: "SessionStarted", UserId: "bob", ShortOverview: "IP address: 8.8.8.8", Date: ago(300)}];
const scanTask = (minutes, Status = "Completed") => [{Name: "Scan", Key: "RefreshLibrary", LastExecutionResult: {Status, StartTimeUtc: ago(minutes), EndTimeUtc: ago(minutes - 1)}}];
let tasks = scanTask(180);
// What the page tells Cockpit's menu and Overview; what it asks without the key, and the lines of the settings it gets then.
const notices = [], keyless = [], handed = [];
// Answers held back until a test lets them go: "bans", "started" and so on.
const gates = new Map(), hold = name => { let release; gates.set(name, new Promise(resolve => { release = () => { gates.delete(name); resolve(); }; })); return release; };
let outside = async () => "Healthy", hiddenAtLogin = false, filesRead = 0;
// Jellyfin's logs, as its API lists and serves them.
const quiet = {Name: "log_quiet.log", Size: 50, DateCreated: ago(600), DateModified: ago(1)};
let logFiles = [quiet], healthAnswer = "Healthy";
const logTexts = {"log_quiet.log": "[2026-12-22 14:09:36.031 +01:00] [INF] Watching directory \"/media\""};
const playback = [{Type: "VideoPlayback", UserId: "alice", ItemId: "aaaa1111", Date: ago(62)},
  {Type: "SessionStarted", UserId: "bob", ItemId: "aaaa1111", Date: ago(61)}];
// The configured address has a base URL: a request without it is an error.
const local = route => { assert.ok(route.startsWith("/media/"), route); return route.slice("/media".length); };
const api = {
  get: async (requested, params = {}) => {
    const route = local(requested);
    requests.push({route, params});
    if (down) throw Error("connection refused");
    if (refused) throw Object.assign(Error("refused"), {status: refused});
    switch (route) {
      case "/Users": return JSON.stringify(users);
      case "/Sessions": return JSON.stringify(sessions);
      case "/health": return healthAnswer;
      case "/System/Logs": return JSON.stringify(logFiles);
      case "/System/Logs/Log": if (!(params.name in logTexts)) throw Error("unreadable"); return logTexts[params.name];
      case "/Items":
        if (params.ids) return JSON.stringify({Items: params.ids.split(",").filter(id => id === "aaaa1111")
          .map(Id => ({Id, Type: "Episode", Name: "Fog Signal", SeriesName: "Harbour Lights", ParentIndexNumber: 2, IndexNumber: 4}))});
        if (params.parentId) { if (held === null) throw Error("down"); return JSON.stringify({Items: [], TotalRecordCount: held}); }
        return JSON.stringify({Items: params.isPlayed ? played[params.userId]?.[params.includeItemTypes] || []
        : added[params.includeItemTypes] || []});
      case "/System/Info":
        if (infoFailures > 0) { infoFailures -= 1; throw Error("down"); }
        return JSON.stringify(info);
      case "/ScheduledTasks": return JSON.stringify(tasks);
      case "/Library/VirtualFolders": if (!libraries) throw Error("down"); return JSON.stringify(libraries);
      case "/Plugins": if (!plugins) throw Error("down"); return JSON.stringify(plugins);
      case "/System/ActivityLog/Entries": if (params.hasUserId) return JSON.stringify({Items: playback});
        if (activityDown && params.limit === 1000) throw Error("down");
        if (params.type === "SessionStarted") await gates.get("started");
        return JSON.stringify({Items: {SessionStarted: startedLog, AuthenticationSucceeded: successes}[params.type] || failures});
      case "/Items/Counts": return JSON.stringify({MovieCount: 2, SeriesCount: 0, EpisodeCount: 0, AlbumCount: 0, SongCount: 0});
      default: throw Error(`Unexpected API call: ${route}`);
    }
  },
  request: async requested => {
    const options = {...requested, path: local(requested.path)};
    writes.push(`${options.method} ${options.path}`);
    if (options.path === "/System/Restart") {
      if (restartError) throw restartError;
      info = {...info, HasPendingRestart: false};
    }
    return "";
  }
};
const cockpit = {
  hidden: false,
  addEventListener(name, handler) { assert.equal(name, "visibilitychange"); returning.push(handler); },
  removeEventListener(name, handler) { assert.ok(returning.includes(handler)); returning.splice(returning.indexOf(handler), 1); },
  // As in Cockpit: a page learns that it is hidden just before its first answer.
  user: async () => { if (hiddenAtLogin) cockpit.hidden = true; return {}; },
  permission: options => { permissions.push(options.admin); return {}; },
  spawn: async (command, options = {}) => {
    if (command[0] === "/usr/bin/stat") { if (typeof mode !== "string") throw mode; return mode; }
    if (command[0] === "/usr/bin/grep") {
      if (typeof mode !== "string") throw mode;
      const [, option, pattern, file] = command, wanted = new RegExp(pattern.replaceAll("[[:space:]]", "\\s"));
      assert.deepEqual([option, file, options.superuser], ["-oE", "/etc/cockpit/cockpit-jellyfin.toml", "require"]);
      const lines = configText.split("\n").flatMap(line => wanted.exec(line)?.[0] ?? []);
      if (!lines.length) throw Object.assign(Error("grep"), {problem: null, exit_status: 1});
      handed.push(...lines);
      return lines.join("\n");
    }
    if (command[0] === "/usr/bin/systemctl") return `${serviceState}\n`;
    if (command[0] === "/usr/bin/date") return "+0000\n";
    if (command[0] === "/usr/bin/fail2ban-client") {
      asked.push([command.slice(1).join(" "), options.superuser]);
      await gates.get("bans");
      const answer = command[1] === "banned" ? otherBans : jailBans;
      if (answer === null) throw Error("not running");
      return answer;
    }
    spawned.push(command);
    // Slower than the API, so that requests for other addresses arrive meanwhile.
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
    if (!geoip) throw Object.assign(Error("not found"), {problem: "not-found"});
    return "GeoIP Country Edition: US, United States";
  },
  file: () => ({read: async () => { filesRead += 1; return configText; }, close() {}}),
  // Like Cockpit's own requests: they end when closed, and nothing else ends one that is never answered.
  http: ({headers, ...options}) => {
    // Without the key, only this may be asked.
    if (!headers) return {get: (...query) => {
      assert.deepEqual([query, options], [["/media/health"], {address: "127.0.0.1", port: 8096}]);
      keyless.push(query[0]);
      let close;
      const answer = new Promise((resolve, reject) => { close = problem => reject(Object.assign(Error(problem), {problem})); outside().then(resolve, reject); });
      return Object.assign(answer, {close});
    }};
    keys.push(/Token="(\w+)"/.exec(headers.Authorization)[1]);
    return {request: options => api.request(options), get: (...query) => {
      if (!hanging) return api.get(...query);
      let close;
      asks.push(local(query[0]));
      return Object.assign(new Promise((_, reject) => { close = problem => reject(Object.assign(Error(problem), {problem})); }), {close});
    }};
  },
  transport: {host: "nas", control: (command, message) => { assert.equal(command, "notify"); notices.push(JSON.parse(JSON.stringify(message))); }},
  jump: (...target) => jumps.push(target)
};
const window = {
  cockpit, addEventListener() {},
  JellyfinConfig: {
    parseToml: () => ({}),
    settings: () => ({settings: {
      url: "http://127.0.0.1:8096/media", api_key: "ABCDEFGHIJKLMNOPQRSTUVWX", jail
    }, warnings: []})
  }
};
// Short pauses end at once; the limits of requests wait until a test lets them run out.
let hanging = false, clockAhead = 0;
const asks = [], timers = new Map(), limits = new Set();
const runOut = async () => { for (const limit of [...limits]) { limits.delete(limit); limit.action(); } await settle(); };
class Clock extends Date {
  constructor(...value) { if (value.length) super(...value); else super(Clock.now()); }
  static now() { return Date.now() + clockAhead; }
}
const sandbox = {document, window, cockpit, setInterval: (action, delay) => { timers.set(delay / 1000, action); return action; },
  clearInterval: action => { for (const [delay, known] of timers) if (known === action) timers.delete(delay); },
  setTimeout: (action, delay) => { if (delay < 30000) return setImmediate(action); const limit = {action}; limits.add(limit); return limit; },
  clearTimeout: limit => limits.delete(limit), Date: Clock, URL, console};
const assets = path.join(__dirname, "../cockpit");
for (const filename of ["table-sort.js", "jellyfin-model.js", "jellyfin-health.js", "jellyfin-logs.js", "jellyfin-bans.js", "jellyfin.js"])
  vm.runInNewContext(fs.readFileSync(path.join(assets, filename), "utf8"), sandbox,
    {filename});

const settle = async () => { for (let i = 0; i < 60; i++) await new Promise(resolve => setImmediate(resolve)); };
const refresh = async () => { await $("refresh").click(); await settle(); };
const titles = id => $(id).children.map(row => row.children[1]?.children[0].textContent);
const order = () => $("users").children.map(row => row.children[0].children[0].textContent).join(" ");
const cell = (row, column) => text($("users").children[row].children[column]);
// What the menu says now, checked against what the Overview says; how often it was said is up to the caller.
const menu = () => {
  const {page_status: status} = notices.findLast(message => "page_status" in message), {board, notifications} = notices.findLast(message => "board" in message);
  assert.equal(board, "overview:health");
  const title = status ? status.title : "";
  assert.deepEqual([status, notifications], title ? [{type: "error", title}, [{type: "error", title: title.startsWith("Jellyfin") ? title : `Jellyfin: ${title}`, link: "jellyfin"}]] : [null, []]);
  return title;
};
const sortBy = key => { $(`users-sort-${key}`).click(); return order(); };

// A test left waiting for something that never comes ends without an error: it fails unless it reaches its end.
process.exitCode = 1;
(async () => {
  await settle();
  assert.equal($("source").textContent, "Jellyfin API at http://127.0.0.1:8096/media");
  assert.deepEqual([menu(), notices.length, keyless.length], ["", 2, 0], "a page that is opened at once reads all there is, and has nothing to warn about");
  // Library: two separate lists, songs grouped by album, and a choice of user that survives a refresh.
  assert.deepEqual(titles("played"), ["Night Ferry", "Nosferatu", "Sintel"]);
  assert.match(text($("played")), /Various Artists · 2 tracks · Alice/);
  assert.deepEqual(titles("added"), ["New album", "Film 0", "Film 1", "Film 2", "Film 3"]);
  assert.deepEqual($("played-by").children.map(option => option.textContent), ["Everyone", "Alice", "Bob", "carol", "Dan"]);
  $("played-by").value = "bob";
  $("played-by").change();
  assert.deepEqual(titles("played"), ["Nosferatu"]);
  await refresh();
  assert.deepEqual(titles("played"), ["Nosferatu"]);
  assert.equal($("played-by").value, "bob");
  users = users.filter(user => user.Id !== "bob");
  await refresh();
  assert.equal($("played-by").value, "", "a removed user falls back to everyone");
  users.push({Id: "bob", Name: "Bob", LastActivityDate: ago(300), Policy: {InvalidLoginAttemptCount: 6}});
  await refresh();

  // Users: playing first, then the last seen; one line per device, and the last known address.
  assert.equal(order(), "Alice Bob carol Dan");
  assert.equal($("users-sort-activity").getAttribute("aria-sort"), "ascending");
  assert.equal(cell(0, 1), "Playing");
  assert.match(cell(0, 2), /TV.*Web/);
  assert.match(cell(0, 3), /VPN\|100\.64\.0\.9.*US\|8\.8\.4\.4/);
  assert.match(cell(0, 0), /Admin/);
  assert.equal(cell(1, 1), "5h ago");
  assert.match(cell(1, 3), /US\|8\.8\.8\.8/);
  assert.equal(find($("users").children[1].children[3], item => /past/.test(item.className)).length, 1);
  assert.match(cell(1, 0), /6 failed sign-ins/);
  assert.match(cell(2, 0), /Disabled/);
  assert.equal(cell(3, 1), "Never");
  assert.match(cell(3, 3), /—/);
  assert.equal(sortBy("activity"), "carol Bob Alice Dan", "never seen stays last");
  assert.equal(sortBy("name"), "Alice Bob carol Dan");
  assert.equal(sortBy("name"), "Dan carol Bob Alice");
  assert.ok(spawned.every(command => command[0] === "/usr/bin/geoiplookup" && /^8\.8\./.test(command.at(-1))));
  assert.equal(spawned.length, 2, "each public address is looked up once, others never");
  assert.equal($("geoip-note").hidden, true);
  // The page is redrawn all the time: the keyboard stays on its button, wherever it moves.
  const focused = () => document.activeElement?.getAttribute("aria-label");
  buttons("users", "Disconnect")[1].focus();
  const chosen = focused(), before15 = document.activeElement;
  assert.match(chosen, /^Disconnect .* \((TV|Web)\)$/);
  sortBy("name");
  await refresh();
  assert.equal(focused(), chosen);
  assert.notEqual(document.activeElement, before15, "drawn again");
  assert.ok($("users").contains(document.activeElement));
  sortBy("name");
  document.activeElement = null;
  await refresh();
  assert.equal(document.activeElement, null, "and is never taken from elsewhere");
  buttons("users", "Disconnect")[0].click();
  await settle();
  assert.deepEqual(writes.splice(0), ["DELETE /Devices"]);

  // Someone who browses keeps their device, address and button, whenever they last played something.
  const watching = sessions;
  sessions = ["0001-01-01T00:00:00.0000000Z", ago(60)].map((LastPlaybackCheckIn, i) => ({...sessions[1], UserId: ["alice", "dan"][i], Id: String(i), LastPlaybackCheckIn}));
  await refresh();
  for (const name of ["Alice", "Dan"]) { const row = order().split(" ").indexOf(name); assert.deepEqual([2, 3, 4].map(column => cell(row, column)), ["Web", "US|8.8.4.4", "Disconnect"], name); }
  // FFmpeg says how fast it converts, which is not the video's frame rate.
  sessions = [{...watching[0], TranscodingInfo: {VideoCodec: "h264", Framerate: 181.96}}];
  await refresh();
  assert.match(text($("playing")), /Conversion speed 182 fps/);
  assert.doesNotMatch(text($("playing")), /frame rate/i);
  sessions = watching;
  await refresh();
  assert.doesNotMatch(text($("playing")), /Conversion speed/, "nothing is converted");
  assert.equal(keys.length, 1, "while Jellyfin answers, Refresh doesn't read the settings again");

  // Playback errors: nothing converted yet, then failures read from Jellyfin's logs.
  assert.equal(text($("errors")), "Nothing was converted or repackaged in the past day.");
  assert.equal($("errors-summary").textContent, "0 checked");
  assert.match(text($("health-checks")), /Database\|.*Responding.*HTTP errors\|.*None/);
  const stamp = minutes => { const d = new Date(Date.now() - minutes * 60000), two = n => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}_${two(d.getHours())}-${two(d.getMinutes())}-${two(d.getSeconds())}`; };
  const failedJob = (minutes, id) => ({Name: `FFmpeg.Transcode-${stamp(minutes)}_${id}_${String(minutes).padStart(8, "0")}.log`,
    Size: 900 + minutes, DateCreated: ago(minutes), DateModified: ago(minutes - 1)});
  const jobs = [failedJob(60, "aaaa1111"), failedJob(120, "aaaa1111"), failedJob(1500, "bbbb2222"), failedJob(9000, "cccc3333")];
  logFiles = [...jobs, {Name: "FFmpeg.Remux-2026-01-01_00-00-00_dddd_12345678.log", Size: 10, DateCreated: ago(30), DateModified: ago(28)},
    {Name: "jellyfin.log", Size: 300, DateCreated: ago(600), DateModified: ago(1)}];
  const vaapi = "ffmpeg -init_hw_device vaapi=va:/dev/dri/renderD128 -i file:\"/media/x.mkv\" out\nDevice creation failed: -22.\nError parsing global options: Invalid argument";
  for (const file of jobs) logTexts[file.Name] = vaapi;
  logTexts[logFiles[4].Name] = "ffmpeg -i x -c copy out\n[q] command received. Exiting.";
  const line = (minutes, message) => { const d = new Date(Date.now() - minutes * 60000), two = n => String(n).padStart(2, "0");
    return `[${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}.000] [ERR] [9] Jellyfin.Api.Middleware.ExceptionMiddleware: ${message}`; };
  logTexts["jellyfin.log"] = [5, 4, 3].map(m => line(m, "Error processing request. URL \"GET\" \"/Users/12/Views\".")).join("\n");
  await refresh();
  assert.equal($("errors-summary").textContent, "2 failed of 3", "the repackaging that worked counts as checked");
  assert.match(text($("errors")), /The graphics card could not be used2 times/);
  assert.match(text($("errors")), /Harbour Lights · S02E04 · Fog Signal\|Episode · Conversion · Alice/, "named, with its only viewer");
  assert.ok($("errors").children.every(row => /level-warn/.test(row.className)), "fewer than three: amber");
  assert.match(text($("health-checks")), /HTTP errors\|.*3/);
  assert.match(text($("health-issues")), /All 3 errors were GET \/Users\/…\/Views/);
  // The address holds a user's ID: the issue names that user.
  const dana = "0123456789abcdef0123456789abcdef", everyone = users;
  users = [...users, {Id: dana, Name: "Dana"}];
  logTexts["jellyfin.log"] = [5, 4, 3].map(m => line(m, `Error processing request. URL "GET" "/Users/${dana}/Items".`)).join("\n");
  logFiles[5] = {...logFiles[5], Size: 301};
  await refresh();
  assert.match(text($("health-issues")), /All 3 errors were GET \/Users\/…\/Items \(for Dana\)/);
  users = everyone;
  $("errors-range").value = "3";
  $("errors-range").change();
  assert.equal($("errors-summary").textContent, "3 failed of 4");
  assert.match(text($("errors")), /Unknown media\|Media · Conversion/, "not in the library, nor named in the log");
  $("errors-range").value = "2";
  $("errors-range").change();
  assert.match(text($("errors")), /3 times/);
  assert.ok($("errors").children[0].className.includes("level-bad"), "three times: red");
  assert.equal(menu(), "", "but not three times in the past day");
  const reads = () => requests.filter(r => r.route === "/System/Logs/Log").length;
  const before = reads();
  await refresh();
  assert.equal(reads(), before, "unchanged logs are not read again");
  logFiles[5] = {...logFiles[5], Size: 400};
  await refresh();
  assert.equal(reads(), before + 1, "only the log that grew");
  healthAnswer = "Unhealthy";
  await refresh();
  assert.match(text($("health-checks")), /Database\|.*Not responding/);
  healthAnswer = "Healthy";
  // A log that was not really read is never reported as free of errors.
  const http = () => text($("health-checks")).match(/HTTP errors\|(.*?)Scheduled/)[1];
  for (const [why, file, content] of [["unknown format", {}, "08:51 something else"], ["too large", {Size: 21 * 1024 * 1024}, ""], ["unreadable", {}, null]]) {
    const name = `log_${why}.log`;
    if (content !== null) logTexts[name] = content;
    logFiles = [{...quiet, Name: name, ...file}];
    await refresh();
    assert.match(http(), /Could not check/, why);
    assert.match(text($("health-checks")), /Log not checked/, why);
  }
  // Yesterday's log says nothing about today's, when only that one can be understood.
  logTexts["log_new.log"] = "08:51 something else";
  const older = {...quiet, DateModified: ago(2000)}, newer = {...quiet, Name: "log_new.log"};
  logFiles = [older, newer];
  await refresh();
  assert.match(http(), /Could not check/);
  assert.match(text($("health-checks")), /Database\|.*Log not checked.*Sign-ins\|.*Log not checked/);
  // An empty log has nothing to say, and an app's own log is not the server's.
  logTexts["log_empty.log"] = "";
  logFiles = [older, {...newer, Name: "log_empty.log"}, {...newer, Name: "upload_App_1_20261222_0.log"}];
  await refresh();
  assert.match(http(), /None/);
  logFiles = [quiet, {...jobs[0], Name: jobs[0].Name.replace("aaaa1111", "eeee5555")}];
  await refresh();
  assert.match(http(), /None/);
  $("errors-range").value = "1";
  $("errors-range").change();
  assert.equal($("errors-summary").textContent, "0 checked · 1 not read");
  assert.equal(text($("errors")), "The logs of the past day could not be read.");
  logFiles = [quiet];
  $("errors-range").value = "1";
  await refresh();

  // Conversions that could not keep up, with how far each fell behind.
  const slowJobs = [30, 60, 90].map(minutes => failedJob(minutes, "aaaa1111"));
  for (const [i, file] of slowJobs.entries()) logTexts[file.Name] = ["ffmpeg -i file:\"/media/x.mkv\" -codec:v:0 libx264 out", "frame= 10 fps=1 q=-0.0 size=N/A time=00:00:30.00 bitrate=N/A speed=0.75x elapsed=0:00:40.00",
    `frame= 99 fps=1 q=-0.0 size=N/A time=${["00:01:12.00 bitrate=N/A speed=0.6x elapsed=0:02:00.00", "01:00:00.00 bitrate=N/A speed=0.97x elapsed=1:01:50.00", "00:00:01.00 bitrate=N/A speed=0.02x elapsed=0:00:50.00"][i]}`,
    "[q] command received. Exiting."].join("\n");
  logFiles = [quiet, ...slowJobs.slice(1)];
  await refresh();
  assert.equal($("errors-summary").textContent, "2 checked · 2 too slow");
  assert.equal(menu(), "");
  logFiles = [quiet, ...slowJobs];
  await refresh();
  assert.match(text($("errors")), /Too slow to play smoothly3 times\|.*→ Turn on hardware acceleration/);
  for (const each of ["0.6× speed, 48 s behind", "0.97× speed, 2 min behind", "0.02× speed, 49 s behind"]) assert.ok(text($("errors")).includes(`Episode · Conversion · ${each}`) || text($("errors")).includes(`Alice · ${each}`), each);
  assert.equal(menu(), "Too slow to play smoothly");
  logFiles = [quiet];
  await refresh();
  assert.equal(menu(), "", "and no longer");

  // Library folders that the last scan left out, unless their library lists nothing.
  const shelf = () => text($("health-checks")).match(/Libraries\|(.*?)Plugins/)[1].replace(/\|/g, "");
  const scanLog = (minutes, ...paths) => { const name = `log_scan${minutes}_${paths.length}.log`, at = extra => `[${new Date(Date.now() - minutes * 60000 + extra).toISOString().slice(0, 23).replace("T", " ")} +00:00]`;
    logTexts[name] = [`${at(-3600000)} [INF] Something`, ...paths.map(path => `${at(1000)} [WRN] Library folder "${path}" is inaccessible or empty, skipping`)].join("\n");
    return {...quiet, Name: name, DateModified: ago(minutes - 1)}; };
  libraries = [{Name: "Series", Locations: ["/media/series"], CollectionType: "tvshows", ItemId: "lib1"}, {Name: "Mixed", Locations: ["/media/mixed"], ItemId: "lib2"}];
  tasks = scanTask(190);
  await refresh();
  assert.equal(shelf(), "✓All reachable");
  held = 1264; logFiles = [scanLog(190, "/media/series")];
  requests.length = 0;
  await refresh();
  assert.equal(shelf(), "!1 missing");
  assert.match(text($("health-issues")), /Series: a library folder is empty or unreachable\|The last scan, 3h ago, skipped \/media\/series\. Its 1,264 episodes are still listed, but may not play\./);
  assert.equal(menu(), "Series: a library folder is empty or unreachable");
  const counted = () => plainParams(requests.filter(r => r.params.parentId)), plainParams = list => JSON.parse(JSON.stringify(list.map(r => r.params)));
  assert.deepEqual(counted(), [{parentId: "lib1", recursive: true, excludeLocationTypes: "Virtual", limit: 0, includeItemTypes: "Episode"}]);
  await refresh();
  assert.equal(counted().length, 1, "counted once for each scan");
  tasks = scanTask(170); held = null; logFiles = [scanLog(170, "/media/mixed")];
  await refresh();
  assert.match(text($("health-issues")), /What it held is still listed/);
  assert.equal(counted().at(-1).filters, "IsNotFolder");
  held = 0;
  await refresh();
  assert.equal(shelf(), "✓All reachable", "a library that lists nothing has lost nothing");
  assert.equal(menu(), "");
  // "All reachable" needs proof: a scan that ended, and all that the server logged since.
  for (const [why, last, files, expected] of [["no log that old", scanTask(400), [scanLog(180)], "?No recent scan"], ["cancelled", scanTask(180, "Cancelled"), [scanLog(180)], "?Scan unfinished"],
    ["never", [{Name: "Scan", Key: "RefreshLibrary"}], [scanLog(180)], "?No scan yet"], ["a log that was not read", scanTask(180), [scanLog(180), {...quiet, Name: "log_unread.log"}], "?Could not check"]]) {
    tasks = last; logFiles = files;
    await refresh();
    assert.equal(shelf(), expected, why);
  }
  // A scan of a week ago: the logs are read back to it.
  tasks = scanTask(10000); held = 5; logFiles = [quiet, scanLog(10000, "/media/series")];
  await refresh();
  assert.equal(shelf(), "!1 missing");
  libraries = null;
  await refresh();
  assert.equal(shelf(), "?Could not check");
  libraries = []; tasks = scanTask(180); logFiles = [quiet];
  await refresh();

  // Health: nothing wrong, then a source that cannot be read, then real issues.
  assert.equal(buttons("health-checks", "").length, 0, "healthy checks are not buttons");
  assert.match(text($("health-issues")), /Nothing needs your attention/);
  assert.ok(requests.every(r => r.params.type !== "AuthenticationSucceeded"), "who signed in is not looked up without a reason");
  plugins = null;
  await refresh();
  assert.match(text($("health-checks")), /Plugins.*Could not check/);
  assert.equal($("health-summary").textContent, "1 check unavailable");
  assert.doesNotMatch(text($("health-issues")), /Nothing needs your attention/);
  plugins = [{Name: "Broken", Status: "Malfunctioned"}];
  info.HasPendingRestart = true;
  failures = Array.from({length: 5}, () => ({Type: "AuthenticationFailed", Name: "Failed login try from Bob",
    ShortOverview: "IP address: 9.9.9.9", Date: ago(18)}));
  await refresh();
  assert.equal($("health-summary").textContent, "3 issues to look at");
  assert.match(text($("health-issues")), /5 failed sign-ins for Bob\|All from 9\.9\.9\.9 \(United States\), the last one 18m ago/);
  assert.equal(menu(), "3 issues");
  // Did one work in the end? The log of successful sign-ins is read only now, and tells whose address it is.
  assert.equal(requests.find(r => r.params.type === "AuthenticationSucceeded")?.params.limit, 1000);
  const entered = (Type, minutes) => ({Type, UserId: "bob", ShortOverview: "IP address: 9.9.9.9", Date: ago(minutes)}), usualLog = startedLog;
  successes = [entered("AuthenticationSucceeded", 10)];
  await refresh();
  assert.match(text($("health-issues")), /Bob signed in after 5 failed sign-ins\|All from 9\.9\.9\.9 \(United States\), an address Bob had not used before\. Signed in 10m ago\./);
  assert.match($("health-issues").children.find(row => /Bob/.test(text(row))).className, /level-bad/);
  startedLog = [...usualLog, entered("SessionStarted", 9000)];
  await refresh();
  assert.match(text($("health-issues")), /an address Bob has used before/);
  assert.match($("health-issues").children.find(row => /Bob/.test(text(row))).className, /level-warn/);
  activityDown = true;
  await refresh();
  assert.match(text($("health-issues")), /5 failed sign-ins for Bob\|/, "the failures alone, when the rest cannot be read");
  activityDown = false; successes = []; startedLog = usualLog;
  await refresh();
  const highlighted = () => $("health-issues").children.filter(row => /highlighted/.test(row.className)).map(text);
  assert.equal(highlighted().length, 0);
  buttons("health-checks", "Plugins")[0].click();
  assert.match(highlighted()[0], /Broken/);
  buttons("health-checks", "Server")[0].click();
  assert.equal(highlighted().length, 1);
  assert.match(highlighted()[0], /Restart needed/);
  assert.deepEqual(writes, [], "clicking a box only highlights");

  // Restart: asks first, can be cancelled, then waits for the server to come back.
  buttons("health-issues", "Restart Jellyfin")[0].click();
  assert.match(text($("health-issues")), /1 stream will be interrupted/);
  buttons("health-issues", "Cancel")[0].click();
  await settle();
  assert.deepEqual(writes, []);
  restartError = Object.assign(Error("forbidden"), {status: 403});
  buttons("health-issues", "Restart Jellyfin")[0].click();
  buttons("health-issues", "Restart").at(-1).click();
  await settle();
  assert.match($("action-feedback").textContent, /did not restart \(HTTP 403\)/);
  assert.equal(buttons("health-issues", "Restart Jellyfin").length, 1, "it can be tried again");
  restartError = null;
  writes.length = 0;
  infoFailures = 3;
  buttons("health-issues", "Restart Jellyfin")[0].click();
  const confirm = buttons("health-issues", "Restart").at(-1);
  confirm.click();
  confirm.click();
  assert.match(text($("health-issues")), /Restarting…/);
  // Meanwhile Jellyfin is down, as it should be: nothing to warn about.
  const warned = notices.length;
  refused = 503;
  for (const seconds of [60, 15]) { timers.get(seconds)(); await settle(); }
  assert.match(text($("health-issues")), /Restarting…/);
  assert.equal(notices.length, warned);
  refused = 0;
  await settle();
  assert.deepEqual(writes, ["POST /System/Restart"], "sent once");
  assert.equal($("action-feedback").textContent, "Jellyfin restarted.");
  assert.doesNotMatch(text($("health-issues")), /Restart needed/);

  // The service is managed in Cockpit's own page, which matters most when Jellyfin is down.
  assert.equal($("service").hidden, false);
  $("service").click();
  assert.deepEqual(jumps, [["/system/services#/jellyfin.service", "nas"]]);
  down = true;
  await refresh();
  assert.equal($("connection").textContent, "API unavailable");
  assert.equal(menu(), "Jellyfin is not answering");
  assert.match(text($("health-issues")), /No check could be read\. Open Service above/);
  assert.doesNotMatch($("signins-count").textContent, /\b0 in 24 hours/, "not checked is not the same as none");
  down = false;
  await refresh();

  // Why nothing can be read stays visible, whatever is drawn next, and all is read again once it works.
  const tick = async seconds => { timers.get(seconds)(); await settle(); };
  refused = 401;
  await tick(15);
  for (const id of ["users", "playing"]) assert.equal(text($(id)).replace(/\|/g, ""), "Jellyfin rejected the API key (HTTP 401).", id);
  for (const id of ["users-count", "playing-count"]) assert.equal($(id).textContent, "Could not check", id);
  assert.match(text($("health-issues")), /No check could be read/);
  assert.equal(menu(), "Jellyfin rejected the API key (HTTP 401)");
  $("users-sort-name").click();
  assert.match(text($("users")), /rejected the API key/);
  refused = 0;
  await tick(15);
  assert.equal(order().split(" ").length, users.length);
  assert.equal($("users-count").textContent, `${users.length} registered accounts`);
  assert.equal($("playing-count").textContent, "1 active stream");
  assert.match(text($("health-checks")), /Running.*Responding/, "without waiting for its turn");
  const write = api.request;
  api.request = async options => { await write(options); down = true; return ""; };
  buttons("users", "Disconnect")[0].click();
  await settle();
  assert.match(text($("playing")), /API request failed/, "not \"No active playback\"");
  api.request = write; down = false; writes.length = 0;
  await tick(15);

  // Hidden, in another tab or behind another of Cockpit's pages: nothing is asked for a while. Back on it, what
  // missed its turn is read at once, and only that.
  const comeBack = async () => { requests.length = 0; for (const handler of returning) handler(); await settle(); return new Set(requests.map(r => r.route)); };
  cockpit.hidden = true;
  clockAhead = 61000;
  requests.length = 0;
  for (const seconds of [15, 60, 300]) await tick(seconds);
  assert.deepEqual(requests, [], "nothing while hidden");
  assert.equal((await comeBack()).size, 0, "nor when only the tab comes back");
  cockpit.hidden = false;
  let routes = await comeBack();
  assert.ok(routes.has("/Sessions") && routes.has("/System/Info") && routes.has("/System/Logs") && !routes.has("/Items/Counts"));
  assert.deepEqual([...await comeBack()], ["/Sessions"], "the rest was just read");
  clockAhead = 400000;
  routes = await comeBack();
  assert.ok(routes.has("/System/Info") && routes.has("/Items/Counts"));
  // On another of Cockpit's pages, a check now and then keeps its menu right. Behind another tab, nobody sees it.
  const ticks = async () => { requests.length = 0; for (const seconds of [15, 60, 300]) await tick(seconds); return new Set(requests.map(r => r.route)); };
  cockpit.hidden = true;
  clockAhead += 599000;
  assert.equal((await ticks()).size, 0);
  clockAhead += 2000;
  document.hidden = true;
  assert.equal((await ticks()).size, 0);
  document.hidden = false;
  plugins = [{Name: "Broken", Status: "Malfunctioned"}, {Name: "Broken too", Status: "Malfunctioned"}];
  assert.equal(menu(), "2 issues");
  failures = [];
  routes = await ticks();
  assert.ok(routes.has("/Sessions") && routes.has("/System/Info") && routes.has("/System/Logs") && !routes.has("/Items/Counts") && !routes.has("/Items"));
  assert.equal((await ticks()).size, 0, "then not for another ten minutes");
  refused = 502;
  clockAhead += 601000;
  await ticks();
  assert.equal(menu(), "Jellyfin answers with an error (HTTP 502)");
  refused = 0;
  clockAhead += 100000;
  assert.equal((await ticks()).size, 0);
  clockAhead += 21000;
  assert.ok((await ticks()).has("/System/Info"), "two minutes after a failure, to see it end");
  assert.notEqual(menu(), "Jellyfin answers with an error (HTTP 502)");
  cockpit.hidden = false;
  plugins = [{Name: "One", Status: "Active"}];
  await comeBack();
  clockAhead = 0;

  // A server that hangs: said once the limit runs out, asked again only now and then, and noticed when it answers.
  assert.equal(limits.size, 0, "an answered request leaves no limit behind");
  assert.deepEqual([...timers.keys()], [15, 60, 300]);
  hanging = true;
  await tick(15);
  assert.deepEqual(asks.splice(0), ["/Sessions"]);
  assert.equal($("connection").textContent, "Connected", "not late yet");
  await runOut();
  assert.equal($("connection").textContent, "API unavailable");
  assert.match(text($("playing")), /Jellyfin is not answering/);
  assert.match(text($("health-issues")), /No check could be read/, "what was read before is not its current state");
  assert.equal($("errors-summary").textContent, "Could not check");
  assert.match(text($("users")), /Jellyfin is not answering/);
  for (const seconds of [15, 60, 300]) await tick(seconds);
  // Not awaited: it ends with the limit.
  void $("refresh").click();
  await settle();
  assert.deepEqual(asks.splice(0), ["/Sessions"], "only the sessions, when asked by hand");
  assert.equal($("refresh").disabled, true);
  await runOut();
  assert.equal($("refresh").disabled, false);
  clockAhead = 121000;
  await tick(15);
  assert.deepEqual(asks.splice(0), ["/Sessions"], "and after two minutes");
  await runOut();
  hanging = false;
  await tick(15);
  assert.equal($("connection").textContent, "API unavailable");
  clockAhead = 242000;
  await tick(15);
  assert.equal($("connection").textContent, "Connected");
  await tick(60);
  assert.match(text($("health-checks")), /Running.*Responding/);
  assert.equal(limits.size, 0);
  clockAhead = 0;

  // Without GeoIP, public addresses stay visible and a note says what to install.
  geoip = false;
  sessions = [{...sessions[1], RemoteEndPoint: "1.1.1.1"}];
  await refresh();
  assert.match(text($("users")), /WAN\|1\.1\.1\.1/);
  assert.equal($("geoip-note").hidden, false);

  // Failed sign-ins: from both of Jellyfin's logs, without fail2ban when no jail is configured.
  geoip = true;
  assert.deepEqual(asked, []);
  const table = () => $("signins").children.map(row => row.children.map(text));
  const utc = minutes => new Date(Date.now() - minutes * 60000).toISOString().slice(0, 19).replace("T", " ");
  const refuse = (minutes, name, ip) => `[${utc(minutes)}.000 +00:00] [INF] Authentication request for "${name}" has been denied (IP: "${ip}").`;
  const serverLog = (...lines) => { logTexts["log_signins.log"] = lines.join("\n");
    logFiles = [{Name: "log_signins.log", Size: logTexts["log_signins.log"].length, DateCreated: ago(6000), DateModified: ago(0)}]; };
  failures = [{Type: "AuthenticationFailed", Name: "Failed login try from Bob", ShortOverview: "IP address: 9.9.9.9", Date: ago(18)}];
  serverLog(refuse(18, "bob", "9.9.9.9"), refuse(17, "demo", "9.9.9.9"));
  await refresh();
  assert.match(text($("health-checks")), /Sign-ins\|.*2 failed/, "demo does not exist: only the server log has it, and Bob counts once");
  assert.equal($("signins-panel").hidden, false);
  assert.equal($("signins-count").textContent, "2 in 24 hours");
  assert.equal($("signins-ban").hidden, true, "no jail, no Ban column");
  assert.equal(table().length, 1);
  assert.match(table()[0][0], /US\|9\.9\.9\.9/);
  assert.deepEqual(table()[0].slice(1), ["Bob, demo (unknown)", "2", "17m ago"]);
  assert.match($("signins-note").textContent, /^Covers the past 24 hours\.$/);
  // Guessing names that do not exist is an issue too.
  serverLog(...["admin", "root", "test"].map((name, n) => refuse(10 + n, name, "9.9.9.9")));
  failures = [];
  await refresh();
  assert.match(text($("health-issues")), /3 accounts tried from one address/);
  serverLog("[2026-12-22 14:09:36.031 +01:00] [INF] Nothing");
  await refresh();
  assert.equal($("signins-panel").hidden, true, "nobody failed: no card");
  assert.match(text($("health-checks")), /Sign-ins\|.*No failures/);
  logFiles = [{...quiet, Name: "log_gone.log"}];
  await refresh();
  assert.match(text($("health-checks")), /Sign-ins\|.*Log not checked/);
  assert.deepEqual(asked, []);

  // With a jail: its bans, and those of other jails that concern Jellyfin.
  jail = "jellyfin-auth";
  serverLog("[2026-12-22 14:09:36.031 +01:00] [INF] Nothing");
  const load = async () => { vm.runInNewContext(fs.readFileSync(path.join(assets, "jellyfin.js"), "utf8"), sandbox); await settle(); };
  await load();
  assert.deepEqual(asked, [["get jellyfin-auth banip --with-time", "require"], ["banned", "require"]]);
  assert.equal($("signins-panel").hidden, true, "nobody failed or is banned: no card");
  const ban = (ip, minutes, seconds) => `${ip} \t${utc(minutes)} + ${seconds} = ${seconds < 0 ? "9999-12-31 23:59:59" : utc(minutes - seconds / 60)}`;
  jailBans = [ban("9.9.9.9", 17, 172800), ban("1.0.0.1", 40, -1)].join("\n");
  otherBans = "[{'sshd': ['4.4.4.4', '5.5.5.5']}, {'jellyfin-auth': ['9.9.9.9', '1.0.0.1']}]";
  failures = Array.from({length: 5}, () => ({Type: "AuthenticationFailed", Name: "Failed login try from Bob", ShortOverview: "IP address: 9.9.9.9", Date: ago(18)}));
  serverLog(refuse(4000, "guest1", "5.5.5.5"), refuse(3000, "carol", "9.9.9.9"), refuse(60, "alice", "8.8.4.4"));
  await refresh();
  assert.equal($("signins-count").textContent, "6 in 24 hours · 2 banned by jellyfin-auth · 1 by another jail");
  assert.equal($("signins-ban").hidden, false);
  let rows = table();
  assert.equal(rows.length, 4, "an address banned elsewhere that never tried Jellyfin is left out");
  assert.deepEqual(rows[0].slice(1, 4), ["Bob, carol", "6", "18m ago"], "all that is recorded for a banned address");
  assert.match(rows[0][4], /^Until (tomorrow|\d+ \w{3}|\w{3} \d+)( |, )/);
  assert.deepEqual(rows[1].slice(1), ["No record in Jellyfin", "", "", "Permanent"]);
  assert.deepEqual(rows[2].slice(1), ["Alice", "1", "1h ago", "Not banned"]);
  assert.deepEqual(rows[3].slice(1), ["guest1 (unknown)", "1", "2d ago", "By another jail (sshd)"]);
  assert.match(text($("health-issues")), /5 failed sign-ins for Bob\|All from 9\.9\.9\.9 \(United States\), the last one 18m ago\. The address is banned\./);
  assert.match($("health-issues").children.find(row => /Bob/.test(text(row))).className, /level-warn/);
  // The menu waits for all that decides the colour: the bans, then where Bob used to sign in from.
  let release = hold("bans");
  notices.length = 0;
  await load();
  assert.deepEqual(notices, [], "a red that turns amber a moment later would be a false alarm");
  release();
  await settle();
  assert.deepEqual([menu(), notices.length], ["", 2]);
  const formerBans = jailBans, formerLog = startedLog;
  jailBans = ""; successes = [entered("AuthenticationSucceeded", 10)]; startedLog = [entered("SessionStarted", 9000)];
  release = hold("started");
  notices.length = 0;
  await load();
  assert.deepEqual(notices, []);
  assert.match(text($("health-issues")), /5 failed sign-ins for Bob\|/, "what is known so far");
  release();
  await settle();
  assert.match(text($("health-issues")), /an address Bob has used before/);
  assert.deepEqual([menu(), notices.length], ["", 2]);
  jailBans = formerBans; successes = []; startedLog = formerLog;
  users.find(user => user.Name === "Bob").Policy.IsDisabled = true;
  await refresh();
  assert.match(text($("health-issues")), /The address is banned\. The account is disabled\.\|→ If it was Bob/);
  // Older records cannot be read, or the other jails cannot: said, not guessed.
  activityDown = true;
  otherBans = null;
  await refresh();
  assert.equal(table().find(row => /1\.0\.0\.1/.test(row[0]))[1], "Could not check");
  assert.match($("signins-note").textContent, /other jails could not be read/);
  activityDown = false;
  jailBans = Array.from({length: 17}, (_, i) => ban(`7.7.7.${i}`, i + 1, 86400)).join("\n");
  otherBans = "[]";
  await refresh();
  rows = table();
  assert.equal(rows.length, 6);
  assert.match(rows[0][0], /7\.7\.7\.0/, "the most recent first");
  assert.deepEqual(rows[5], ["and 14 more"]);
  assert.doesNotMatch($("signins-note").textContent, /other jails/);
  // The jail cannot be read, or its answer is not understood: never the same as nobody banned.
  for (const answer of [null, "something new"]) {
    jailBans = answer;
    await refresh();
    assert.equal(table().length, 2, "the failed sign-ins stay");
    assert.equal($("signins-ban").hidden, true);
    assert.match($("signins-count").textContent, /bans not checked/);
    assert.match($("signins-note").textContent, /jail “jellyfin-auth” could not be read/);
    assert.doesNotMatch(text($("health-issues")), /is banned/);
  }
  failures = [];
  serverLog("[2026-12-22 14:09:36.031 +01:00] [INF] Nothing");
  await refresh();
  assert.equal($("signins-panel").hidden, false, "an unread jail is said even without failures");
  assert.equal($("signins-table").hidden, true);
  jailBans = "";
  await refresh();
  assert.equal($("signins-panel").hidden, true, "the bans ended");
  assert.deepEqual(writes, [], "bans write nothing");

  // No such service on this machine: no link to it. Load the page again to check.
  serviceState = "not-found";
  $("service").hidden = true;
  await load();
  assert.equal($("service").hidden, true);

  // A configuration that cannot be used: what is wrong and where, never what the file contains.
  const config = {window: {}, URL};
  vm.runInNewContext(fs.readFileSync(path.join(assets, "jellyfin-config.js"), "utf8"), config);
  window.JellyfinConfig = config.window.JellyfinConfig;
  const toml = '/etc/cockpit/cockpit-jellyfin.toml', key = "ABCDEFGHIJKLMNOPQRSTUVWX", good = "0:0 600\n";
  const valid = `[server]\nurl = "http://127.0.0.1:8096/media"\n[authentication]\napi_key = "${key}"\n`;
  for (const [stat, content, expected] of [
    ["0:0 644\n", valid, `${toml} holds the API key and must belong to root:root with mode 0600.`],
    [Object.assign(Error("stat: no such file"), {problem: null, exit_status: 1}), valid, `${toml} does not exist. The README says how to create it.`],
    [good, null, `${toml} does not exist. The README says how to create it.`],
    [Object.assign(Error("denied"), {problem: "access-denied"}), valid, "Administrator access is required to read the Jellyfin configuration."],
    [Object.assign(Error("gone"), {problem: "terminated"}), valid, `Cannot read ${toml} (terminated).`],
    [good, valid.replace(`"${key}"`, key), `Check ${toml}: Unsupported TOML value at line 4.`],
    [good, valid.replace(`${key}"`, key), `Check ${toml}: Invalid quoted TOML value at line 4.`],
    [good, valid.replace("http:", "ftp:"), /^Check .*: Jellyfin URL must be an HTTP\(S\) server address/],
    [good, valid.replace(key, "short"), `Configure a valid Jellyfin API key in ${toml}.`],
    [good, valid.replace("[auth", "allow_untrusted_certificates = 1\n[auth"), `Check ${toml}: Invalid server.allow_untrusted_certificates; expected true or false.`],
    [good, valid, ""]]) {
    mode = stat; configText = content;
    await load();
    if (typeof expected === "string") assert.equal($("notice").textContent, expected); else assert.match($("notice").textContent, expected);
    assert.doesNotMatch($("notice").textContent, new RegExp(key));
  }

  // Once the cause is corrected, Refresh is enough: the page starts as if nothing had happened.
  for (const [stat, content] of [["0:0 644\n", valid], [good, null], [good, valid.replace("http:", "ftp:")],
    [Object.assign(Error("denied"), {problem: "access-denied"}), valid]]) {
    mode = stat; configText = content;
    timers.clear();
    await load();
    const notice = $("notice").textContent;
    requests.length = 0;
    await refresh();
    assert.equal($("notice").textContent, notice, "still wrong: still said");
    assert.equal($("connection").textContent, "Configuration required");
    assert.deepEqual([requests.length, timers.size, $("refresh").disabled], [0, 0, false]);
    mode = good; configText = valid;
    await refresh();
    assert.equal($("notice").hidden, true, notice);
    assert.equal($("connection").textContent, "Connected", notice);
    assert.deepEqual([...timers.keys()], [15, 60, 300], "and refreshes by itself from then on");
  }
  // The same when Jellyfin refused the settings: a new key, and no jail any more, are taken into account.
  jailBans = ban("9.9.9.9", 17, 172800);
  configText = `${valid}[fail2ban]\njail = "jellyfin-auth"\n`;
  await load();
  assert.match($("signins-count").textContent, /1 banned by jellyfin-auth/);
  refused = 401;
  await tick(15);
  const renewed = key.toLowerCase();
  configText = valid.replace(key, renewed);
  const schedules = [...timers.values()];
  refused = 0;
  await refresh();
  assert.equal(keys.at(-1), renewed);
  assert.equal($("connection").textContent, "Connected");
  assert.equal($("signins-panel").hidden, true, "the bans of a jail that is no longer named are gone");
  assert.deepEqual([...timers.values()], schedules, "nothing is scheduled twice");
  const known = keys.length;
  await refresh();
  assert.equal(keys.length, known);
  // Cockpit itself reloads a page that asks about administrator access, when that access changes.
  permissions.length = 0;
  await load();
  assert.deepEqual(permissions, [true]);

  // Cockpit loads the page at login, hidden. Until someone opens it, the key stays in its file: only the address is
  // read, and Jellyfin is only asked whether it answers.
  const start = async () => { for (const list of [returning, notices, keyless, handed, requests, asks]) list.length = 0; timers.clear(); keys.length = 0; filesRead = 0; clockAhead = 0; await load(); };
  const untouched = () => assert.deepEqual([filesRead, keys.length, requests.length, asks.length], [0, 0, 0, 0], "no key, nothing that needs it");
  const wait = async milliseconds => { clockAhead += milliseconds; await tick(60); };
  hiddenAtLogin = true; down = false; refused = 0; failures = []; plugins = [{Name: "One", Status: "Active"}];
  await start();
  untouched();
  assert.deepEqual(handed, ["[server]", 'url = "http://127.0.0.1:8096/media"', "[authentication]"]);
  assert.deepEqual([keyless.length, notices.length, menu()], [1, 2, ""], "a warning left from before is taken back");
  await wait(599000);
  assert.equal(keyless.length, 1);
  document.hidden = true;
  await wait(2000);
  assert.equal(keyless.length, 1, "nobody sees the menu");
  document.hidden = false;
  outside = async () => { throw Object.assign(Error("refused"), {problem: "not-found"}); };
  await wait(0);
  assert.deepEqual([keyless.length, notices.length, menu()], [2, 4, "Jellyfin is not answering"]);
  for (const [status, expected] of [[503, "Jellyfin is starting, or its database is not responding"], [401, "Jellyfin answers with an error (HTTP 401)"]]) {
    outside = async () => { throw Object.assign(Error("refused"), {status}); };
    await wait(121000);
    assert.equal(menu(), expected);
  }
  // One that hangs is given up on, and not asked twice at once.
  outside = () => new Promise(() => {});
  await wait(121000);
  const pending = keyless.length;
  await wait(601000);
  assert.equal(keyless.length, pending);
  await runOut();
  assert.equal(menu(), "Jellyfin is not answering");
  const said = notices.length;
  await wait(121000);
  await runOut();
  assert.equal(notices.length, said, "said once");
  untouched();
  // Opened: everything is read, the check without the key is over, and its late answer changes nothing.
  let late;
  outside = () => new Promise((_, reject) => { late = reject; });
  await wait(121000);
  const total = keyless.length;
  cockpit.hidden = false;
  for (const handler of [...returning]) handler();
  await settle();
  assert.deepEqual([keys, filesRead, $("connection").textContent, menu()], [[renewed], 1, "Connected", ""]);
  assert.deepEqual([...timers.keys()], [15, 60, 300]);
  late(Error("too late"));
  await settle();
  assert.equal(menu(), "");
  await wait(601000);
  assert.deepEqual([keyless.length, menu(), returning.length], [total, "", 1]);
  // Without the rights or usable settings, nothing is known: nothing is asked, or said.
  for (const [stat, content] of [[Object.assign(Error("denied"), {problem: "access-denied"}), valid], [good, valid.replace("http:", "ftp:")], [good, "nothing"]]) {
    mode = stat; configText = content;
    await start();
    untouched();
    assert.deepEqual([keyless, notices], [[], []]);
  }
  mode = good; configText = valid; hiddenAtLogin = false; cockpit.hidden = false;
  // Opened on something red: said once, when all is read, and not taken back in between.
  const calm = logFiles;
  logFiles = [quiet, ...slowJobs];
  await start();
  assert.deepEqual([menu(), notices.length], ["Too slow to play smoothly", 2]);
  logFiles = calm;
  // Settings that stop being usable: the page says so, and the menu forgets what it knew.
  refused = 401;
  await start();
  assert.equal(menu(), "Jellyfin rejected the API key (HTTP 401)");
  mode = "0:0 644\n";
  await refresh();
  assert.equal(menu(), "");
  console.log("Page tests passed: library, users, health, restart, bans, settings, and Cockpit's menu.");
  process.exitCode = 0;
// What a failed test leaves waiting, such as a restart, must not keep it running.
})().catch(error => { console.error(error); process.exit(1); });
