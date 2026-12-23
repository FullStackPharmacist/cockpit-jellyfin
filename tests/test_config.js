"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const root = path.join(__dirname, "..");
const sandbox = {window: {}, URL};
for (const name of ["jellyfin-config.js", "jellyfin-model.js"])
  vm.runInNewContext(fs.readFileSync(path.join(root, "cockpit", name), "utf8"), sandbox);
const {parseToml, settings} = sandbox.window.JellyfinConfig;
const {validateConfig} = sandbox.window.JellyfinModel;
const read = text => settings(parseToml(text));
const template = fs.readFileSync(path.join(root, "config.example.toml"), "utf8");

const example = read(template);
assert.deepEqual({...example.settings}, {url: "http://127.0.0.1:8096", allow_insecure_connections: false,
  allow_untrusted_certificates: false, api_key: "REPLACE_WITH_JELLYFIN_API_KEY", active_within_seconds: 300, recent_limit: 12});
assert.equal(example.warnings.length, 0);
assert.throws(() => validateConfig(example.settings), /valid Jellyfin API key/, "the placeholder is not a key");
const withKey = key => validateConfig(read(template.replace("REPLACE_WITH_JELLYFIN_API_KEY", key)).settings);
for (const key of ["A".repeat(16), "a-0_B".repeat(50) + "abcdef", "Z".repeat(256)])
  assert.equal(withKey(key).api_key, key);
for (const key of ["", "shortkey", "A".repeat(15), "A".repeat(257), "REPLACE_ABCDEF0123456", "A".repeat(15) + ".", "A".repeat(15) + " "])
  assert.throws(() => withKey(key), /valid Jellyfin API key/);

const invalid = read('[server]\nurl = "https://jellyfin.lan"\n[display]\nrecent_limit = true\n');
assert.equal(invalid.settings.url, "https://jellyfin.lan");
assert.equal(invalid.settings.recent_limit, 12);
assert.equal(invalid.warnings.length, 1);
assert.equal(read("[server]\nport = 1234 # removed\n[extra]\nfoo = 3\n").warnings.length, 2);
for (const text of ["[server\n", '[server]\nurl = "https://one.example"\nurl = "https://two.example"\n',
  '[authentication]\napi_key = "unterminated', "[server]\nurl = [1]\n", 'url = "https://no-section.example"\n'])
  assert.throws(() => parseToml(text));

// fail2ban's jail: optional, off in the example, and never something that looks like an option.
const jail = value => read(`[fail2ban]\njail = ${value}\n`);
assert.equal(withKey("A".repeat(16)).jail, "", "no jail unless configured");
assert.ok(template.includes("# [fail2ban]\n# jail = "));
const enabled = read(template.replace("# [fail2ban]\n# jail", "[fail2ban]\njail").replace("REPLACE_WITH_JELLYFIN_API_KEY", "A".repeat(16)));
assert.equal(validateConfig(enabled.settings).jail, "jellyfin");
assert.equal(enabled.warnings.length, 0);
assert.equal(jail('"jellyfin-auth"').settings.jail, "jellyfin-auth");
for (const value of ['"--all"', '"-h"', '""', '"a b"', '"a;b"', "true", "3"]) {
  assert.equal(jail(value).settings.jail, undefined, value);
  assert.deepEqual([...jail(value).warnings], ["Invalid fail2ban.jail; bans are not shown."]);
}
console.log("Configuration checks passed.");
