import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAppLog, formatLine, MAX_LOG_BYTES, scrub } from "../../src/appLog.js";

test("stream keys and tokens never reach the log", () => {
  assert.equal(scrub("connect rtmp://live.twitch.tv/app/live_123_SECRET failed"), "connect rtmp://live.twitch.tv/… failed");
  assert.equal(scrub("https://beta.whoslive.io/studio?token=abc#x"), "https://beta.whoslive.io/…");
  assert.equal(scrub("a\nb"), "a b");
  assert.equal(scrub("x".repeat(1000)).length, 300);
});

test("a line has the local time with its offset, the event and its fields", () => {
  const line = formatLine("window-close", { live: true, url: "wss://relay.whoslive.io/up/KEY" }, new Date(2026, 11, 4, 13, 7, 26, 434));
  assert.match(line, /^2026-12-04 13:07:26\.434[+-]\d{4} window-close live=true url="wss:\/\/relay\.whoslive\.io\/…"\n$/);
});

test("the log appends, rolls over past its cap, and never throws", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "applog-"));
  const log = createAppLog(dir);
  log("before-quit", { live: true });
  log("all-windows-closed", {});
  const text = fs.readFileSync(path.join(dir, "app-events.log"), "utf8");
  assert.equal(text.trim().split("\n").length, 2);
  fs.writeFileSync(path.join(dir, "app-events.log"), "x".repeat(MAX_LOG_BYTES + 1));
  log("window-close", {});
  assert.ok(fs.existsSync(path.join(dir, "app-events.old.log")));
  assert.equal(fs.readFileSync(path.join(dir, "app-events.log"), "utf8").trim().split("\n").length, 1);
  const broken = createAppLog(dir, { fsImpl: { mkdirSync() { throw new Error("disk"); } } });
  assert.doesNotThrow(() => broken("window-close", {}));
});

test("main.js records closes, the busy dialog's answer, crashes, hangs and quits", () => {
  const main = fs.readFileSync(new URL("../../src/main.js", import.meta.url), "utf8");
  for (const ev of ["window-close", "live-close-dialog", "busy-dialog", "page-gone", "page-gone-dialog", "process-gone", "window-unresponsive", "before-quit", "all-windows-closed", "page-error", "engine-error"]) {
    assert.ok(main.includes(`appLog("${ev}"`), ev);
  }
});
