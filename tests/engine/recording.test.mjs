// Record and Clip's pure parts (src/engine/recording.js): bitrate by picture size, what a stopped recording says, and
// which files "Show in folder" may open.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { CLIP_SECONDS, insideFolder, recordingError, recordingKbps } from "../../src/engine/recording.js";

test("a recording's bitrate follows its picture size, within 6 to 40 Mbps", () => {
  assert.equal(recordingKbps({ width: 1920, height: 1080, fps: 60 }), 15_000);
  assert.equal(recordingKbps({ width: 1920, height: 1080, fps: 30 }), 7_500);
  assert.equal(recordingKbps({ width: 1280, height: 720, fps: 60 }), 6_500);
  assert.equal(recordingKbps({ width: 1280, height: 720, fps: 30 }), 6_000); // the floor
  assert.equal(recordingKbps({ width: 2560, height: 1440, fps: 60 }), 26_500);
  assert.equal(recordingKbps({ width: 3840, height: 2160, fps: 60 }), 40_000); // the ceiling
  assert.equal(recordingKbps({ width: 1920, height: 1080, fps: 240 }), 15_000); // fps counts up to 60
  assert.equal(recordingKbps({}), 15_000);
  assert.equal(recordingKbps(), 15_000);
  assert.equal(recordingKbps({ width: "x", height: -1, fps: 0 }), 15_000);
});

test("a recording OBS stopped says why in plain words", () => {
  assert.match(recordingError({ code: -7 }), /disk is full/);
  assert.match(recordingError({ code: -1 }), /recordings folder/);
  assert.match(recordingError({ code: -8 }), /encoder failed/);
  assert.match(recordingError({ code: -65 }), /encoder failed/);
  assert.equal(recordingError({ code: -4, error: "  Something odd  " }), "The recording stopped: Something odd");
  assert.equal(recordingError({ code: -4 }), "The recording stopped.");
  assert.ok(recordingError({ code: -4, error: "x".repeat(500) }).length < 240);
  assert.equal(recordingError(null), "The recording stopped.");
});

test("Show in folder opens only files inside the recordings folder", () => {
  const w = path.win32;
  const dir = "C:\\Users\\nate\\Videos\\WhosLive Studio";
  assert.equal(insideFolder(`${dir}\\WhosLive 2026-12-06 15-00-00.mp4`, dir, w), true);
  assert.equal(insideFolder(`${dir}\\sub\\clip.mp4`, dir, w), true);
  assert.equal(insideFolder(dir, dir, w), false); // the folder itself
  assert.equal(insideFolder(`${dir}\\..\\secret.txt`, dir, w), false);
  assert.equal(insideFolder("C:\\Users\\nate\\Videos\\WhosLive Studio Evil\\x.mp4", dir, w), false);
  assert.equal(insideFolder("C:\\Windows\\System32\\cmd.exe", dir, w), false);
  assert.equal(insideFolder("D:\\x.mp4", dir, w), false);
  assert.equal(insideFolder("WhosLive.mp4", dir, w), false); // relative: resolved against the app's folder, not this one
  assert.equal(insideFolder(42, dir, w), false);
  assert.equal(insideFolder("", dir, w), false);
  assert.equal(insideFolder(`${dir}\\x.mp4`, "", w), false);
  assert.equal(insideFolder("/home/n/Videos/WhosLive Studio/a.mp4", "/home/n/Videos/WhosLive Studio"), true);
});

test("Clip keeps 30 seconds", () => {
  assert.equal(CLIP_SECONDS, 30);
});
