// Studio's own window while the native engine is live. The page has to keep running (it forwards overlay messages
// and the engine's calls) even when a game covers it, so timers stay on. Only the window compositor slows down:
// a full 60 competes with the game and with OBS's renderer, which is the render-lag Tommy hit. Minimized or
// hidden, Electron's lowest rate is one frame a second, which is as close as the compositor can come to paused.

/** Not live: the rate the window ships with. */
export const STUDIO_FPS_FULL = 60;
/** Live and on screen: enough to use the controls, low enough to stop fighting the game. */
export const STUDIO_FPS_LIVE = 10;
/** Live and minimized or hidden. */
export const STUDIO_FPS_PAUSED = 1;

/**
 * Frames per second for Studio's window. Not live is always the full rate, including while the window is still
 * minimized, so stopping the stream puts the compositor back.
 */
export function studioFrameRate({ live = false, minimized = false, visible = true } = {}) {
  if (!live) return STUDIO_FPS_FULL;
  if (minimized || visible === false) return STUDIO_FPS_PAUSED;
  return STUDIO_FPS_LIVE;
}
