import { test } from "node:test";
import assert from "node:assert/strict";
import { STUDIO_SELECTION_CSS } from "../../src/selectionChrome.js";

test("in the app, the page's own selection box is hidden only where OBS draws one: both pictures' live previews", () => {
  const rules = STUDIO_SELECTION_CSS.split("\n");
  assert.equal(rules.length, 8);
  // Only while OBS's preview is up (the page's hole for it), in the main and the vertical picture's editor: the
  // browser version keeps the page's box.
  const main = '[data-native-hole] [data-editor=""] ';
  const vertical = '[data-native-hole] [data-editor="vertical"] ';
  for (const r of rules) assert.ok(r.startsWith(main) || r.startsWith(vertical), r);
  for (const e of [main, vertical]) {
    const mine = rules.filter((r) => r.startsWith(e));
    assert.equal(mine.length, 4, e);
    assert.ok(mine.some((r) => r.includes("[data-selection]{border-color:transparent!important}")));
    // The handles stay where they are and still take the mouse (OBS draws its own over them): hidden by opacity only.
    const handles = mine.find((r) => r.includes("[data-handle]{"));
    assert.match(handles, /opacity:0!important/);
    assert.doesNotMatch(handles, /display|visibility|pointer-events/);
    // The name tag and the snap lines go too.
    assert.ok(mine.some((r) => r.includes("span:not([data-handle]){visibility:hidden!important}")));
    assert.ok(mine.some((r) => r.includes("[data-snap-guide]{visibility:hidden!important}")));
  }
});
