/** Which pictures are streaming, from the engine's open / closed / stats events. A missing canvas is the main picture. */
export function noteStream(prev, canvas, live) {
  const key = canvas === "vertical" ? "vertical" : "main";
  const map = new Map(prev);
  map.set(key, !!live);
  return { map, streaming: [...map.values()].some(Boolean) };
}
