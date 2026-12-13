// Bench stand-in for Studio's compositor, loaded by the real overlay page (overlayPage.js) inside OBS's CEF.
// It draws one plane: a still image, an animated GIF, scrolling chat, and an alert banner.
let ctx = null;
let images = new Map();
let gifFrames = [];
let gifAt = 0;
let chat = [];
let alertUntil = 0;
let layers = new Set();
let hubOnly = false;
let lastDraw = 0;

function draw(now) {
  if (!ctx) return;
  const w = ctx.canvas.width;
  const h = ctx.canvas.height;
  ctx.clearRect(0, 0, w, h);
  if (layers.has("img")) {
    const img = images.get("logo");
    if (img) ctx.drawImage(img, w - 420, 36, 380, 180);
    else {
      ctx.fillStyle = "#7c3aed";
      ctx.fillRect(w - 420, 36, 380, 180);
    }
  }
  if (layers.has("gif")) {
    const frame = gifFrames.length ? gifFrames[Math.floor(gifAt) % gifFrames.length] : images.get("spark");
    gifAt += 0.4;
    if (frame) ctx.drawImage(frame, 36, h - 280, 240, 240);
    else {
      ctx.fillStyle = "#f59e0b";
      ctx.fillRect(36, h - 280, 240, 240);
    }
  }
  if (layers.has("chat")) {
    ctx.fillStyle = "rgba(8, 10, 18, 0.72)";
    ctx.fillRect(36, 36, 520, 640);
    ctx.fillStyle = "#f8fafc";
    ctx.font = "28px Segoe UI, sans-serif";
    chat.slice(-12).forEach((line, i) => ctx.fillText(line, 56, 80 + i * 48));
  }
  if (layers.has("alert") && now < alertUntil) {
    const u = 1 - (alertUntil - now) / 4000;
    const x = 620 + (u < 0.15 ? (u / 0.15) * 40 : 40);
    ctx.fillStyle = "#6d28d9";
    ctx.fillRect(x, 24, 680, 140);
    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 36px Segoe UI, sans-serif";
    ctx.fillText("New follow", x + 28, 108);
  }
}

function loop(now) {
  const wait = hubOnly ? 1000 : 33;
  if (now - lastDraw >= wait) {
    lastDraw = now;
    draw(now);
  }
  nextFrame(loop);
}

async function decodeImage(id, data, mime) {
  const blob = new Blob([data], { type: mime || "image/png" });
  if (/gif/i.test(mime || "") && typeof ImageDecoder === "function") {
    try {
      const dec = new ImageDecoder({ data, type: "image/gif" });
      await dec.tracks.ready;
      const n = dec.tracks[0]?.frameCount || 1;
      const frames = [];
      for (let i = 0; i < n && i < 32; i++) {
        const r = await dec.decode({ frameIndex: i });
        frames.push(r.image);
      }
      gifFrames = frames;
      images.set(id, frames[0] || null);
      return;
    } catch { /* still image below */ }
  }
  const bmp = await createImageBitmap(blob);
  images.set(id, bmp);
}

const nextFrame = (cb) => {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(cb);
  else setTimeout(() => cb(performance.now()), 16);
};

self.onmessage = (e) => {
  const m = e.data;
  if (!m || typeof m.type !== "string") return;
  if (m.type === "initCanvas") {
    ctx = m.canvas.getContext("2d", { alpha: true });
  nextFrame(loop);
} else if (m.type === "renderMode") hubOnly = !!m.hubOnly;
  else if (m.type === "plane") layers = new Set(m.layers || []);
  else if (m.type === "image" && m.data) void decodeImage(m.id, m.data, m.mime);
  else if (m.type === "chat" || m.type === "chatList") {
    const text = m.type === "chatList"
      ? (m.msgs || []).map((x) => (typeof x === "string" ? x : x?.text || "")).filter(Boolean)
      : [typeof m.msg === "string" ? m.msg : m.msg?.text || ""];
    chat.push(...text.filter(Boolean));
    if (chat.length > 40) chat = chat.slice(-40);
  } else if (m.type === "alert") alertUntil = performance.now() + 4000;
};
