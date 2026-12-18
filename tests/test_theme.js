"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const classes = new Set(), listeners = {};
let stored = null;
const sandbox = {
  document: {documentElement: {classList: {toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); }}}},
  localStorage: {getItem: key => key === "shell:style" ? stored : null},
  window: {addEventListener: (type, listener) => { listeners[type] = listener; }}
};
const shown = () => [...classes].join(" ");
const load = () => vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../cockpit/theme.js"), "utf8"), sandbox);
load();
assert.equal(shown(), "", "without a choice, the system setting applies");
stored = "dark";
load();
assert.equal(shown(), "pf-v6-theme-dark", "the saved choice applies when the page loads");
stored = "light";
listeners.storage({key: "other"});
assert.equal(shown(), "pf-v6-theme-dark");
listeners.storage({key: "shell:style"});
assert.equal(shown(), "pf-v6-theme-light");
listeners["cockpit-style"]({detail: {style: "dark"}});
assert.equal(shown(), "pf-v6-theme-dark");
listeners["cockpit-style"]({detail: {style: "auto"}});
assert.equal(shown(), "", "back to the system setting");
// The styles must know both classes.
const css = fs.readFileSync(path.join(__dirname, "../cockpit/base.css"), "utf8");
for (const style of ["dark", "light"])
  assert.match(css, new RegExp(`:root\\.pf-v6-theme-${style}[^{]*\\{color-scheme:${style}\\}`));
console.log("Theme checks passed.");
