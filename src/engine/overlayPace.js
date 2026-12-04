// How fast an overlay browser plane is drawn. The page already drops a still plane to 2 fps (PR #38) and keeps
// delivering every message, so the picture stays the same while the compositor is not asked to repaint it.
// A plane is also never sampled faster than the stream: frames above the stream fps never appear on the platforms.

/** A plane with nothing moving. The compositor's hubOnly mode ticks at 1 fps; OBS samples the page at this rate. */
export const OVERLAY_IDLE_FPS = 2;

const clamp = (v, lo, hi, d) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d;
};

/** Sample rate for one plane: the stream's fps when it is moving, 2 when nothing on it changed. */
export function overlayDrawFps({ busy, pageFps, streamFps }) {
  const page = clamp(pageFps, 1, 60, 30);
  const stream = clamp(streamFps, 1, 60, 60);
  const active = Math.min(page, stream);
  return busy ? active : Math.min(OVERLAY_IDLE_FPS, active);
}

/**
 * The page's fps query, capped at the stream, written onto the overlay URL as `cap`. The string is unchanged when
 * it already asks for that cap, so a scene update does not reload the page.
 */
export function withOverlayCap(url, streamFps) {
  const stream = clamp(streamFps, 1, 60, 60);
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  const raw = parsed.searchParams.get("fps");
  const pageFps = raw == null || raw === "" ? 30 : clamp(raw, 1, 60, 30);
  const cap = String(Math.min(pageFps, stream));
  if (parsed.searchParams.get("cap") === cap) return url;
  const hashAt = url.indexOf("#");
  const hash = hashAt >= 0 ? url.slice(hashAt) : "";
  const base = hashAt >= 0 ? url.slice(0, hashAt) : url;
  if (/[?&]cap=/.test(base)) {
    parsed.searchParams.set("cap", cap);
    return parsed.toString();
  }
  return `${base}${base.includes("?") ? "&" : "?"}cap=${cap}${hash}`;
}
