import { EventEmitter } from "node:events";
import { test } from "node:test";
import assert from "node:assert/strict";
import { AppUpdates, FIRST_CHECK_MS, LATER_MS } from "../../src/updates.js";

function setup() {
  const updater = new EventEmitter();
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.checkForUpdates = async () => {};
  const installed = [];
  updater.quitAndInstall = (...args) => installed.push(args);
  const asks = [];
  const timers = [];
  const env = {
    updater,
    version: "0.1.6",
    ask: async (_w, o) => {
      asks.push(o);
      return { response: 1 };
    },
    windows: () => [],
    main: () => null,
    changed() {},
    timers,
    // Called as a bare function (env.setTimer ?? setTimeout), so it cannot use `this`.
    setTimer(fn, ms) {
      timers.push({ fn, ms });
      return timers.length;
    },
    every: () => 0,
    installed,
    asks,
  };
  return { updater, env, app: new AppUpdates(env) };
}

function win() {
  return {
    destroyed: false,
    isDestroyed() { return this.destroyed; },
    close() {
      this.destroyed = true;
      this.onclosed?.();
    },
    once(ev, fn) {
      if (ev === "closed") this.onclosed = fn;
    },
  };
}

const POPUP = {
  phase: "ready",
  layout: "center",
  title: "Update ready",
  text: "Restart WhosLive Studio to install it.",
  warning: "",
  canRestart: true,
  restartLabel: "Restart now",
  laterLabel: "Later",
};

test("a download shows its version and percent, and a finished download asks for a restart in the middle", () => {
  const { updater, env, app } = setup();
  updater.emit("update-available", { version: "v1.2.3" });
  assert.deepEqual(app.banner(), { phase: "downloading", text: "Downloading update v1.2.3\u2026 0%" });
  assert.equal(app.menuLabel(), "Downloading 1.2.3\u2026");
  updater.emit("download-progress", { percent: 41.6 });
  assert.equal(app.banner().text, "Downloading update v1.2.3\u2026 42%");
  assert.equal(app.menuLabel(), "Downloading 1.2.3 (42%)\u2026");
  updater.emit("download-progress", { percent: 140 });
  assert.equal(app.banner().text, "Downloading update v1.2.3\u2026 100%");
  updater.emit("update-downloaded", { version: "1.2.3" });
  assert.equal(env.asks.length, 0, "the app's own popup, not a system dialog");
  assert.deepEqual(app.banner(), POPUP);
  assert.equal(updater.autoInstallOnAppQuit, true);
});

test("Later puts the popup off for an hour, then it asks again; it still installs on the next quit", async () => {
  const { updater, env, app } = setup();
  let now = 1_000_000;
  env.now = () => now;
  updater.emit("update-downloaded", { version: "1.2.3" });
  app.later();
  assert.equal(app.banner(), null);
  assert.equal(env.timers.at(-1).ms, LATER_MS);
  assert.equal(LATER_MS, 60 * 60 * 1000);
  assert.equal(app.menuLabel(), "Restart to update to 1.2.3");
  assert.equal(updater.autoInstallOnAppQuit, true);
  assert.equal(env.installed.length, 0);
  assert.equal(app.state.kind, "ready");
  updater.emit("update-downloaded", { version: "1.2.3" });
  assert.equal(app.banner(), null, "the same version stays put off");
  let changes = 0;
  env.changed = () => changes++;
  now += LATER_MS;
  env.timers.at(-1).fn();
  assert.equal(changes, 1, "the popup is drawn again");
  assert.deepEqual(app.banner(), POPUP);
  app.later();
  updater.emit("update-available", { version: "1.2.4" });
  updater.emit("update-downloaded", { version: "1.2.4" });
  assert.deepEqual(app.banner(), POPUP, "a newer version asks straight away");
});

test("the Help menu's restart brings a put-off update back and restarts", async () => {
  const { updater, env, app } = setup();
  const w = win();
  env.windows = () => [w];
  env.main = () => w;
  updater.emit("update-downloaded", { version: "1.2.3" });
  app.later();
  assert.equal(app.banner(), null);
  app.menuClick();
  assert.equal(app.snoozed, null);
  await Promise.resolve();
  assert.equal(w.destroyed, true);
  assert.equal(app.restarting, true);
});

test("a live stream keeps Restart visible but does not restart", async () => {
  const { updater, env, app } = setup();
  const w = win();
  env.windows = () => [w];
  env.main = () => w;
  updater.emit("update-downloaded", { version: "2.0.0" });
  app.setLive(true);
  const notice = app.banner();
  assert.equal(notice.text, "Update ready, restart to install");
  assert.equal(notice.layout, undefined, "while live it stays a title-bar line: nothing covers the stream");
  assert.equal(notice.canRestart, false);
  assert.equal(notice.warning, "You're live. Restart when you stop streaming.");
  await app.restartNow();
  assert.equal(w.destroyed, false);
  assert.equal(app.restarting, false);
  app.menuClick();
  assert.equal(w.destroyed, false);
  let changes = 0;
  env.changed = () => changes++;
  app.setLive(false);
  assert.equal(changes, 1, "the stream stopping brings the popup up");
  assert.deepEqual(app.banner(), POPUP);
  await app.restartNow();
  assert.equal(w.destroyed, true);
  assert.equal(app.restarting, true);
});

test("a background failure is a short notice and a manual check still explains itself", async () => {
  const { updater, env, app } = setup();
  updater.emit("error", new Error("offline"));
  assert.deepEqual(app.banner(), { phase: "error", text: "Update failed, will retry" });
  assert.equal(env.asks.length, 0);
  assert.equal(env.timers.at(-1).ms, 8000);
  env.timers.at(-1).fn();
  assert.equal(app.banner(), null);
  assert.equal(app.state.kind, "error");

  updater.checkForUpdates = async () => { throw new Error("offline"); };
  await app.check(true);
  assert.equal(app.banner(), null);
  assert.equal(env.asks.at(-1).message, "Couldn't check for updates");
  updater.emit("error", new Error("offline"));
  assert.equal(env.asks.length, 1, "the updater's own error does not ask a second time");
});

test("checking and up to date stay quiet, and progress before a download is ignored", async () => {
  const { updater, env, app } = setup();
  updater.emit("download-progress", { percent: 50 });
  assert.equal(app.banner(), null);
  app.set({ kind: "checking", manual: false });
  assert.equal(app.banner(), null);
  assert.equal(app.menuLabel(), "Checking for updates\u2026");
  updater.emit("update-not-available");
  assert.equal(env.asks.length, 0);
  await app.check(true);
  updater.emit("update-not-available");
  assert.equal(env.asks[0].message, "You're up to date");
});

test("staying in the app cancels the restart and leaves the update for the next quit", async () => {
  const { updater, env, app } = setup();
  const w = win();
  w.close = () => {};
  env.windows = () => [w];
  env.main = () => w;
  updater.emit("update-downloaded", { version: "1.2.3" });
  const pending = app.restartNow();
  assert.equal(env.timers.at(-1).ms, 15000);
  env.timers.at(-1).fn();
  await pending;
  assert.equal(app.restarting, false);
  assert.equal(env.installed.length, 0);
  assert.equal(updater.autoInstallOnAppQuit, true);
  assert.deepEqual(app.banner(), POPUP);
});

test("install still runs the installer visibly after the engine is released", async () => {
  const { updater, env, app } = setup();
  let released = false;
  env.beforeInstall = async () => { released = true; };
  updater.emit("update-downloaded", { version: "1.2.3" });
  env.windows = () => [];
  await app.restartNow();
  assert.equal(released, true);
  assert.deepEqual(env.installed, [[false, true]]);
  assert.equal(app.restarting, false);
});

test("the first check runs right after launch, so a waiting update shows within seconds", async () => {
  const { updater, env, app } = setup();
  let checks = 0;
  updater.checkForUpdates = async () => {
    checks++;
  };
  app.start();
  assert.equal(env.timers.length, 1);
  assert.ok(env.timers[0].ms <= 2000, `first check ${env.timers[0].ms} ms after launch`);
  assert.equal(env.timers[0].ms, FIRST_CHECK_MS);
  env.timers[0].fn();
  await Promise.resolve();
  assert.equal(checks, 1);
  updater.emit("update-available", { version: "9.9.9" });
  assert.equal(app.banner().phase, "downloading");
});
