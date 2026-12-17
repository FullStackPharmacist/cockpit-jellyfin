"use strict";
/* Pure view-model operations: no network calls, no mutable server state. */
(function (root) {
  function epoch(value) {
    const millis = Date.parse(value || "");
    return Number.isFinite(millis) ? millis : 0;
  }
  function title(item) {
    if (!item || typeof item !== "object") return "Unknown item";
    if (item.Type !== "Episode") return String(item.Name || "Untitled");
    const s = Number.isInteger(item.ParentIndexNumber) ? String(item.ParentIndexNumber).padStart(2, "0") : "?";
    const e = Number.isInteger(item.IndexNumber) ? String(item.IndexNumber).padStart(2, "0") : "?";
    return `${item.SeriesName || "TV series"} · S${s}E${e} · ${item.Name || "Untitled"}`;
  }
  function playedRows(users, perUser, limit, selectedId) {
    const out = [];
    for (const user of users || []) {
      if (selectedId && String(user.Id) !== String(selectedId)) continue;
      const seen = new Set();
      for (const item of perUser[String(user.Id)] || []) {
        const last = item && item.UserData && item.UserData.LastPlayedDate;
        const when = epoch(last);
        if (!when || !item.Id || seen.has(String(item.Id))) continue;
        seen.add(String(item.Id));
        out.push({ userId: String(user.Id), userName: String(user.Name || "Unknown user"),
          itemId: String(item.Id), name: title(item), lastPlayed: last, stamp: when });
      }
    }
    out.sort((a, b) => b.stamp - a.stamp || a.userName.localeCompare(b.userName));
    return out.slice(0, limit);
  }
  const codec = value => typeof value === "string" && value.trim() ? value.trim().toUpperCase() : null;
  const dimension = (width, height) => Number.isInteger(width) && Number.isInteger(height) &&
    width > 0 && height > 0 ? `${width}×${height}` : null;
  function sourceStreams(item, mediaSourceId) {
    const sources = Array.isArray(item.MediaSources) ? item.MediaSources : [];
    const selected = sources.find(s => s && mediaSourceId && s.Id === mediaSourceId) || sources[0];
    if (selected && Array.isArray(selected.MediaStreams)) return selected.MediaStreams;
    return Array.isArray(item.MediaStreams) ? item.MediaStreams : [];
  }
  function playbackQuality(session) {
    const t = session.TranscodingInfo;
    const transcoding = t && typeof t === "object";
    const streams = sourceStreams(session.NowPlayingItem || {}, session.PlayState && session.PlayState.MediaSourceId);
    const video = streams.find(s => s && s.Type === "Video");
    const audio = streams.find(s => s && s.Type === "Audio");
    const inputVideo = codec(video && video.Codec);
    const inputAudio = codec(audio && audio.Codec);
    const outputVideo = codec(transcoding && t.VideoCodec);
    const outputAudio = codec(transcoding && t.AudioCodec);
    const fields = [];
    // Missing input metadata is common in Sessions responses; don't invent it.
    if (inputVideo || outputVideo) fields.push({label: "Video", value:
      inputVideo && outputVideo && !(transcoding && t.IsVideoDirect) ? `${inputVideo} → ${outputVideo}` :
      outputVideo || inputVideo});
    if (inputAudio || outputAudio) fields.push({label: "Audio", value:
      inputAudio && outputAudio && !(transcoding && t.IsAudioDirect) ? `${inputAudio} → ${outputAudio}` :
      outputAudio || inputAudio});
    const inputResolution = dimension(video && video.Width, video && video.Height);
    const outputResolution = dimension(transcoding && t.Width, transcoding && t.Height);
    if (inputResolution || outputResolution) fields.push({label: "Resolution", value:
      inputResolution && outputResolution ? `${inputResolution} → ${outputResolution}` :
      `${inputResolution || outputResolution}${outputResolution && !inputResolution ? " output" : ""}`});
    const fps = Number(transcoding && t.Framerate);
    if (transcoding && t.Framerate != null && Number.isFinite(fps) && fps > 0)
      fields.push({label: "Output frame rate", value: `${Math.round(fps * 10) / 10} fps`});
    if (transcoding && Array.isArray(t.TranscodeReasons) && t.TranscodeReasons.length) {
      const reasons = t.TranscodeReasons.filter(r => typeof r === "string" && r.length < 70).slice(0, 3)
        .map(r => r.replace(/([a-z])([A-Z])/g, "$1 $2")).join(", ");
      if (reasons) fields.push({label: "Reason", value: reasons});
    }
    if (transcoding && typeof t.HardwareAccelerationType === "string" && t.HardwareAccelerationType &&
        t.HardwareAccelerationType.toLowerCase() !== "none")
      fields.push({label: "Acceleration", value: t.HardwareAccelerationType});
    return fields;
  }
  function nowPlaying(sessions, activeSeconds, now) {
    const cutoff = (now || Date.now()) - activeSeconds * 1000;
    return (Array.isArray(sessions) ? sessions : []).filter(s => {
      if (!s || !s.NowPlayingItem || s.IsActive === false) return false;
      const observed = epoch(s.LastPlaybackCheckIn || s.LastActivityDate);
      return observed && observed >= cutoff;
    }).map(s => {
      const item = s.NowPlayingItem;
      const duration = Number(item.RunTimeTicks) || 0;
      const position = Number(s.PlayState && s.PlayState.PositionTicks) || 0;
      const progress = duration > 0 ? Math.max(0, Math.min(100, Math.round(100 * position / duration))) : null;
      const paused = Boolean(s.PlayState && s.PlayState.IsPaused);
      const transcode = s.TranscodingInfo;
      return { user: String(s.UserName || "Unknown user"), device: String(s.DeviceName || s.Client || "Unknown device"),
        DeviceId: s.DeviceId, UserName: s.UserName, DeviceName: s.DeviceName, Client: s.Client, IsActive: s.IsActive,
        item: title(item), paused, progress,
        method: transcode ? "Transcoding" : ({DirectPlay: "Direct play", DirectStream: "Direct stream",
          Transcode: "Transcoding"}[s.PlayState && s.PlayState.PlayMethod] || "Playback"),
        quality: playbackQuality(s) };
    });
  }
  function currentUserStatus(user, sessions, activeSeconds, now) {
    const cutoff = (now || Date.now()) - activeSeconds * 1000;
    const sessionsForUser = (sessions || []).filter(s => s && String(s.UserId) === String(user.Id) && s.IsActive !== false &&
      epoch(s.LastPlaybackCheckIn || s.LastActivityDate) >= cutoff);
    if (sessionsForUser.some(s => s.NowPlayingItem && !(s.PlayState && s.PlayState.IsPaused))) return "Playing";
    if (sessionsForUser.some(s => s.NowPlayingItem)) return "Paused";
    return sessionsForUser.length ? "Recently active" : "Inactive";
  }
  function connectionOptions(urlValue, allowInsecure, allowUntrusted) {
    if (typeof urlValue !== "string" || !urlValue || urlValue !== urlValue.trim() ||
        /[\x00-\x1f\x7f]/.test(urlValue)) throw Error("Invalid Jellyfin URL.");
    let url;
    try { url = new URL(urlValue); } catch (_) { throw Error("Invalid Jellyfin URL."); }
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash)
      throw Error("Jellyfin URL must be an HTTP(S) server address without credentials, paths, or parameters.");
    // Cockpit's address option expects an unbracketed IPv6 literal.
    const host = url.hostname.startsWith("[") && url.hostname.endsWith("]") ? url.hostname.slice(1, -1) : url.hostname;
    const loopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
    if (url.protocol === "http:" && !loopback && !allowInsecure)
      throw Error("Remote HTTP requires server.allow_insecure_connections = true.");
    const port = url.port ? Number(url.port) : (url.protocol === "https:" ? 443 : 80);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("Invalid Jellyfin URL port.");
    const options = {address: host, port};
    // Explicit validation is needed: Cockpit does not validate local TLS by default.
    if (url.protocol === "https:") options.tls = {validate: !allowUntrusted};
    return options;
  }
  function validateConfig(data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) throw Error("Invalid Jellyfin configuration object.");
    if (typeof data.api_key !== "string" || data.api_key.startsWith("REPLACE_") || !/^[a-zA-Z0-9_-]{16,256}$/.test(data.api_key))
      throw Error("Configure a valid Jellyfin API key in /etc/cockpit/jellyfin.toml.");
    for (const key of ["allow_insecure_connections", "allow_untrusted_certificates"])
      if (data[key] !== undefined && typeof data[key] !== "boolean")
        throw Error(`Invalid server.${key}; expected true or false.`);
    const allow_insecure_connections = data.allow_insecure_connections === true;
    const allow_untrusted_certificates = data.allow_untrusted_certificates === true;
    const connection = connectionOptions(data.url, allow_insecure_connections, allow_untrusted_certificates);
    const active = data.active_within_seconds === undefined ? 300 : data.active_within_seconds;
    const limit = data.recent_limit === undefined ? 12 : data.recent_limit;
    if (!Number.isInteger(active) || active < 60 || active > 3600) throw Error("active_within_seconds must be 60–3600.");
    if (!Number.isInteger(limit) || limit < 3 || limit > 30) throw Error("recent_limit must be 3–30.");
    return {url: data.url, connection, allow_insecure_connections, allow_untrusted_certificates,
      api_key: data.api_key, active_within_seconds: active, recent_limit: limit};
  }
  root.JellyfinModel = Object.freeze({epoch, title, playedRows, nowPlaying, currentUserStatus, validateConfig});
})(window);
