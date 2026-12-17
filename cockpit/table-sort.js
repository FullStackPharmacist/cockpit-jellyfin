"use strict";
/* Sortable column headers; the page owns the columns, their values and the rows.
 * The header of column KEY has the id "ID-sort-KEY", an aria-sort attribute and a button.
 */
(() => {
  // Unknown values (null) stay last either way; equal ones keep the order they came in.
  function compare(a, b, direction) {
    if (a === b) return 0;
    if (a === null || b === null) return a === null ? 1 : -1;
    return (typeof a === "string" ? a.localeCompare(b) : a < b ? -1 : 1) * direction;
  }
  // columns: {KEY: {value: item => number, text or null, first: direction of its first click}}
  function create({id, columns, initial, onChange}) {
    const start = {key: initial, direction: columns[initial].first || 1};
    let current = start;
    function mark() {
      for (const key of Object.keys(columns)) {
        document.getElementById(`${id}-sort-${key}`).setAttribute("aria-sort",
          key !== current.key ? "none" : current.direction > 0 ? "ascending" : "descending");
      }
    }
    return {
      get key() { return current.key; },
      init() {
        for (const [key, {first = 1}] of Object.entries(columns)) {
          // The button is the control; its click bubbles up to the header.
          document.getElementById(`${id}-sort-${key}`).addEventListener("click", () => {
            current = {key, direction: key === current.key ? -current.direction : first};
            mark();
            onChange();
          });
        }
        mark();
      },
      // Pass items in their default order: it decides between equal values.
      sort(items) {
        const {value} = columns[current.key];
        return items.map(item => [item, value(item) ?? null])
          .sort(([, a], [, b]) => compare(a, b, current.direction)).map(([item]) => item);
      },
      reset() { current = start; mark(); }
    };
  }
  window.TableSort = Object.freeze({create});
})();
