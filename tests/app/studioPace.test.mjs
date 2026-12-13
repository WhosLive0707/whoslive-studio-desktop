import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { LOOP_MS, QUIET_EVENTS, quietScript, studioQuiet, SWEEP_MS, watchQuiet } from "../../src/studioPace.js";

test("a Studio window is quiet whenever it isn't the one in front, live or not, and paused when nobody can see it", () => {
  assert.equal(studioQuiet({ focused: true, minimized: false, visible: true }), "on");
  assert.equal(studioQuiet({ focused: false, minimized: false, visible: true }), "quiet");
  assert.equal(studioQuiet({ focused: false, minimized: true, visible: true }), "paused");
  assert.equal(studioQuiet({ focused: true, minimized: false, visible: false }), "paused");
  assert.equal(studioQuiet(), "on");
  // The page's loops: every frame in front, a few a second behind a game, one a second minimized.
  assert.equal(LOOP_MS.on, 0);
  assert.ok(LOOP_MS.quiet >= 100 && LOOP_MS.quiet <= 500);
  assert.equal(LOOP_MS.paused, 1000);
  assert.ok(SWEEP_MS >= 500 && SWEEP_MS <= 5000);
});

test("the page script carries the state's frame spacing, and an unknown state is the window in front", () => {
  assert.match(quietScript("quiet"), new RegExp(`\\)\\(${LOOP_MS.quiet}, ${SWEEP_MS}\\)$`));
  assert.match(quietScript("paused"), new RegExp(`\\)\\(${LOOP_MS.paused}, ${SWEEP_MS}\\)$`));
  assert.match(quietScript("on"), new RegExp(`\\)\\(0, ${SWEEP_MS}\\)$`));
  assert.match(quietScript("__proto__"), new RegExp(`\\)\\(0, ${SWEEP_MS}\\)$`));
  assert.match(quietScript(undefined), new RegExp(`\\)\\(0, ${SWEEP_MS}\\)$`));
  // One self-contained expression (it runs in the page, with none of this module around it).
  assert.doesNotThrow(() => new Function(`return ${quietScript("quiet")}`));
});

/** A stand-in page: frames on demand, timers on demand, and CSS-like animations. */
function fakePage() {
  let frameSeq = 0;
  let frames = new Map();
  let timerSeq = 0;
  const timers = new Map();
  const intervals = new Map();
  const anims = [];
  const anim = (iterations, playState = "running") => {
    const a = {
      playState,
      effect: { getTiming: () => ({ iterations }) },
      pause() {
        this.playState = "paused";
      },
      play() {
        this.playState = "running";
      },
    };
    anims.push(a);
    return a;
  };
  const window = {
    requestAnimationFrame(cb) {
      if (typeof cb !== "function") throw new TypeError("not a function");
      frames.set(++frameSeq, cb);
      return frameSeq;
    },
    cancelAnimationFrame(id) {
      frames.delete(id);
    },
  };
  const document = { getAnimations: () => anims.filter((a) => a.playState !== "idle") };
  const env = {
    window,
    document,
    setTimeout: (fn, ms) => (timers.set(++timerSeq, { fn, ms }), timerSeq),
    clearTimeout: (id) => timers.delete(id),
    setInterval: (fn, ms) => (intervals.set(++timerSeq, { fn, ms }), timerSeq),
    clearInterval: (id) => intervals.delete(id),
  };
  const run = (state) => new Function(...Object.keys(env), `return ${quietScript(state)}`)(...Object.values(env));
  const frame = (t = 0) => {
    const now = frames;
    frames = new Map();
    for (const cb of now.values()) cb(t);
  };
  const tick = () => {
    const now = [...timers.entries()];
    timers.clear();
    for (const [, { fn }] of now) fn();
  };
  return { window, run, frame, tick, timers, intervals, anim, pending: () => frames.size };
}

test("behind a game, a page's animation loop waits between frames; a one-off frame request never waits", () => {
  const p = fakePage();
  let loops = 0;
  let oneOff = 0;
  const loop = () => {
    loops++;
    p.window.requestAnimationFrame(loop);
  };
  p.window.requestAnimationFrame(loop);
  p.frame();
  assert.equal(loops, 1);
  assert.equal(p.run("quiet"), LOOP_MS.quiet);
  // A loop that started before the script ran: the frame it already asked for goes as usual, and one more while the
  // script learns it's a loop.
  p.frame();
  p.frame();
  assert.equal(loops, 3);
  // From then on each frame of the loop waits for a timer of LOOP_MS.quiet first.
  p.frame();
  assert.equal(loops, 3);
  assert.equal(p.pending(), 0);
  assert.deepEqual([...p.timers.values()].map((t) => t.ms), [LOOP_MS.quiet]);
  // A one-off request (placing OBS's preview, say) still goes on the next frame.
  p.window.requestAnimationFrame(() => oneOff++);
  p.frame();
  assert.equal(oneOff, 1);
  assert.equal(loops, 3);
  p.tick();
  p.frame();
  assert.equal(loops, 4);
  // Back in front: the waiting frame goes now, and the loop runs every frame again.
  p.frame();
  assert.equal(loops, 4);
  assert.equal(p.timers.size, 1);
  p.run("on");
  assert.equal(p.timers.size, 0);
  p.frame();
  assert.equal(loops, 5);
  p.frame();
  assert.equal(loops, 6);
});

test("a waiting frame can be cancelled like any other, and a broken callback is still the page's error", () => {
  const p = fakePage();
  let ran = 0;
  let id = 0;
  const loop = () => {
    ran++;
    id = p.window.requestAnimationFrame(loop);
  };
  p.run("quiet");
  p.window.requestAnimationFrame(loop);
  p.frame();
  assert.ok(id < 0, "the loop's next frame is a waiting one");
  p.window.cancelAnimationFrame(id);
  assert.equal(p.timers.size, 0);
  p.tick();
  p.frame();
  assert.equal(ran, 1);
  // Cancelled after its timer fired but before its frame: that frame never runs either.
  p.window.requestAnimationFrame(loop);
  p.frame();
  p.tick();
  assert.equal(p.pending(), 1);
  p.window.cancelAnimationFrame(id);
  assert.equal(p.pending(), 0);
  assert.equal(ran, 2);
  // The page's own ids still cancel.
  const own = p.window.requestAnimationFrame(() => ran++);
  p.window.cancelAnimationFrame(own);
  p.frame();
  assert.equal(ran, 2);
  assert.throws(() => p.window.requestAnimationFrame(null), TypeError);
  p.window.requestAnimationFrame(() => {
    throw new Error("page bug");
  });
  assert.throws(() => p.frame(), /page bug/);
  // The throw didn't leave the script thinking it's still inside a frame.
  p.window.requestAnimationFrame(() => ran++);
  p.frame();
  assert.equal(ran, 3);
});

test("behind a game, animations that repeat forever hold still; the rest finish; in front, only those it held play again", () => {
  const p = fakePage();
  const dot = p.anim(Infinity);
  const fadeIn = p.anim(1);
  const pagePaused = p.anim(Infinity, "paused");
  p.run("quiet");
  assert.equal(dot.playState, "paused");
  assert.equal(fadeIn.playState, "running");
  assert.equal(pagePaused.playState, "paused");
  // A spinner that shows up later is held on the next sweep.
  assert.equal(p.intervals.size, 1);
  assert.equal([...p.intervals.values()][0].ms, SWEEP_MS);
  const spinner = p.anim(Infinity);
  [...p.intervals.values()][0].fn();
  assert.equal(spinner.playState, "paused");
  // Running the script again (minimized now) doesn't add a second sweep.
  p.run("paused");
  assert.equal(p.intervals.size, 1);
  // The page ended one of them meanwhile.
  spinner.playState = "idle";
  p.run("on");
  assert.equal(p.intervals.size, 0);
  assert.equal(dot.playState, "running");
  assert.equal(pagePaused.playState, "paused", "one the page paused itself stays paused");
  assert.equal(spinner.playState, "idle", "one the page ended stays ended");
  assert.equal(fadeIn.playState, "running");
});

/** A stand-in BrowserWindow: what watchQuiet reads, and the scripts its page was sent. */
function fakeWindow() {
  const wc = Object.assign(new EventEmitter(), {
    scripts: [],
    fail: false,
    executeJavaScript(s) {
      if (this.fail) return Promise.reject(new Error("page gone"));
      this.scripts.push(s);
      return Promise.resolve();
    },
  });
  return Object.assign(new EventEmitter(), {
    focused: true,
    minimized: false,
    visible: true,
    destroyed: false,
    webContents: wc,
    isFocused() {
      return this.focused;
    },
    isMinimized() {
      return this.minimized;
    },
    isVisible() {
      return this.visible;
    },
    isDestroyed() {
      return this.destroyed;
    },
  });
}
const settle = () => new Promise((r) => setImmediate(r));

test("a Studio page hears when its window goes behind a game, gets minimized and comes back, once per change", async () => {
  const bw = fakeWindow();
  const wc = bw.webContents;
  let studio = true;
  watchQuiet(bw, () => studio);
  for (const ev of QUIET_EVENTS) assert.equal(bw.listenerCount(ev), 1, ev);
  wc.emit("dom-ready");
  await settle();
  assert.equal(wc.scripts.length, 0, "a page in front hears nothing");
  bw.focused = false;
  bw.emit("blur");
  await settle();
  assert.deepEqual(wc.scripts, [quietScript("quiet")]);
  bw.emit("blur");
  bw.emit("show");
  await settle();
  assert.equal(wc.scripts.length, 1, "nothing changed, nothing sent");
  bw.minimized = true;
  bw.emit("minimize");
  await settle();
  assert.equal(wc.scripts.at(-1), quietScript("paused"));
  bw.minimized = false;
  bw.emit("restore");
  bw.focused = true;
  bw.emit("focus");
  await settle();
  assert.deepEqual(wc.scripts.slice(2), [quietScript("quiet"), quietScript("on")]);
  // The page reloads while a game is in front: the new page is told too.
  bw.focused = false;
  bw.emit("blur");
  wc.emit("dom-ready");
  await settle();
  assert.deepEqual(wc.scripts.slice(4), [quietScript("quiet"), quietScript("quiet")]);
  // A page that isn't Studio's is never sent anything.
  studio = false;
  bw.focused = true;
  bw.emit("focus");
  await settle();
  assert.equal(wc.scripts.length, 6);
  // Studio's again: it learns the current state.
  studio = true;
  bw.emit("focus");
  await settle();
  assert.equal(wc.scripts.at(-1), quietScript("on"));
  // A page that's gone mid-call, and a closed window, are left alone without an error.
  wc.fail = true;
  bw.focused = false;
  bw.emit("blur");
  await settle();
  bw.destroyed = true;
  bw.emit("focus");
  await settle();
  assert.equal(wc.scripts.length, 7);
});
