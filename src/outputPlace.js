// The output window's title, size and where OBS draws in it (outputWindow.js). Pure, so it's tested without Electron.

/** The title TikTok LIVE Studio lists under Window capture. Studio's steps name it (the web's TIKTOK_OUTPUT_TITLE). */
export const OUTPUT_TITLE = "WhosLive Output (TikTok)";

/** A black page under OBS's picture, titled like the window. */
export const OUTPUT_PAGE =
  "data:text/html;charset=utf-8," +
  encodeURIComponent(`<!doctype html><meta charset="utf-8"><title>${OUTPUT_TITLE}</title><body style="margin:0;background:#000;cursor:none"></body>`);

/** Its first size: 9:16, most of the screen's height (DIP), never tiny and never taller than 1280. */
export function outputSize(workArea) {
  const h = Number.isFinite(workArea?.height) ? workArea.height : 1040;
  const height = Math.max(480, Math.min(1280, Math.round(h - 80)));
  return { width: Math.round((height * 9) / 16), height };
}

/** Where OBS draws: the whole content area, in physical pixels (OBS's display is a child window of it). */
export function outputRect(contentSize, scaleFactor) {
  const s = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  const [w, h] = Array.isArray(contentSize) ? contentSize : [0, 0];
  return { x: 0, y: 0, width: Math.max(1, Math.round((Number(w) || 0) * s)), height: Math.max(1, Math.round((Number(h) || 0) * s)) };
}

/**
 * A minimized output window, put back without taking focus (SW_SHOWNOACTIVATE), or restored if that didn't do it:
 * TikTok LIVE Studio can't capture a minimized window. Nothing for a window that's gone or not minimized.
 */
export function unminimize(w) {
  if (!w || w.isDestroyed() || !w.isMinimized()) return;
  w.showInactive();
  if (w.isMinimized()) w.restore();
}
