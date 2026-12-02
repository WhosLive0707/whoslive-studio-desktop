import { BrowserWindow, ipcMain } from "electron";
import { randomUUID } from "node:crypto";
import { captionPad, placeUpdateNotice } from "./updatePlace.js";

const NOTICE_H = 26;

/**
 * A small window owned by Studio's window, sitting in its title bar.
 * It is not Studio's page, so it shows on whatever address is loaded (and on the offline page), and it is not an
 * OBS source: the stream is the engine's scene, and this window is never handed to it. While a picture is live the
 * Restart button stays disabled; Later only hides the notice (the update still installs on the next quit).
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
    this.ensure();
    if (this.loaded) this.send();
  }

  /** The main window moved, or a preview tile moved: keep the notice off the picture. */
  place() {
    const parent = this.parent;
    const win = this.win;
    if (!win || win.isDestroyed() || !this.size || !parent || parent.isDestroyed() || !this.model) return;
    try {
      const rect = placeUpdateNotice(
        { window: parent.getBounds(), content: parent.getContentBounds(), fullScreen: parent.isFullScreen() },
        this.size,
        this.opt.previews?.() ?? [],
        { captionPad: captionPad() }
      );
      win.setBounds(rect);
    } catch {
      /* the window is closing */
    }
  }

  destroy() {
    if (this.dead) return;
    this.dead = true;
    try { this.unlisten?.(); } catch { /* parent already gone */ }
    ipcMain.removeAllListeners(this.restartCh);
    ipcMain.removeAllListeners(this.laterCh);
    ipcMain.removeAllListeners(this.sizeCh);
    const win = this.win;
    this.win = null;
    if (win && !win.isDestroyed()) win.destroy();
  }

  ensure() {
    if (this.win && !this.win.isDestroyed()) return;
    ipcMain.removeAllListeners(this.restartCh);
    ipcMain.removeAllListeners(this.laterCh);
    ipcMain.removeAllListeners(this.sizeCh);
    const parent = this.parent;
    const win = new BrowserWindow({
      parent,
      width: 280,
      height: NOTICE_H,
      frame: false,
      thickFrame: false,
      roundedCorners: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      closable: false,
      skipTaskbar: true,
      show: false,
      hasShadow: false,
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
      const width = Math.max(80, Math.min(840, Math.ceil(Number(raw?.w)) || 280));
      this.size = { width, height: NOTICE_H };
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
