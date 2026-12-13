// Studio's own windows while you're using something else, a game most of all. OBS's window sits still when you're not
// using it. Studio's page doesn't: the ribbons moving behind it, the owl in the header and the pulsing dots redraw all
// the time, and every redraw makes Chromium blur the background of each glass tile again, on the graphics card the game
// is using. That's what cost frames in game before anyone went live.
//
// So a Studio window that isn't the one in front holds its page's looping animations still, and lets the page's own
// animation loops (the ribbons, the owl) draw a few frames a second; minimized or hidden, one a second. Nothing else
// waits: chat, counts, meters, OBS's previews, the engine's calls and timers all run as before, and one-off frame
// requests (placing OBS's preview, measuring a popup) go through at once. The moment the window is in front again,
// everything moves as before.
//
// This replaces webContents.setFrameRate, which never did anything here: Electron only applies it to offscreen windows.

/** "on": the window is in front. "quiet": on screen behind another app. "paused": minimized or hidden. */
export function studioQuiet({ focused = true, minimized = false, visible = true } = {}) {
  if (minimized || visible === false) return "paused";
  return focused ? "on" : "quiet";
}

/** The least time between two frames of an animation loop in the page, per state (0: every frame, as the screen draws). */
export const LOOP_MS = { on: 0, quiet: 250, paused: 1000 };

/** How often a quiet page looks for looping animations that started since (a new dot, a spinner). */
export const SWEEP_MS = 2000;

// Runs in the page's main world (webContents.executeJavaScript). Safe to run again with another state, and the first
// run on a page that's in front changes nothing anyone can see. A frame request made from inside a frame callback is
// a loop's next frame: that one waits for `ms`. Every other request goes straight to Chromium. Only animations that
// repeat forever are held, and only by this script; on the way back only the ones it held, still on the page and still
// held, play again (a loop the page ended meanwhile stays ended).
const PAGE = `function (ms, sweepMs) {
  var w = window, d = document, q = w.__wlQuiet;
  if (!q) {
    var raf = w.requestAnimationFrame.bind(w), caf = w.cancelAnimationFrame.bind(w);
    q = w.__wlQuiet = { ms: 0, depth: 0, seq: 0, wait: new Map(), held: new Set(), sweep: 0 };
    var run = function (cb, t) { q.depth++; try { cb(t); } finally { q.depth--; } };
    var later = function (id, e) { e.frame = raf(function (t) { q.wait.delete(id); run(e.cb, t); }); };
    w.requestAnimationFrame = function (cb) {
      if (typeof cb !== "function") return raf(cb);
      if (!q.ms || !q.depth) return raf(function (t) { run(cb, t); });
      var id = -(++q.seq), e = { cb: cb, timer: 0, frame: 0 };
      e.timer = setTimeout(function () { e.timer = 0; later(id, e); }, q.ms);
      q.wait.set(id, e);
      return id;
    };
    w.cancelAnimationFrame = function (id) {
      var e = q.wait.get(id);
      if (!e) return caf(id);
      q.wait.delete(id);
      clearTimeout(e.timer);
      if (e.frame) caf(e.frame);
    };
    q.flush = function () {
      q.wait.forEach(function (e, id) { if (!e.timer) return; clearTimeout(e.timer); e.timer = 0; later(id, e); });
    };
    q.hold = function () {
      var all = d.getAnimations ? d.getAnimations() : [];
      for (var i = 0; i < all.length; i++) {
        var a = all[i];
        if (a.playState !== "running") continue;
        var t = a.effect && a.effect.getTiming ? a.effect.getTiming() : null;
        if (!t || t.iterations !== Infinity) continue;
        try { a.pause(); q.held.add(a); } catch (err) {}
      }
    };
    q.release = function () {
      var now = new Set(d.getAnimations ? d.getAnimations() : []);
      q.held.forEach(function (a) { try { if (now.has(a) && a.playState === "paused") a.play(); } catch (err) {} });
      q.held.clear();
    };
  }
  q.ms = ms;
  if (ms) {
    q.hold();
    if (!q.sweep) q.sweep = setInterval(q.hold, sweepMs);
  } else {
    if (q.sweep) clearInterval(q.sweep);
    q.sweep = 0;
    q.release();
    q.flush();
  }
  return ms;
}`;

/** The script that puts a page in `state` (studioQuiet). An unknown state is "on". */
export function quietScript(state) {
  const ms = Object.hasOwn(LOOP_MS, state) ? LOOP_MS[state] : 0;
  return `(${PAGE})(${ms}, ${SWEEP_MS})`;
}

/** The window changes that can change its state. */
export const QUIET_EVENTS = ["focus", "blur", "minimize", "restore", "hide", "show"];

/** What each window's page last heard: it's only told again when that changes. */
const told = new WeakMap();

/**
 * Keeps a Studio window's page told whether the window is in front (a BrowserWindow, or anything shaped like one).
 * `mayTell` is asked every time, so only Studio's own pages (and the blank windows they open) ever get the script.
 */
export function watchQuiet(bw, mayTell) {
  const tell = () => {
    if (!bw || bw.isDestroyed()) return;
    const state = studioQuiet({ focused: bw.isFocused(), minimized: bw.isMinimized(), visible: bw.isVisible() });
    if (told.get(bw) === state || !mayTell()) return;
    told.set(bw, state);
    void Promise.resolve()
      .then(() => bw.webContents.executeJavaScript(quietScript(state)))
      .catch(() => void 0);
  };
  for (const ev of QUIET_EVENTS) bw.on(ev, tell);
  // A new page starts with everything moving: it hears from us only when its window isn't in front.
  bw.webContents.on("dom-ready", () => {
    told.set(bw, "on");
    tell();
  });
  return tell;
}
