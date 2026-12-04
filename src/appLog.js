// What Studio's app did, one line each, in app-events.log beside settings.json: window closes and who asked, the
// "Studio is still busy" answer, page and helper-process crashes, hangs, quits and the page's own errors.
// When a stream ends unexpectedly this is the only record of why (the engine's log only says it was stopped).
// No tokens or stream keys: stream URLs are cut to their host, and each message is capped.
import fs from "node:fs";
import path from "node:path";

export const MAX_LOG_BYTES = 512 * 1024;
const MAX_TEXT = 300;

/** Stream and sign-in addresses lose their path and query (keys and tokens live there). */
export function scrub(text) {
  return String(text ?? "")
    .replace(/\b(rtmps?|srt|wss?|https?):\/\/([^\s/?#"']+)[^\s"']*/gi, "$1://$2/…")
    .replace(/[\r\n]+/g, " ")
    .slice(0, MAX_TEXT);
}

/** One line: local time with offset, the event, then key=value pairs (values scrubbed). */
export function formatLine(event, fields = {}, now = new Date()) {
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  const off = -now.getTimezoneOffset();
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}${off >= 0 ? "+" : "-"}${pad(Math.floor(Math.abs(off) / 60))}${pad(Math.abs(off) % 60)}`;
  const kv = Object.entries(fields)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${JSON.stringify(typeof v === "string" ? scrub(v) : v)}`);
  return [stamp, scrub(event), ...kv].join(" ") + "\n";
}

/** Appends to dir/app-events.log; past MAX_LOG_BYTES the file moves to app-events.old.log first. Never throws. */
export function createAppLog(dir, { fsImpl = fs, now = () => new Date() } = {}) {
  const file = path.join(dir, "app-events.log");
  return (event, fields) => {
    try {
      fsImpl.mkdirSync(dir, { recursive: true });
      let size = 0;
      try { size = fsImpl.statSync(file).size; } catch { /* first line */ }
      if (size > MAX_LOG_BYTES) fsImpl.renameSync(file, path.join(dir, "app-events.old.log"));
      fsImpl.appendFileSync(file, formatLine(event, fields, now()));
    } catch {
      /* logging never breaks the app */
    }
  };
}
