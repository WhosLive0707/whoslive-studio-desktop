// OBS's stream rewrapped as live Matroska for the relay, as the ffmpeg bridge writes it (`-f matroska -live 1`): the
// same H.264 and AAC, copied untouched, in clusters of at most half a second. The relay reads it with ffmpeg
// (services/studio-relay, `-f matroska -i pipe:0`). Takes RTMP's audio and video message bodies (FLV tag data) and
// onMetaData. Pure, so it is tested without OBS (tests/engine/mkvLive.test.mjs).

const CLUSTER_MS = 500;
/** Audio that never comes (a stream with no sound): the header goes out without it after this much video. */
const AUDIO_WAIT_MS = 2000;
const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

/* ---------------- EBML ---------------- */

function idBytes(id) {
  const out = [];
  for (let v = id; v > 0; v = Math.floor(v / 256)) out.unshift(v & 0xff);
  return Buffer.from(out);
}

function sizeBytes(n) {
  for (let len = 1; len <= 8; len++) {
    if (n < 2 ** (7 * len) - 1) {
      const b = Buffer.alloc(len);
      let v = n;
      for (let i = len - 1; i >= 0; i--) {
        b[i] = v % 256;
        v = Math.floor(v / 256);
      }
      b[0] |= 0x80 >> (len - 1);
      return b;
    }
  }
  throw new Error("EBML element too large");
}

/** An element whose size isn't known yet (a live Segment): the size field's all-ones value. */
const UNKNOWN_SIZE = Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);

export function el(id, data) {
  const body = Array.isArray(data) ? Buffer.concat(data) : data;
  return Buffer.concat([idBytes(id), sizeBytes(body.length), body]);
}
export function uint(id, v) {
  const out = [];
  let n = Math.max(0, Math.floor(v));
  do {
    out.unshift(n % 256);
    n = Math.floor(n / 256);
  } while (n > 0);
  return el(id, Buffer.from(out));
}
const str = (id, s) => el(id, Buffer.from(s, "utf8"));
function float(id, v) {
  const b = Buffer.alloc(8);
  b.writeDoubleBE(v, 0);
  return el(id, b);
}

/* ---------------- what the codec headers say ---------------- */

/** Sample rate and channels from an AAC AudioSpecificConfig. */
export function aacInfo(asc) {
  if (!asc || asc.length < 2) return { rate: 48000, channels: 2 };
  let bit = 0;
  const read = (n) => {
    let v = 0;
    for (let i = 0; i < n; i++, bit++) v = v * 2 + ((asc[bit >> 3] >> (7 - (bit & 7))) & 1);
    return v;
  };
  let type = read(5);
  if (type === 31) type = 32 + read(6);
  const index = read(4);
  const rate = index === 15 ? read(24) : AAC_RATES[index] ?? 48000;
  const channels = read(4) || 2;
  return { rate, channels };
}

/** Width and height from the first SPS in an AVCDecoderConfigurationRecord; null when it can't be read. */
export function avcSize(avcc) {
  try {
    if (!avcc || avcc.length < 8 || (avcc[5] & 0x1f) < 1) return null;
    const len = avcc.readUInt16BE(6);
    const nal = avcc.subarray(8, 8 + len);
    // RBSP: drop the emulation-prevention bytes (00 00 03).
    const rb = [];
    for (let i = 1; i < nal.length; i++) {
      if (i >= 3 && nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0) continue;
      rb.push(nal[i]);
    }
    let bit = 0;
    const u = (n) => {
      let v = 0;
      for (let i = 0; i < n; i++, bit++) {
        if (bit >> 3 >= rb.length) throw new Error("SPS ended early");
        v = v * 2 + ((rb[bit >> 3] >> (7 - (bit & 7))) & 1);
      }
      return v;
    };
    const ue = () => {
      let zeros = 0;
      while (u(1) === 0) if (++zeros > 31) throw new Error("bad SPS");
      return zeros ? 2 ** zeros - 1 + u(zeros) : 0;
    };
    const se = () => {
      const k = ue();
      return k % 2 ? (k + 1) / 2 : -(k / 2);
    };
    const profile = u(8);
    u(16); // constraint flags, level
    ue(); // seq_parameter_set_id
    let chroma = 1;
    if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
      chroma = ue();
      if (chroma === 3) u(1);
      ue();
      ue();
      u(1);
      if (u(1)) {
        for (let i = 0; i < (chroma !== 3 ? 8 : 12); i++) {
          if (!u(1)) continue;
          let last = 8, next = 8;
          for (let j = 0; j < (i < 6 ? 16 : 64); j++) {
            if (next !== 0) next = (last + se() + 256) % 256;
            last = next === 0 ? last : next;
          }
        }
      }
    }
    ue(); // log2_max_frame_num
    const pocType = ue();
    if (pocType === 0) ue();
    else if (pocType === 1) {
      u(1);
      se();
      se();
      const n = ue();
      for (let i = 0; i < n; i++) se();
    }
    ue(); // max_num_ref_frames
    u(1);
    const wMbs = ue() + 1;
    const hMapUnits = ue() + 1;
    const frameMbsOnly = u(1);
    if (!frameMbsOnly) u(1);
    u(1);
    let [cl, cr, ct, cb] = [0, 0, 0, 0];
    if (u(1)) [cl, cr, ct, cb] = [ue(), ue(), ue(), ue()];
    const subW = chroma === 1 || chroma === 2 ? 2 : 1;
    const subH = chroma === 1 ? 2 : 1;
    const cropX = chroma === 0 ? 1 : subW;
    const cropY = (chroma === 0 ? 1 : subH) * (2 - frameMbsOnly);
    const width = wMbs * 16 - cropX * (cl + cr);
    const height = (2 - frameMbsOnly) * hMapUnits * 16 - cropY * (ct + cb);
    return width > 0 && height > 0 ? { width, height } : null;
  } catch {
    return null;
  }
}

/* ---------------- the writer ---------------- */

/**
 * FLV audio/video bodies in, live Matroska out through `onData(buffer)`. Nothing goes out until the codec headers
 * have arrived (the header needs both); frames before the first keyframe are dropped. Throws when the stream is
 * something the relay can't take as is (not H.264 + AAC) or its format changes mid-stream, so the link starts again.
 */
export class LiveMkv {
  constructor({ onData }) {
    this.onData = onData;
    this.meta = {};
    this.avcc = null;
    this.asc = null;
    this.started = false;
    this.pending = [];
    this.firstVideoAt = null;
    this.cluster = null;
    this.sawKey = false;
  }

  metadata(meta) {
    if (meta && typeof meta === "object") this.meta = { ...this.meta, ...meta };
  }

  video(ts, body) {
    if (body.length < 5) return;
    if (body[0] & 0x80) throw new Error("only H.264 can go through the built-in bridge");
    if ((body[0] & 0x0f) !== 7) throw new Error("only H.264 can go through the built-in bridge");
    const frameType = body[0] >> 4;
    const packet = body[1];
    if (packet === 0) {
      const avcc = Buffer.from(body.subarray(5));
      if (this.started && this.avcc && !avcc.equals(this.avcc)) throw new Error("the picture's format changed mid-stream");
      this.avcc = avcc;
      return this.maybeStart(ts);
    }
    if (packet !== 1) return;
    const cts = ((body[2] << 16) | (body[3] << 8) | body[4]) << 8 >> 8; // signed 24-bit
    const frame = { track: 1, pts: Math.max(0, ts + cts), key: frameType === 1, data: Buffer.from(body.subarray(5)) };
    if (this.firstVideoAt === null) this.firstVideoAt = ts;
    this.queue(frame, ts);
  }

  audio(ts, body) {
    if (body.length < 2) return;
    if (body[0] >> 4 !== 10) throw new Error("only AAC sound can go through the built-in bridge");
    if (body[1] === 0) {
      const asc = Buffer.from(body.subarray(2));
      if (this.started && this.asc && !asc.equals(this.asc)) throw new Error("the sound's format changed mid-stream");
      if (this.started && !this.asc) return; // started without sound; it can't join now
      this.asc = asc;
      return this.maybeStart(ts);
    }
    this.queue({ track: 2, pts: Math.max(0, ts), key: true, data: Buffer.from(body.subarray(2)) }, ts);
  }

  queue(frame, ts) {
    if (!this.started) {
      this.pending.push(frame);
      if (this.pending.length > 2000) this.pending.shift();
      return this.maybeStart(ts);
    }
    this.add(frame);
  }

  maybeStart(ts) {
    if (this.started || !this.avcc) return;
    const audioMissing = !this.asc;
    if (audioMissing && (this.firstVideoAt === null || ts - this.firstVideoAt < AUDIO_WAIT_MS)) return;
    this.started = true;
    this.onData(this.header());
    const frames = this.pending;
    this.pending = [];
    for (const f of frames) if (f.track === 1 || this.asc) this.add(f);
  }

  header() {
    const ebml = el(0x1a45dfa3, [uint(0x4286, 1), uint(0x42f7, 1), uint(0x42f2, 4), uint(0x42f3, 8), str(0x4282, "matroska"), uint(0x4287, 4), uint(0x4285, 2)]);
    const info = el(0x1549a966, [uint(0x2ad7b1, 1_000_000), str(0x4d80, "WhosLive Studio"), str(0x5741, "WhosLive Studio")]);
    const size = avcSize(this.avcc) ?? { width: Number(this.meta.width) || 1920, height: Number(this.meta.height) || 1080 };
    const fps = Number(this.meta.framerate) || 0;
    const video = el(0xae, [
      uint(0xd7, 1), uint(0x73c5, 1), uint(0x83, 1), uint(0x9c, 0), str(0x86, "V_MPEG4/ISO/AVC"), el(0x63a2, this.avcc),
      ...(fps > 0 && fps <= 240 ? [uint(0x23e383, Math.round(1e9 / fps))] : []),
      el(0xe0, [uint(0xb0, size.width), uint(0xba, size.height)]),
    ]);
    const tracks = [video];
    if (this.asc) {
      const { rate, channels } = aacInfo(this.asc);
      tracks.push(el(0xae, [uint(0xd7, 2), uint(0x73c5, 2), uint(0x83, 2), uint(0x9c, 0), str(0x86, "A_AAC"), el(0x63a2, this.asc), el(0xe1, [float(0xb5, rate), uint(0x9f, channels)])]));
    }
    return Buffer.concat([ebml, idBytes(0x18538067), UNKNOWN_SIZE, info, el(0x1654ae6b, tracks)]);
  }

  add(f) {
    if (f.track === 1) {
      if (!this.sawKey && !f.key) return; // a decoder needs a keyframe first
      if (f.key) this.sawKey = true;
    } else if (!this.sawKey) return; // sound starts with the picture
    const c = this.cluster;
    const rel = c ? f.pts - c.ts : 0;
    if (!c || (f.track === 1 && f.key && c.blocks.length) || rel > 32767 || rel < -32768 || f.pts - c.ts >= CLUSTER_MS) {
      this.flush();
      this.cluster = { ts: f.pts, blocks: [] };
    }
    const cl = this.cluster;
    const head = Buffer.alloc(4);
    head[0] = 0x80 | f.track;
    head.writeInt16BE(f.pts - cl.ts, 1);
    head[3] = f.key ? 0x80 : 0x00;
    cl.blocks.push(el(0xa3, [head, f.data]));
  }

  /** The open cluster goes out whole (its size known), as ffmpeg's live Matroska does. */
  flush() {
    const c = this.cluster;
    this.cluster = null;
    if (!c || !c.blocks.length) return;
    this.onData(el(0x1f43b675, [uint(0xe7, c.ts), ...c.blocks]));
  }

  end() {
    if (this.started) this.flush();
  }
}
