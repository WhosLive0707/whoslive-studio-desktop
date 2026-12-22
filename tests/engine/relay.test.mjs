import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { bridgeArgs, ffmpegUnusable, pressure, relayUrl, relayUrlOk, RelayLink } from "../../src/engine/relay.js";

test("ffmpeg listens on this PC only and copies the stream into live Matroska", () => {
  const a = bridgeArgs(51234, "abc");
  assert.ok(a.includes("rtmp://127.0.0.1:51234/live/abc"));
  assert.deepEqual(a.slice(a.indexOf("-c"), a.indexOf("-c") + 2), ["-c", "copy"]);
  assert.ok(a.includes("matroska"));
  assert.equal(a[a.indexOf("-live") + 1], "1");
});

test("only WhosLive's relay (or a local test relay) is accepted; AAC is announced", () => {
  assert.equal(relayUrlOk("wss://relay.whoslive.io/ingest?t=x"), true);
  assert.equal(relayUrlOk("wss://studio-relay.whoslive.io/ingest?t=x"), true);
  assert.equal(relayUrlOk("wss://r2.relay.whoslive.io/ingest?t=x"), true);
  assert.equal(relayUrlOk("wss://r12.relay.whoslive.io/ingest?t=x"), true);
  assert.equal(relayUrlOk("wss://rx.relay.whoslive.io/ingest?t=x"), false);
  assert.equal(relayUrlOk("wss://r2.relay.whoslive.io.evil.example/ingest?t=x"), false);
  assert.equal(relayUrlOk("wss://evil.r2.relay.whoslive.io/ingest?t=x"), false);
  assert.equal(relayUrlOk("wss://relay.whoslive.io.evil.example/ingest?t=x"), false);
  assert.equal(relayUrlOk("wss://evil.example/ingest?t=x"), false);
  assert.equal(relayUrlOk("ws://127.0.0.1:9000/ingest?t=x"), true);
  assert.equal(relayUrl("wss://relay.whoslive.io/ingest?t=x"), "wss://relay.whoslive.io/ingest?t=x&a=aac");
});

test("backpressure: pause over 2 s waiting, resume under 0.5 s", () => {
  const sec = (s, kbps) => (s * kbps * 1000) / 8;
  assert.equal(pressure(sec(2.5, 6000), 6000, false), "pause");
  assert.equal(pressure(sec(1, 6000), 6000, true), null);
  assert.equal(pressure(sec(0.2, 6000), 6000, true), "resume");
});

class FakeWS {
  static last = null;
  static reset() {
    FakeWS.last = null;
  }
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.bufferedAmount = 0;
    this.sent = [];
    FakeWS.last = this;
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.();
      this.onmessage?.({ data: JSON.stringify({ type: "ready", sid: "s1", dests: ["Twitch"], dry: false }) });
    }, 5);
  }
  send(d) {
    this.sent.push(d);
  }
  close(code, reason) {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

function fakeSpawn() {
  const p = new EventEmitter();
  p.stdout = new PassThrough();
  p.stderr = new PassThrough();
  p.kill = () => p.emit("exit", null);
  fakeSpawn.last = p;
  return p;
}

test("a link: the local listener first, then the relay; messages pass through, bytes are forwarded, it ends cleanly", async () => {
  FakeWS.reset();
  const link = new RelayLink({ ffmpeg: "ffmpeg.exe", url: "ws://127.0.0.1:9/ingest?t=tok", kbps: 6000, WebSocketImpl: FakeWS, spawnImpl: fakeSpawn });
  const events = [];
  link.on("open", () => events.push("open"));
  link.on("relay", (m) => events.push(`relay:${m.type}`));
  const closed = new Promise((r) => link.on("closed", r));
  const opened = new Promise((r) => link.on("open", r));
  await link.prepare();
  assert.equal(FakeWS.last, null); // nothing goes to the relay until OBS has its target
  link.connect();
  await opened;
  await new Promise((r) => setTimeout(r, 5));
  assert.match(FakeWS.last.url, /a=aac$/);
  assert.match(link.rtmp.server, /^rtmp:\/\/127\.0\.0\.1:\d+\/live$/);
  assert.deepEqual(events, ["open", "relay:ready"]);
  fakeSpawn.last.stdout.write(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(FakeWS.last.sent.length, 1);
  link.end();
  assert.deepEqual(JSON.parse(FakeWS.last.sent[1]), { type: "end" });
  const c = await closed;
  assert.equal(c.code, 1000);
  assert.equal(c.wasOpen, true);
});

test("ffmpeg dying closes the link so Studio reconnects, and says it was the bridge and how it stopped", async () => {
  const link = new RelayLink({ ffmpeg: "ffmpeg.exe", url: "ws://127.0.0.1:9/ingest?t=tok", kbps: 6000, WebSocketImpl: FakeWS, spawnImpl: fakeSpawn });
  const closed = new Promise((r) => link.on("closed", r));
  await link.start();
  fakeSpawn.last.emit("exit", 1);
  const c = await closed;
  assert.equal(c.code, 4500);
  assert.equal(c.why, "bridge:exit:1");
});

test("ffmpeg that can't start (missing, or stopped by antivirus) is tagged so", async () => {
  const failingSpawn = () => {
    const p = fakeSpawn();
    setTimeout(() => p.emit("error", new Error("spawn EPERM C:\\Users\\Private\\ffmpeg.exe")), 1);
    return p;
  };
  const link = new RelayLink({ ffmpeg: "ffmpeg.exe", url: "ws://127.0.0.1:9/ingest?t=tok", kbps: 6000, WebSocketImpl: FakeWS, spawnImpl: failingSpawn });
  const closed = new Promise((r) => link.on("closed", r));
  const starting = link.prepare();
  const c = await closed;
  assert.equal(c.code, 4500);
  assert.equal(c.why, "bridge:spawn");
  assert.doesNotMatch(c.why, /Users|Private/);
  // Both tries failed to start it (relay.js tries ffmpeg twice).
  await assert.rejects(starting, /Local stream bridge couldn't start/);
});

test("the relay closing the link is tagged with its code; what ffmpeg put out is counted", async () => {
  FakeWS.reset();
  const link = new RelayLink({ ffmpeg: "ffmpeg.exe", url: "ws://127.0.0.1:9/ingest?t=tok", kbps: 6000, WebSocketImpl: FakeWS, spawnImpl: fakeSpawn });
  const closed = new Promise((r) => link.on("closed", r));
  const opened = new Promise((r) => link.on("open", r));
  await link.start();
  await opened;
  assert.equal(link.received, 0);
  fakeSpawn.last.stdout.write(Buffer.alloc(100, 1));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(link.received, 100);
  FakeWS.last.close(4401, "bad token");
  const c = await closed;
  assert.equal(c.code, 4401);
  assert.equal(c.why, "relay:4401");
});

test("the engine's own reason for closing a link reaches Studio as given", async () => {
  const link = new RelayLink({ ffmpeg: "ffmpeg.exe", url: "ws://127.0.0.1:9/ingest?t=tok", kbps: 6000, WebSocketImpl: FakeWS, spawnImpl: fakeSpawn });
  const closed = new Promise((r) => link.on("closed", r));
  await link.start();
  link.shut(4500, "Engine output stopped", "obs:-4");
  const c = await closed;
  assert.deepEqual([c.code, c.reason, c.why], [4500, "Engine output stopped", "obs:-4"]);
});

test("not a relay address: refused before anything starts", async () => {
  const link = new RelayLink({ ffmpeg: "ffmpeg.exe", url: "wss://evil.example/x", kbps: 6000, WebSocketImpl: FakeWS, spawnImpl: fakeSpawn });
  await assert.rejects(link.start(), /Not a WhosLive relay/);
});

/** A spawn whose first `failures` ffmpegs die at once (exit 1, or a spawn error), and later ones keep running. */
function flakySpawn(failures, how = "exit") {
  let n = 0;
  const spawn = () => {
    const p = fakeSpawn();
    if (n++ < failures)
      setTimeout(() => {
        if (how === "error") p.emit("error", Object.assign(new Error("spawn EACCES"), { code: "EACCES" }));
        else {
          p.stderr.write("bind failed");
          p.emit("exit", 1);
        }
      }, 5);
    return p;
  };
  spawn.count = () => n;
  return spawn;
}

test("an ffmpeg that dies as it starts is started once more on a fresh port, and the link carries on", async () => {
  const spawn = flakySpawn(1);
  const logs = [];
  const link = new RelayLink({ ffmpeg: "ffmpeg.exe", url: "ws://127.0.0.1:9/ingest?t=tok", kbps: 6000, WebSocketImpl: FakeWS, spawnImpl: spawn, log: (...a) => logs.push(a.join(" ")) });
  let closed = null;
  link.on("closed", (c) => (closed = c));
  await link.prepare();
  assert.equal(spawn.count(), 2);
  assert.equal(closed, null);
  assert.ok(logs.some((l) => /bridge exited code=1 bind failed \(try 1 of 2\)/.test(l)));
  link.shut(1000, "done");
});

test("an ffmpeg that dies twice: the start fails with the bridge's reason and its fixed label", async () => {
  const link = new RelayLink({ ffmpeg: "ffmpeg.exe", url: "ws://127.0.0.1:9/ingest?t=tok", kbps: 6000, WebSocketImpl: FakeWS, spawnImpl: flakySpawn(2) });
  const closed = new Promise((r) => link.on("closed", r));
  await assert.rejects(link.prepare(), /^Error: Local stream bridge stopped$/);
  const c = await closed;
  assert.equal(c.code, 4500);
  assert.equal(c.why, "bridge:exit:1");
});

test("an ffmpeg Windows won't run (antivirus): the start says the bridge couldn't start", async () => {
  const link = new RelayLink({ ffmpeg: "ffmpeg.exe", url: "ws://127.0.0.1:9/ingest?t=tok", kbps: 6000, WebSocketImpl: FakeWS, spawnImpl: flakySpawn(2, "error") });
  const closed = new Promise((r) => link.on("closed", r));
  await assert.rejects(link.prepare(), /couldn't start/);
  assert.equal((await closed).why, "bridge:spawn");
});

test("a link counts what ffmpeg hands over, from the first byte", async () => {
  const link = new RelayLink({ ffmpeg: "ffmpeg.exe", url: "ws://127.0.0.1:9/ingest?t=tok", kbps: 6000, WebSocketImpl: FakeWS, spawnImpl: fakeSpawn });
  await link.prepare();
  assert.equal(link.received, 0);
  fakeSpawn.last.stdout.write(Buffer.alloc(100));
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(link.received, 100);
  link.shut(1000, "done");
});

test("ffmpeg.exe counts as unusable only when it couldn't start, stopped before OBS sent it anything, or OBS couldn't reach it", () => {
  const link = (bridge, closedWhy, received) => ({ bridge, closedWhy, received });
  assert.equal(ffmpegUnusable(link("ffmpeg", "bridge:spawn", 0)), true);
  assert.equal(ffmpegUnusable(link("ffmpeg", "bridge:exit:1", 0)), true);
  assert.equal(ffmpegUnusable(link("ffmpeg", "bridge:exit:none", 0)), true);
  // It had already put the stream out: a stop later (OBS ended, a kill mid-stream) says nothing about running it.
  assert.equal(ffmpegUnusable(link("ffmpeg", "bridge:exit:0", 4096)), false);
  // It ran, but OBS couldn't reach it on this PC (security software blocking its port): OBS's "couldn't connect".
  assert.equal(ffmpegUnusable(link("ffmpeg", "obs:-2", 0)), true);
  assert.equal(ffmpegUnusable(link("ffmpeg", "obs:-2", 4096)), false);
  assert.equal(ffmpegUnusable(link("js", "obs:-2", 0)), false);
  // Not the bridge's doing, or already the built-in bridge.
  assert.equal(ffmpegUnusable(link("ffmpeg", "obs:-4", 0)), false);
  assert.equal(ffmpegUnusable(link("ffmpeg", "relay:4401", 0)), false);
  assert.equal(ffmpegUnusable(link("js", "bridge:js", 0)), false);
  assert.equal(ffmpegUnusable(null), false);
});

class FakeBridge {
  static last = null;
  constructor({ key }) {
    this.key = key;
    this.handlers = {};
    this.paused = false;
    this.closed = false;
    FakeBridge.last = this;
  }
  on(name, fn) {
    this.handlers[name] = fn;
    return this;
  }
  emit(name, ...args) {
    this.handlers[name]?.(...args);
  }
  listen() {
    return Promise.resolve(51999);
  }
  pause() {
    this.paused = true;
  }
  resume() {
    this.paused = false;
  }
  close() {
    this.closed = true;
  }
}

test("the built-in bridge: no ffmpeg.exe started; its Matroska goes up the same link, and it closes with the link", async () => {
  FakeWS.reset();
  let spawned = 0;
  const link = new RelayLink({ ffmpeg: "ffmpeg.exe", url: "ws://127.0.0.1:9/ingest?t=tok", kbps: 6000, bridge: "js", WebSocketImpl: FakeWS, spawnImpl: (...a) => (spawned++, fakeSpawn(...a)), BridgeImpl: FakeBridge });
  const opened = new Promise((r) => link.on("open", r));
  const closed = new Promise((r) => link.on("closed", r));
  await link.prepare();
  assert.equal(spawned, 0);
  assert.deepEqual(link.rtmp, { server: "rtmp://127.0.0.1:51999/live", key: link.key });
  assert.equal(FakeBridge.last.key, link.key);
  link.connect();
  await opened;
  FakeBridge.last.emit("data", Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(link.received, 4);
  assert.equal(FakeWS.last.sent.length, 1);
  // OBS's connection to it ended: the link closes so Studio reconnects, tagged as the built-in bridge.
  FakeBridge.last.emit("close");
  const c = await closed;
  assert.deepEqual([c.code, c.why], [4500, "bridge:js"]);
  assert.equal(FakeBridge.last.closed, true);
  assert.equal(ffmpegUnusable(link), false);
});

test("a stream that broke in the built-in bridge closes the link with the same tag", async () => {
  const link = new RelayLink({ ffmpeg: "ffmpeg.exe", url: "ws://127.0.0.1:9/ingest?t=tok", kbps: 6000, bridge: "js", WebSocketImpl: FakeWS, spawnImpl: fakeSpawn, BridgeImpl: FakeBridge });
  const closed = new Promise((r) => link.on("closed", r));
  await link.start();
  FakeBridge.last.emit("error", new Error("RTMP publish with the wrong key"));
  const c = await closed;
  assert.deepEqual([c.code, c.reason, c.why], [4500, "Local stream bridge stopped", "bridge:js"]);
});
