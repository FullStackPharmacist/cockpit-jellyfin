"use strict";
// Exercise the actual Jellyfin UI script with a minimal DOM and mocked read-only API.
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
    className: "", style: {}, classList: {contains: () => false},
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    setAttribute(name, value) { attributes.set(name, String(value)); },
    getAttribute(name) { return attributes.get(name); },
    addEventListener(name, handler) { handlers.set(name, handler); },
    click() { return handlers.get("click")?.(); }
  };
}
const document = {
  hidden: false,
  createElement: tag => element(tag),
  getElementById(id) {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  },
  addEventListener() {}
};
const $ = id => document.getElementById(id);
$("played-overall").textContent = "Overall";
$("activity-played-scope").append($("played-overall"));

let users = [
  {Id: "alice", Name: "Alice", Policy: {IsAdministrator: true}},
  {Id: "bob", Name: "Bob"},
  {Id: "carol", Name: "Carol"} // No recorded plays: still a real, selectable user.
];
const items = {
  alice: [{Id: "a", Name: "Alice movie", Type: "Movie",
    UserData: {LastPlayedDate: "2026-11-06T18:00:00Z"}}],
  bob: [{Id: "b", Name: "Bob movie", Type: "Movie",
    UserData: {LastPlayedDate: "2026-11-06T19:00:00Z"}}],
  carol: []
};
let latest = [], sessions = [];
const requests = [];
const api = {
  get: async (route, params = {}) => {
    requests.push({route, params});
    switch (route) {
      case "/Users": return JSON.stringify(users);
      case "/Items": return JSON.stringify({Items: items[params.userId] || []});
      case "/Sessions": return JSON.stringify(sessions);
      case "/Items/Latest": return JSON.stringify(latest);
      case "/System/Info": return JSON.stringify({ServerName: "Test Jellyfin", Version: "1"});
      case "/Items/Counts": return JSON.stringify({MovieCount: 2, SeriesCount: 0,
        EpisodeCount: 0, AlbumCount: 0, SongCount: 0});
      default: throw Error(`Unexpected API call: ${route}`);
    }
  }
};
const cockpit = {
  spawn: async () => "0:0 600",
  file: () => ({read: async () => "mock config", close() {}}),
  http: () => api
};
const window = {
  cockpit, addEventListener() {},
  JellyfinConfig: {
    parseToml: () => ({}),
    settings: () => ({settings: {
      url: "http://127.0.0.1:8096", api_key: "ABCDEFGHIJKLMNOPQRSTUVWX"
    }, warnings: []})
  }
};
const sandbox = {document, window, cockpit, setInterval: () => 1, clearInterval() {},
  Date, URL, console};
const assets = path.join(__dirname, "../cockpit");
for (const filename of ["table-sort.js", "jellyfin-model.js", "jellyfin.js"])
  vm.runInNewContext(fs.readFileSync(path.join(assets, filename), "utf8"), sandbox,
    {filename});

// Wait for the initial async /Users + /Items queries to complete.
const tick = () => new Promise(resolve => setImmediate(resolve));
function buttons() { return $("activity-played-scope").children; }
function selected() { return buttons().filter(b => b.getAttribute("aria-pressed") === "true"); }
function titles() { return $("activity").children.flatMap(row =>
  row.className === "activity-row" ? [row.children[1].children[0].textContent] : []); }
function click(name) {
  const button = buttons().find(b => b.textContent === name);
  assert.ok(button, `Missing ${name} button`);
  button.click();
}

(async () => {
  await tick(); await tick(); await tick();
  assert.deepEqual(buttons().map(b => b.textContent), ["Overall", "Alice", "Bob", "Carol"]);
  assert.equal($("activity-played-controls").hidden, true);
  $("activity-played").click();
  assert.equal($("activity-played-controls").hidden, false);
  assert.deepEqual(selected().map(b => b.textContent), ["Overall"]);
  assert.deepEqual(titles(), ["Bob movie", "Alice movie"]);
  click("Alice");
  assert.deepEqual(selected().map(b => b.textContent), ["Alice"]);
  assert.deepEqual(titles(), ["Alice movie"]);
  click("Bob");
  assert.deepEqual(titles(), ["Bob movie"]);
  click("Carol");
  assert.deepEqual(selected().map(b => b.textContent), ["Carol"]);
  assert.deepEqual(titles(), []);
  click("Overall");
  assert.deepEqual(titles(), ["Bob movie", "Alice movie"]);
  // Selection survives a type switch, but does not filter the All activity feed.
  click("Alice");
  $("activity-all").click();
  assert.deepEqual(titles(), ["Bob movie", "Alice movie"]);
  $("activity-played").click();
  assert.deepEqual(titles(), ["Alice movie"]);
  // Removing a user on refresh resets selection to Overall.
  users = users.filter(u => u.Id !== "alice");
  await $("refresh").click();
  assert.deepEqual(buttons().map(b => b.textContent), ["Overall", "Bob", "Carol"]);
  assert.deepEqual(selected().map(b => b.textContent), ["Overall"]);
  assert.deepEqual(titles(), ["Bob movie"]);
  assert.equal(requests.filter(r => r.route === "/Users").length, 2);
  // Every view shows five rows: the user tabs occupy a compact heading row.
  items.bob = Array.from({length: 7}, (_, i) => ({
    Id: `b-${i}`, Name: `Bob movie ${i}`, Type: "Movie",
    UserData: {LastPlayedDate: `2026-11-06T19:${String(i).padStart(2, "0")}:00Z`}
  }));
  await $("refresh").click();
  $("activity-played").click();
  assert.equal(titles().length, 5);
  $("activity-all").click();
  assert.equal(titles().length, 5);
  $("activity-played").click();
  click("Bob");
  assert.equal(titles().length, 5);
  latest = Array.from({length: 7}, (_, i) => ({
    Id: `new-${i}`, Name: `New movie ${i}`, Type: "Movie",
    DateCreated: `2026-11-06T20:${String(i).padStart(2, "0")}:00Z`
  }));
  await $("refresh").click();
  $("activity-added").click();
  assert.equal($("activity-played-controls").hidden, true);
  assert.equal(titles().length, 5);
  // Users: by status until a header is clicked, and the choice survives a refresh.
  const ago = minutes => new Date(Date.now() - minutes * 60000).toISOString();
  const order = () => $("users").children.map(row => row.children[0].textContent).join(" ");
  const sortBy = key => { $(`users-sort-${key}`).click(); return order(); };
  users = [{Id: "d", Name: "Dan"}, {Id: "a", Name: "anna", LastActivityDate: ago(5000)},
    {Id: "c", Name: "Carol", LastActivityDate: ago(300)}, {Id: "b", Name: "Bob", LastActivityDate: ago(9000)}];
  sessions = [{UserId: "b", DeviceId: "tv", IsActive: true, LastActivityDate: ago(0), NowPlayingItem: {Name: "Film"}}];
  await $("refresh").click();
  assert.equal(order(), "Bob Carol anna Dan", "playing first, then the last seen");
  assert.equal($("users-sort-status").getAttribute("aria-sort"), "ascending");
  assert.equal(sortBy("status"), "Carol anna Dan Bob");
  assert.equal(sortBy("seen"), "Bob Carol anna Dan");
  assert.equal(sortBy("seen"), "anna Carol Bob Dan", "never seen stays last");
  assert.equal(sortBy("name"), "anna Bob Carol Dan");
  assert.equal(sortBy("name"), "Dan Carol Bob anna");
  await $("refresh").click();
  assert.equal(order(), "Dan Carol Bob anna");
  console.log("Jellyfin Media activity: right-aligned users, five rows in every activity view passed.");
})().catch(error => { console.error(error); process.exitCode = 1; });
