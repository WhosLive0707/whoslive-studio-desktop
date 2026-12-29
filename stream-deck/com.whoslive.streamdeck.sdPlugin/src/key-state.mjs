// Map Studio's control snapshot onto Stream Deck key state. The plugin always paints from Studio, never from
// "the key was pressed", so mute/record/live stay correct even when Stream Deck would otherwise auto-toggle.

export const END_STREAM_HOLD_MS = 1000;

export const CONTROL_ACTIONS = new Set([
  "com.whoslive.streamdeck.toggle-mic",
  "com.whoslive.streamdeck.toggle-desktop",
  "com.whoslive.streamdeck.toggle-record",
  "com.whoslive.streamdeck.start-stream",
  "com.whoslive.streamdeck.end-stream",
  "com.whoslive.streamdeck.toggle-live",
]);

export function shortErrorTitle(error) {
  const text = String(error ?? "").trim();
  if (!text) return "Failed";
  if (/destination|no dest|connect a /i.test(text)) return "No dest";
  if (/pre-?live|check failed|couldn't go live|could not go live/i.test(text)) return "Check failed";
  if (/not live|isn't live|is not live/i.test(text)) return "Not live";
  if (/already live/i.test(text)) return "Already live";
  if (/not ready/i.test(text)) return "Studio";
  if (/timed out|did not confirm/i.test(text)) return "Timed out";
  return text.length > 14 ? `${text.slice(0, 13)}…` : text;
}

export function paintFor(action, state = {}) {
  if (action === "com.whoslive.streamdeck.toggle-mic") {
    return { state: state.micMuted ? 1 : 0, title: state.micMuted ? "Mic muted" : "Mic live" };
  }
  if (action === "com.whoslive.streamdeck.toggle-desktop") {
    return { state: state.desktopMuted ? 1 : 0, title: state.desktopMuted ? "Desktop muted" : "Desktop" };
  }
  if (action === "com.whoslive.streamdeck.toggle-record") {
    return { state: state.recording ? 1 : 0, title: state.recording ? "Recording" : "Record" };
  }
  if (action === "com.whoslive.streamdeck.start-stream") {
    if (state.live) return { state: 1, title: "Live" };
    if (state.canGoLive === false) return { state: 0, title: "No dest" };
    return { state: 0, title: "Go Live" };
  }
  if (action === "com.whoslive.streamdeck.end-stream") {
    return { state: state.live ? 1 : 0, title: state.live ? "Hold to end" : "Not live" };
  }
  if (action === "com.whoslive.streamdeck.toggle-live") {
    if (state.live) return { state: 1, title: "Live" };
    if (state.canGoLive === false) return { state: 0, title: "No dest" };
    return { state: 0, title: "Go Live" };
  }
  return null;
}

export function endStreamHoldReady(downAt, upAt, holdMs = END_STREAM_HOLD_MS) {
  return typeof downAt === "number" && typeof upAt === "number" && upAt - downAt >= holdMs;
}
