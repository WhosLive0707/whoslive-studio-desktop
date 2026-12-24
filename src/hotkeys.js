// Studio's hotkeys while another app is in front (scenes, mute, record, clip, go live...): the keys Studio asks for,
// held with the system only while none of the app's own windows has focus. In front, Studio's page hears the keyboard
// itself, so a key is never taken from typing in Studio, and a press never counts twice. Pure (tested without Electron).

/** More keys than anyone sets, few enough that a broken save can't take the keyboard. */
export const MAX_HOTKEYS = 100;
const ID = /^[\w:.@-]{1,140}$/;

const NAMES = {
  Space: "Space", Escape: "Escape", Enter: "Enter", Tab: "Tab", Backspace: "Backspace", Delete: "Delete", Insert: "Insert",
  Home: "Home", End: "End", PageUp: "PageUp", PageDown: "PageDown", ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left",
  ArrowRight: "Right", Backquote: "`", Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Backslash: "\\",
  Semicolon: ";", Quote: "'", Comma: ",", Period: ".", Slash: "/", NumpadAdd: "numadd", NumpadSubtract: "numsub",
  NumpadMultiply: "nummult", NumpadDivide: "numdiv", NumpadDecimal: "numdec",
};

/** A key as the page names it ({ code: "KeyM", ctrl, alt, shift, meta }) in Electron's words, or null when Electron has
 *  none, or when the key alone would be taken away from typing in every other app. */
export function acceleratorOf(k) {
  if (!k || typeof k !== "object" || typeof k.code !== "string") return null;
  const code = k.code;
  const fkey = /^F([1-9]|1\d|2[0-4])$/.test(code);
  const key = /^Key[A-Z]$/.test(code) ? code.slice(3) : /^Digit\d$/.test(code) ? code.slice(5) : /^Numpad\d$/.test(code) ? `num${code.slice(6)}` : fkey ? code : NAMES[code];
  if (!key || (!fkey && !k.ctrl && !k.alt && !k.meta)) return null;
  return [k.ctrl && "Control", k.alt && "Alt", k.shift && "Shift", k.meta && "Super", key].filter(Boolean).join("+");
}

/**
 * shortcut: Electron's globalShortcut. focused(): whether one of the app's windows has focus. busy(accel): the key is
 * already held another way (the agent's talk key).
 */
export function createHotkeys({ shortcut, focused, busy = () => false }) {
  /** What Studio asked for: accelerator -> id. */
  let want = new Map();
  let page = null;
  const held = new Set();
  const letGo = () => {
    for (const a of held) shortcut.unregister(a);
    held.clear();
  };
  const sync = () => {
    if (!page || page.isDestroyed() || focused()) return letGo();
    for (const [a, id] of want) {
      if (held.has(a) || busy(a)) continue;
      let ok = false;
      try {
        ok = shortcut.register(a, () => {
          if (page && !page.isDestroyed() && !focused()) page.send("hotkeys:press", id);
        });
      } catch {
        /* not a key Electron knows */
      }
      if (ok) held.add(a);
    }
  };
  return {
    /** The keys to hold from now on, for this page. Answers the ids it can't hold (no such key, or two the same). */
    set(owner, keys) {
      letGo();
      page = owner;
      want = new Map();
      const refused = [];
      for (const k of Array.isArray(keys) ? keys.slice(0, MAX_HOTKEYS) : []) {
        if (typeof k?.id !== "string" || !ID.test(k.id)) continue;
        const a = acceleratorOf(k);
        if (!a || want.has(a)) refused.push(k.id);
        else want.set(a, k.id);
      }
      sync();
      return { refused };
    },
    /** The app's focus changed. */
    sync,
    /** The page reloaded or closed: its keys go with it. */
    drop(owner) {
      if (owner !== page) return;
      letGo();
      page = null;
      want = new Map();
    },
  };
}
