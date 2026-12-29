// Extra horizontal pictures beside the main stream (per-platform renditions).
//
// Studio starts one upload per picture (`canvas`: "main", "r1", "r2", …). The engine encodes each picture on its
// own: a second encode only runs when Studio actually starts that picture. When the extra picture wants the same
// size and frame rate as the main mix, it shares that mix and only the encoder is extra. A different size or
// frame rate gets its own canvas, scaled from the main scene.
//
// Kick's ingest (help.kick.com, Oct 2026): H.264 CBR, 1920x1080, 60 fps, 8,000 kbps, keyframes every 2 s, RTMPS.
// Twitch standard is 1080p60 at 6,000 kbps recommended; YouTube takes 1440p and a higher bitrate. One shared
// encode has to meet the pickiest platform, which is why Kick currently forces Twitch and YouTube down.
// Pure: no OBS calls (tests/engine/pictures.test.mjs).

/** Extra picture keys Studio may start (`r1` … `r9`). */
export const isExtraPicture = (c) => typeof c === "string" && /^r[1-9]$/.test(c);

/** Which picture a stream call is about. Unknown values stay the main picture, as older Studio sends. */
export function canvasOf(c) {
  if (c === "vertical") return "vertical";
  if (isExtraPicture(c)) return c;
  return "main";
}

/** Kick's published ingest ceiling. */
export const KICK_INGEST = { width: 1920, height: 1080, fps: 60, kbps: 8000, keyintSec: 2 };

const FPS = new Set([24, 25, 30, 48, 50, 60]);

/** Size and frame rate an extra picture asked for, falling back to the main mix. */
export function pictureWant({ width, height, fps } = {}, fallback = { width: 1920, height: 1080, fps: 60 }) {
  const w = Math.round(Number(width));
  const h = Math.round(Number(height));
  const f = Math.round(Number(fps));
  return {
    width: w > 0 ? w : fallback.width,
    height: h > 0 ? h : fallback.height,
    fps: FPS.has(f) ? f : fallback.fps,
  };
}

/** Same mix: only a second encoder is needed. A different size or frame rate needs its own canvas. */
export function sharesMainMix(main, want) {
  return !!main && !!want && main.width === want.width && main.height === want.height && main.fps === want.fps;
}

/** A stream held to Kick's ingest ceiling (resolution, fps, bitrate, 2 s keyframes). */
export function fitKick(want = {}) {
  const width = Math.min(Math.round(Number(want.width) || KICK_INGEST.width), KICK_INGEST.width);
  const height = Math.min(Math.round(Number(want.height) || KICK_INGEST.height), KICK_INGEST.height);
  const fps = Math.min(FPS.has(Math.round(Number(want.fps))) ? Math.round(Number(want.fps)) : KICK_INGEST.fps, KICK_INGEST.fps);
  const kbps = Math.min(Math.max(500, Math.round(Number(want.kbps) || 6000)), KICK_INGEST.kbps);
  return { width, height, fps, kbps, keyintSec: KICK_INGEST.keyintSec };
}

/** True when this picture is already inside Kick's ingest limits. */
export function kickFits(want = {}) {
  const fitted = fitKick(want);
  return fitted.width === Math.round(Number(want.width) || fitted.width)
    && fitted.height === Math.round(Number(want.height) || fitted.height)
    && fitted.fps === (FPS.has(Math.round(Number(want.fps))) ? Math.round(Number(want.fps)) : fitted.fps)
    && fitted.kbps === Math.min(Math.max(500, Math.round(Number(want.kbps) || 6000)), 51_000);
}
