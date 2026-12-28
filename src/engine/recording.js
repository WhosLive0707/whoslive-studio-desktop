// Record and Clip in the downloadable app: OBS's own recording and replay buffer (obs-studio-node's
// AdvancedRecording and AdvancedReplayBuffer), driven from host.js. What's here is pure (no OBS calls), so it is
// tested without OBS (tests/engine/recording.test.mjs).
//
// Record writes the main picture to an MP4 on its own encoder, live or not, like OBS: a stream starting or ending never
// touches a recording. Clip is OBS's replay buffer on the main stream's own encoder while live (no second encode):
// saving keeps the last CLIP_SECONDS. Both go to the recordings folder the app gives at init (Videos\WhosLive Studio).
import path from "node:path";

/** A clip is the last 30 seconds of the stream. OBS keeps them in memory while live (about 25 MB at 6,000 kbps). */
/** Clip is off (host.js says why); the smoke test reads this too. */
export const CLIPS_ON = false;
export const CLIP_SECONDS = 30;
/** The replay buffer's length, as asked: 10 seconds to 2 minutes (it's kept in memory: about 220 MB for 2 minutes at 1080p60). */
export const replaySeconds = (v) => Math.max(10, Math.min(120, Math.round(Number(v)) || CLIP_SECONDS));

/** MP4: what every editor and platform takes. */
export const RECORDING_FORMAT = "mp4";

/**
 * Fragmented MP4 (OBS's own "Fragmented MP4" muxer settings): a recording cut short by a crash or a power cut still
 * plays. Clips are written whole when saved, so they don't need it.
 */
export const RECORDING_MUXER = "movflags=frag_keyframe+empty_moov+delay_moov";

/** File names, with OBS's date tokens: "WhosLive 2026-12-06 14-05-33.mp4", "WhosLive Clip 2026-12-06 14-05-33.mp4". */
export const RECORDING_NAME = "WhosLive %CCYY-%MM-%DD %hh-%mm-%ss";
export const CLIP_NAME = "WhosLive Clip %CCYY-%MM-%DD %hh-%mm-%ss";

/** The folder in the streamer's Videos library. */
export const RECORDINGS_FOLDER = "WhosLive Studio";

/**
 * A recording's bitrate for the picture size: room to spare over a stream (a file isn't held to a platform's limit).
 * About 15,000 kbps at 1080p60, 26,500 at 1440p60, 7,500 at 1080p30; never under 6,000 or over 40,000.
 */
export function recordingKbps({ width = 1920, height = 1080, fps = 60 } = {}) {
  const w = Number(width) > 0 ? Number(width) : 1920;
  const h = Number(height) > 0 ? Number(height) : 1080;
  const f = Math.min(60, Number(fps) > 0 ? Number(fps) : 60);
  const kbps = Math.round((w * h * f * 0.00012) / 500) * 500;
  return Math.max(6000, Math.min(40_000, kbps));
}

/** What a recording that OBS stopped on its own tells the streamer, from OBS's output code. */
export function recordingError(sig) {
  const code = Number(sig?.code ?? 0);
  if (code === -7) return "Your disk is full. The recording stopped and what was recorded is saved.";
  if (code === -1) return "Can't write to the recordings folder.";
  if (code === -8 || code === -65) return "The video encoder failed, so the recording stopped. What was recorded is saved.";
  const why = typeof sig?.error === "string" ? sig.error.trim().slice(0, 200) : "";
  return why ? `The recording stopped: ${why}` : "The recording stopped.";
}

/** True when `file` is inside `folder` (resolved, so ".." can't climb out). Showing a file is limited to this folder. */
export function insideFolder(file, folder, p = path) {
  if (typeof file !== "string" || typeof folder !== "string" || !file || !folder) return false;
  const root = p.resolve(folder);
  const f = p.resolve(file);
  const rel = p.relative(root, f);
  return !!rel && !rel.startsWith("..") && !p.isAbsolute(rel);
}
