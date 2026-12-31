"use strict";
/* Jellyfin's own logs, read through its API: failed conversions, and the server log's
 * request and database errors. Nothing here reads files or knows about the page.
 *
 * The FFmpeg failure patterns are adapted from Jellyfin-Transcoding-Diag
 * (https://github.com/phillipstr/Jellyfin-Transcoding-Diag), under this licence:
 *
 *   MIT License
 *   Copyright (c) 2026 Jellyfin-Transcoding-Diag contributors
 *
 *   Permission is hereby granted, free of charge, to any person obtaining a copy
 *   of this software and associated documentation files (the "Software"), to deal
 *   in the Software without restriction, including without limitation the rights
 *   to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 *   copies of the Software, and to permit persons to whom the Software is
 *   furnished to do so, subject to the following conditions:
 *
 *   The above copyright notice and this permission notice shall be included in all
 *   copies or substantial portions of the Software.
 *
 *   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 *   IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 *   FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 *   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 *   LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 *   OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 *   SOFTWARE.
 */
(function (root) {
  const DAY = 86400000;
  // A safety limit only: a home server's logs are far smaller.
  const MAX_BYTES = 20 * 1024 * 1024;
  // Three failures with the same cause turn it red.
  const REPEATED = 3;
  const KINDS = {Transcode: "Conversion", Remux: "Repackaging", DirectStream: "Audio conversion"};
  const FFMPEG = /^FFmpeg\.(Transcode|Remux|DirectStream)-(\d{4})-(\d\d)-(\d\d)_(\d\d)-(\d\d)-(\d\d)_([0-9a-f]*)_[0-9a-z]+\.log$/i;
  const epoch = value => { const t = Date.parse(value || ""); return Number.isFinite(t) ? t : 0; };
  const brief = (text, size = 240) => {
    const line = String(text || "").replace(/\s+/g, " ").trim();
    return line.length > size ? `${line.slice(0, size - 1)}…` : line;
  };

  // The log list, split into one file per FFmpeg job and the server's own logs.
  function files(list) {
    const ffmpeg = [], main = [];
    for (const file of Array.isArray(list) ? list : []) {
      const name = file && typeof file.Name === "string" ? file.Name : "";
      if (!name || /[\\/]/.test(name)) continue;
      const size = Number(file.Size) || 0, modified = epoch(file.DateModified);
      const job = FFMPEG.exec(name);
      if (job) {
        const [, kind, y, mo, d, h, mi, s, id] = job;
        const created = epoch(file.DateCreated) || new Date(+y, mo - 1, +d, +h, +mi, +s).getTime();
        ffmpeg.push({name, kind: KINDS[kind], size, created, modified: modified || created, id: id.toLowerCase()});
      } else if (/\.(log|txt)$/i.test(name) && !/^(FFmpeg\.|upload_)/i.test(name)) {
        // "upload_…" is an app's own log, sent by someone signed in: not the server's word.
        main.push({name, size, created: epoch(file.DateCreated), modified});
      }
    }
    return {ffmpeg, main};
  }

  const p = (...patterns) => patterns.map(pattern => new RegExp(pattern, "i"));
  const HW_ADVICE = {
    vaapi: "Check that the jellyfin user can use /dev/dri (usually through the render group), then restart Jellyfin.",
    qsv: "Check that the jellyfin user can use /dev/dri and that Intel's media driver is installed, then restart Jellyfin.",
    nvenc: "Check that the NVIDIA driver is loaded: nvidia-smi should list the card."
  };
  // Most specific first: the first cause found is the one shown.
  const CAUSES = [
    {key: "hwaccel", title: "The graphics card could not be used",
      detail: "FFmpeg could not start hardware acceleration.",
      advice: hw => HW_ADVICE[hw] || "Check the graphics driver, or set hardware acceleration to None in Jellyfin to confirm it is the cause.",
      patterns: p("Failed to initiali[sz]e VAAPI connection", "No VA display found for device", "Device creation failed",
        "Failed to set value .* for option 'init_hw_device'", "Error creating a MFX session",
        "Error initializing an internal MFX session", "Cannot load libcuda", "Cannot load libnvidia-encode",
        "CUDA_ERROR_NO_DEVICE", "No capable devices found", "hwaccel initialisation returned error")},
    {key: "nvenc-driver", title: "The NVIDIA driver is too old",
      detail: "It doesn't support the version of NVENC that this FFmpeg needs.",
      advice: "Update the NVIDIA driver.", patterns: p("Driver does not support the required nvenc API version")},
    {key: "nvenc-sessions", title: "The graphics card refused another conversion",
      detail: "NVIDIA cards limit how many conversions run at once, and running out of video memory has the same effect.",
      advice: "Check how many conversions run at the same time, or update the driver.",
      patterns: p("OpenEncodeSessionEx failed", "out of memory \\(10\\)")},
    {key: "encoder", title: "The requested format cannot be produced",
      detail: "FFmpeg could not start the encoder for this codec, profile or bit depth.",
      advice: "In Jellyfin's transcoding settings, turn off HEVC or AV1 encoding if your graphics card can't produce them.",
      patterns: p("Error while opening encoder", "Unknown encoder", "Encoder not found", "10 bit encode not supported",
        "doesn't support required NVENC features", "No usable encoding profile found")},
    {key: "decoder", title: "The video's format cannot be read",
      detail: "Neither the graphics card nor FFmpeg could decode this codec or profile.",
      advice: "In Jellyfin's transcoding settings, untick this codec under hardware decoding.",
      patterns: p("Decoder \\(codec \\S+\\) not found", "Your platform doesn't support hardware accelerated \\S+ decoding",
        "No support for codec \\S+ profile")},
    {key: "tonemap", title: "HDR could not be converted for this screen",
      detail: "Tone mapping needs OpenCL or CUDA, and FFmpeg could not use either.",
      advice: "Install the OpenCL runtime for your graphics card, or turn off tone mapping in Jellyfin.",
      patterns: p("No such filter: 'tonemap_\\w+'", "Error initializing filter 'tonemap_\\w+'", "Failed to get number of OpenCL platforms",
        "Failed to create OpenCL context", "Error (initiali[sz]ing|creating) (an )?OpenCL")},
    {key: "pixel-format", title: "The video's colour format didn't fit the conversion",
      detail: "This usually means 10-bit or HDR video on hardware that handles only 8-bit.",
      advice: "In Jellyfin's transcoding settings, untick the 10-bit variant of this codec under hardware decoding.",
      patterns: p("Impossible to convert between the formats supported by the filter")},
    {key: "subtitles", title: "Subtitles could not be added to the picture",
      detail: "FFmpeg could not open the subtitles to burn them into the video.",
      advice: "Check that Jellyfin's cache and transcode folders are writable, or choose another subtitle track.",
      patterns: p("Error initializing filter 'subtitles'", "Parsed_subtitles_\\d+ .*Unable to open", "Unable to open .*\\.(ass|ssa|srt)\\b")},
    {key: "disk-full", title: "The disk is full",
      detail: "FFmpeg could not write the converted file.",
      advice: "Free some space where Jellyfin writes its conversions (its transcode folder).", patterns: p("No space left on device")},
    {key: "memory", title: "FFmpeg ran out of memory", detail: "A memory allocation failed during the conversion.",
      advice: "Check free memory, and how many conversions run at the same time.", patterns: p("Cannot allocate memory")},
    {key: "permission", title: "Permission denied",
      detail: "FFmpeg runs as the jellyfin user and could not read the media or write the conversion.",
      advice: "Check that the jellyfin user can read the media and write to the transcode folder.", patterns: p("Permission denied")},
    {key: "missing", title: "A file could not be found",
      detail: "The media file, its subtitles or the graphics card's device was missing.",
      advice: "If the file was moved or renamed, scan the library again. Check that the media disk is mounted.",
      patterns: p("No such file or directory")},
    {key: "damaged", title: "The file looks damaged or incomplete", detail: "FFmpeg could not read what the file contains.",
      advice: "Check whether the file plays elsewhere, and replace it if it doesn't.",
      patterns: p("Invalid data found when processing input", "moov atom not found")},
    {key: "network", title: "A network source could not be reached",
      detail: "The source is an address (a .strm file or a tuner) and the request failed.",
      advice: "Check that the source can be reached from this server.",
      patterns: p("Server returned (\\d{3}|[45]XX)", "Connection timed out", "Connection refused", "Failed to resolve hostname")},
    {key: "audio-layout", title: "The audio's channel layout is not supported",
      detail: "The audio encoder cannot handle the channels of the source.",
      advice: "Turn on audio downmixing in Jellyfin's playback settings.",
      patterns: p("Unsupported channel layout", "Specified channel layout .* is not supported")}
  ];
  // Only these end a job: a pattern elsewhere in a log that ends normally is no failure. FFmpeg carries on
  // after "error while decoding MB", "Error parsing Opus packet header" or "Error opening memory font".
  const FATAL = p("Conversion failed!", "^(\\[[^\\]]*\\] )?Error (opening (input|output)|parsing (global )?options|initializing|reinitializing|while opening|while filtering|while processing)\\b",
    "Could not open encoder before EOF");
  const FONTS = {key: "fonts", warning: true, title: "Some subtitle characters may not show",
    detail: "A font for these subtitles is missing.", advice: "Set a fallback font folder in Jellyfin's playback settings.",
    patterns: p("fontselect: failed to find any fallback", "Glyph 0x[0-9A-F]+ not found")};
  // Nothing failed, but this many seconds behind real time, whoever watched had to wait.
  const BEHIND = 15;
  const SLOW = {key: "slow", slow: true, title: "Too slow to play smoothly",
    detail: "Jellyfin converted more slowly than the video plays, so playback had to stop and wait.",
    advice: hw => hw ? "The graphics card could not keep up: choose a lower quality on the device, or play a version that needs no conversion." :
      "Turn on hardware acceleration in Jellyfin's transcoding settings, or play a version that needs no conversion."};
  const SLOW_COPY = {key: "slow-copy", slow: true, title: "Read too slowly to play smoothly",
    detail: "Jellyfin only had to repackage the video, but more slowly than it plays, so playback had to stop and wait.",
    advice: "Check the disk or network share that holds the media: it may be busy or failing."};
  const ERRORISH = /error|fail|invalid|unable|cannot|could not|not found|denied/i;
  const PROGRESS = /^\s*(frame|size)=|\bspeed=/;

  function hardware(command) {
    const encoder = /-(?:codec:v|c:v|vcodec)(?::0)?\s+(\S+)/.exec(command);
    for (const [suffix, family] of [["_nvenc", "nvenc"], ["_qsv", "qsv"], ["_vaapi", "vaapi"]])
      if (encoder && encoder[1].endsWith(suffix)) return family;
    const device = /-(?:init_hw_device|hwaccel)\s+(\w+)/.exec(command);
    return device ? {cuda: "nvenc", qsv: "qsv", vaapi: "vaapi"}[device[1]] || null : null;
  }
  /* How far a job fell behind someone who watches from its start, at the worst moment: {behind, speed}, or null when
   * it kept up. jellyfin-ffmpeg leaves the pauses that Jellyfin asks for out of the elapsed time. Another FFmpeg pauses
   * by asking for a command, which counts as elapsed: its log cannot tell. */
  const seconds = clock => clock.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
  function lag(lines) {
    let worst = {behind: 0};
    for (const line of lines) {
      if (line.startsWith("Enter command:")) return null;
      const found = line.includes("speed=") &&
        /\btime=(\d+:\d\d:\d\d(?:\.\d+)?)\s.*\bspeed=\s*([\d.]+(?:e[+-]?\d+)?)x(?:\s+elapsed=(\d+:\d\d:\d\d(?:\.\d+)?))?/.exec(line);
      if (!found) continue;
      // FFmpeg before 7.1 gives only the speed.
      const time = seconds(found[1]), speed = Number(found[2]), elapsed = found[3] ? seconds(found[3]) : speed > 0 ? time / speed : 0;
      if (elapsed - time > worst.behind) worst = {behind: elapsed - time, speed: time / elapsed};
    }
    return worst.behind >= BEHIND ? worst : null;
  }
  // One FFmpeg log: what was played, and whether and why it failed.
  function ffmpeg(text) {
    const lines = String(text || "").split(/\r?\n/);
    const result = {failed: false, cause: null, line: "", hw: null, source: null, lag: null};
    // Live television cannot be converted faster than it is broadcast.
    let live = false, copies = false;
    for (const line of lines.slice(0, 10)) {
      const trimmed = line.trim();
      if (!result.source && trimmed.startsWith("{")) {
        try {
          const source = JSON.parse(trimmed);
          if (source && typeof source === "object") result.source = {id: String(source.Id || "").toLowerCase(),
            name: String(source.Name || ""), path: String(source.Path || ""),
            video: Array.isArray(source.MediaStreams) ? source.MediaStreams.some(stream => stream && stream.Type === "Video") : null};
          live = Boolean(source && (source.IsInfiniteStream || source.ReadAtNativeFramerate));
        } catch (_) { /* Not the media description. */ }
      } else if (!result.hw && / -i /.test(trimmed)) {
        result.hw = hardware(trimmed);
        live ||= / -re /.test(trimmed);
        copies = /-(?:codec:v|c:v|vcodec)(?::0)?\s+copy\b/.test(trimmed);
      }
    }
    const fatal = lines.findIndex(line => FATAL.some(pattern => pattern.test(line)));
    if (fatal >= 0) {
      result.failed = true;
      result.cause = CAUSES.find(cause => lines.some(line => cause.patterns.some(pattern => pattern.test(line)))) || null;
      // The error FFmpeg gave just before giving up, or the fatal line itself.
      const before = lines.slice(Math.max(0, fatal - 6), fatal).reverse().find(line => ERRORISH.test(line) && !PROGRESS.test(line));
      result.line = brief(/Conversion failed!/.test(lines[fatal]) && before ? before : lines[fatal], 300);
    } else {
      result.lag = live ? null : lag(lines);
      if (result.lag) result.cause = copies ? SLOW_COPY : SLOW;
      else if (lines.some(line => FONTS.patterns.some(pattern => pattern.test(line)))) result.cause = FONTS;
    }
    return result;
  }

  // The server log: one entry per message, with the lines that follow it (an exception).
  // The thread and the source (a dotted name) are there or not, depending on Jellyfin's logging settings.
  const HEADER = /^\[(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d(?:\.\d+)?) ?([+-]\d\d:?\d\d|Z)?\] \[([A-Z]{3})\] (?:\[\d*\] )?(?:([\w`+]+(?:\.[\w`+]+)+): )?(.*)$/s;
  /* Jellyfin logs the name typed at sign-in with its line breaks, so what follows one can imitate any entry.
   * By default it also puts names and addresses between quotes, and a typed quote as \": only Jellyfin can
   * write the (IP: "…") that ends such an entry. Put its lines together again, up to that end. */
  const TYPED = 'Authentication request for "', END = /\(IP: "[^"()\\]*"\)\.?$/, BARE_END = /\(IP: [^"()]*\)\.?$/;
  function logLines(text) {
    const lines = text.split(/\r?\n/), out = [];
    let open = null;
    for (const line of lines) {
      if (open) {
        open.push(line);
        if (END.test(line)) { out.push(open.join(" ")); open = null; }
        continue;
      }
      // Other logging settings leave the quotes out: nothing tells typed text apart, so keep every line.
      if (line.includes(" has been denied") && BARE_END.test(line)) return lines;
      if (line.includes(TYPED) && (HEADER.exec(line)?.[6] || "").startsWith(TYPED) && !END.test(line) && !/[^\\]" has succeeded\.$/.test(line)) open = [line];
      else out.push(line);
    }
    return open ? lines : out;
  }
  function entries(text) {
    const out = [];
    for (const line of logLines(String(text || ""))) {
      const header = HEADER.exec(line);
      if (header) {
        const [, day, time, zone, level, source, message] = header;
        out.push({stamp: epoch(`${day}T${time}${zone || ""}`), level, source: source || "", message, more: []});
      } else if (out.length && line.trim() && out.at(-1).more.length < 5) out.at(-1).more.push(line.trim());
    }
    return out;
  }
  // What the page needs from a server log. understood: at least one line had a known form. empty: nothing to understand.
  // since: its first entry.
  function server(text) {
    const list = entries(text);
    return {understood: list.length > 0, empty: !/\S/.test(String(text || "")), http: httpErrors(list), database: databaseErrors(list), crashes: crashes(list), denied: denied(list),
      skipped: skipped(list), since: list.length ? list[0].stamp : 0};
  }
  // Library folders that a scan left out. Jellyfin keeps what it knows of them, and says so nowhere else.
  function skipped(list) {
    return list.flatMap(entry => {
      const found = /^Library folder (.+) is inaccessible or empty, skipping\.?$/.exec(entry.message);
      return found ? [{stamp: entry.stamp, path: unquote(found[1])}] : [];
    });
  }
  // Sign-ins Jellyfin refused. Its activity log leaves out those for unknown and disabled accounts.
  function denied(list) {
    const out = [];
    for (const entry of list) {
      // The end first: searching a very long typed name for it would take seconds.
      const refused = /\(IP: "?[^"()]*"?\)\.?$/.test(entry.message) && /^Authentication request (?:for (.*) |without username )has been denied\b.*\(IP: "?([^"()]*)"?\)\.?$/s.exec(entry.message);
      if (refused) out.push({stamp: entry.stamp, name: unquote(refused[1] || ""), address: refused[2]});
    }
    return out.slice(-5000);
  }
  const serious = entry => entry.level === "ERR" || entry.level === "FTL";
  const unquote = value => value.replace(/^"(.*)"$/, "$1");
  // Requests Jellyfin failed to process. Dropped connections and missing files use another
  // wording ("Error processing request: …") and are left out: they are not the server's fault.
  function httpErrors(list) {
    const out = [];
    for (const entry of list) {
      const request = serious(entry) && /^Error processing request\. URL ("?\w+"?) ("?[^\s"]+"?)\.?$/.exec(entry.message);
      if (!request) continue;
      const address = unquote(request[2]).split("?")[0];
      const user = /\/Users\/([0-9a-f]{32}|[0-9a-f-]{36})(?:\/|$)/i.exec(address);
      const path = address.split("/")
        .map(part => /^([0-9a-f]{32}|[0-9a-f-]{36}|\d+)$/i.test(part) ? "…" : part).join("/");
      out.push({stamp: entry.stamp, method: unquote(request[1]).toUpperCase(), path, user: user ? user[1] : "", reason: brief(entry.more[0] || "", 160)});
    }
    return out;
  }
  const DATABASE = /SqliteException|database is locked|disk image is malformed|jellyfin\.db|DbUpdateException|executing DbCommand|using the connection to database|results of a query for context type/i;
  function databaseErrors(list) {
    return list.filter(entry => serious(entry) && (/EntityFrameworkCore|Jellyfin\.Database|Sqlite/i.test(entry.source) ||
      DATABASE.test([entry.message, ...entry.more].join(" "))))
      .map(entry => ({stamp: entry.stamp, reason: brief([entry.message, entry.more[0]].filter(Boolean).join(" "), 200)}));
  }
  // FFmpeg killed or crashed. Jellyfin itself kills a job that does not stop within five seconds: not a crash.
  const CRASH = {134: "it aborted", 137: "the system usually ends a program like this when memory runs out",
    139: "it crashed", "-6": "it aborted", "-9": "the system usually ends a program like this when memory runs out", "-11": "it crashed"};
  function crashes(list) {
    const out = [];
    list.forEach((entry, index) => {
      const exit = /FFmpeg exited with code (-?\d+)/.exec(entry.message);
      if (!exit || !CRASH[exit[1]]) return;
      const killed = list.slice(Math.max(0, index - 20), index).some(before =>
        /Killing FFmpeg process/i.test(before.message) && entry.stamp - before.stamp <= 15000);
      if (!killed) out.push({stamp: entry.stamp, code: Number(exit[1])});
    });
    return out;
  }
  const crashCause = code => ({key: `crash ${code}`, title: "FFmpeg stopped unexpectedly",
    detail: `Exit code ${code}: ${CRASH[code]}.`,
    advice: "Look for out-of-memory messages in the system journal, and keep jellyfin-ffmpeg and the graphics driver up to date."});
  // A crash belongs to a job only when exactly one job's log ended at that moment.
  function attachCrashes(jobs, found) {
    for (const crash of found) {
      const near = jobs.filter(job => job.result && !job.result.failed && Math.abs(job.modified - crash.stamp) <= 15000);
      if (near.length === 1) near[0].result = {...near[0].result, failed: true, cause: crashCause(crash.code), line: ""};
    }
    return jobs;
  }

  /* jobs: [{created, result, ...}] since a time. Groups by cause, red first, then the most recent.
   * An unknown failure is grouped by FFmpeg's message, addresses aside. */
  function report(jobs, since) {
    const recent = jobs.filter(job => job.created >= since && job.result);
    const groups = new Map();
    for (const job of recent) {
      const {cause, failed, line} = job.result;
      if (!cause && !failed) continue;
      const key = cause ? cause.key : `unknown ${line.replace(/0x[0-9a-f]+/gi, "")}`;
      if (!groups.has(key)) groups.set(key, {key, warning: Boolean(cause && cause.warning), items: [],
        title: cause ? cause.title : "Unrecognised error",
        detail: cause ? cause.detail : "This page doesn't know this message yet. FFmpeg's last error was:",
        line: cause ? "" : line, advice: cause ? cause.advice : "Search Jellyfin's forum or issues for this line."});
      groups.get(key).items.push(job);
    }
    const list = [...groups.values()].map(group => {
      group.items.sort((a, b) => b.created - a.created);
      const hw = (group.items.find(job => job.result.hw) || {result: {}}).result.hw;
      return {...group, advice: typeof group.advice === "function" ? group.advice(hw) : group.advice,
        level: !group.warning && group.items.length >= REPEATED ? "bad" : "warn"};
    }).sort((a, b) => (a.level === "bad" ? 0 : 1) - (b.level === "bad" ? 0 : 1) || b.items[0].created - a.items[0].created);
    return {checked: recent.length, failed: recent.filter(job => job.result.failed).length,
      slow: recent.filter(job => job.result.cause?.slow).length,
      warnings: recent.filter(job => !job.result.failed && job.result.cause && !job.result.cause.slow).length, groups: list};
  }

  // Who played it: only when every recent start of that item was by the same person.
  function viewer(job, playback) {
    if (!job.itemId) return null;
    const users = new Set(playback.filter(entry => entry && String(entry.ItemId || "").toLowerCase() === job.itemId &&
      epoch(entry.Date) <= job.created + 60000 && epoch(entry.Date) >= job.created - 4 * 3600000).map(entry => String(entry.UserId)));
    return users.size === 1 ? [...users][0] : null;
  }

  root.JellyfinLogs = Object.freeze({DAY, MAX_BYTES, REPEATED, files, ffmpeg, server, entries, httpErrors, databaseErrors,
    crashes, attachCrashes, report, viewer});
})(window);
