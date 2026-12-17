"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const headers = new Map(), window = {};
function header(id) {
  if (!headers.has(id)) headers.set(id, {setAttribute(key, value) {this[key] = value;},
    addEventListener(name, handler) {assert.equal(name, "click"); this.click = handler;}});
  return headers.get(id);
}
vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../cockpit/table-sort.js"), "utf8"),
  {window, document: {getElementById: header}});
const {create} = window.TableSort;
const items = [{n:"b",v:2}, {n:"Émile",v:null}, {n:"a",v:Infinity}, {n:"C",v:2}, {n:null,v:1}];
let changes = 0;
const sort = create({id:"t", initial:"v", onChange: () => changes++, columns: {
  n: {value: item => item.n}, v: {value: item => item.v, first: -1}, x: {value: () => undefined}}});
const order = () => [...sort.sort(items)].map(item => item.n);
const marks = () => ["n","v","x"].map(key => header(`t-sort-${key}`)["aria-sort"]);
sort.init();
assert.deepEqual(marks(), ["none","descending","none"]);
assert.deepEqual(order(), ["a","b","C",null,"Émile"], "equal values keep their order; unknown comes last");
assert.equal(changes, 0);
header("t-sort-v").click();
assert.deepEqual(marks(), ["none","ascending","none"]);
assert.deepEqual(order(), [null,"b","C","a","Émile"], "reversed, unknown still last");
header("t-sort-n").click();
assert.equal(sort.key, "n");
assert.deepEqual(marks(), ["ascending","none","none"]);
assert.deepEqual(order(), ["a","b","C","Émile",null], "text ignores case and accents");
header("t-sort-x").click();
assert.deepEqual(order(), items.map(item => item.n));
assert.equal(changes, 3);
sort.reset();
assert.deepEqual(marks(), ["none","descending","none"]);
assert.equal(changes, 3, "a reset does not redraw");
assert.equal(items[0].n, "b", "the items given are left as they are");
console.log("Table sorting tests passed.");
