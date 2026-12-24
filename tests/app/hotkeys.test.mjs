import assert from "node:assert/strict";
import test from "node:test";
import { acceleratorOf, createHotkeys, MAX_HOTKEYS } from "../../src/hotkeys.js";

const key = (code, o = {}) => ({ code, alt: false, ctrl: false, shift: false, meta: false, ...o });

function rig({ busy } = {}) {
  const held = new Map();
  let front = true;
  const sent = [];
  const page = { gone: false, isDestroyed: () => page.gone, send: (channel, id) => sent.push([channel, id]) };
  const shortcut = {
    register: (a, fn) => {
      if (a === "Alt+X") throw new Error("not a key");
      if (held.has(a) || a === "Control+Alt+Z") return false;
      held.set(a, fn);
      return true;
    },
    unregister: (a) => void held.delete(a),
  };
  const h = createHotkeys({ shortcut, focused: () => front, ...(busy ? { busy } : {}) });
  return { h, held, page, sent, front: (on) => { front = on; h.sync(); } };
}

test("a key in Electron's words, and none that would be taken from typing", () => {
  assert.equal(acceleratorOf(key("KeyM", { ctrl: true, shift: true })), "Control+Shift+M");
  assert.equal(acceleratorOf(key("F9")), "F9");
  assert.equal(acceleratorOf(key("Numpad3", { alt: true })), "Alt+num3");
  assert.equal(acceleratorOf(key("Digit1", { alt: true })), "Alt+1");
  assert.equal(acceleratorOf(key("ArrowUp", { ctrl: true })), "Control+Up");
  assert.equal(acceleratorOf(key("KeyM")), null);
  assert.equal(acceleratorOf(key("KeyM", { shift: true })), null);
  assert.equal(acceleratorOf(key("Nope", { ctrl: true })), null);
  assert.equal(acceleratorOf(null), null);
});

test("keys are held only while another app is in front", () => {
  const r = rig();
  r.h.set(r.page, [{ id: "do:mic", ...key("F9") }, { id: "scene:a", ...key("Digit1", { alt: true }) }]);
  assert.equal(r.held.size, 0);
  r.front(false);
  assert.deepEqual([...r.held.keys()], ["F9", "Alt+1"]);
  r.held.get("F9")();
  assert.deepEqual(r.sent, [["hotkeys:press", "do:mic"]]);
  r.front(true);
  assert.equal(r.held.size, 0);
});

test("changing the keys lets the old ones go", () => {
  const r = rig();
  r.front(false);
  r.h.set(r.page, [{ id: "a", ...key("F9") }]);
  r.h.set(r.page, [{ id: "a", ...key("F10") }]);
  assert.deepEqual([...r.held.keys()], ["F10"]);
  r.h.set(r.page, []);
  assert.equal(r.held.size, 0);
});

test("a key another app has, one Electron doesn't know, two the same and the talk key never break the others", () => {
  const r = rig({ busy: (a) => a === "Alt+`" });
  r.front(false);
  const { refused } = r.h.set(r.page, [
    { id: "taken", ...key("KeyZ", { ctrl: true, alt: true }) }, { id: "odd", ...key("KeyX", { alt: true }) },
    { id: "talk", ...key("Backquote", { alt: true }) }, { id: "plain", ...key("KeyQ") },
    { id: "one", ...key("F9") }, { id: "two", ...key("F9") },
  ]);
  assert.deepEqual([...r.held.keys()], ["F9"]);
  assert.deepEqual(refused, ["plain", "two"]);
});

test("a page that reloads or closes takes its keys with it", () => {
  const r = rig();
  r.front(false);
  r.h.set(r.page, [{ id: "a", ...key("F9") }]);
  r.h.drop({});
  assert.equal(r.held.size, 1);
  r.h.drop(r.page);
  assert.equal(r.held.size, 0);
  r.h.set(r.page, [{ id: "a", ...key("F9") }]);
  r.page.gone = true;
  r.h.sync();
  assert.equal(r.held.size, 0);
});

test("a broken save can't take the whole keyboard", () => {
  const r = rig();
  r.front(false);
  r.h.set(r.page, Array.from({ length: 500 }, (_, i) => ({ id: `k${i}`, ...key(`F${(i % 24) + 1}`, { ctrl: !!(i & 32), alt: !!(i & 64), shift: !!(i & 128) }) })));
  assert.ok(r.held.size <= MAX_HOTKEYS);
  r.h.set(r.page, "nope");
  assert.equal(r.held.size, 0);
});
