"use strict";
/* Read-mostly Jellyfin dashboard: GETs plus explicit per-device revocation. */
(function () {
  const M = window.JellyfinModel;
  const $ = id => document.getElementById(id);
  const state = {config: null, api: null, users: [], sessions: [], perUser: Object.create(null),
    latest: [], counts: null, activityFilter: "all", selectedUser: null,
    serverInfo: null, refreshedAt: null, latestError: "", userFailures: [], busy: new Set(),
    pendingDevices: new Set(), timers: []};
  // Bound API queries independently of the five-row, scrollbar-free activity viewport.
  const overallLimit = () => Math.max(10, Math.min(15, state.config.recent_limit));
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
  function clearAndAppend(target, nodes) {
    target.replaceChildren(...nodes);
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
      !/[\x00-\x1f\x7f]/.test(id) && id !== "nas-jellyfin" ? id : null;
  }
  function disconnectButton(session) {
    const id = deviceId(session);
    if (!id || !state.api) return null;
    const button = node("button", "disconnect-button", "Disconnect");
    const label = `${session.UserName || "User"} (${session.DeviceName || session.Client || "device"})`;
    button.type = "button";
    button.title = `Revoke the Jellyfin device access for ${label}`;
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
      // This is the sole write operation. The empty body is required by cockpit.http.request().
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
    const updated = state.refreshedAt ? `Updated ${state.refreshedAt.toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"})}` : "Not updated";
    $("server-meta").textContent = `${name} · ${version} · ${health} · ${updated}`;
  }
  function setConnection(label, online) {
    $("connection").textContent = label;
    $("connection").className = `connection-status ${online ? "online" : "offline"}`;
    if (online) state.refreshedAt = new Date();
    renderServerMeta(online);
  }
  async function refreshServer() {
    try {
      const info = await getJSON("/System/Info");
      if (!info || typeof info !== "object") throw Error("Invalid system information");
      state.serverInfo = {ServerName: info.ServerName, Version: info.Version};
    } catch (_) { state.serverInfo = null; }
    renderServerMeta($("connection").classList.contains("online"));
  }
  function apiError(error) {
    if (error && error.status === 401) return "Jellyfin rejected the API key (HTTP 401).";
    if (error && error.status === 403) return "Jellyfin denied access (HTTP 403). Check the API key's permissions.";
    if (error && error.status === 404) return "A Jellyfin API endpoint is unavailable (HTTP 404). Check the server version.";
    return "Jellyfin API request failed. Check the server connection and journal or Cockpit diagnostics.";
  }
  async function getJSON(path, params) {
    // Read API calls never construct URLs containing credentials.
    const result = await state.api.get(path, params || {});
    return JSON.parse(result);
  }
  async function locked(name, operation) {
    if (state.busy.has(name)) return;
    state.busy.add(name);
    try { await operation(); } finally { state.busy.delete(name); }
  }
  function renderSessions() {
    const entries = M.nowPlaying(state.sessions, state.config.active_within_seconds);
    $("playing-count").textContent = `${entries.length} active stream${entries.length === 1 ? "" : "s"}`;
    const cards = entries.map(entry => {
      const card = node("article", "playing-card");
      card.append(node("div", "art-placeholder", "▶"));
      const details = node("div", "playing-details");
      const heading = node("div", "playing-title-row");
      const title = node("strong", "playing-item-title", entry.item);
      title.title = entry.item;
      const audience = node("small", "playing-audience", `${entry.user} (${entry.device})`);
      audience.title = `${entry.user} (${entry.device})`;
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
        const metric = node("span", "playback-metric", property);
        metric.title = property;
        metrics.append(metric);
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
    renderUsers();
  }
  const STATUS_RANK = {Playing: 0, Paused: 1, "Recently active": 2, Inactive: 3};
  const userStatus = user => M.currentUserStatus(user, state.sessions, state.config.active_within_seconds);
  const lastSeenAt = user => Math.max(0, M.epoch(user.LastActivityDate),
    ...state.sessions.filter(s => s && String(s.UserId) === String(user.Id)).map(s => M.epoch(s.LastActivityDate)));
  // By default: by status. "Last seen" shows an age, so the smallest age comes first.
  const userSort = window.TableSort.create({id: "users", initial: "status",
    onChange: () => { if (state.users.length) renderUsers(); }, columns: {
      name: {value: user => user.Name || null},
      status: {value: user => STATUS_RANK[userStatus(user)]},
      seen: {value: user => -lastSeenAt(user) || null}
    }});
  function renderUsers() {
    const cutoff = Date.now() - state.config.active_within_seconds * 1000;
    const rows = [];
    const ordered = userSort.sort([...state.users].sort((a, b) =>
      M.epoch(b.LastActivityDate) - M.epoch(a.LastActivityDate) ||
      String(a.Name || "").localeCompare(String(b.Name || ""))));
    for (const user of ordered) {
      const sessions = state.sessions.filter(s => s && String(s.UserId) === String(user.Id) &&
        s.IsActive !== false && M.epoch(s.LastPlaybackCheckIn || s.LastActivityDate) >= cutoff);
      const status = userStatus(user), lastSeen = lastSeenAt(user);
      const row = node("tr");
      row.append(node("td", "user-name", user.Name || "Unnamed user"));
      const reported = status === "Inactive" ? (lastSeen ? "No recent session" : "Never active") : status;
      row.append(node("td", status === "Playing" ? "state-playing" :
        status === "Paused" ? "state-paused" : "", reported));
      const last = node("td", "last-seen", lastSeen ? relativeTime(new Date(lastSeen).toISOString()) : "Never");
      if (lastSeen) last.title = new Date(lastSeen).toLocaleString();
      row.append(last);
      const action = node("td", "session-action");
      const byDevice = new Map();
      for (const session of sessions) {
        const id = deviceId(session);
        if (id && !byDevice.has(id)) byDevice.set(id, session);
      }
      for (const session of byDevice.values()) {
        const wrapper = node("span", "user-device-action");
        if (byDevice.size > 1) wrapper.append(node("span", "device-name", String(session.DeviceName || session.Client || "Device")));
        wrapper.append(disconnectButton(session));
        action.append(wrapper);
      }
      if (!byDevice.size) action.append(node("span", "muted", "—"));
      row.append(action);
      rows.push(row);
    }
    clearAndAppend($("users"), rows.length ? rows : [(() => {
      const row = node("tr"), cell = node("td", "", "No users returned by Jellyfin.");
      cell.colSpan = 4; row.append(cell); return row;
    })()]);
    $("users-count").textContent = `${number(state.users.length)} registered accounts`;
  }
  function renderActivity() {
    const played = state.activityFilter === "played";
    $("activity-played-controls").hidden = !played;
    for (const name of ["all", "played", "added"])
      $(`activity-${name}`).setAttribute("aria-pressed", String(state.activityFilter === name));
    // Render one button per queried account beside Overall; no second-level By user toggle.
    // The API history query is capped at 30 accounts, so do not offer unqueried accounts.
    const users = state.users.slice(0, 30);
    if (state.selectedUser !== null && !users.some(user => String(user.Id) === state.selectedUser))
      state.selectedUser = null;
    const overall = $("played-overall");
    overall.setAttribute("aria-pressed", String(state.selectedUser === null));
    const choices = users.map(user => {
      const button = node("button", "played-user-choice", user.Name || "Unnamed user");
      const id = String(user.Id);
      button.type = "button";
      button.title = String(user.Name || "Unnamed user");
      button.setAttribute("aria-pressed", String(state.selectedUser === id));
      button.addEventListener("click", () => { state.selectedUser = id; renderActivity(); });
      return button;
    });
    $("activity-played-scope").replaceChildren(overall, ...choices);
    const limit = 5; // Filters occupy a compact second heading row, not an activity slot.
    const selected = played ? state.selectedUser : null;
    const playback = M.playedRows(state.users, state.perUser, overallLimit(), selected)
      .map(row => ({kind: "played", title: row.name, subtitle: `Played by ${row.userName}`,
        date: row.lastPlayed, stamp: row.stamp}));
    const added = state.latest.map(item => ({kind: "added", title: M.title(item),
      subtitle: `Added to ${item.Type === "Episode" ? "TV series" : item.Type === "Movie" ? "Movies" : "library"}`,
      date: item.DateCreated, stamp: M.epoch(item.DateCreated)}));
    const events = (state.activityFilter === "played" ? playback :
      state.activityFilter === "added" ? added : [...playback, ...added])
      .filter(event => event.stamp > 0).sort((a, b) => b.stamp - a.stamp).slice(0, limit);
    const entries = events.map(event => {
      const row = node("div", "activity-row");
      const symbol = node("span", "activity-symbol", event.kind === "played" ? "▶" : "+");
      symbol.setAttribute("aria-label", event.kind === "played" ? "Played" : "Added");
      const info = node("div", "activity-info");
      const title = node("strong", "activity-title", event.title);
      title.title = event.title;
      info.append(title, node("small", "activity-subtitle", event.subtitle));
      const time = node("time", "activity-time", relativeTime(event.date));
      time.dateTime = event.date;
      time.title = new Date(event.stamp).toLocaleString();
      row.append(symbol, info, time);
      return row;
    });
    clearAndAppend($("activity"), entries.length ? entries : [empty("No matching media activity available.")]);
    const hints = [];
    if (state.userFailures.length) hints.push(`Playback data unavailable for ${state.userFailures.length} user(s)`);
    if (state.users.length > 30) hints.push("Playback queries limited to 30 users");
    if (state.latestError) hints.push(state.latestError);
    $("activity-note").textContent = hints.length ? hints.join(" · ") :
      "Last recorded play per user/item; not a complete playback event history.";
  }
  async function refreshSessions() {
    await locked("sessions", async () => {
      try {
        const sessions = await getJSON("/Sessions", {activeWithinSeconds: state.config.active_within_seconds});
        if (!Array.isArray(sessions)) throw Error("Invalid sessions payload");
        state.sessions = sessions; renderSessions(); setConnection("Connected", true);
      } catch (error) {
        state.sessions = [];
        setConnection("API unavailable", false);
        clearAndAppend($("playing"), [empty(apiError(error))]);
        renderUsers();
      }
    });
  }
  async function refreshUsers() {
    await locked("users", async () => {
      try {
        const users = await getJSON("/Users");
        if (!Array.isArray(users)) throw Error("Invalid users payload");
        state.users = users.filter(u => u && typeof u.Id === "string");
        renderUsers(); renderActivity();
      } catch (error) { clearAndAppend($("users"), [(() => {const row=node("tr");const cell=node("td", "", apiError(error));cell.colSpan=4;row.append(cell);return row;})()]); }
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
  async function refreshLatest() {
    await locked("latest", async () => {
      const viewer = state.users.find(u => u.Policy && u.Policy.IsAdministrator) || state.users[0];
      if (!viewer) { state.latest = []; state.latestError = "No user context for added media"; renderActivity(); return; }
      try {
        const data = await getJSON("/Items/Latest", {userId: viewer.Id, limit: 10,
          includeItemTypes: "Movie,Episode", groupItems: false, fields: "DateCreated"});
        if (!Array.isArray(data)) throw Error("Invalid latest media payload");
        state.latest = data;
        state.latestError = "";
      } catch (error) { state.latest = []; state.latestError = apiError(error); }
      renderActivity();
    });
  }
  async function refreshPlayed() {
    await locked("played", async () => {
      const people = state.users.slice(0, 30);
      if (!people.length) { renderActivity(); return; }
      const collected = Object.create(null);
      const failures = [];
      // Bound the number of concurrent requests; never request unbounded history.
      for (let i = 0; i < people.length; i += 3) {
        const batch = people.slice(i, i + 3);
        const reports = await Promise.allSettled(batch.map(u => getJSON("/Items", {
          userId: u.Id, recursive: true, isPlayed: true, sortBy: "DatePlayed", sortOrder: "Descending",
          includeItemTypes: "Movie,Episode", enableUserData: true, limit: overallLimit()
        })));
        reports.forEach((report, index) => {
          const id = String(batch[index].Id);
          if (report.status === "fulfilled" && report.value && Array.isArray(report.value.Items))
            collected[id] = report.value.Items;
          else failures.push(id);
        });
      }
      state.perUser = collected;
      state.userFailures = failures;
      renderActivity();
    });
  }
  async function initialLoad() {
    if (!window.cockpit || !M || !window.JellyfinConfig) { setNotice("Cockpit API unavailable."); setConnection("Unavailable", false); return; }
    try {
      // Fail closed even for a privileged Cockpit user if the API-key file is not 0600 root:root.
      // stat reports symlink metadata (no -L), so links also fail this check.
      const permissions = await cockpit.spawn(["/usr/bin/stat", "-c", "%u:%g %a",
        "/etc/cockpit/jellyfin.toml"], {superuser: "require", err: "message"});
      if (permissions.trim() !== "0:0 600") throw Error("Unsafe configuration ownership or permissions (expected root:root 0600).");
      // The admin's root-only key is never stored in static assets or localStorage.
      const file = cockpit.file("/etc/cockpit/jellyfin.toml", {superuser: "require"});
      let content;
      try { content = await file.read(); } finally { file.close(); }
      if (content === null) throw Error("Missing /etc/cockpit/jellyfin.toml.");
      const parsed = window.JellyfinConfig.settings(window.JellyfinConfig.parseToml(content));
      state.config = M.validateConfig(parsed.settings);
      // The URL and both security exceptions are validated before any key is sent.
      // Jellyfin's supported MediaBrowser authentication; the API key has
      // already been validated against characters unsafe in HTTP headers.
      const authorization = `MediaBrowser Client="Cockpit", Device="NAS", DeviceId="nas-jellyfin", Version="1.0", Token="${state.config.api_key}"`;
      state.api = cockpit.http({...state.config.connection, headers: {Authorization: authorization}});
      // Keep the key in memory only while the page is open.
      const securityNotices = [];
      if (!state.config.connection.tls && state.config.allow_insecure_connections &&
          !["127.0.0.1", "::1", "localhost"].includes(state.config.connection.address))
        securityNotices.push("Security warning: the Jellyfin API key is sent over unencrypted remote HTTP.");
      if (state.config.connection.tls && state.config.allow_untrusted_certificates)
        securityNotices.push("Security warning: Jellyfin TLS certificate validation is disabled.");
      setNotice([...parsed.warnings, ...securityNotices].join(" "));
    } catch (error) {
      setConnection("Configuration required", false);
      const reason = String(error && error.message || "");
      const message = error && /access-denied|permission/i.test(String(error.problem || reason))
        ? "Administrator access is required to read the Jellyfin configuration."
        : (/^(?:Invalid Jellyfin URL|Jellyfin URL must|Remote HTTP requires|Invalid server\.)/.test(reason)
          ? reason : (/config|api key|active_within|recent_limit|missing|json/i.test(reason)
            ? "Check /etc/cockpit/jellyfin.toml and its API key (root-only file)." : "Cannot load Jellyfin configuration."));
      setNotice(message); return;
    }
    await refreshUsers();
    await Promise.allSettled([refreshSessions(), refreshServer(), refreshCounts(), refreshLatest(), refreshPlayed()]);
    state.timers.push(setInterval(() => { if (!document.hidden) void refreshSessions(); }, 15000));
    state.timers.push(setInterval(() => { if (!document.hidden) void refreshUsers(); }, 60000));
    state.timers.push(setInterval(() => { if (!document.hidden) void refreshPlayed(); }, 300000));
    state.timers.push(setInterval(() => { if (!document.hidden) { void refreshServer(); void refreshCounts(); void refreshLatest(); } }, 300000));
  }
  for (const mode of ["all", "played", "added"])
    $(`activity-${mode}`).addEventListener("click", () => { state.activityFilter = mode; renderActivity(); });
  $("played-overall").addEventListener("click", () => { state.selectedUser = null; renderActivity(); });
  $("refresh").addEventListener("click", async () => {
    if (!state.api) return;
    $("refresh").disabled = true;
    $("refresh").textContent = "Refreshing…";
    try {
      await refreshUsers();
      await Promise.allSettled([refreshSessions(), refreshServer(), refreshCounts(), refreshLatest(), refreshPlayed()]);
    } catch (error) {
      setNotice(`Refresh failed: ${error?.message || error?.problem || "unknown error"}`);
    } finally {
      $("refresh").disabled = false;
      $("refresh").textContent = "Refresh";
    }
  });
  document.addEventListener("visibilitychange", () => { if (!document.hidden && state.api) void refreshSessions(); });
  window.addEventListener("pagehide", () => { for (const timer of state.timers) clearInterval(timer); });
  userSort.init();
  void initialLoad();
})();
