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
