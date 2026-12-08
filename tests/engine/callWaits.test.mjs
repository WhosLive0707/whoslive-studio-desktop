import { test } from "node:test";
import assert from "node:assert/strict";
import { CallWaits } from "../../src/engine/callWaits.js";

function fakeTimers() {
  let now = 0;
  let seq = 0;
  const q = new Map();
  return {
    set: (fn, ms) => {
      const k = ++seq;
      q.set(k, { fn, at: now + ms });
      return k;
    },
    clear: (k) => q.delete(k),
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...q].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        q.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = end;
    },
    get size() {
      return q.size;
    },
  };
}

const settled = (p) => {
  const s = { state: "pending", value: undefined };
  p.then((v) => Object.assign(s, { state: "ok", value: v }), (e) => Object.assign(s, { state: "failed", value: e }));
  return s;
};
const tick = () => new Promise((r) => setImmediate(r));

test("a call the engine doesn't answer within its limit fails; an answer settles it", async () => {
  const timers = fakeTimers();
  const w = new CallWaits({ limits: { setScene: 10_000 }, timers });
  const a = settled(w.add(1, "setScene"));
  const b = settled(w.add(2, "devices"));
  assert.equal(w.settle(1, true, { changed: true }), true);
  timers.advance(30_000);
  await tick();
  assert.deepEqual(a, { state: "ok", value: { changed: true } });
  assert.equal(b.state, "failed");
  assert.equal(b.value.message, "The engine didn't answer (devices)");
  assert.equal(w.settle(2, true, {}), false, "too late");
  assert.equal(timers.size, 0);
});

test("while the engine is busy no limit runs, and each waiting call gets its whole limit again after", async () => {
  const timers = fakeTimers();
  const w = new CallWaits({ limits: { preview: 5_000, setScene: 10_000 }, timers });
  const before = settled(w.add(1, "preview"));
  timers.advance(4_000);
  w.pause();
  const during = settled(w.add(2, "setScene"));
  timers.advance(20_000);
  await tick();
  assert.equal(before.state, "pending");
  assert.equal(during.state, "pending");
  w.resume();
  timers.advance(4_999);
  await tick();
  assert.equal(before.state, "pending", "a whole 5 s again, not the 1 s it had left");
  w.settle(2, true, "done");
  timers.advance(1);
  await tick();
  assert.equal(before.state, "failed");
  assert.deepEqual(during, { state: "ok", value: "done" });
});

test("busy for longer than the cap: the limits run again (a stuck engine still fails its calls)", async () => {
  const timers = fakeTimers();
  const w = new CallWaits({ limits: { setAudio: 5_000 }, busyCapMs: 60_000, timers });
  w.pause();
  const c = settled(w.add(1, "setAudio"));
  timers.advance(64_999);
  await tick();
  assert.equal(c.state, "pending");
  timers.advance(1);
  await tick();
  assert.equal(c.state, "failed");
  assert.equal(w.busy, false);
});

test("the engine going away fails every waiting call and ends the busy state", async () => {
  const timers = fakeTimers();
  const w = new CallWaits({ timers });
  w.pause();
  const a = settled(w.add(1, "setScene"));
  const b = settled(w.add(2, "init"));
  w.failAll(new Error("The engine stopped"));
  await tick();
  assert.equal(a.value.message, "The engine stopped");
  assert.equal(b.value.message, "The engine stopped");
  assert.equal(w.size, 0);
  assert.equal(w.busy, false);
  assert.equal(timers.size, 0);
  // An engine error comes back as the call's error.
  const c = settled(w.add(3, "startStream"));
  w.settle(3, false, new Error("No encoder"));
  await tick();
  assert.equal(c.value.message, "No encoder");
});
