"use strict";
/* Pure view-model operations: no network calls, no mutable server state. */
(function (root) {
  function epoch(value) {
    const millis = Date.parse(value || "");
    // Jellyfin writes a date it doesn't have as the year 1.
    return millis > 0 ? millis : 0;
  }
  // When a session last played something, and when it last did anything.
  const lastPlayback = session => epoch(session.LastPlaybackCheckIn) || epoch(session.LastActivityDate);
  const lastSeen = session => Math.max(epoch(session.LastPlaybackCheckIn), epoch(session.LastActivityDate));
  function title(item) {
    if (!item || typeof item !== "object") return "Unknown item";
    if (item.Type !== "Episode") return String(item.Name || "Untitled");
    const s = Number.isInteger(item.ParentIndexNumber) ? String(item.ParentIndexNumber).padStart(2, "0") : "?";
    const e = Number.isInteger(item.IndexNumber) ? String(item.IndexNumber).padStart(2, "0") : "?";
    return `${item.SeriesName || "TV series"} · S${s}E${e} · ${item.Name || "Untitled"}`;
  }
  const episodeCode = item => {
    const part = (letter, value) => Number.isInteger(value) ? letter + String(value).padStart(2, "0") : `${letter}?`;
    return part("S", item.ParentIndexNumber) + part("E", item.IndexNumber);
  };
  const plural = (n, noun) => `${n} ${noun}${n === 1 ? "" : "s"}`;
  const join = (...parts) => parts.filter(Boolean).join(" · ");
  // Compilations read better under their album artist; a track's own artist is the fallback.
  const albumArtist = item => item.AlbumArtist || (Array.isArray(item.Artists) && item.Artists[0]) || "";
  // Latest play of each movie and episode, per user; songs count together as one album.
  function playedRows(users, perUser, limit, selectedId) {
    const rows = [];
    for (const user of users || []) {
      if (selectedId && String(user.Id) !== String(selectedId)) continue;
      const name = String(user.Name || "Unknown user"), seen = new Map();
      for (const item of perUser[String(user.Id)] || []) {
        const stamp = epoch(item && item.UserData && item.UserData.LastPlayedDate);
        if (!stamp || !item.Id) continue;
        const album = item.Type === "Audio" && (item.AlbumId || item.Album);
        const key = album ? `album ${album}` : `item ${item.Id}`;
        const known = seen.get(key);
        if (known) {
          known.items.add(String(item.Id));
          known.stamp = Math.max(known.stamp, stamp);
        } else seen.set(key, {item, album, stamp, items: new Set([String(item.Id)])});
      }
      for (const {item, album, stamp, items} of seen.values()) {
        const row = {userId: String(user.Id), stamp, kind: "Movie", title: String(item.Name || "Untitled"), detail: name};
        if (item.Type === "Audio") Object.assign(row, {kind: "Music", title: String((album && item.Album) || item.Name || "Untitled"),
          detail: join(albumArtist(item), album && plural(items.size, "track"), name)});
        else if (item.Type === "Episode") Object.assign(row, {kind: "TV", title: String(item.SeriesName || "TV series"),
          detail: join(name, episodeCode(item), item.Name)});
        rows.push(row);
      }
    }
    return rows.sort((a, b) => b.stamp - a.stamp || a.detail.localeCompare(b.detail)).slice(0, limit);
  }
  // Newest movies, albums and episodes. Episodes of a season added within a day share a row.
  function addedRows(items, limit) {
    const rows = [], seasons = new Map();
    const dated = (items || []).map(item => ({item, stamp: epoch(item && item.DateCreated)}))
      .filter(({stamp}) => stamp).sort((a, b) => b.stamp - a.stamp);
    for (const {item, stamp} of dated) {
      if (item.Type === "Episode") {
        const key = `${item.SeriesId || item.SeriesName} ${item.SeasonId || item.ParentIndexNumber}`;
        const batch = seasons.get(key);
        if (batch && batch.stamp - stamp < 86400000) {
          batch.episodes += 1;
          batch.detail = join(Number.isInteger(item.ParentIndexNumber) && `Season ${item.ParentIndexNumber}`, plural(batch.episodes, "episode"));
          continue;
        }
        const row = {kind: "TV", title: String(item.SeriesName || "TV series"), detail: join(episodeCode(item), item.Name), stamp, episodes: 1};
        seasons.set(key, row);
        rows.push(row);
      } else if (item.Type === "MusicAlbum") {
        rows.push({kind: "Music", title: String(item.Name || "Untitled"), stamp,
          detail: join(albumArtist(item), item.ChildCount > 0 && plural(item.ChildCount, "track")) || "Album"});
      } else rows.push({kind: "Movie", title: String(item.Name || "Untitled"), stamp, detail: String(item.ProductionYear || "Movie")});
    }
    return rows.slice(0, limit);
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
    // FFmpeg's own "fps=": the images it converts per second, not the frame rate of the video.
    const fps = Number(transcoding && t.Framerate);
    if (transcoding && t.Framerate != null && Number.isFinite(fps) && fps > 0)
      fields.push({label: "Conversion speed", value: `${Math.round(fps * 10) / 10} fps`});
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
      const observed = lastPlayback(s);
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
    const sessionsForUser = (sessions || []).filter(s => s && String(s.UserId) === String(user.Id) && s.IsActive !== false && lastSeen(s) >= cutoff);
    const playing = sessionsForUser.filter(s => s.NowPlayingItem && lastPlayback(s) >= cutoff);
    if (playing.some(s => !(s.PlayState && s.PlayState.IsPaused))) return "Playing";
    if (playing.length) return "Paused";
    return sessionsForUser.length ? "Recently active" : "Inactive";
  }
  function connectionOptions(urlValue, allowInsecure, allowUntrusted) {
    if (typeof urlValue !== "string" || !urlValue || urlValue !== urlValue.trim() ||
        /[\x00-\x1f\x7f]/.test(urlValue)) throw Error("Invalid Jellyfin URL.");
    let url;
    try { url = new URL(urlValue); } catch (_) { throw Error("Invalid Jellyfin URL."); }
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password ||
        !/^(?:\/[A-Za-z0-9._~-]+)*\/?$/.test(url.pathname) || url.search || url.hash)
      throw Error("Jellyfin URL must be an HTTP(S) server address, with Jellyfin's base URL if it has one, and no credentials or parameters.");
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
    return {options, base: url.pathname.replace(/\/$/, "")};
  }
  // Where to reach Jellyfin, without the API key.
  function connection(data) {
    for (const key of ["allow_insecure_connections", "allow_untrusted_certificates"])
      if (data[key] !== undefined && typeof data[key] !== "boolean")
        throw Error(`Invalid server.${key}; expected true or false.`);
    return connectionOptions(data.url, data.allow_insecure_connections === true, data.allow_untrusted_certificates === true);
  }
  function validateConfig(data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) throw Error("Invalid Jellyfin configuration object.");
    if (typeof data.api_key !== "string" || data.api_key.startsWith("REPLACE_") || !/^[a-zA-Z0-9_-]{16,256}$/.test(data.api_key))
      throw Error("Configure a valid Jellyfin API key in /etc/cockpit/cockpit-jellyfin.toml.");
    const {options, base} = connection(data);
    const allow_insecure_connections = data.allow_insecure_connections === true;
    const allow_untrusted_certificates = data.allow_untrusted_certificates === true;
    const active = data.active_within_seconds === undefined ? 300 : data.active_within_seconds;
    const limit = data.recent_limit === undefined ? 12 : data.recent_limit;
    if (!Number.isInteger(active) || active < 60 || active > 3600) throw Error("active_within_seconds must be 60–3600.");
    if (!Number.isInteger(limit) || limit < 3 || limit > 30) throw Error("recent_limit must be 3–30.");
    return {url: data.url, connection: options, base, allow_insecure_connections, allow_untrusted_certificates,
      api_key: data.api_key, active_within_seconds: active, recent_limit: limit, jail: data.jail || ""};
  }
  root.JellyfinModel = Object.freeze({epoch, lastSeen, title, playedRows, addedRows, nowPlaying, currentUserStatus, connection, validateConfig});
})(window);
