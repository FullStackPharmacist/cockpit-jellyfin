"use strict";
/* Jellyfin monitoring: GETs, plus two explicit actions: revoke a device, restart the server. */
(function () {
  const M = window.JellyfinModel, H = window.JellyfinHealth, L = window.JellyfinLogs, B = window.JellyfinBans, C = window.JellyfinConfig;
  const $ = id => document.getElementById(id);
  const state = {config: null, api: null, users: [], sessions: [], perUser: Object.create(null),
    added: [], addedError: "", selectedUser: "", userFailures: 0,
    // Why the last read failed, shown until one works.
    usersError: "", sessionsError: "",
    serverInfo: null, refreshedAt: null, busy: new Set(), pendingDevices: new Set(), timers: [], overdue: [],
    health: null, checkedAt: null, highlighted: null, restart: "idle", streams: 0,
    addresses: new Map(), countries: new Map(), countriesAgain: false, geoipMissing: false,
    // When Jellyfin last left the sessions unanswered; 0 once it answers.
    silent: 0,
    // What Cockpit's menu says about Jellyfin; undefined before the first check.
    warned: undefined,
    // The activity log of successful sign-ins, read when there is something to look for, and of started sessions.
    // undefined before the first read, null when it could not be read.
    successes: undefined, started: undefined,
    // null without a jail, or before the first read; then {failed} or {list, others, log}.
    bans: null,
    // listed: undefined while the first read runs, then whether the log list could be read.
    logs: {listed: undefined, healthy: undefined, http: undefined, database: undefined, denied: [], jobs: [], unread: [], playback: [],
      libraries: undefined, unscanned: "", held: new Map(), cache: new Map(), items: new Map()}};
  // Bound API queries independently of the rows shown.
  const overallLimit = () => Math.max(10, Math.min(15, state.config.recent_limit));
  const ROWS = 5, TRACKS = 100, EPISODES = 100;
  const CONFIG = "/etc/cockpit/cockpit-jellyfin.toml";
  const RESTART_TIMEOUT = 120000, RESTART_POLL = 3000;
  // How long to wait for an answer, for a log (up to 20 MB), and before asking a silent server again.
  const LIMIT = 30000, LOG_LIMIT = 120000, RETRY = 120000;
  // How often to check Jellyfin while another page of Cockpit is open.
  const ELSEWHERE = 600000;
  const number = n => Number.isFinite(Number(n)) ? Number(n).toLocaleString() : "—";
  function relativeTime(value) {
    const timestamp = M.epoch(value);
    if (!timestamp) return "Never";
    const elapsed = Math.max(0, Math.floor((Date.now() - timestamp) / 60000));
    if (elapsed < 1) return "Now";
    if (elapsed < 60) return `${elapsed}m ago`;
    if (elapsed < 1440) return `${Math.floor(elapsed / 60)}h ago`;
    if (elapsed < 10080) return `${Math.floor(elapsed / 1440)}d ago`;
    return `${Math.floor(elapsed / 10080)}w ago`;
  }
  function node(tag, css, value) {
    const n = document.createElement(tag);
    if (css) n.className = css;
    if (value !== undefined && value !== null) n.textContent = String(value);
    return n;
  }
  // Replace the content, and keep the keyboard on the same button: the one with the same key.
  function clearAndAppend(target, nodes) {
    const active = document.activeElement, key = active && target.contains(active) ? active.dataset.key : "";
    target.replaceChildren(...nodes);
    if (key) [...target.querySelectorAll("button")].find(button => button.dataset.key === key)?.focus({preventScroll: true});
  }
  function empty(message) { return node("p", "muted", message); }
  function setNotice(message) { $("notice").hidden = !message; $("notice").textContent = message || ""; }
  function actionFeedback(message, failed = false) {
    const target = $("action-feedback");
    target.hidden = !message;
    target.className = `action-feedback${failed ? " error" : ""}`;
    target.textContent = message || "";
  }
  function deviceId(session) {
    const id = session && session.DeviceId;
    // IDs are transmitted only as an encoded query parameter, never interpolated into a path.
    return typeof id === "string" && id.length > 0 && id.length <= 256 &&
      !/[\x00-\x1f\x7f]/.test(id) && id !== "cockpit-jellyfin" ? id : null;
  }
  function disconnectButton(session) {
    const id = deviceId(session);
    if (!id || !state.api) return null;
    const button = node("button", "disconnect-button", "Disconnect");
    const label = `${session.UserName || "User"} (${session.DeviceName || session.Client || "device"})`;
    button.type = "button";
    button.dataset.key = `${id} ${label}`;
    button.setAttribute("aria-label", `Disconnect ${label}`);
    button.disabled = state.pendingDevices.has(id);
    button.addEventListener("click", () => { void disconnectDevice(id, label); });
    return button;
  }
  async function disconnectDevice(id, label) {
    // No confirmation by design. Only revoke a currently reported session device.
    if (!state.api || state.pendingDevices.has(id) ||
      !state.sessions.some(s => deviceId(s) === id && s.IsActive !== false)) return;
    state.pendingDevices.add(id);
    actionFeedback("");
    renderSessions();
    try {
      // One of the two write operations. The empty body is required by cockpit.http.request().
      await state.api.request({method: "DELETE", path: "/Devices", params: {id}, body: ""});
      await refreshSessions();
      actionFeedback(`Disconnect sent for ${label}. Jellyfin may take time to clear the session.`);
    } catch (error) {
      const code = Number(error && error.status);
      const detail = code === 403 ? "Jellyfin denied device revocation (HTTP 403)." :
        code === 401 ? "Jellyfin authentication failed (HTTP 401)." :
          code === 404 ? "The device was not found (HTTP 404). Refresh the dashboard." :
            "The Jellyfin device revocation request failed.";
      actionFeedback(`${label}: ${detail}`, true);
    } finally {
      state.pendingDevices.delete(id);
      renderSessions();
    }
  }
  function renderServerMeta(online) {
    const server = state.serverInfo;
    const name = server && server.ServerName ? String(server.ServerName) : "Jellyfin server";
    const version = server && server.Version ? `v${server.Version}` : "version unavailable";
    const health = online ? "API healthy" : "API unavailable";
    const updated = state.refreshedAt ? `Updated ${clock(state.refreshedAt)}` : "Not updated";
    $("server-meta").textContent = `${name} · ${version} · ${health} · ${updated}`;
  }
  function setConnection(label, online) {
    $("connection").textContent = label;
    $("connection").className = `connection-status ${online ? "online" : "offline"}`;
    if (online) state.refreshedAt = new Date();
    renderServerMeta(online);
  }
  const clock = date => date.toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"});
  // Server health. Each source is read on its own: one that fails shows as "Could not check".
  async function refreshHealth() {
    await locked("health", async () => {
      if (state.restart === "waiting") return;
      const since = new Date(Date.now() - 86400000).toISOString();
      const read = async (path, params, pick = value => value) => {
        try { return pick(await getJSON(path, params)); } catch (_) { return null; }
      };
      const list = value => Array.isArray(value) ? value : null;
      const [info, tasks, plugins, log] = await Promise.all([
        read("/System/Info", {}, value => value && typeof value === "object" ? value : null),
        read("/ScheduledTasks", {}, list), read("/Plugins", {}, list),
        read("/System/ActivityLog/Entries", {type: "AuthenticationFailed", minDate: since, limit: 500}, value => list(value && value.Items))]);
      if (state.restart === "waiting") return;
      state.serverInfo = info && {ServerName: info.ServerName, Version: info.Version};
      state.health = {info, tasks, plugins, log};
      state.checkedAt = new Date();
      if (!(info && info.HasPendingRestart)) state.restart = "idle";
      renderServerMeta($("connection").classList.contains("online"));
      renderHealth(); renderSignIns();
    });
    await refreshSuccesses();
    await resolveCountries();
  }
  // Whether someone got in after failed sign-ins: read only when there are enough of them.
  async function refreshSuccesses() {
    if (!H.suspicious(recentFailures())) return;
    await locked("successes", async () => {
      try {
        const answer = await getJSON("/System/ActivityLog/Entries", {type: "AuthenticationSucceeded",
          minDate: new Date(Date.now() - 30 * L.DAY).toISOString(), limit: 1000});
        state.successes = Array.isArray(answer?.Items) ? answer.Items : null;
      } catch (_) { state.successes = null; }
      renderHealth();
    });
  }
  function userName(id) {
    const user = state.users.find(u => H.sameId(u.Id) === H.sameId(id));
    return user ? String(user.Name || "") : "";
  }
  // The addresses that fail2ban bans, when the configuration names its jail for Jellyfin. These commands
  // only read. Jellyfin's own logs tell the accounts, as far back as they go, up to 30 days.
  const FAILURES = 1000;
  async function refreshBans() {
    const jail = state.config.jail;
    if (!jail) return;
    await locked("bans", async () => {
      const run = command => cockpit.spawn(command, {superuser: "require", err: "message"});
      try {
        const [zone, output] = await Promise.all([cockpit.spawn(["/usr/bin/date", "+%z"], {err: "message"}),
          run(["/usr/bin/fail2ban-client", "get", jail, "banip", "--with-time"])]);
        const list = B.jail(output, zone);
        if (!list) throw Error("Unknown fail2ban output");
        let others = null, log = null;
        try { others = B.otherJails(await run(["/usr/bin/fail2ban-client", "banned"]), jail); } catch (_) { /* Said under the table. */ }
        if (list.length || others?.size) {
          try {
            const answer = await getJSON("/System/ActivityLog/Entries", {type: "AuthenticationFailed",
              minDate: new Date(Date.now() - 30 * L.DAY).toISOString(), limit: FAILURES});
            if (Array.isArray(answer?.Items)) log = answer.Items;
          } catch (_) { /* Shown as not checked. */ }
        }
        state.bans = {list, others, log};
      } catch (_) { state.bans = {failed: true}; }
      renderSignIns(); renderHealth();
    });
    await resolveCountries();
  }
  // Failed sign-ins of the last day, or everything Jellyfin still records: undefined while its logs are being read.
  const logsRead = () => state.logs.listed === true && state.logs.http !== null;
  function failures(entries, period) {
    return state.logs.listed === undefined ? undefined : H.failedSignIns(entries, logsRead() ? state.logs.denied : null, state.users, Date.now(), period);
  }
  const recentFailures = () => state.health ? failures(state.health.log, L.DAY) : undefined;
  function signInRows() {
    const bans = state.bans && !state.bans.failed ? state.bans : null;
    return B.rows(recentFailures() || [], bans && {list: bans.list, others: bans.others,
      failures: failures(bans.log, 30 * L.DAY) || null, complete: Boolean(bans.log) && logsRead()});
  }
  const SIGN_INS = 5;
  function renderSignIns() {
    const {jail} = state.config, bans = state.bans, failed = Boolean(bans?.failed), checked = Boolean(bans) && !failed;
    const rows = signInRows(), recent = recentFailures(), own = rows.filter(row => row.ban && !row.ban.jails).length;
    const elsewhere = rows.filter(row => row.ban?.jails).length;
    $("signins-panel").hidden = !(rows.length || failed);
    $("signins-table").hidden = !rows.length;
    $("signins-ban").hidden = !checked;
    $("signins-count").textContent = [recent ? `${number(recent.length)} in 24 hours` : "Sign-ins not checked", checked && `${number(own)} banned by ${jail}`,
      elsewhere && `${number(elsewhere)} by ${elsewhere === 1 ? "another jail" : "other jails"}`, failed && "bans not checked"].filter(Boolean).join(" · ");
    const shown = rows.slice(0, SIGN_INS);
    $("signins-note").textContent = [
      failed && `The fail2ban jail “${jail}” could not be read. Check that fail2ban is running, and the jail's name in the configuration.`,
      rows.length && (checked ? "Covers the past 24 hours, and all that Jellyfin still records for banned addresses." : "Covers the past 24 hours."),
      checked && !bans.others && "fail2ban's other jails could not be read."].filter(Boolean).join(" ");
    const lines = shown.map(({ip, text, ban, tried}) => {
      const line = node("tr"), address = node("td"), known = Boolean(tried && tried.count);
      address.append(ip ? origin(ip) : node("span", "", text));
      const accounts = known ? tried.accounts : text.includes("/") ? "Address range" : tried ? "No record in Jellyfin" : "Could not check";
      const last = known ? relativeTime(new Date(tried.last).toISOString()) : "";
      // On a narrow screen this line replaces the next three columns.
      address.append(node("div", "narrow-only", known ? `${accounts} · ${tried.count} failed, last ${last}` : accounts));
      line.append(address, node("td", `wide-only${known ? "" : " muted"}`, accounts), node("td", "wide-only", known ? number(tried.count) : ""),
        node("td", "wide-only last-seen", last));
      if (checked) line.append(node("td", ban ? "" : "muted", !ban ? ip ? "Not banned" : "" : ban.jails ? `By another jail (${ban.jails.join(", ")})` : until(ban.until)));
      return line;
    });
    if (rows.length > SIGN_INS) {
      const more = node("td", "muted", `and ${number(rows.length - SIGN_INS)} more`), line = node("tr");
      more.colSpan = 5;
      line.append(more);
      lines.push(line);
    }
    clearAndAppend($("signins"), lines);
  }
  function until(stamp) {
    if (stamp === Infinity) return "Permanent";
    const days = Math.round((new Date(stamp).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / L.DAY), date = new Date(stamp);
    const day = days === 0 ? "today" : days === 1 ? "tomorrow" : date.toLocaleDateString("en", {day: "numeric", month: "short",
      ...(date.getFullYear() === new Date().getFullYear() ? {} : {year: "numeric"})});
    return `Until ${day} ${clock(date)}`;
  }
  // For the sign-in issues: {own: true}, {jails: […]} for other jails only, or null.
  function banOf(ip) {
    const bans = state.bans;
    if (!bans || bans.failed) return null;
    return bans.list.some(ban => ban.ip === ip) ? {own: true} : bans.others?.has(ip) ? {jails: bans.others.get(ip)} : null;
  }
  function review() {
    const {info, tasks, plugins, log} = state.health, logs = state.logs;
    const database = logs.listed === undefined ? undefined : {healthy: logs.healthy, errors: logs.database};
    const named = entries => H.visits(entries).map(visit => ({...visit, name: userName(visit.id)}));
    // Without the started sessions, an address could pass for a new one.
    const known = state.successes && state.started !== undefined;
    return H.review({info, tasks, plugins, failures: failures(log, L.DAY), signInLog: logsRead(),
      database, http: logs.listed === undefined ? undefined : logs.http, libraries: logs.libraries, unscanned: logs.unscanned,
      signedIn: known ? named(state.successes) : [], visits: known ? named([...state.successes, ...state.started || []]) : []},
      {ago: stamp => relativeTime(new Date(stamp).toISOString()), streams: state.streams, user: userName, banned: banOf,
        disabled: name => state.users.some(user => user.Name === name && user.Policy?.IsDisabled === true), place: ip => {
        const country = state.countries.get(ip);
        return country && country.name ? `${ip} (${country.name})` : ip;
      }});
  }
  function mark(level) {
    const symbol = node("span", "mark", {ok: "✓", unknown: "?"}[level] || "!");
    symbol.setAttribute("aria-hidden", "true");
    return symbol;
  }
  function renderHealth(focus) {
    if (!state.health) return;
    const {checks, issues} = review();
    if (!issues.some(issue => issue.check === state.highlighted)) state.highlighted = null;
    let target = null;
    clearAndAppend($("health-checks"), checks.map(check => {
      const active = issues.some(issue => issue.check === check.key);
      const box = node(active ? "button" : "div", `health-check level-${check.level}`);
      const value = node("strong");
      value.append(mark(check.level), node("span", "", check.value));
      box.append(node("span", "", check.label), value);
      if (active) {
        box.type = "button";
        box.dataset.key = check.key;
        box.setAttribute("aria-pressed", String(state.highlighted === check.key));
        box.addEventListener("click", () => {
          state.highlighted = state.highlighted === check.key ? null : check.key;
          renderHealth(check.key);
        });
        if (focus === check.key) target = box;
      }
      return box;
    }));
    const unknown = checks.filter(check => check.level === "unknown").length;
    $("health-summary").textContent = issues.length ? `${H.count(issues.length, "issue")} to look at` :
      unknown ? `${H.count(unknown, "check")} unavailable` : `Checked at ${clock(state.checkedAt)}`;
    const rows = issues.map(issue => {
      const row = node("div", `issue level-${issue.level}${state.highlighted === issue.check ? " highlighted" : ""}`);
      const text = node("div", "issue-text");
      text.append(node("strong", "", issue.title), node("p", "", issue.detail), node("p", "advice", `→ ${issue.advice}`));
      row.append(mark(issue.level), text);
      if (issue.restart) {
        const action = restartControls();
        row.append(action.element);
        if (focus === "restart") target = action.focus;
      }
      return row;
    });
    clearAndAppend($("health-issues"), rows.length ? rows :
      [empty(unknown === checks.length ? `No check could be read.${$("service").hidden ? "" : " Open Service above to see whether Jellyfin is running."}` :
        unknown ? "Nothing found in the checks that worked." : "Nothing needs your attention.")]);
    target?.focus?.();
    announce();
  }
  // Say it in Cockpit's menu too, and on its Overview, which shows it from Cockpit 375. An empty title clears both.
  function warn(title) {
    if (title === state.warned) return;
    state.warned = title;
    cockpit.transport.control("notify", {page_status: title ? {type: "error", title} : null});
    cockpit.transport.control("notify", {board: "overview:health",
      notifications: title ? [{type: "error", title: title.startsWith("Jellyfin") ? title : `Jellyfin: ${title}`, link: "jellyfin"}] : []});
  }
  function outage(error, keyless) {
    const status = Number(error && error.status);
    if (status === 503) return "Jellyfin is starting, or its database is not responding";
    if (!keyless && (status === 401 || status === 403)) return apiError(error).replace(/(\(HTTP \d+\)).*/, "$1");
    return status ? `Jellyfin answers with an error (HTTP ${status})` : "Jellyfin is not answering";
  }
  // Only what is red deserves a warning, and only once everything that decides it has been read.
  function announce() {
    const {logs} = state;
    if (state.sessionsError || state.restart === "waiting" || !state.health || logs.listed === undefined) return;
    if (state.config.jail && !state.bans) return;
    if (H.suspicious(recentFailures()) && (state.successes === undefined || state.started === undefined)) return;
    warn(H.warning(review().issues, L.report(logs.jobs, Date.now() - L.DAY).groups));
  }
  // The restart asks first, in place, and says how many streams it interrupts.
  function restartControls() {
    const element = node("div", "issue-action");
    const button = (label, css, action) => {
      const control = node("button", css, label);
      control.type = "button";
      control.dataset.key = label;
      control.addEventListener("click", action);
      return control;
    };
    const ask = next => () => { state.restart = next; renderHealth("restart"); };
    if (state.restart === "waiting") {
      element.append(node("span", "muted", "Restarting… this page reconnects by itself."));
      return {element, focus: null};
    }
    if (state.restart === "ask") {
      const cancel = button("Cancel", "", ask("idle"));
      element.append(node("span", "", state.streams ? `Restart now? ${H.count(state.streams, "stream")} will be interrupted.` : "Restart now?"),
        cancel, button("Restart", "danger", () => { void restartServer(); }));
      return {element, focus: cancel};
    }
    const start = button("Restart Jellyfin", "", ask("ask"));
    element.append(start);
    return {element, focus: start};
  }
  const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
  async function restartServer() {
    if (!state.api || state.restart !== "ask") return;
    state.restart = "waiting";
    actionFeedback("");
    renderHealth();
    try {
      // The other write operation.
      await state.api.request({method: "POST", path: "/System/Restart", body: ""});
    } catch (error) {
      // Without an HTTP status, the server may have closed the connection because it is restarting.
      if (Number(error && error.status) >= 400) {
        state.restart = "idle";
        actionFeedback(`Jellyfin did not restart (HTTP ${Number(error.status)}).`, true);
        renderHealth();
        return;
      }
    }
    const deadline = Date.now() + RESTART_TIMEOUT;
    let restarted = false;
    while (!restarted && Date.now() < deadline) {
      await pause(RESTART_POLL);
      try { restarted = (await getJSON("/System/Info", {}, {probe: true})).HasPendingRestart === false; } catch (_) { /* not back yet */ }
    }
    state.restart = "idle";
    actionFeedback(restarted ? "Jellyfin restarted." :
      "Jellyfin is not back after two minutes. Check its service on the server.", !restarted);
    await refreshAll();
  }
  // Jellyfin's logs, through its API. A file is read once, and again only when it has changed.
  const RANGE = 3, READ_AT_ONCE = 3;
  async function refreshLogs() {
    await locked("logs", async () => {
      const logs = state.logs, now = Date.now(), since = now - RANGE * L.DAY;
      const [healthy, scan, libraries] = await Promise.all([
        // Jellyfin answers 503 when its database check fails.
        state.api.get("/health", {}).then(answer => ({Healthy: true, Unhealthy: false})[String(answer).trim()] ?? null,
          error => Number(error && error.status) === 503 ? false : null),
        // Before the logs, which then hold all that this scan had to say.
        getJSON("/ScheduledTasks").then(H.lastScan).catch(() => undefined),
        getJSON("/Library/VirtualFolders").then(found => Array.isArray(found) ? found : null, () => null)]);
      let list = null;
      try { list = L.files(await getJSON("/System/Logs")); } catch (_) { /* Shown as not readable. */ }
      logs.healthy = healthy;
      if (!list) {
        Object.assign(logs, {listed: false, http: null, database: null, libraries: null, denied: [], jobs: [], unread: []});
        renderHealth(); renderErrors(); renderSignIns();
        return;
      }
      // Bans can last longer than the days shown: with a jail, read every server log kept, up to 30 days.
      // Without one, those since the last scan of the libraries.
      const serverSince = state.config.jail ? now - 30 * L.DAY : Math.max(now - 30 * L.DAY, Math.min(since, scan ? scan.start : since));
      const wanted = [...list.ffmpeg.filter(file => file.created >= since), ...list.main.filter(file => file.modified >= serverSince)]
        .filter(file => file.size <= L.MAX_BYTES);
      const names = new Set(wanted.map(file => file.name)), jobs = new Set(list.ffmpeg);
      for (const name of logs.cache.keys()) if (!names.has(name)) logs.cache.delete(name);
      const changed = wanted.filter(file => {
        const known = logs.cache.get(file.name);
        return !known || known.size !== file.size || known.modified !== file.modified;
      });
      for (let i = 0; i < changed.length; i += READ_AT_ONCE) {
        await Promise.all(changed.slice(i, i + READ_AT_ONCE).map(async file => {
          try {
            const text = await state.api.get("/System/Logs/Log", {name: file.name}, {limit: LOG_LIMIT});
            logs.cache.set(file.name, {size: file.size, modified: file.modified, data: jobs.has(file) ? L.ffmpeg(text) : L.server(text)});
          } catch (_) { logs.cache.delete(file.name); /* Tried again next time. */ }
        }));
      }
      // "No errors" needs proof: every log of the last day was read, and the page knows their format.
      const parts = list.main.map(file => logs.cache.get(file.name)?.data).filter(Boolean);
      const allRead = start => parts.some(part => part.understood) && list.main.every(file => {
        const data = logs.cache.get(file.name)?.data;
        return file.modified < start || Boolean(data && (data.understood || data.empty));
      });
      const mainRead = allRead(now - L.DAY);
      const lastDay = items => items.filter(item => item.stamp >= now - L.DAY);
      logs.http = mainRead ? lastDay(parts.flatMap(part => part.http)) : null;
      logs.database = mainRead ? lastDay(parts.flatMap(part => part.database)) : null;
      logs.denied = parts.flatMap(part => part.denied);
      logs.libraries = null; logs.unscanned = "";
      if (libraries && scan !== undefined) {
        const missing = await Promise.all(H.missingFolders(parts.flatMap(part => part.skipped), libraries, scan)
          .map(async folder => ({...folder, held: await countItems(folder)})));
        // A library that lists nothing has lost nothing: its folder is just empty.
        const lost = missing.filter(folder => folder.held !== 0);
        // "All reachable" needs a scan that went to its end, and everything the server logged since.
        if (lost.length || !scan || !scan.completed || allRead(scan.start)) logs.libraries = lost;
        logs.unscanned = !scan ? "No scan yet" : !scan.completed ? "Scan unfinished" :
          parts.some(part => part.since && part.since <= scan.start) ? "" : "No recent scan";
      }
      const found = list.ffmpeg.filter(file => logs.cache.has(file.name)).map(file => {
        const result = logs.cache.get(file.name).data;
        return {...file, result, itemId: file.id || (result.source && result.source.id) || ""};
      });
      L.attachCrashes(found, parts.flatMap(part => part.crashes));
      const shown = found.filter(job => job.result.failed || job.result.cause);
      await describeJobs(shown, since);
      Object.assign(logs, {listed: true, jobs: found,
        unread: list.ffmpeg.filter(file => file.created >= since && !logs.cache.has(file.name))});
      renderHealth(); renderErrors(); renderSignIns();
    });
    if (state.successes === undefined) await refreshSuccesses();
    await resolveCountries();
  }
  // How much a library lists, or null when Jellyfin does not say. Counted once for each scan.
  async function countItems({id, type, stamp}) {
    const {held} = state.logs, key = `${id} ${stamp}`, [types] = H.contents(type);
    if (!id) return null;
    if (!held.has(key)) {
      try {
        const answer = await getJSON("/Items", {parentId: id, recursive: true, excludeLocationTypes: "Virtual", limit: 0,
          ...(types ? {includeItemTypes: types} : {filters: "IsNotFolder"})});
        if (Number.isInteger(answer?.TotalRecordCount)) held.set(key, answer.TotalRecordCount);
      } catch (_) { /* Told without a number. */ }
    }
    return held.get(key) ?? null;
  }
  // What was played, and by whom, for the jobs that are shown.
  async function describeJobs(shown, since) {
    const logs = state.logs, viewer = state.users.find(u => u.Policy && u.Policy.IsAdministrator) || state.users[0];
    const missing = [...new Set(shown.map(job => job.itemId).filter(id => id && !logs.items.has(id)))].slice(0, 50);
    if (missing.length && viewer) {
      try {
        const answer = await getJSON("/Items", {userId: viewer.Id, ids: missing.join(",")});
        for (const item of Array.isArray(answer?.Items) ? answer.Items : []) logs.items.set(String(item.Id).toLowerCase(), item);
        for (const id of missing) if (!logs.items.has(id)) logs.items.set(id, null);
      } catch (_) { /* Named from the log instead. */ }
    }
    if (!shown.length) { logs.playback = []; return; }
    try {
      const log = await getJSON("/System/ActivityLog/Entries", {minDate: new Date(since - 4 * 3600000).toISOString(), hasUserId: true, limit: 1000});
      logs.playback = (Array.isArray(log?.Items) ? log.Items : []).filter(entry => entry && /^(Video|Audio)Playback$/.test(entry.Type));
    } catch (_) { logs.playback = []; }
  }
  const KIND = {Movie: "Movie", Episode: "Episode", Audio: "Song", MusicVideo: "Music video", Video: "Video", AudioBook: "Audiobook"};
  function jobName(job) {
    const item = state.logs.items.get(job.itemId), source = job.result.source || {};
    if (item) return {name: item.Type === "Audio" ? [item.AlbumArtist || (item.Artists || [])[0], item.Name].filter(Boolean).join(" — ") || "Untitled" : M.title(item),
      type: KIND[item.Type] || "Media"};
    return {name: source.name || String(source.path || "").split(/[\\/]/).pop() || "Unknown media",
      type: source.video === false ? "Audio" : source.video ? "Video" : "Media"};
  }
  function when(stamp) {
    const date = new Date(stamp), time = clock(date);
    const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(stamp).setHours(0, 0, 0, 0)) / L.DAY);
    return days === 0 ? `Today ${time}` : days === 1 ? `Yesterday ${time}` : `${date.toLocaleDateString("en", {weekday: "long"})} ${time}`;
  }
  function renderErrors() {
    const logs = state.logs, days = Number($("errors-range").value) || 1;
    if (logs.listed !== true) {
      $("errors-summary").textContent = logs.listed === false ? "Could not check" : "—";
      clearAndAppend($("errors"), [empty(logs.listed === false ? "Jellyfin's list of logs could not be read." : "Reading Jellyfin's logs…")]);
      return;
    }
    const result = L.report(logs.jobs, Date.now() - days * L.DAY), span = days === 1 ? "the past day" : `the past ${days} days`;
    const unread = logs.unread.filter(file => file.created >= Date.now() - days * L.DAY).length;
    $("errors-summary").textContent = [result.failed ? `${result.failed} failed of ${result.checked}` : `${result.checked} checked`,
      result.slow && `${result.slow} too slow`, result.warnings && H.count(result.warnings, "warning"), unread && `${unread} not read`].filter(Boolean).join(" · ");
    const rows = result.groups.map(group => {
      const row = node("div", `issue level-${group.level}`), text = node("div", "issue-text"), title = node("strong", "", group.title);
      if (group.items.length > 1) title.append(node("span", "tag", `${group.items.length} times`));
      text.append(title, node("p", "", group.detail));
      if (group.line) text.append(node("p", "ffmpeg-line", group.line));
      text.append(node("p", "advice", `→ ${group.advice}`));
      const list = node("div", "occurrences");
      for (const job of group.items) {
        const {name: item, type} = jobName(job), entry = node("div", "occurrence"), what = node("div", "occurrence-what");
        const time = node("time", "", when(job.created));
        time.dateTime = new Date(job.created).toISOString();
        what.append(node("b", "", item), node("span", "", [type, job.kind, userName(L.viewer(job, logs.playback)), job.result.lag && delay(job.result.lag)].filter(Boolean).join(" · ")));
        entry.append(what, time);
        list.append(entry);
      }
      row.append(mark(group.level), text, list);
      return row;
    });
    clearAndAppend($("errors"), rows.length ? rows : [empty(!result.checked && unread ? `The logs of ${span} could not be read.` :
      !result.checked ? `Nothing was converted or repackaged in ${span}.` :
      result.checked === 1 ? `No errors in the one conversion or repackaging of ${span}.` :
        `No errors in the ${result.checked} conversions and repackagings of ${span}.`)]);
    announce();
  }
  // One decimal says enough, except where it would read 1.0 or 0.0.
  const delay = ({speed, behind}) => `${speed.toFixed(speed >= .95 || speed < .1 ? 2 : 1)}× speed, ${behind < 90 ? `${Math.round(behind)} s` : `${Math.round(behind / 60)} min`} behind`;
  // Where people connect from: live sessions first, then the log of started sessions.
  async function refreshAddresses() {
    await locked("addresses", async () => {
      try {
        const log = await getJSON("/System/ActivityLog/Entries", {type: "SessionStarted", limit: 500});
        for (const [id, seen] of H.lastAddresses(log && log.Items)) rememberAddress(id, seen.ip, seen.stamp);
        state.started = Array.isArray(log?.Items) ? log.Items : [];
      } catch (_) { state.started ??= null; /* Keep what is already known; live sessions carry their own address. */ }
      if (state.users.length) renderUsers();
      renderHealth();
    });
    await resolveCountries();
  }
  function rememberAddress(userId, ip, stamp) {
    const id = H.sameId(userId);
    if (ip && stamp >= (state.addresses.get(id)?.stamp || 0)) state.addresses.set(id, {ip, stamp});
  }
  // Countries come from the GeoIP database on this server: no address leaves it.
  async function resolveCountries() {
    // Asked again during a lookup: run once more afterwards, for the addresses that came since.
    if (state.busy.has("countries")) { state.countriesAgain = true; return; }
    state.countriesAgain = false;
    await locked("countries", async () => {
      const wanted = new Set([...[...state.addresses.values()].map(seen => seen.ip),
        ...state.sessions.map(session => H.address(session && session.RemoteEndPoint)),
        ...signInRows().slice(0, SIGN_INS).map(row => row.ip), ...(recentFailures() || []).map(failure => failure.ip)]);
      let changed = false, missing = false;
      for (const ip of [...wanted].filter(ip => ip && H.network(ip) === "WAN" && !state.countries.has(ip)).slice(0, 40)) {
        const v6 = ip.includes(":");
        let country = null;
        try {
          country = H.country(await cockpit.spawn([v6 ? "/usr/bin/geoiplookup6" : "/usr/bin/geoiplookup",
            "-f", `/usr/share/GeoIP/${v6 ? "GeoIPv6" : "GeoIP"}.dat`, ip], {err: "message"}));
        } catch (_) { /* Not installed, or not readable. */ }
        if (!country) { missing = true; break; }
        state.countries.set(ip, country);
        changed = true;
      }
      if (missing || changed) state.geoipMissing = missing;
      $("geoip-note").hidden = !state.geoipMissing;
      if (changed) { renderUsers(); renderHealth(); renderSignIns(); }
    });
    if (state.countriesAgain) await resolveCountries();
  }
  function origin(ip, past) {
    if (!ip) return node("span", "muted", "—");
    const kind = H.network(ip), country = kind === "WAN" ? state.countries.get(ip) : null;
    const element = node("span", `origin${past ? " past" : ""}`);
    element.append(node("span", `badge${kind === "VPN" ? " vpn" : ""}`, country && country.code || kind), node("span", "", ip));
    return element;
  }
  function apiError(error) {
    if (error && error.problem === "timeout") return "Jellyfin is not answering. Check its service on the server.";
    if (error && error.status === 401) return "Jellyfin rejected the API key (HTTP 401).";
    if (error && error.status === 403) return "Jellyfin denied access (HTTP 403). Check the API key's permissions.";
    if (error && error.status === 404) return "A Jellyfin API endpoint is unavailable (HTTP 404). Check the server version.";
    return "Jellyfin API request failed. Check the server connection and journal or Cockpit diagnostics.";
  }
  /* A server that hangs accepts requests and never answers. Cockpit sets no time limit, and its bridge
   * keeps a thread for each request left unanswered. So every request has a limit, and once a probe
   * (the sessions) got no answer, nothing else is sent until a probe gets one. */
  async function ask(send, {limit = LIMIT, probe = false} = {}) {
    if (state.silent && !probe) throw Object.assign(Error("Jellyfin is not answering."), {problem: "timeout"});
    let late = false;
    const request = send(), timer = setTimeout(() => { late = true; request.close("timeout"); }, limit);
    try { return await request; } finally {
      clearTimeout(timer);
      if (probe) state.silent = late ? Date.now() : 0;
    }
  }
  async function getJSON(path, params, options) {
    // Read API calls never construct URLs containing credentials.
    const result = await state.api.get(path, params || {}, options);
    return JSON.parse(result);
  }
  async function locked(name, operation) {
    if (state.busy.has(name)) return;
    state.busy.add(name);
    try { await operation(); } finally { state.busy.delete(name); }
  }
  function renderSessions() {
    if (state.sessionsError) {
      $("playing-count").textContent = "Could not check";
      clearAndAppend($("playing"), [empty(state.sessionsError)]);
      renderUsers();
      return;
    }
    const entries = M.nowPlaying(state.sessions, state.config.active_within_seconds);
    $("playing-count").textContent = `${entries.length} active stream${entries.length === 1 ? "" : "s"}`;
    const cards = entries.map(entry => {
      const card = node("article", "playing-card");
      const details = node("div", "playing-details");
      const heading = node("div", "playing-title-row");
      const title = node("strong", "playing-item-title", entry.item);
      const audience = node("small", "playing-audience", `${entry.user} (${entry.device})`);
      heading.append(title, audience);
      details.append(heading);
      if (entry.progress !== null) {
        const bar = node("div", "progress");
        bar.setAttribute("role", "progressbar");
        bar.setAttribute("aria-valuenow", String(entry.progress));
        bar.setAttribute("aria-valuemin", "0");
        bar.setAttribute("aria-valuemax", "100");
        const fill = node("span");
        fill.style.width = `${entry.progress}%`;
        bar.append(fill); details.append(bar);
      }
      const metrics = node("div", "playback-line");
      // Status and stream properties share a single horizontally scrollable row.
      const status = entry.paused ? "Paused" : "Playing";
      const method = `${entry.method}${entry.progress === null ? "" : `: ${entry.progress}% complete`}`;
      const properties = [status, method, ...entry.quality.map(field => `${field.label} ${field.value}`)];
      properties.forEach((property, index) => {
        if (index) metrics.append(node("span", "playback-separator", "·"));
        metrics.append(node("span", "playback-metric", property));
      });
      details.append(metrics);
      const button = disconnectButton(entry);
      if (button) {
        const actions = node("div", "playing-action-row");
        actions.append(button);
        details.append(actions);
      }
      card.append(details); return card;
    });
    clearAndAppend($("playing"), cards.length ? cards : [empty("No active playback in the configured activity window.")]);
    if (state.streams !== entries.length) { state.streams = entries.length; renderHealth(); }
    renderUsers();
  }
  const userStatus = user => M.currentUserStatus(user, state.sessions, state.config.active_within_seconds);
  const lastSeenAt = user => Math.max(0, M.epoch(user.LastActivityDate),
    ...state.sessions.filter(s => s && String(s.UserId) === String(user.Id)).map(s => M.epoch(s.LastActivityDate)));
  // By default: playing, paused, then the most recently seen. "Never" stays last.
  const userSort = window.TableSort.create({id: "users", initial: "activity",
    onChange: () => { if (state.users.length) renderUsers(); }, columns: {
      name: {value: user => user.Name || null},
      activity: {value: user => {
        const live = {Playing: -2, Paused: -1}[userStatus(user)], seen = lastSeenAt(user);
        return live || (seen ? Math.max(0, Date.now() - seen) : null);
      }}
    }});
  // One entry per device with a recent session, the newest session of each.
  function connectedDevices(user) {
    const cutoff = Date.now() - state.config.active_within_seconds * 1000, devices = new Map();
    for (const s of state.sessions.filter(s => s && String(s.UserId) === String(user.Id) && s.IsActive !== false && M.lastSeen(s) >= cutoff)
      .sort((a, b) => M.lastSeen(b) - M.lastSeen(a))) {
      const key = deviceId(s) || `session ${s.Id}`;
      if (!devices.has(key)) devices.set(key, s);
    }
    return [...devices.values()];
  }
  function userTags(user) {
    const policy = user.Policy || {}, failed = Number(policy.InvalidLoginAttemptCount) || 0;
    return [policy.IsAdministrator && node("span", "tag", "Admin"), policy.IsDisabled && node("span", "tag", "Disabled"),
      failed > 0 && node("span", `tag${failed >= H.PER_ACCOUNT ? " bad" : ""}`, H.count(failed, "failed sign-in"))].filter(Boolean);
  }
  function renderUsers() {
    if (state.usersError) {
      $("users-count").textContent = "Could not check";
      clearAndAppend($("users"), [messageRow(state.usersError)]);
      return;
    }
    const rows = [];
    const ordered = userSort.sort([...state.users].sort((a, b) =>
      String(a.Name || "").localeCompare(String(b.Name || ""))));
    const column = (css, lines) => {
      const cell = node("td", css);
      cell.append(...lines.map(content => { const line = node("div", "device-line"); line.append(content); return line; }));
      return cell;
    };
    const dash = () => node("span", "muted", "—");
    for (const user of ordered) {
      const devices = connectedDevices(user), status = userStatus(user), lastSeen = lastSeenAt(user);
      const deviceName = s => String(s.DeviceName || s.Client || "Unknown device");
      for (const s of devices) rememberAddress(user.Id, H.address(s.RemoteEndPoint), M.epoch(s.LastActivityDate));
      const known = state.addresses.get(H.sameId(user.Id));
      const row = node("tr"), name = node("td", "user-name");
      name.append(node("span", "", user.Name || "Unnamed user"), ...userTags(user));
      // On a narrow screen these lines replace the Device and From columns.
      for (const s of devices) {
        const line = node("div", "narrow-only");
        line.append(node("div", "", deviceName(s)), origin(H.address(s.RemoteEndPoint)));
        name.append(line);
      }
      if (!devices.length && known) {
        const line = node("div", "narrow-only");
        line.append(origin(known.ip, true));
        name.append(line);
      }
      const live = status === "Playing" || status === "Paused";
      const activity = node("td", live ? `state-${status.toLowerCase()}` : "last-seen",
        live ? status : lastSeen ? relativeTime(new Date(lastSeen).toISOString()) : "Never");
      row.append(name, activity,
        column("wide-only", devices.length ? devices.map(s => node("span", "device-name", deviceName(s))) : [dash()]),
        column("wide-only", devices.length ? devices.map(s => origin(H.address(s.RemoteEndPoint))) : [origin(known && known.ip, true)]),
        column("session-action", devices.length ? devices.map(s => disconnectButton(s) || dash()) : [dash()]));
      rows.push(row);
    }
    clearAndAppend($("users"), rows.length ? rows : [messageRow("No users returned by Jellyfin.")]);
    $("users-count").textContent = `${number(state.users.length)} registered accounts`;
  }
  function messageRow(message) {
    const row = node("tr"), cell = node("td", "", message);
    cell.colSpan = 5;
    row.append(cell);
    return row;
  }
  function libraryRow(entry) {
    const row = node("div", "activity-row"), info = node("div", "activity-info");
    info.append(node("strong", "activity-title", entry.title), node("small", "activity-subtitle", entry.detail));
    const date = new Date(entry.stamp), time = node("time", "activity-time", relativeTime(date.toISOString()));
    time.dateTime = date.toISOString();
    row.append(node("span", "activity-kind", entry.kind), info, time);
    return row;
  }
  // Offer only the accounts whose history is queried; leave an open menu alone when nothing changed.
  function renderPlayedBy() {
    const users = state.users.slice(0, 30), select = $("played-by");
    if (!users.some(user => String(user.Id) === state.selectedUser)) state.selectedUser = "";
    const choices = [["", "Everyone"], ...users.map(user => [String(user.Id), String(user.Name || "Unnamed user")])];
    const signature = JSON.stringify(choices);
    if (renderPlayedBy.shown !== signature) {
      renderPlayedBy.shown = signature;
      select.replaceChildren(...choices.map(([value, label]) => {
        const option = node("option", "", label);
        option.value = value;
        return option;
      }));
    }
    select.value = state.selectedUser;
  }
  function renderLibrary() {
    renderPlayedBy();
    const show = (id, rows, message) => clearAndAppend($(id), rows.length ? rows.map(libraryRow) : [empty(message)]);
    show("played", M.playedRows(state.users, state.perUser, ROWS, state.selectedUser), "Nothing played yet.");
    show("added", M.addedRows(state.added, ROWS), state.addedError || "Nothing added yet.");
    const hints = [];
    if (state.userFailures) hints.push(`Playback data unavailable for ${H.count(state.userFailures, "user")}`);
    if (state.users.length > 30) hints.push("Playback queries limited to 30 users");
    if (state.addedError) hints.push("Some recently added media could not be read");
    $("library-note").textContent = hints.length ? hints.join(" · ") :
      "Last recorded play of each item, not a complete playback history.";
  }
  async function refreshSessions() {
    await locked("sessions", async () => {
      const failed = Boolean(state.sessionsError);
      try {
        const sessions = await getJSON("/Sessions", {activeWithinSeconds: state.config.active_within_seconds}, {probe: true});
        if (!Array.isArray(sessions)) throw Error("Invalid sessions payload");
        state.sessions = sessions; state.sessionsError = "";
        renderSessions(); setConnection("Connected", true);
        // Jellyfin is back: read the rest now, not at its next turn. A restart does it by itself.
        if (failed && state.restart !== "waiting") void refreshAll();
      } catch (error) {
        state.sessions = []; state.sessionsError = apiError(error);
        renderSessions(); setConnection("API unavailable", false);
        if (state.restart !== "waiting") warn(outage(error));
        // What was read before must not pass for the current state.
        if (!failed && state.restart !== "waiting") { void refreshUsers(); void refreshHealth(); void refreshLogs(); }
      }
    });
    if (!state.geoipMissing) await resolveCountries();
  }
  async function refreshUsers() {
    await locked("users", async () => {
      try {
        const users = await getJSON("/Users");
        if (!Array.isArray(users)) throw Error("Invalid users payload");
        state.users = users.filter(u => u && typeof u.Id === "string"); state.usersError = "";
        renderUsers(); renderLibrary();
      } catch (error) { state.usersError = apiError(error); renderUsers(); }
    });
  }
  async function refreshCounts() {
    await locked("counts", async () => {
      try {
        const counts = await getJSON("/Items/Counts");
        if (!counts || typeof counts !== "object") throw Error("Invalid counts payload");
        $("movies").textContent = number(counts.MovieCount);
        $("series").textContent = number(counts.SeriesCount);
        $("episodes").textContent = number(counts.EpisodeCount);
        $("albums").textContent = number(counts.AlbumCount);
        $("tracks").textContent = number(counts.SongCount);
      } catch (error) {
        // Do not present stale counts as current after a failed request.
        for (const id of ["movies", "series", "episodes", "albums", "tracks"]) $(id).textContent = "—";
      }
    });
  }
  async function refreshAdded() {
    await locked("added", async () => {
      const viewer = state.users.find(u => u.Policy && u.Policy.IsAdministrator) || state.users[0];
      if (!viewer) { state.added = []; state.addedError = "No user context for added media"; renderLibrary(); return; }
      // Separate queries: a new season must not hide the movies and albums added before it.
      const reports = await Promise.allSettled([["Movie", ROWS], ["MusicAlbum", ROWS], ["Episode", EPISODES]].map(([type, limit]) =>
        getJSON("/Items", {userId: viewer.Id, recursive: true, includeItemTypes: type, excludeLocationTypes: "Virtual",
          sortBy: "DateCreated", sortOrder: "Descending", fields: "DateCreated,ChildCount", limit})));
      const failed = reports.find(report => report.status === "rejected");
      state.added = reports.flatMap(report => report.status === "fulfilled" && Array.isArray(report.value?.Items) ? report.value.Items : []);
      state.addedError = failed ? apiError(failed.reason) : "";
      renderLibrary();
    });
  }
  async function refreshPlayed() {
    await locked("played", async () => {
      // Songs have their own query: an album must not push movies and episodes out.
      const jobs = state.users.slice(0, 30).flatMap(user => [["Movie,Episode", overallLimit()], ["Audio", TRACKS]]
        .map(([types, limit]) => ({id: String(user.Id), types, limit})));
      const collected = Object.create(null), failed = new Set();
      // Bound the number of concurrent requests; never request unbounded history.
      for (let i = 0; i < jobs.length; i += 3) {
        const batch = jobs.slice(i, i + 3);
        const reports = await Promise.allSettled(batch.map(job => getJSON("/Items", {
          userId: job.id, recursive: true, isPlayed: true, sortBy: "DatePlayed", sortOrder: "Descending",
          includeItemTypes: job.types, enableUserData: true, limit: job.limit
        })));
        reports.forEach((report, index) => {
          const {id} = batch[index];
          if (report.status === "fulfilled" && Array.isArray(report.value?.Items))
            collected[id] = [...(collected[id] || []), ...report.value.Items];
          else failed.add(id);
        });
      }
      state.perUser = collected;
      state.userFailures = failed.size;
      renderLibrary();
    });
  }
  async function refreshAll() {
    await refreshUsers();
    await Promise.allSettled([refreshSessions(), refreshHealth(), refreshLogs(), refreshBans(), refreshAddresses(), refreshCounts(), refreshAdded(), refreshPlayed()]);
  }
  // Starting, stopping and logs belong to Cockpit's Services page: link to it when the service is here.
  const SERVICE = "jellyfin.service";
  async function findService() {
    try {
      const found = await cockpit.spawn(["/usr/bin/systemctl", "show", SERVICE, "--property=LoadState", "--value"], {err: "message"});
      $("service").hidden = found.trim() !== "loaded";
    } catch (_) { /* No systemd: no link. */ }
    renderHealth();
  }
  // Read the settings and prepare the connection they describe. False when they can't be used: the notice says why.
  async function connect() {
    if (state.busy.has("connect")) return false;
    state.busy.add("connect");
    try {
      // Fail closed even for a privileged Cockpit user if the API-key file is not 0600 root:root.
      // stat reports symlink metadata (no -L), so links also fail this check.
      const missing = `${CONFIG} does not exist. The README says how to create it.`;
      let permissions;
      try {
        permissions = await cockpit.spawn(["/usr/bin/stat", "-c", "%u:%g %a", CONFIG], {superuser: "require", err: "message"});
      } catch (error) {
        // Without a problem of Cockpit's own, stat ran as root and failed: there is no such file.
        throw error && error.problem ? error : Error(missing);
      }
      if (permissions.trim() !== "0:0 600")
        throw Error(`${CONFIG} holds the API key and must belong to root:root with mode 0600.`);
      // The admin's root-only key is never stored in static assets or localStorage.
      const file = cockpit.file(CONFIG, {superuser: "require"});
      let content;
      try { content = await file.read(); } finally { file.close(); }
      if (content === null) throw Error(missing);
      const parsed = C.settings(C.parseToml(content));
      const former = state.config;
      state.config = M.validateConfig(parsed.settings);
      // Another jail's bans must not pass for this one's.
      if (former && former.jail !== state.config.jail) state.bans = null;
      // The URL and both security exceptions are validated before any key is sent.
      // Jellyfin's supported MediaBrowser authentication; the API key has
      // already been validated against characters unsafe in HTTP headers.
      const authorization = `MediaBrowser Client="Cockpit", Device="Cockpit", DeviceId="cockpit-jellyfin", Version="1.0", Token="${state.config.api_key}"`;
      const http = cockpit.http({...state.config.connection, headers: {Authorization: authorization}});
      // Jellyfin's base URL, if it has one, comes before every path.
      const {base} = state.config;
      state.api = {get: (path, params, options) => ask(() => http.get(base + path, params), options),
        request: options => ask(() => http.request({...options, path: base + options.path}))};
      $("source").textContent = `Jellyfin API at ${state.config.url}`;
      // Keep the key in memory only while the page is open.
      const securityNotices = [];
      if (!state.config.connection.tls && state.config.allow_insecure_connections &&
          !["127.0.0.1", "::1", "localhost"].includes(state.config.connection.address))
        securityNotices.push("Security warning: the Jellyfin API key is sent over unencrypted remote HTTP.");
      if (state.config.connection.tls && state.config.allow_untrusted_certificates)
        securityNotices.push("Security warning: Jellyfin TLS certificate validation is disabled.");
      setNotice([...parsed.warnings, ...securityNotices].join(" "));
      return true;
    } catch (error) {
      setConnection("Configuration required", false);
      // Nothing is known of Jellyfin any more: the page itself says what to correct.
      warn("");
      // Cockpit's errors have a problem. The others are this page's own: they say what to correct,
      // with a line number or a setting's name, and never repeat what the file contains.
      const problem = error && error.problem, reason = String(error && error.message || "Unknown error.");
      setNotice(problem ? /access-denied|authentication|authorized/.test(problem)
        ? "Administrator access is required to read the Jellyfin configuration." : `Cannot read ${CONFIG} (${problem}).`
        : reason.includes(CONFIG) ? reason : `Check ${CONFIG}: ${reason}`);
      return false;
    } finally { state.busy.delete("connect"); }
  }
  /* Cockpit loads this page at login, hidden, so that its menu can warn. Until the page is opened, the API key stays
   * in its file: only the address is read, to ask Jellyfin whether it answers, which needs no key. */
  const ADDRESS = "^[[:space:]]*(\\[[A-Za-z0-9_.-]+\\]|(url|allow_insecure_connections|allow_untrusted_certificates)[[:space:]]*=.*)";
  function untilOpened() {
    return new Promise(resolve => {
      let opened = false, due = 0;
      const check = async () => {
        if (opened || document.hidden || Date.now() < due) return;
        due = Infinity;
        const problem = await outside();
        due = Date.now() + (problem ? RETRY : ELSEWHERE);
        if (!opened && problem !== null) warn(problem);
      };
      const timer = setInterval(check, 60000);
      const change = () => {
        if (cockpit.hidden) return;
        opened = true;
        clearInterval(timer);
        cockpit.removeEventListener("visibilitychange", change);
        resolve();
      };
      cockpit.addEventListener("visibilitychange", change);
      void check();
    });
  }
  // What someone without the key can tell: "" when Jellyfin answers, else what is wrong; null when this page cannot ask.
  async function outside() {
    let options, base;
    try {
      const lines = await cockpit.spawn(["/usr/bin/grep", "-oE", ADDRESS, CONFIG], {superuser: "require", err: "message"});
      ({options, base} = M.connection(C.parseToml(lines).server || {}));
    } catch (_) { return null; }
    try {
      const http = cockpit.http(options);
      await ask(() => http.get(`${base}/health`));
      return "";
    } catch (error) { return outage(error, true); }
  }
  async function load() {
    // Without a working connection, the settings may have been corrected since they were read.
    if ((!state.api || state.sessionsError) && !await connect()) return;
    await refreshAll();
    schedule();
  }
  function schedule() {
    if (state.timers.length) return;
    const every = (seconds, due, ...tasks) => {
      let last = Date.now();
      const run = () => {
        /* Cockpit keeps a page loaded after leaving it. Only cockpit.hidden tells: document.hidden is about the browser's
         * tab. On another page of Cockpit, now and then is enough for the warning in the menu. */
        if (document.hidden || !due(Date.now() - last)) return;
        last = Date.now();
        for (const task of tasks) void task();
      };
      state.timers.push(setInterval(run, seconds * 1000));
      state.overdue.push(() => { if (Date.now() - last >= seconds * 1000) run(); });
    };
    // A server that hangs gets time before it is asked again.
    every(15, age => (!state.silent || Date.now() - state.silent >= RETRY) &&
      (!cockpit.hidden || age >= (state.sessionsError ? RETRY : ELSEWHERE)), refreshSessions);
    every(60, age => !cockpit.hidden || age >= ELSEWHERE, refreshUsers, refreshHealth, refreshLogs, refreshBans);
    every(300, () => !cockpit.hidden, refreshAddresses, refreshCounts, refreshAdded, refreshPlayed);
    // Back on the page: the sessions, and whatever missed its turn meanwhile.
    cockpit.addEventListener("visibilitychange", () => {
      if (cockpit.hidden) return;
      void refreshSessions();
      for (const run of state.overdue) run();
    });
  }
  async function initialLoad() {
    if (!window.cockpit || !M || !H || !L || !B || !C) { setNotice("Cockpit API unavailable."); setConnection("Unavailable", false); return; }
    // This makes Cockpit reload the page when administrator access is turned on or off.
    cockpit.permission({admin: true});
    // Cockpit tells a page that it is hidden right after it connects: by the first answer, this is known.
    try { await cockpit.user(); } catch (_) { /* Only the wait matters. */ }
    if (cockpit.hidden) await untilOpened();
    void findService();
    await load();
  }
  $("service").addEventListener("click", () => cockpit.jump(`/system/services#/${SERVICE}`, cockpit.transport?.host));
  $("errors-range").addEventListener("change", renderErrors);
  $("played-by").addEventListener("change", () => { state.selectedUser = $("played-by").value; renderLibrary(); });
  $("refresh").addEventListener("click", async () => {
    $("refresh").disabled = true;
    $("refresh").textContent = "Refreshing…";
    try {
      await load();
    } catch (error) {
      setNotice(`Refresh failed: ${error?.message || error?.problem || "unknown error"}`);
    } finally {
      $("refresh").disabled = false;
      $("refresh").textContent = "Refresh";
    }
  });
  window.addEventListener("pagehide", () => { for (const timer of state.timers) clearInterval(timer); });
  userSort.init();
  void initialLoad();
})();
