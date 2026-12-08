// OBS started at the app's launch (client.js warm(), main.js), before Studio asks for it: Studio's page loads while OBS
// starts, instead of OBS starting only once the page has loaded and asked.

/** How long the device list fetched right after that start stays good for Studio's first `devices`. */
export const EARLY_FRESH_MS = 15_000;
/** How long an engine started at launch waits for a Studio page to use it before it stops (signed out, say). */
export const EARLY_IDLE_MS = 3 * 60_000;

/** The early device list (a promise) for Studio's first `devices`, or null when there's none or it's too old. */
export function earlyDevices(early, now) {
  if (!early?.devices) return null;
  return now - early.at <= EARLY_FRESH_MS ? early.devices : null;
}

/** An engine started at launch that no Studio page has used: it stops (unless it's streaming, which can't happen
 *  without a page, but is never cut). */
export function idleEarly({ owner, running, streaming }) {
  return running && !owner && !streaming;
}
