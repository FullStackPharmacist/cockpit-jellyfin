"use strict";
/* Follow the light or dark style chosen in Cockpit's menu, as Cockpit's own pages do.
 * Without a choice, base.css follows the system setting. */
(function () {
  const root = document.documentElement;
  function apply(choice) {
    const style = choice || localStorage.getItem("shell:style");
    root.classList.toggle("pf-v6-theme-dark", style === "dark");
    root.classList.toggle("pf-v6-theme-light", style === "light");
  }
  // Cockpit's menu announces a change with one or the other, depending on the frame.
  window.addEventListener("storage", event => { if (event.key === "shell:style") apply(); });
  window.addEventListener("cockpit-style", event => apply(event.detail && event.detail.style));
  apply();
})();
