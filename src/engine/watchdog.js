// When the engine has stopped answering while live. The engine sends its numbers every second (host.js statsTick), so a
// long silence means OBS froze inside a call (Speeeedy1's stayed frozen for 12 minutes) and only a fresh engine clears
// it. Pure, so it is tested without Electron (tests/engine/watchdog.test.mjs).

/** Silence that means frozen while live. Calls that can run long (a scene, a recording's start) finish well inside it. */
export const HEARD_MS = 20_000;
/** While OBS's browser source loads ("busy"), OBS answers nothing for a moment: a longer allowance. */
export const BUSY_HEARD_MS = 60_000;
/** How often the app looks. */
export const WATCH_MS = 2_000;

/** True when the engine is live and has said nothing for too long. Never while not live: a preview freeze shows up as
 *  Studio's own call failing, and nothing is lost by waiting. */
export function engineFrozen({ streaming, busy, lastHeard, now }) {
  if (!streaming || !Number.isFinite(lastHeard) || lastHeard <= 0) return false;
  return now - lastHeard > (busy ? BUSY_HEARD_MS : HEARD_MS);
}
