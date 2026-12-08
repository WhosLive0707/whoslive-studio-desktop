// The vertical picture in a window of its own, for another app's Window capture (TikTok LIVE Studio): "WhosLive
// Output (TikTok)", 9:16, nothing but the picture. OBS draws it (engine/host.js outputWindow) straight into this
// window, so it's the same picture the engine streams, at the vertical canvas's own size. The page asks for it to
// open or close; the window's handle and size go from here to the engine and never through the page.
import { BrowserWindow, dialog, screen } from "electron";
import { closeConfirmed, OUTPUT_CLOSE_DIALOG, outputCloseDecision } from "./closeGuard.js";
import { OUTPUT_PAGE, OUTPUT_TITLE, outputRect, outputSize, unminimize } from "./outputPlace.js";

export class OutputWindow {
  /** engine: () => the EngineClient. notify(owner, open): tells that Studio window ("output-window" event). */
  constructor({ engine, icon, notify }) {
    this.engine = engine;
    this.icon = icon;
    this.notify = notify;
    this.win = null;
    this.owner = null;
    this.watched = new WeakSet();
    /** Windows the app itself is closing (Studio asked, Studio's window closed, quitting): those don't ask. */
    this.appCloses = new WeakSet();
  }

  isOpen() {
    return !!this.win && !this.win.isDestroyed();
  }

  /** Opens it (or brings it forward) for this Studio window. */
  open(owner) {
    this.owner = owner;
    if (owner && !this.watched.has(owner)) {
      this.watched.add(owner);
      // Studio's window closes: nothing draws the picture any more, so its output window goes too.
      owner.once("destroyed", () => {
        if (this.owner === owner) this.close();
      });
    }
    if (this.isOpen()) {
      const w = this.win;
      if (w.isMinimized()) w.restore();
      w.show();
      w.focus();
      this.notify(owner, true);
      return { open: true };
    }
    const near = owner ? BrowserWindow.fromWebContents(owner)?.getBounds() : null;
    const display = near ? screen.getDisplayMatching(near) : screen.getPrimaryDisplay();
    const { width, height } = outputSize(display.workArea);
    const w = new BrowserWindow({
      width,
      height,
      useContentSize: true,
      title: OUTPUT_TITLE,
      backgroundColor: "#000000",
      icon: this.icon,
      autoHideMenuBar: true,
      fullscreenable: false,
      // TikTok LIVE Studio can't capture a minimized window (TikTok freezes), so there's no minimize button.
      minimizable: false,
      show: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
    });
    w.setMenuBarVisibility(false);
    // The title stays the one TikTok LIVE Studio lists, and the black page never goes anywhere.
    w.on("page-title-updated", (e) => e.preventDefault());
    w.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    w.webContents.on("will-navigate", (e) => e.preventDefault());
    this.win = w;
    const place = () => this.place();
    w.once("ready-to-show", () => {
      w.show();
      place();
    });
    // A minimized window keeps its picture (OBS skips drawing it); it shows again on restore.
    for (const ev of ["resize", "restore", "show", "moved"]) w.on(ev, place);
    // Minimized anyway (Win+M, a taskbar click): straight back, behind whatever has focus, so TikTok doesn't freeze.
    w.on("minimize", () => setImmediate(() => unminimize(w)));
    // Closing it freezes TikTok: the X asks first. Shutdown and logoff never wait on a question.
    let confirmed = false;
    let asking = false;
    w.on("session-end", () => this.appCloses.add(w));
    w.on("close", (e) => {
      if (outputCloseDecision({ confirmed, byApp: this.appCloses.has(w) }) === "allow") return;
      e.preventDefault();
      if (asking) return;
      asking = true;
      void dialog
        .showMessageBox(w, OUTPUT_CLOSE_DIALOG)
        .then(({ response }) => {
          asking = false;
          if (!closeConfirmed(response) || w.isDestroyed()) return;
          confirmed = true;
          w.close();
        })
        .catch(() => {
          asking = false;
        });
    });
    w.on("closed", () => {
      if (this.win === w) this.win = null;
      void this.call({ show: false });
      this.notify(this.owner, false);
    });
    void w.loadURL(OUTPUT_PAGE);
    this.notify(owner, true);
    return { open: true };
  }

  close() {
    if (!this.isOpen()) return;
    this.appCloses.add(this.win);
    this.win.close();
  }

  /** The app is quitting (main.js before-quit, once nothing stops it): the window closes without asking. */
  letClose() {
    if (this.isOpen()) this.appCloses.add(this.win);
  }

  /** Tells the engine where to draw (again after the engine starts over). Nothing when the window isn't up. */
  place() {
    const w = this.win;
    if (!w || w.isDestroyed() || !w.isVisible() || w.isMinimized()) return;
    const scale = screen.getDisplayMatching(w.getBounds()).scaleFactor;
    void this.call({ show: true, hwnd: w.getNativeWindowHandle(), rect: outputRect(w.getContentSize(), scale) });
  }

  call(args) {
    try {
      return Promise.resolve(this.engine().call("outputWindow", args)).catch(() => undefined);
    } catch {
      return Promise.resolve(undefined);
    }
  }
}
