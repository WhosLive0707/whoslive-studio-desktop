const FIRST_CHECK_MS = 2e4;
const CHECK_EVERY_MS = 6 * 36e5;
const CLOSE_WAIT_MS = 15e3;
const ERROR_BANNER_MS = 8e3;
const verOf = (info) => String(info?.version ?? "").replace(/^v/, "");
const pctOf = (n) => Math.max(0, Math.min(100, Math.round(Number(n) || 0)));

/**
 * Background updates (electron-updater). The Help menu still shows the same state. `banner()` is the title-bar
 * notice, so a download is visible without opening that menu. Later only hides the notice: autoInstallOnAppQuit
 * still installs it the next time the app quits. A live engine stream never starts that restart.
 */
export class AppUpdates {
  constructor(env) {
    this.env = env;
    const u = env.updater;
    u.autoDownload = true;
    u.autoInstallOnAppQuit = true;
    u.on("update-available", (info) => this.set({ kind: "downloading", version: verOf(info), percent: 0 }));
    u.on("download-progress", (p) => {
      if (this.state.kind === "downloading") this.set({ ...this.state, percent: pctOf(p?.percent) });
    });
    u.on("update-not-available", () => {
      const manual = this.state.kind === "checking" && this.state.manual;
      this.set({ kind: "none" });
      if (manual) void this.say("You're up to date", `WhosLive Studio ${env.version} is the newest version.`);
    });
    u.on("update-downloaded", (info) => {
      this.set({ kind: "ready", version: verOf(info) });
    });
    u.on("error", (e) => {
      // check() may already have recorded this failure. A second report must not turn a manual dialog into a banner.
      if (this.state.kind === "error") return;
      const manual = this.state.kind === "checking" && this.state.manual;
      this.fail(e, manual);
    });
  }
  env;
  state = { kind: "idle" };
  /** A restart for the update is underway: the last window closing installs it instead of just quitting. */
  restarting = false;
  /** Ready versions put off with Later. The file still installs the next time the app quits. */
  dismissed = new Set();
  /** True while the engine has a picture going out. Restart stays disabled until this is false. */
  live = false;
  errorToken = null;
  /** The first check a little after start, then every few hours. */
  start() {
    (this.env.setTimer ?? setTimeout)(() => void this.check(false), FIRST_CHECK_MS);
    (this.env.every ?? setInterval)(() => void this.check(false), CHECK_EVERY_MS);
  }
  async check(manual) {
    if (this.state.kind === "ready") {
      if (manual) this.menuClick();
      return;
    }
    if (this.state.kind === "checking" || this.state.kind === "downloading") {
      if (manual) await this.say("Already on it", this.state.kind === "downloading" ? `Downloading WhosLive Studio ${this.state.version}.` : "Checking for updates.");
      return;
    }
    this.set({ kind: "checking", manual });
    try {
      await this.env.updater.checkForUpdates();
    } catch (e) {
      if (this.state.kind === "checking") this.fail(e, manual);
    }
  }
  /** What the Help menu says. */
  menuLabel() {
    const s = this.state;
    if (s.kind === "ready") return `Restart to update to ${s.version}`;
    if (s.kind === "downloading") return `Downloading ${s.version}${s.percent ? ` (${s.percent}%)` : ""}\u2026`;
    if (s.kind === "checking") return "Checking for updates\u2026";
    return "Check for updates\u2026";
  }
  menuClick() {
    if (this.state.kind === "ready") {
      if (this.dismissed.delete(this.state.version)) this.env.changed();
      if (!this.live) void this.restartNow();
      return;
    }
    void this.check(true);
  }
  /**
   * What the title-bar notice shows, or null when it stays hidden.
   * Downloading and a failed background check are quiet. Ready offers Restart now and Later.
   */
  banner() {
    const s = this.state;
    if (s.kind === "downloading") {
      return { phase: "downloading", text: `Downloading update v${s.version}\u2026 ${pctOf(s.percent)}%` };
    }
    if (s.kind === "ready" && !this.dismissed.has(s.version)) {
      const live = this.live;
      return {
        phase: "ready",
        text: "Update ready, restart to install",
        warning: live ? "You're live. Restart when you stop streaming." : "",
        canRestart: !live,
        restartLabel: "Restart now",
        laterLabel: "Later",
      };
    }
    if (s.kind === "error" && s.quiet) return { phase: "error", text: "Update failed, will retry" };
    return null;
  }
  /** The engine went live or came back. The notice's Restart button follows. */
  setLive(live) {
    const next = !!live;
    if (next === this.live) return;
    this.live = next;
    if (this.state.kind === "ready" && !this.dismissed.has(this.state.version)) this.env.changed();
  }
  /** Hide the ready notice. The downloaded update still installs on the next quit. */
  later() {
    if (this.state.kind !== "ready") return;
    this.dismissed.add(this.state.version);
    this.env.changed();
  }
  /**
   * Closes every window first. If Studio is busy it asks, and "Stay" keeps it open: then nothing is installed until
   * the app is closed. Otherwise the last window closing installs the update and starts the new version.
   * Never starts that while a stream is live.
   */
  async restartNow() {
    if (this.state.kind !== "ready" || this.live) return;
    const wins = this.env.windows().filter((w) => !w.isDestroyed());
    if (!wins.length) return this.install();
    this.restarting = true;
    const main = this.env.main() ?? wins[0];
    const closed = await new Promise((res) => {
      if (main.isDestroyed()) return res(true);
      const t = (this.env.setTimer ?? setTimeout)(() => res(false), CLOSE_WAIT_MS);
      main.once("closed", () => {
        clearTimeout(t);
        res(true);
      });
      for (const w of wins) w.close();
    });
    if (!closed) this.restarting = false;
  }
  /** From the app's window-all-closed while restarting: install and run the new version. */
  async install() {
    this.restarting = false;
    // The installer starts before the app quits, so the engine must be gone first (main.js ENGINE_QUIT_MS).
    await Promise.resolve(this.env.beforeInstall?.()).catch(() => undefined);
    // Not silent: the installer's progress bar shows while it works (the engine makes it 30-60 s), and it opens the
    // new version when done. Updates skip its license page.
    this.env.updater.quitAndInstall(false, true);
  }
  fail(e, manual) {
    this.set({ kind: "error", message: String(e?.message ?? e), quiet: !manual });
    if (manual) void this.say("Couldn't check for updates", "Check your internet connection and try again.");
    else this.scheduleErrorHide();
  }
  /** A background failure leaves a short notice, then gets out of the way. The next check is the retry. */
  scheduleErrorHide() {
    const token = {};
    this.errorToken = token;
    (this.env.setTimer ?? setTimeout)(() => {
      if (this.errorToken !== token) return;
      if (this.state.kind === "error" && this.state.quiet) this.set({ ...this.state, quiet: false });
    }, ERROR_BANNER_MS);
  }
  set(s) {
    this.state = s;
    this.env.changed();
  }
  async say(message, detail) {
    await this.env.ask(this.env.main(), { type: "info", buttons: ["OK"], title: "WhosLive Studio", message, detail });
  }
}
