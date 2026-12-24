// The app's side of "everything OBS has": the files a streamer picked for OBS sources, and their plugins. Both are kept
// here (engine-extras.json in the app's data folder) and handed to the engine when it starts. Both change only through
// the app's own dialogs, on this PC, by the streamer: a page can ask for a dialog, never answer it.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterCrash, cleanState, findPlugins, toLoad } from "./engine/plugins.js";

const MAX_PICKED = 1000;

/** OBS's file filter ("Images (*.png *.jpg);;All files (*.*)") as Electron's. */
export function dialogFilters(filter) {
  const out = [];
  for (const part of String(filter ?? "").slice(0, 1000).split(";;")) {
    const m = /^\s*(.*?)\s*\(([^)]*)\)\s*$/.exec(part);
    const extensions = (m ? m[2] : part).split(/[\s;]+/).map((e) => e.replace(/^\*?\./, "")).filter((e) => /^[A-Za-z0-9]{1,12}$|^\*$/.test(e));
    if (extensions.length) out.push({ name: (m && m[1]) || "Files", extensions });
  }
  if (out.length && !out.some((f) => f.extensions.includes("*"))) out.push({ name: "All files", extensions: ["*"] });
  return out;
}

export class ObsExtras {
  /** dir: the app's data folder. engineDir: the engine's own data folder, where it notes the plugin it is loading. */
  constructor({ dir, engineDir, env = process.env, fs = { existsSync, readdirSync } }) {
    this.file = path.join(dir, "engine-extras.json");
    this.mark = path.join(engineDir, "plugin-loading.json");
    this.studioDir = path.join(dir, "plugins");
    this.env = env;
    this.fs = fs;
    this.picked = [];
    this.state = cleanState(null);
    try {
      const o = JSON.parse(readFileSync(this.file, "utf8"));
      this.picked = (Array.isArray(o.picked) ? o.picked : []).filter((p) => typeof p === "string").slice(-MAX_PICKED);
      this.state = cleanState(o.plugins);
    } catch {
      /* the first time */
    }
  }

  save() {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      writeFileSync(`${this.file}.tmp`, JSON.stringify({ picked: this.picked, plugins: this.state }));
      renameSync(`${this.file}.tmp`, this.file);
    } catch {
      /* kept for this session only */
    }
  }

  /** The plugin the last engine was loading when it went down (it leaves its note behind), turned off. */
  checkCrash() {
    let id = null;
    try {
      id = JSON.parse(readFileSync(this.mark, "utf8")).id;
    } catch {
      return null;
    }
    rmSync(this.mark, { force: true });
    if (typeof id !== "string") return null;
    this.state = afterCrash({ ...this.state, loading: id });
    this.save();
    return id;
  }

  found() {
    return findPlugins(this.fs, { studioDir: this.studioDir, programData: this.env.ProgramData, programFiles: this.env.ProgramFiles });
  }

  /** What the engine starts with (client.js init). */
  forEngine() {
    this.checkCrash();
    return { picked: this.picked, plugins: toLoad(this.state, this.found()).map(({ id, bin, data }) => ({ id, bin, data })) };
  }

  addPicked(p, folder = false) {
    const full = folder && !/[\\/]$/.test(p) ? `${p}\\` : p;
    this.picked = [...this.picked.filter((x) => x !== full), full].slice(-MAX_PICKED);
    this.save();
    return full;
  }

  /** For Studio's list: never where a plugin is on disk, only its name, whether it's on and what's wrong with it. */
  list() {
    return this.found().map((p) => ({ id: p.id, name: p.name, from: p.from, on: this.state.on[p.id] === p.bin, ...(this.state.bad[p.id] ? { error: this.state.bad[p.id] } : {}) }));
  }

  set(id, on) {
    const p = this.found().find((x) => x.id === id);
    if (!p) return false;
    const { [id]: _was, ...rest } = this.state.on;
    const { [id]: _why, ...bad } = this.state.bad;
    this.state = { on: on ? { ...rest, [id]: p.bin } : rest, bad, loading: null };
    this.save();
    return true;
  }

  folder() {
    mkdirSync(this.studioDir, { recursive: true });
    return this.studioDir;
  }
}
