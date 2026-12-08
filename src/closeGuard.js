// Closing the window, or quitting, while a stream is live ends it on every platform. Ask first.
// An update restart is already gated on not being live, and must still be able to close the window.

/** 'ask' only while live, until the streamer confirms, and never for an update restart. */
export function closeDecision({ live, confirmed, restarting }) {
  return live && !confirmed && !restarting ? "ask" : "allow";
}

/** Keep streaming is the default and what Escape does. End stream is the second button. */
export const LIVE_CLOSE_DIALOG = {
  type: "warning",
  buttons: ["Keep streaming", "End stream and close"],
  defaultId: 0,
  cancelId: 0,
  noLink: true,
  title: "WhosLive Studio",
  message: "You're live",
  detail: "Closing Studio ends your stream on every platform.",
};

/** True when the streamer chose "End stream and close". */
export function closeConfirmed(response) {
  return response === 1;
}

// The TikTok output window (outputWindow.js): TikTok LIVE Studio captures it, so closing it freezes the TikTok stream.
// Its X asks first. Studio closing it, Studio's own window closing, quitting and shutdown never ask.

/** 'ask' when someone closes it themselves (the X, Alt+F4), until they confirm. */
export function outputCloseDecision({ confirmed, byApp }) {
  return confirmed || byApp ? "allow" : "ask";
}

/** Keep it open is the default and what Escape does. Close anyway is the second button (closeConfirmed: 1). */
export const OUTPUT_CLOSE_DIALOG = {
  type: "warning",
  buttons: ["Keep it open", "Close anyway"],
  defaultId: 0,
  cancelId: 0,
  noLink: true,
  title: "WhosLive Output (TikTok)",
  message: "This freezes your TikTok stream",
  detail: "TikTok LIVE Studio shows this window. Keep it open while you're live on TikTok; it can sit behind other windows.",
};
