import { test } from "node:test";
import assert from "node:assert/strict";
import { aacInfo, avcSize, LiveMkv } from "../../src/engine/mkvLive.js";

// x264's AVCDecoderConfigurationRecord for 640x360 High profile (SPS + PPS), and AAC-LC 48 kHz stereo.
const AVCC = Buffer.from("01640016ffe1001b67640016acd940a02ff9610000030001000003003c0f162d9601000668ebe3cb22c0", "hex");
const ASC = Buffer.from([0x11, 0x90]);
const vseq = (avcc = AVCC) => Buffer.concat([Buffer.from([0x17, 0, 0, 0, 0]), avcc]);
const vframe = (key, cts = 0, n = 8) => Buffer.concat([Buffer.from([key ? 0x17 : 0x27, 1, (cts >> 16) & 0xff, (cts >> 8) & 0xff, cts & 0xff]), Buffer.alloc(n, 9)]);
const aseq = () => Buffer.concat([Buffer.from([0xaf, 0]), ASC]);
const aframe = (n = 6) => Buffer.concat([Buffer.from([0xaf, 1]), Buffer.alloc(n, 3)]);
const ids = (b) => b.subarray(0, 4).toString("hex");

test("what the codec headers say: AAC rate and channels, the picture size from the SPS", () => {
  assert.deepEqual(aacInfo(ASC), { rate: 48000, channels: 2 });
  assert.deepEqual(aacInfo(Buffer.from([0x12, 0x10])), { rate: 44100, channels: 2 });
  assert.deepEqual(avcSize(AVCC), { width: 640, height: 360 });
  assert.equal(avcSize(Buffer.from([1, 2, 3])), null);
});

test("nothing goes out before both codec headers; then the header, and clusters from the first keyframe", () => {
  const out = [];
  const m = new LiveMkv({ onData: (b) => out.push(b) });
  m.metadata({ width: 640, height: 360, framerate: 30 });
  m.video(0, vframe(false)); // before the header: dropped later (no keyframe yet)
  m.video(0, vseq());
  assert.equal(out.length, 0);
  m.audio(0, aseq());
  assert.equal(out.length, 1);
  assert.equal(ids(out[0]), "1a45dfa3");
  assert.ok(out[0].includes(Buffer.from("V_MPEG4/ISO/AVC")) && out[0].includes(Buffer.from("A_AAC")));
  m.video(33, vframe(true, 66));
  m.audio(40, aframe());
  m.video(66, vframe(false));
  m.video(600, vframe(false)); // past half a second: a new cluster
  m.video(633, vframe(true)); // a keyframe starts one too
  m.end();
  const clusters = out.slice(1);
  assert.equal(clusters.length, 3);
  for (const c of clusters) assert.equal(ids(c), "1f43b675");
});

test("no sound after two seconds of picture: the header goes out with the picture alone", () => {
  const out = [];
  const m = new LiveMkv({ onData: (b) => out.push(b) });
  m.video(0, vseq());
  m.video(0, vframe(true));
  m.video(1000, vframe(false));
  assert.equal(out.length, 0);
  m.video(2100, vframe(false));
  // The header, then the picture held so far (from its keyframe) in half-second clusters.
  assert.equal(ids(out[0]), "1a45dfa3");
  assert.ok(!out[0].includes(Buffer.from("A_AAC")));
  assert.deepEqual(out.slice(1).map(ids), ["1f43b675", "1f43b675"]);
  // Sound that turns up later can't join this stream: ignored, never an error.
  m.audio(2200, aseq());
  m.audio(2300, aframe());
});

test("only H.264 and AAC, and no format change mid-stream: those start the link again", () => {
  const m = new LiveMkv({ onData: () => undefined });
  assert.throws(() => m.video(0, Buffer.from([0x90, 0x68, 0x76, 0x63, 0x31])), /only H\.264/); // Enhanced RTMP (HEVC)
  assert.throws(() => m.video(0, Buffer.from([0x1c, 0, 0, 0, 0])), /only H\.264/); // VP6
  assert.throws(() => m.audio(0, Buffer.from([0x2f, 1, 2])), /only AAC/); // MP3
  const n = new LiveMkv({ onData: () => undefined });
  n.video(0, vseq());
  n.audio(0, aseq());
  n.video(10, vseq()); // the same header again is fine
  assert.throws(() => n.video(20, vseq(Buffer.concat([AVCC, Buffer.from([0])]))), /changed mid-stream/);
});
