import { BrowserWindow, session, shell } from "electron";
import { cleanComment, cleanFacebookUrl, FACEBOOK, hostOf, isHost, isSignInPage, SIGN_IN_HOSTS } from "./facebookRules.js";

/**
 * Facebook viewer names (docs: "Facebook viewer names" in README.md). Facebook's own connection (Studio's Connect
 * Facebook) leaves out who is commenting on a personal profile's live. So the streamer signs in to Facebook once in the
 * app (its own window and storage, kept between runs, apart from Studio's pages and browser sources), and while they are
 * live the app opens the live's page in a hidden window of that sign-in and reads each comment's name and words off it
 * (facebookPage.js). Studio gets them as "comments" events and puts the names on its Facebook chat.
 *
 * The app never sees or keeps the password (Facebook's own page takes it) and only checks that Facebook's sign-in
 * cookie is there, never using its value. Facebook's pages stay on facebook.com and get no camera, microphone or other access.
 */
export const FB_PARTITION = "persist:facebook";
const HOME = "https://www.facebook.com/";
const SIGN_IN_URL = "https://www.facebook.com/login/";
/** The sign-in window gives up after this long. */
const SIGN_IN_MS = 15 * 60e3;
const SIGN_IN_CHECK_MS = 1000;
/** The hidden page reports every 5 s; this long without a word and it loads again (twice at most in a row). */
const QUIET_MS = 45e3;
const QUIET_CHECK_MS = 5000;
const MAX_RELOADS = 2;
const MAX_ITEMS = 100;

export class FacebookReader {
  /** @param {{ preload: string, icon?: string, log?: (event: string, fields?: object) => void }} o */
  constructor(o) {
    this.o = o;
    /** The hidden page being read: { win, owner, url, beat, timer, reloads }. One at a time. */
    this.reader = null;
    this.signInWin = null;
    this.signInWait = null;
    this.session = session.fromPartition(FB_PARTITION);
    this.session.setPermissionRequestHandler((_wc, _p, cb) => cb(false));
    this.session.setPermissionCheckHandler(() => false);
  }

  log(event, fields) {
    try {
      this.o.log?.(event, fields);
    } catch {
      /* logging never stops the reader */
    }
  }

  /** Signed in to Facebook in the app: Facebook's sign-in cookie is there (only that it's there is used, never its value). */
  async status() {
    const c = await this.session.cookies.get({ url: HOME, name: "c_user" }).catch(() => []);
    return { signedIn: c.length > 0 };
  }

  /** Facebook's own sign-in in a window of the app; resolves { signedIn } once it's done or the window is closed. */
  signIn(parent) {
    if (this.signInWin && !this.signInWin.isDestroyed()) {
      this.signInWin.focus();
      return this.signInWait;
    }
    const w = new BrowserWindow({
      width: 520,
      height: 760,
      ...(parent && !parent.isDestroyed() ? { parent } : {}),
      title: "Sign in to Facebook",
      autoHideMenuBar: true,
      icon: this.o.icon,
      webPreferences: { partition: FB_PARTITION, contextIsolation: true, sandbox: true, nodeIntegration: false }
    });
    w.setMenuBarVisibility(false);
    keepOn(w.webContents, SIGN_IN_HOSTS, true);
    this.signInWin = w;
    this.signInWait = new Promise((resolve) => {
      let done = false;
      const finish = async (close) => {
        if (done) return;
        done = true;
        clearInterval(check);
        clearTimeout(limit);
        const s = await this.status();
        if (close && !w.isDestroyed()) w.close();
        if (this.signInWin === w) this.signInWin = null;
        this.log("facebook-sign-in", { signedIn: s.signedIn });
        resolve(s);
      };
      // Signed in once Facebook has set its sign-in cookie and moved past its sign-in and confirmation pages.
      const check = setInterval(() => {
        if (w.isDestroyed()) return;
        const at = w.webContents.getURL();
        if (!at || isSignInPage(at)) return;
        void this.status().then((s) => {
          if (s.signedIn) void finish(true);
        });
      }, SIGN_IN_CHECK_MS);
      const limit = setTimeout(() => void finish(true), SIGN_IN_MS);
      w.on("closed", () => void finish(false));
    });
    void w.loadURL(SIGN_IN_URL).catch(() => void 0);
    return this.signInWait;
  }

  /** Signs the app out of Facebook: its sign-in and everything Facebook stored in the app go. */
  async signOut() {
    this.stop();
    if (this.signInWin && !this.signInWin.isDestroyed()) this.signInWin.close();
    await this.session.clearStorageData().catch(() => void 0);
    this.log("facebook-sign-out");
    return { signedIn: false };
  }

  /** Reads the live at `rawUrl` (a facebook.com video address) for `owner` (Studio's page) until stop(). */
  watch(owner, rawUrl) {
    const url = cleanFacebookUrl(rawUrl);
    if (!url) throw new Error("Not a Facebook video address");
    const cur = this.reader;
    if (cur && cur.owner === owner && cur.url === url && !cur.win.isDestroyed()) return { ok: true };
    this.stop();
    const win = new BrowserWindow({
      show: false,
      width: 1366,
      height: 900,
      webPreferences: {
        partition: FB_PARTITION,
        preload: this.o.preload,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false
      }
    });
    const wc = win.webContents;
    wc.setAudioMuted(true);
    keepOn(wc, FACEBOOK, false);
    const r = { win, owner, url, beat: Date.now(), timer: null, reloads: 0 };
    this.reader = r;
    wc.on("did-navigate", (_e, at) => {
      if (!isSignInPage(at)) return;
      // Facebook signed the app out (or wants the streamer to confirm it's them): nothing to read until they sign in.
      this.event(r, "state", { state: "signed-out" });
      this.log("facebook-reader", { state: "signed-out" });
      this.stop(owner, true);
    });
    wc.on("did-fail-load", (_e, code, _desc, _url, isMain) => {
      if (!isMain || code === -3) return;
      this.event(r, "state", { state: "failed", code });
    });
    wc.on("render-process-gone", (_e, d) => {
      if (d.reason === "clean-exit" || this.reader !== r) return;
      this.log("facebook-reader", { state: "crashed", reason: d.reason });
      r.beat = 0;
    });
    r.timer = setInterval(() => {
      if (this.reader !== r || win.isDestroyed()) return;
      if (Date.now() - r.beat < QUIET_MS) return;
      if (r.reloads >= MAX_RELOADS) {
        this.event(r, "state", { state: "failed", code: 0 });
        this.log("facebook-reader", { state: "quiet" });
        this.stop(owner, true);
        return;
      }
      r.reloads++;
      r.beat = Date.now();
      this.event(r, "state", { state: "loading" });
      void win.loadURL(url).catch(() => void 0);
    }, QUIET_CHECK_MS);
    this.event(r, "state", { state: "loading" });
    this.log("facebook-reader", { state: "loading" });
    void win.loadURL(url).catch(() => void 0);
    return { ok: true };
  }

  /** What the hidden page sends (fb:reader): new comments, or its count of comment elements. */
  fromPage(sender, msg) {
    const r = this.reader;
    if (!r || r.win.isDestroyed() || sender !== r.win.webContents) return;
    r.beat = Date.now();
    r.reloads = 0;
    if (msg?.type === "comments" && Array.isArray(msg.items)) {
      const items = msg.items.slice(0, MAX_ITEMS).map(cleanComment).filter(Boolean);
      if (items.length) this.event(r, "comments", { items });
    } else if (msg?.type === "beat") {
      const n = Number(msg.articles);
      this.event(r, "state", { state: "reading", articles: Number.isInteger(n) && n >= 0 ? Math.min(n, 1e4) : 0 });
    }
  }

  event(r, name, data) {
    if (!r.owner.isDestroyed()) r.owner.send("facebook:event", name, data);
  }

  /** Stops reading: for `owner` only when given (its page reloaded or closed). quiet: no "stopped" event. */
  stop(owner, quiet = false) {
    const r = this.reader;
    if (!r || (owner && r.owner !== owner)) return;
    this.reader = null;
    clearInterval(r.timer);
    if (!r.win.isDestroyed()) r.win.destroy();
    if (!quiet) this.event(r, "state", { state: "stopped" });
  }
}

/** A Facebook window stays on its hosts: no pop-ups; any other https link opens in the browser (sign-in) or nowhere. */
function keepOn(wc, hosts, external) {
  const elsewhere = (url) => {
    if (external && /^https:\/\//i.test(url)) void shell.openExternal(url);
  };
  wc.setWindowOpenHandler(({ url }) => {
    elsewhere(url);
    return { action: "deny" };
  });
  // Electron gives the address on the event (details.url); older versions also passed it second.
  const guard = (e, url) => {
    const to = typeof e?.url === "string" ? e.url : typeof url === "string" ? url : "";
    if (isHost(hostOf(to), hosts)) return;
    e.preventDefault();
    elsewhere(to);
  };
  wc.on("will-navigate", guard);
  wc.on("will-redirect", guard);
}
