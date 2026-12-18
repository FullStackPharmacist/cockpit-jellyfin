"use strict";
// Check cockpit-jellyfin.toml with the page's own parser and rules: ./deploy config-check
// Usage: node config-check.js FILE [root]   ("root": also require root:root 0600)
// Never prints the API key.
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");

const [file, owner] = process.argv.slice(2);
const sandbox = {window: {}, URL};
for (const name of ["jellyfin-config.js", "jellyfin-model.js"])
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "cockpit", name), "utf8"), sandbox);
const {JellyfinConfig, JellyfinModel} = sandbox.window;

const issues = [];
function check(action) {
  try { action(); } catch (error) { issues.push(error.message); }
}
if (owner === "root") check(() => {
  // Like the page's own check, this does not follow symbolic links.
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.uid !== 0 || info.gid !== 0 || (info.mode & 0o7777) !== 0o600)
    throw Error("Unsafe ownership or permissions (expected a regular file, root:root 0600).");
});
check(() => {
  const {settings, warnings} = JellyfinConfig.settings(JellyfinConfig.parseToml(fs.readFileSync(file, "utf8")));
  for (const warning of warnings) console.log(`WARNING: ${warning}`);
  JellyfinModel.validateConfig(settings);
});
for (const issue of new Set(issues)) console.log(`INVALID: ${issue}`);
if (issues.length) process.exitCode = 1;
else console.log(`Configuration OK: ${file}`);
