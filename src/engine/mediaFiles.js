// Image and video bytes Studio sends (no path on disk yet) become a file OBS's image or media source can open.
// The page never chooses the path: it lands under the engine's own data folder, and only as a Windows path OBS accepts.

const MIME = {
  "image/png": ["image", "png"],
  "image/jpeg": ["image", "jpg"],
  "image/gif": ["image", "gif"],
  "image/webp": ["image", "webp"],
  "video/mp4": ["media", "mp4"],
  "video/webm": ["media", "webm"],
  "video/quicktime": ["media", "mov"],
};
const MAX = { image: 32 * 1024 * 1024, media: 64 * 1024 * 1024 };
const WIN_FILE = /^[A-Za-z]:\\[^<>"|?*]+$/;

/** A Windows directory OBS can read (`C:\\...\\media`), or "" when this isn't one. */
export function winMediaDir(appData) {
  const s = String(appData ?? "").replace(/\//g, "\\").replace(/\\+$/, "");
  if (!/^[A-Za-z]:\\[^<>"|?*]+$/.test(s)) return "";
  return `${s}\\media`;
}

function toBuffer(bytes) {
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(bytes)) return bytes;
  if (bytes instanceof ArrayBuffer) return Buffer.from(bytes);
  if (ArrayBuffer.isView(bytes)) return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return null;
}

/**
 * A source carrying `bytes` becomes `{ ...src, file }` and `write(file, buffer)` is called.
 * A source that already has `file`, or that isn't an image or video, is returned as it is.
 * Bytes we won't load (unknown type, empty, over the cap, kind/mime mismatch) are dropped so they never reach OBS.
 */
export function materializeSource(src, dir, write) {
  if (!src || typeof src !== "object") return src;
  if ((src.kind !== "image" && src.kind !== "media") || src.file || (src.bytes == null && src.data == null)) return src;
  const spec = MIME[String(src.mime ?? "").toLowerCase().split(";")[0].trim()];
  const buf = toBuffer(src.bytes ?? src.data);
  const drop = () => {
    const { bytes: _b, data: _d, ...rest } = src;
    return rest;
  };
  if (!spec || spec[0] !== src.kind || !buf || buf.length === 0 || buf.length > MAX[spec[0]] || !WIN_FILE.test(String(dir ?? ""))) return drop();
  const id = String(src.id ?? "x").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) || "x";
  const file = `${String(dir).replace(/\\+$/, "")}\\${id}.${spec[1]}`;
  if (!WIN_FILE.test(file)) return drop();
  write(file, buf);
  const { bytes: _b, data: _d, ...rest } = src;
  return { ...rest, file };
}
