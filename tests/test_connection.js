"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const sandbox = {window: {}, URL};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../cockpit/jellyfin-model.js"), "utf8"), sandbox);
const {validateConfig} = sandbox.window.JellyfinModel;
const api_key = "ABCDEFGHIJKLMNOPQRSTUVWX";
function config(url, settings = {}) { return validateConfig({url, api_key, ...settings}); }
function connection(url, settings = {}) { return JSON.parse(JSON.stringify(config(url, settings).connection)); }
assert.deepEqual(connection("http://127.0.0.1:8096"), {address: "127.0.0.1", port: 8096});
assert.deepEqual(connection("http://localhost"), {address: "localhost", port: 80});
assert.deepEqual(connection("http://[::1]:8096"), {address: "::1", port: 8096});
assert.deepEqual(connection("https://media.example.com"),
  {address: "media.example.com", port: 443, tls: {validate: true}});
assert.deepEqual(connection("https://media.example.com:8920", {allow_untrusted_certificates: true}),
  {address: "media.example.com", port: 8920, tls: {validate: false}});
assert.deepEqual(connection("http://192.168.0.30:8096", {allow_insecure_connections: true}),
  {address: "192.168.0.30", port: 8096});
assert.equal(config("http://127.0.0.1:8096").allow_insecure_connections, false);
assert.equal(config("http://127.0.0.1:8096").allow_untrusted_certificates, false);
assert.throws(() => connection("http://192.168.0.30:8096"), /Remote HTTP requires/);
assert.throws(() => connection("http://192.168.0.30:8096", {allow_untrusted_certificates: true}), /Remote HTTP requires/);
// A base URL set in Jellyfin precedes every API path.
for (const [url, base] of [["https://example.com", ""], ["https://example.com/", ""], ["https://example.com/jellyfin", "/jellyfin"],
  ["https://example.com/media/jellyfin/", "/media/jellyfin"]]) assert.equal(config(url).base, base);
assert.deepEqual(connection("https://example.com/jellyfin"), connection("https://example.com"));
assert.throws(() => connection("http://example.com/jellyfin"), /Remote HTTP requires/);
for (const invalid of ["", "localhost:8096", "ftp://localhost", "https://example.com/a//b", "https://example.com/a%2Fb", "https://example.com/jelly fin",
  "https://user:secret@example.com", "https://example.com?token=test", "http://localhost:0",
  "http://localhost:65536", " http://localhost:8096", "http://localhost:8096\n"])
  assert.throws(() => connection(invalid), /URL/);
for (const key of ["allow_insecure_connections", "allow_untrusted_certificates"])
  assert.throws(() => config("https://media.example.com", {[key]: "true"}), /expected true or false/);
assert.throws(() => validateConfig({port: 8096, api_key}), /Invalid Jellyfin URL/);
// The same rules without an API key, for the check that sends none.
const keyless = settings => JSON.parse(JSON.stringify(sandbox.window.JellyfinModel.connection(settings)));
assert.deepEqual(keyless({url: "https://media.example.com/jellyfin"}), {options: {address: "media.example.com", port: 443, tls: {validate: true}}, base: "/jellyfin"});
assert.throws(() => keyless({url: "http://192.168.0.30:8096"}), /Remote HTTP requires/);
assert.throws(() => keyless({url: "http://localhost", allow_insecure_connections: 1}), /expected true or false/);
assert.throws(() => keyless({}), /URL/);
console.log("Jellyfin endpoint and TLS security policy checks passed.");
