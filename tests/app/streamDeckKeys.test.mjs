import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  END_STREAM_HOLD_MS,
  endStreamHoldReady,
  paintFor,
  shortErrorTitle,
} from "../../stream-deck/com.whoslive.streamdeck.sdPlugin/src/key-state.mjs";
import {
  ensureAndOpenRecordings,
  ensureRecordingsFolder,
  explorerSpawnOptions,
  parseMyVideoReg,
  recordingsFolder,
  videosDir,
} from "../../stream-deck/com.whoslive.streamdeck.sdPlugin/src/recordings-folder.mjs";

const PLUGIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../stream-deck/com.whoslive.streamdeck.sdPlugin");

test("mic, desktop, record and live keys paint from Studio state, not from a press toggle", () => {
  assert.deepEqual(paintFor("com.whoslive.streamdeck.toggle-mic", { micMuted: false }), { state: 0, title: "Mic live" });
  assert.deepEqual(paintFor("com.whoslive.streamdeck.toggle-mic", { micMuted: true }), { state: 1, title: "Mic muted" });
  assert.deepEqual(paintFor("com.whoslive.streamdeck.toggle-desktop", { desktopMuted: true }), { state: 1, title: "Desktop muted" });
  assert.deepEqual(paintFor("com.whoslive.streamdeck.toggle-record", { recording: true }), { state: 1, title: "Recording" });
  assert.deepEqual(paintFor("com.whoslive.streamdeck.start-stream", { live: false, canGoLive: true }), { state: 0, title: "Go Live" });
  assert.deepEqual(paintFor("com.whoslive.streamdeck.start-stream", { live: false, canGoLive: false }), { state: 0, title: "No dest" });
  assert.deepEqual(paintFor("com.whoslive.streamdeck.start-stream", { live: true }), { state: 1, title: "Live" });
  assert.deepEqual(paintFor("com.whoslive.streamdeck.end-stream", { live: true }), { state: 1, title: "Hold to end" });
  assert.deepEqual(paintFor("com.whoslive.streamdeck.end-stream", { live: false }), { state: 0, title: "Not live" });
  assert.deepEqual(paintFor("com.whoslive.streamdeck.toggle-live", { live: false, canGoLive: true }), { state: 0, title: "Go Live" });
  assert.deepEqual(paintFor("com.whoslive.streamdeck.toggle-live", { live: false, canGoLive: false }), { state: 0, title: "No dest" });
  assert.deepEqual(paintFor("com.whoslive.streamdeck.toggle-live", { live: true }), { state: 1, title: "Live" });
});

test("Go Live toggle follows Studio live state and keeps the existing start and end keys", () => {
  const plugin = fs.readFileSync(path.join(PLUGIN, "src", "plugin.js"), "utf8");
  assert.match(plugin, /com\.whoslive\.streamdeck\.toggle-live/);
  assert.match(plugin, /runAction\("start_stream"\)/);
  assert.match(plugin, /runAction\("end_stream"\)/);
  assert.match(plugin, /Hold to end/);
  assert.match(plugin, /toggle-live" && !endHolds\.has/);
  const startAt = plugin.indexOf('com.whoslive.streamdeck.start-stream');
  const toggleAt = plugin.indexOf('com.whoslive.streamdeck.toggle-live');
  assert.ok(startAt >= 0 && toggleAt > startAt);
  assert.equal(plugin.slice(startAt, toggleAt).includes("endHolds"), false);
});

test("Studio mute changes inside the app still map to the muted key state", () => {
  const live = paintFor("com.whoslive.streamdeck.toggle-mic", { micMuted: false });
  const mutedInStudio = paintFor("com.whoslive.streamdeck.toggle-mic", { micMuted: true });
  assert.equal(live.state, 0);
  assert.equal(mutedInStudio.state, 1);
  assert.notEqual(live.title, mutedInStudio.title);
});

test("Go Live and End Stream errors become short key titles", () => {
  assert.equal(shortErrorTitle("Connect a destination first"), "No dest");
  assert.equal(shortErrorTitle("Pre-live check failed"), "Check failed");
  assert.equal(shortErrorTitle("Studio is not ready"), "Studio");
  assert.equal(endStreamHoldReady(1000, 1000 + END_STREAM_HOLD_MS - 1), false);
  assert.equal(endStreamHoldReady(1000, 1000 + END_STREAM_HOLD_MS), true);
});

test("the plugin source never hides the Explorer window", () => {
  const plugin = fs.readFileSync(path.join(PLUGIN, "src", "plugin.js"), "utf8");
  const recordings = fs.readFileSync(path.join(PLUGIN, "src", "recordings-folder.mjs"), "utf8");
  assert.equal(plugin.includes("windowsHide: true"), false);
  assert.match(recordings, /windowsHide:\s*false/);
  assert.equal(/spawnFn\("explorer\.exe"[\s\S]*windowsHide:\s*true/.test(recordings), false);
  assert.deepEqual(explorerSpawnOptions(), { detached: true, stdio: "ignore", windowsHide: false });
});

test("Videos folder uses the Windows known folder, including a redirected path", () => {
  assert.equal(parseMyVideoReg("    My Video    REG_EXPAND_SZ    %USERPROFILE%\\Videos\r\n"), "%USERPROFILE%\\Videos");
  const redirected = videosDir({
    platform: "win32",
    env: { USERPROFILE: "C:\\Users\\Billy" },
    queryReg: () => "My Video    REG_SZ    D:\\OneDrive\\Videos\r\n",
  });
  assert.equal(redirected, "D:\\OneDrive\\Videos");
  const expanded = videosDir({
    platform: "win32",
    env: { USERPROFILE: "C:\\Users\\Billy" },
    queryReg: () => "My Video    REG_EXPAND_SZ    %USERPROFILE%\\Videos\r\n",
  });
  assert.equal(expanded, "C:\\Users\\Billy\\Videos");
  assert.equal(
    recordingsFolder({ platform: "linux", env: { HOME: "/home/billy" } }),
    path.join("/home/billy", "Videos", "WhosLive Studio"),
  );
});

test("opening recordings creates the folder and launches Explorer visibly", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "whoslive-recordings-"));
  const folder = path.join(root, "Videos", "WhosLive Studio");
  const spawned = [];
  try {
    assert.equal(fs.existsSync(folder), false);
    const opened = ensureAndOpenRecordings({
      folder,
      spawnFn: (cmd, args, opts) => {
        spawned.push({ cmd, args, opts });
        return { unref() {} };
      },
    });
    assert.equal(opened, folder);
    assert.equal(fs.existsSync(folder), true);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].cmd, "explorer.exe");
    assert.deepEqual(spawned[0].args, [folder]);
    assert.equal(spawned[0].opts.windowsHide, false);
    ensureRecordingsFolder(folder);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
