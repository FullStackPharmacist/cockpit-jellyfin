"use strict";
/* Read the deliberately small scalar subset of TOML used by cockpit-jellyfin.toml.
 * Unsupported constructs fail explicitly rather than silently misinterpreting
 * credentials. This module never fetches files.
 */
(function (root) {
  function parseToml(text) {
    if (typeof text !== "string" || text.length > 65536) throw Error("Invalid or oversized TOML configuration.");
    const result = Object.create(null);
    let section = null;
    const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line || line.startsWith("#")) continue;
      const heading = /^\[([A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z_][A-Za-z0-9_-]*)*)\](?:\s*#.*)?$/.exec(line);
      if (line.startsWith("[") && !heading) throw Error(`Invalid TOML section at line ${i + 1}.`);
      if (heading) {
        section = heading[1];
        if (Object.hasOwn(result, section)) throw Error(`Duplicate TOML section at line ${i + 1}.`);
        result[section] = Object.create(null);
        continue;
      }
      const pair = /^([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(.*)$/.exec(line);
      if (!pair || !section) throw Error(`Unsupported TOML syntax at line ${i + 1}.`);
      const key = pair[1], raw = pair[2];
      if (Object.hasOwn(result[section], key)) throw Error(`Duplicate TOML setting at line ${i + 1}.`);
      let value;
      if (raw.startsWith('"')) {
        // TOML basic strings are JSON-compatible for the documented settings.
        // A trailing comment is allowed; reject anything else.
        const match = /^("(?:[^"\\]|\\["\\btnfr]|\\u[0-9a-fA-F]{4}|\\U[0-9a-fA-F]{8})*")(?:\s*#.*)?$/.exec(raw);
        if (!match) throw Error(`Invalid quoted TOML value at line ${i + 1}.`);
        // JSON supports \uXXXX but not TOML's \UXXXXXXXX; reject rather than misparse.
        if (/\\U[0-9a-fA-F]{8}/.test(match[1])) throw Error(`Unsupported TOML Unicode escape at line ${i + 1}.`);
        try { value = JSON.parse(match[1]); } catch (_) { throw Error(`Invalid string at line ${i + 1}.`); }
      } else if (raw.startsWith("'")) {
        const match = /^'([^']*)'(?:\s*#.*)?$/.exec(raw);
        if (!match) throw Error(`Invalid literal string at line ${i + 1}.`);
        value = match[1];
      } else {
        const scalar = raw.replace(/\s+#.*$/, "").trim();
        if (scalar === "true" || scalar === "false") value = scalar === "true";
        else if (/^(?:0|[1-9][0-9]*)$/.test(scalar)) value = Number(scalar);
        else throw Error(`Unsupported TOML value at line ${i + 1}.`);
      }
      result[section][key] = value;
    }
    return result;
  }
  function settings(parsed) {
    const sections = {server: ["url", "allow_insecure_connections", "allow_untrusted_certificates"], authentication: ["api_key"], display: ["active_within_seconds", "recent_limit"],
      fail2ban: ["jail"]};
    const out = {};
    const warnings = [];
    for (const name of Object.keys(parsed)) {
      if (!Object.hasOwn(sections, name)) {
        warnings.push(`Unknown [${name}] section; ignored.`);
        continue;
      }
      for (const [key, value] of Object.entries(parsed[name])) {
        if (!sections[name].includes(key)) warnings.push(`Unknown ${name}.${key} setting; ignored.`);
        else out[key] = value;
      }
    }
    // The API key is mandatory; invalid optional preferences should not prevent
    // the entire dashboard from loading.
    for (const [key, section, minimum, maximum, fallback] of [
      ["active_within_seconds", "display", 60, 3600, 300],
      ["recent_limit", "display", 3, 30, 12],
    ]) {
      if (Object.hasOwn(out, key) && (!Number.isInteger(out[key]) || out[key] < minimum || out[key] > maximum)) {
        warnings.push(`Invalid ${section}.${key}; using ${fallback}.`);
        out[key] = fallback;
      }
    }
    // The name becomes an argument of fail2ban-client: it must not look like an option.
    if (Object.hasOwn(out, "jail") && !(typeof out.jail === "string" && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/.test(out.jail))) {
      warnings.push("Invalid fail2ban.jail; bans are not shown.");
      delete out.jail;
    }
    return {settings: out, warnings};
  }
  root.JellyfinConfig = Object.freeze({parseToml, settings});
})(window);
