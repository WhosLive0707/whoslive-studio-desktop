import { BrowserWindow, ipcMain } from "electron";
import { randomUUID } from "node:crypto";
import { captionPad, placeCenterNotice, placeUpdateNotice } from "./updatePlace.js";

const NOTICE_H = 26;
/** The restart popup in the middle: its size comes from its page, within these. */
const POPUP_MAX = { width: 520, height: 320 };

/**
 * A small window owned by Studio's window: a line in its title bar (downloading, or ready while live), or the
 * restart popup in the middle of its page (ready, nothing live). It is not Studio's page, so it shows on whatever
 * address is loaded (and on the offline page), and it is not an OBS source: the stream is the engine's scene, and
 * this window is never handed to it. It never takes focus from Studio or a game. While a picture is live Restart
 * stays disabled; Later only puts the popup off (the update still installs on the next quit).
 */
export class UpdateBanner {
  constructor(parent, opt) {
    this.parent = parent;
    this.opt = opt;
    this.token = randomUUID();
    this.stateCh = `update-notice:state:${this.token}`;
    this.restartCh = `update-notice:restart:${this.token}`;
    this.laterCh = `update-notice:later:${this.token}`;
    this.sizeCh = `update-notice:size:${this.token}`;
    this.model = null;
    this.size = null;
    this.win = null;
    /** "bar" (title bar) or "center" (popup): the window is made for one of them. */
    this.layout = "bar";
    this.loaded = false;
    this.dead = false;
  }

  /** The notice window, once something is showing. Restart closes every other window and leaves this one. */
  get window() {
    return this.win && !this.win.isDestroyed() ? this.win : null;
  }

  render(model) {
    if (this.dead) return;
    this.model = model;
    if (!model) {
      if (this.win && !this.win.isDestroyed()) this.win.hide();
      return;
    }
    const layout = model.layout === "center" ? "center" : "bar";
    if (layout !== this.layout) {
      // A title-bar line and a popup are different windows (corners, shadow): the old one goes.
      this.drop();
      this.layout = layout;
      this.size = null;
    }
    this.ensure();
    if (this.loaded) this.send();
  }

  /** The main window moved, or a preview tile moved: keep the notice off the picture. */
  place() {
    const parent = this.parent;
    const win = this.win;
    if (!win || win.isDestroyed() || !this.size || !parent || parent.isDestroyed() || !this.model) return;
    try {
      const frame = { window: parent.getBounds(), content: parent.getContentBounds(), fullScreen: parent.isFullScreen() };
      const rect = this.layout === "center"
        ? placeCenterNotice(frame, this.size)
        : placeUpdateNotice(frame, this.size, this.opt.previews?.() ?? [], { captionPad: captionPad() });
      win.setBounds(rect);
    } catch {
      /* the window is closing */
    }
  }

  destroy() {
    if (this.dead) return;
    this.dead = true;
    this.drop();
  }

  /** The notice window and its listeners go (a new one is made on the next render). */
  drop() {
    try { this.unlisten?.(); } catch { /* parent already gone */ }
    this.unlisten = null;
    ipcMain.removeAllListeners(this.restartCh);
    ipcMain.removeAllListeners(this.laterCh);
    ipcMain.removeAllListeners(this.sizeCh);
    const win = this.win;
    this.win = null;
    this.loaded = false;
    if (win && !win.isDestroyed()) win.destroy();
  }

  ensure() {
    if (this.win && !this.win.isDestroyed()) return;
    ipcMain.removeAllListeners(this.restartCh);
    ipcMain.removeAllListeners(this.laterCh);
    ipcMain.removeAllListeners(this.sizeCh);
    const parent = this.parent;
    const popup = this.layout === "center";
    const win = new BrowserWindow({
      parent,
      width: popup ? 380 : 280,
      height: popup ? 150 : NOTICE_H,
      frame: false,
      thickFrame: false,
      roundedCorners: popup,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      closable: false,
      skipTaskbar: true,
      show: false,
      hasShadow: popup,
      backgroundColor: "#0d1420",
      autoHideMenuBar: true,
      webPreferences: {
        preload: this.opt.preload,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    this.win = win;
    this.loaded = false;
    win.setMenu(null);
    win.setMenuBarVisibility(false);
    try { win.webContents.setVisualZoomLevelLimits(1, 1); } catch { /* already fixed */ }
    const mine = (e) => e.sender === win.webContents;
    ipcMain.on(this.restartCh, (e) => {
      if (!mine(e) || this.model?.phase !== "ready" || this.model.canRestart === false) return;
      this.opt.onRestart?.();
    });
    ipcMain.on(this.laterCh, (e) => {
      if (!mine(e) || this.model?.phase !== "ready") return;
      this.opt.onLater?.();
    });
    ipcMain.on(this.sizeCh, (e, raw) => {
      if (!mine(e) || !this.model) return;
      if (this.layout === "center") {
        const width = Math.max(200, Math.min(POPUP_MAX.width, Math.ceil(Number(raw?.w)) || 380));
        const height = Math.max(80, Math.min(POPUP_MAX.height, Math.ceil(Number(raw?.h)) || 150));
        this.size = { width, height };
      } else {
        const width = Math.max(80, Math.min(840, Math.ceil(Number(raw?.w)) || 280));
        this.size = { width, height: NOTICE_H };
      }
      this.place();
      if (!win.isDestroyed() && !win.isVisible()) win.showInactive();
    });
    const follow = () => this.place();
    const restore = () => {
      this.place();
      if (this.model && this.win && !this.win.isDestroyed() && !this.win.isVisible()) this.win.showInactive();
    };
    for (const ev of ["move", "resize", "maximize", "unmaximize", "enter-full-screen", "leave-full-screen"]) parent.on(ev, follow);
    parent.on("restore", restore);
    this.onParentClosed = () => this.destroy();
    parent.on("closed", this.onParentClosed);
    this.unlisten = () => {
      for (const ev of ["move", "resize", "maximize", "unmaximize", "enter-full-screen", "leave-full-screen"]) parent.removeListener(ev, follow);
      parent.removeListener("restore", restore);
      parent.removeListener("closed", this.onParentClosed);
    };
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (e) => e.preventDefault());
    win.webContents.on("did-finish-load", () => {
      if (this.dead || this.win !== win) return;
      this.loaded = true;
      if (this.model) this.send();
    });
    void win.loadFile(this.opt.page, { query: { t: this.token } }).catch(() => {
      if (this.win === win && !win.isDestroyed()) win.destroy();
      if (this.win === win) {
        this.win = null;
        this.loaded = false;
      }
    });
  }

  send() {
    const win = this.win;
    if (!win || win.isDestroyed() || !this.loaded || !this.model) return;
    win.setTitle(this.model.text || "WhosLive Studio");
    win.webContents.send(this.stateCh, this.model);
  }
}
