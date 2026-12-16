/** How wide the caption buttons are, so the notice sits in the title bar and not on top of them. */
export function captionPad(platform = process.platform) {
  return platform === "darwin" ? 12 : 156;
}

const GAP = 4;

function overlapArea(a, b) {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

/**
 * Screen rectangle (DIP) for the update notice.
 * It prefers the title bar, left of the caption buttons, so it isn't on the page, the preview, or the controls.
 * Full screen has no title bar: a corner of the page that misses the preview tiles (those tiles are where the
 * picture is drawn; the notice is never part of the stream).
 * `frame.window` / `frame.content` are the main window's bounds and content bounds. `previews` are tiles in DIP
 * with their origin at the content's top left.
 */
export function placeUpdateNotice(frame, size, previews, opt = {}) {
  const pad = opt.captionPad ?? captionPad();
  const margin = opt.margin ?? 8;
  const band = opt.titleBand ?? 32;
  const wb = frame.window;
  const cb = frame.content;
  const width = Math.max(1, Math.ceil(size.width));
  const height = Math.max(1, Math.ceil(size.height));
  const titleH = cb.y - wb.y;
  const slot = Math.min(Math.max(0, titleH), band);
  if (!frame.fullScreen && slot >= height && cb.width >= width + pad + margin) {
    const y = Math.round(wb.y + Math.max(0, (slot - height) / 2));
    if (y + height <= cb.y) {
      return { x: Math.round(cb.x + cb.width - pad - width), y, width, height };
    }
  }
  const spots = [
    { x: cb.x + cb.width - width - margin, y: cb.y + margin },
    { x: cb.x + margin, y: cb.y + margin },
    { x: cb.x + cb.width - width - margin, y: cb.y + cb.height - height - margin },
    { x: cb.x + margin, y: cb.y + cb.height - height - margin },
  ].map((s) => ({
    x: Math.round(Math.min(Math.max(s.x, cb.x), cb.x + Math.max(0, cb.width - width))),
    y: Math.round(Math.min(Math.max(s.y, cb.y), cb.y + Math.max(0, cb.height - height))),
  }));
  const boxes = (previews ?? []).filter((r) => r && r.width > 0 && r.height > 0).map((r) => ({
    x: cb.x + r.x - GAP,
    y: cb.y + r.y - GAP,
    width: r.width + GAP * 2,
    height: r.height + GAP * 2,
  }));
  let best = spots[0];
  let bestArea = Infinity;
  for (const s of spots) {
    const area = boxes.reduce((n, b) => n + overlapArea({ ...s, width, height }, b), 0);
    if (area === 0) return { ...s, width, height };
    if (area < bestArea) {
      best = s;
      bestArea = area;
    }
  }
  return { ...best, width, height };
}

/**
 * Screen rectangle (DIP) for the restart popup: the middle of Studio's page (its content bounds), kept inside it.
 * It only shows while nothing is live, so it may cover the preview.
 */
export function placeCenterNotice(frame, size) {
  const cb = frame.content;
  const width = Math.max(1, Math.min(Math.ceil(size.width), cb.width));
  const height = Math.max(1, Math.min(Math.ceil(size.height), cb.height));
  return {
    x: Math.round(cb.x + (cb.width - width) / 2),
    y: Math.round(cb.y + (cb.height - height) / 2),
    width,
    height,
  };
}
