// The built-in bridge against a real RTMP publisher: ffmpeg publishes H.264 (with B-frames, as OBS's NVENC does) and
// AAC over RTMP, as OBS's RTMP output does, and what comes out must be Matroska that the relay's own ingest command
// (services/studio-relay: `-f matroska -i pipe:0 ... -f flv`) takes. CI's Windows smoke test (scripts/engine-smoke.js)
// does the same with the real OBS. Skipped where no ffmpeg is installed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { RtmpBridge } from "../../src/engine/rtmpBridge.js";

const ffmpeg = spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;
const skip = !ffmpeg && "ffmpeg isn't installed";

function publish(port, key, { seconds = 3, size = "640x360", rate = 30 } = {}) {
  return spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-re", "-f", "lavfi", "-i", `testsrc2=size=${size}:rate=${rate}`, "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
    "-c:v", "libx264", "-preset", "ultrafast", "-bf", "2", "-g", String(rate * 2), "-b:v", "1500k", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-ac", "2", "-t", String(seconds),
    "-f", "flv", `rtmp://127.0.0.1:${port}/live/${key}`], { stdio: ["ignore", "ignore", "pipe"] });
}
const exited = (p) => new Promise((r) => p.on("exit", (code) => r(code)));

test("a real RTMP publish comes out as Matroska the relay's ingest takes: H.264 with B-frames and AAC, every frame", { skip, timeout: 60_000 }, async () => {
  const b = new RtmpBridge({ key: "k-1" });
  const chunks = [];
  const errors = [];
  b.on("data", (c) => chunks.push(c));
  b.on("error", (e) => errors.push(e.message));
  // The relay's own ingest command, fed live.
  const relay = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-fflags", "+genpts", "-f", "matroska", "-i", "pipe:0", "-map", "0:v:0", "-map", "0:a:0?", "-c:v", "copy", "-c:a", "copy", "-f", "flv", "-flvflags", "no_duration_filesize", "-flush_packets", "1", "pipe:1"], { stdio: ["pipe", "pipe", "pipe"] });
  const flv = [];
  relay.stdout.on("data", (c) => flv.push(c));
  b.on("data", (c) => relay.stdin.write(c));
  const port = await b.listen();
  // Small and short, so it never slows the other tests down; B-frames and AAC as OBS sends them.
  const pub = publish(port, "k-1", { seconds: 3, size: "640x360", rate: 30 });
  assert.equal(await exited(pub), 0);
  await new Promise((r) => setTimeout(r, 300));
  b.close();
  relay.stdin.end();
  assert.equal(await exited(relay), 0);
  assert.deepEqual(errors, []);
  const dir = mkdtempSync(path.join(tmpdir(), "wl-bridge-"));
  const mkv = path.join(dir, "out.mkv");
  writeFileSync(mkv, Buffer.concat(chunks));
  assert.equal(Buffer.concat(chunks).subarray(0, 4).toString("hex"), "1a45dfa3");
  const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-count_frames", "-show_streams", "-of", "json", mkv]).toString());
  const v = probe.streams.find((s) => s.codec_type === "video");
  const a = probe.streams.find((s) => s.codec_type === "audio");
  assert.deepEqual([v.codec_name, v.width, v.height], ["h264", 640, 360]);
  assert.deepEqual([a.codec_name, a.sample_rate, a.channels], ["aac", "48000", 2]);
  assert.equal(Number(v.nb_read_frames), 90);
  assert.ok(Number(a.nb_read_frames) >= 138, `audio frames ${a.nb_read_frames}`);
  // Every frame decodes (non-zero exit, so a throw, on a broken stream).
  execFileSync("ffmpeg", ["-v", "error", "-xerror", "-i", mkv, "-f", "null", "-"]);
  // The relay's FLV has both, with the picture's frame order (B-frames) kept.
  const out = path.join(dir, "relay.flv");
  writeFileSync(out, Buffer.concat(flv));
  const fp = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-count_frames", "-show_streams", "-of", "json", out]).toString());
  assert.equal(Number(fp.streams.find((s) => s.codec_type === "video").nb_read_frames), 90);
  assert.ok(fp.streams.some((s) => s.codec_type === "audio" && s.codec_name === "aac"));
});

test("a publish with the wrong key is refused, and nothing comes out", { skip, timeout: 30_000 }, async () => {
  const b = new RtmpBridge({ key: "right" });
  const chunks = [];
  const failed = new Promise((r) => b.on("error", (e) => r(e.message)));
  b.on("data", (c) => chunks.push(c));
  const port = await b.listen();
  const pub = publish(port, "wrong", { seconds: 2 });
  assert.match(await failed, /wrong key/);
  assert.notEqual(await exited(pub), 0);
  assert.equal(chunks.length, 0);
  b.close();
});

test("one publish per link: a second connection is turned away", { skip, timeout: 30_000 }, async () => {
  const b = new RtmpBridge({ key: "k" });
  const port = await b.listen();
  const first = net.connect(port, "127.0.0.1");
  await new Promise((r) => first.on("connect", r));
  await new Promise((r) => setTimeout(r, 50));
  const second = net.connect(port, "127.0.0.1");
  const closedSecond = await new Promise((r) => {
    second.on("close", () => r(true));
    second.on("error", () => undefined);
    setTimeout(() => r(false), 2000);
  });
  assert.equal(closedSecond, true);
  first.destroy();
  b.close();
});
