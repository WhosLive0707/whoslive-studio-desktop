import { contextBridge, ipcRenderer, webFrame } from "electron";

const hello = ipcRenderer.sendSync("desktop:hello");
if (hello?.trusted) {
  const statusFns = new Set();
  ipcRenderer.on("bs:status", (_e, id, s) => {
    for (const f of statusFns) f(id, s);
  });
  const shortcutFns = new Map();
  ipcRenderer.on("shortcut:press", (_e, accel) => shortcutFns.get(accel)?.());
  const hotkeyFns = new Set();
  ipcRenderer.on("hotkeys:press", (_e, id) => {
    for (const f of hotkeyFns) f(id);
  });
  let sceneSwitchFn = null;
  let controlActionFn = null;
  const reply = (channel, requestId, result, fallback) => {
    const body = result && typeof result === "object" ? result : fallback;
    ipcRenderer.send(channel, {
      requestId,
      ok: body.ok === true,
      active: body.active === undefined ? undefined : body.active,
      state: body.state && typeof body.state === "object" ? body.state : undefined,
      error: typeof body.error === "string" ? body.error : body.ok === true ? undefined : fallback.error,
    });
  };
  ipcRenderer.on("desktop:scene-switch", (_e, msg) => {
    const requestId = typeof msg?.requestId === "string" ? msg.requestId : "";
    const sceneId = typeof msg?.sceneId === "string" ? msg.sceneId : "";
    if (!requestId) return;
    if (typeof sceneSwitchFn !== "function") {
      reply("desktop:scene-switch-result", requestId, { ok: false, error: "Studio is not ready" }, { ok: false, error: "Studio is not ready" });
      return;
    }
    Promise.resolve()
      .then(() => sceneSwitchFn(sceneId))
      .then((result) => reply("desktop:scene-switch-result", requestId, result, { ok: false, error: "Scene switch failed" }))
      .catch((err) => reply("desktop:scene-switch-result", requestId, { ok: false, error: String(err?.message ?? err) }, { ok: false, error: "Scene switch failed" }));
  });
  ipcRenderer.on("desktop:control-action", (_e, msg) => {
    const requestId = typeof msg?.requestId === "string" ? msg.requestId : "";
    const action = typeof msg?.action === "string" ? msg.action : "";
    if (!requestId) return;
    if (typeof controlActionFn !== "function") {
      reply("desktop:control-action-result", requestId, { ok: false, error: "Studio is not ready" }, { ok: false, error: "Studio is not ready" });
      return;
    }
    Promise.resolve()
      .then(() => controlActionFn(action))
      .then((result) => reply("desktop:control-action-result", requestId, result, { ok: false, error: "Control action failed" }))
      .catch((err) => reply("desktop:control-action-result", requestId, { ok: false, error: String(err?.message ?? err) }, { ok: false, error: "Control action failed" }));
  });
  let menuFn = null;
  const engineFns = new Set();
  ipcRenderer.on("engine:event", (_e, name, data) => {
    for (const f of engineFns) f(name, data);
  });
  const engineCall = (type, args) => ipcRenderer.invoke("engine:call", type, args);
  ipcRenderer.on("desktop:menu", (_e, action) => menuFn?.(action));
  const signInFns = new Set();
  ipcRenderer.on("desktop:signin-return", (_e, r) => {
    for (const f of signInFns) f({ handoffId: r?.handoffId, grant: r?.grant });
  });
  contextBridge.exposeInMainWorld("whosliveDesktop", {
    version: hello.version,
    platform: hello.platform,
    browserSource: {
      open: (o) => ipcRenderer.invoke("bs:open", o),
      update: (id, o) => ipcRenderer.invoke("bs:update", id, o),
      reload: (id) => ipcRenderer.invoke("bs:reload", id),
      close: (id) => ipcRenderer.invoke("bs:close", id),
      /** The next navigator.mediaDevices.getDisplayMedia() call gets this source's sound (and picture) instead of
       *  the screen chooser: how its alert sounds get into the stream. hear: it keeps playing on this computer too. */
      audio: (id, o) => ipcRenderer.invoke("bs:audio", id, { hear: o?.hear === true }),
      /** Every source's status: "loading", "ready", "failed" (code, error) or "crashed". Returns a way to stop. */
      onStatus: (fn) => {
        if (typeof fn !== "function") return () => void 0;
        statusFns.add(fn);
        return () => void statusFns.delete(fn);
      }
    },
    obs: {
      collections: () => ipcRenderer.invoke("obs:list"),
      read: (file) => ipcRenderer.invoke("obs:read", file),
      file: (path) => ipcRenderer.invoke("obs:file", path)
    },
    /** Menu items the app shows for this Studio (e.g. "obs-import"), and what to do when one is picked. Calling it
     *  again replaces them; an empty list takes them away. */
    menu: (actions, fn) => {
      menuFn = typeof fn === "function" ? fn : null;
      ipcRenderer.send("desktop:menu-items", Array.isArray(actions) ? actions.filter((a) => typeof a === "string") : []);
    },
    openExternal: (url) => ipcRenderer.send("desktop:open-external", url),
    /** Stream Deck scene list. register({ scenes: [{ id, name }], active }) whenever the list or the live scene
     *  changes, including BRB. onSwitch(handler): handler(sceneId) applies the scene and returns (or resolves to)
     *  { ok, active?, error? }. The app waits for that confirmation before Stream Deck's key succeeds. */
    scenes: {
      register: (data) => ipcRenderer.invoke("desktop:scenes-register", data ?? {}),
      onSwitch: (fn) => {
        sceneSwitchFn = typeof fn === "function" ? fn : null;
        void ipcRenderer.invoke("desktop:scenes-armed", !!sceneSwitchFn);
        return () => {
          if (sceneSwitchFn !== fn) return;
          sceneSwitchFn = null;
          void ipcRenderer.invoke("desktop:scenes-armed", false);
        };
      }
    },
    /** Stream Deck controls. register({ micMuted, desktopMuted, recording, live, canGoLive? }) whenever those change.
     *  onAction(handler): handler(action) applies toggle_mic_mute, toggle_desktop_mute, toggle_record, save_clip,
     *  start_stream or end_stream and returns (or resolves to) { ok, state?, error? }. start_stream must run the
     *  same Go Live flow as Studio's button, including the pre-live check. */
    controls: {
      register: (data) => ipcRenderer.invoke("desktop:controls-register", data ?? {}),
      onAction: (fn) => {
        controlActionFn = typeof fn === "function" ? fn : null;
        void ipcRenderer.invoke("desktop:controls-armed", !!controlActionFn);
        return () => {
          if (controlActionFn !== fn) return;
          controlActionFn = null;
          void ipcRenderer.invoke("desktop:controls-armed", false);
        };
      }
    },
    /** Memory (MB) of the app's processes and, on Windows, OBS's and its browser pages: Studio's resource samples. */
    memory: () => ipcRenderer.invoke("desktop:memory"),
    /** Google sign-in's hand-back: the browser returns the approval through this app's URL scheme, and onReturn gets
     *  { handoffId, grant } for the page's own sign-in. null when the scheme couldn't be registered (use the code). */
    signIn: hello.signIn
      ? {
          scheme: hello.signIn,
          onReturn: (fn) => {
            if (typeof fn !== "function") return () => void 0;
            signInFns.add(fn);
            return () => void signInFns.delete(fn);
          }
        }
      : null,
    /** Screen shares the app remembers: next(key) right before getDisplayMedia() makes the app remember what's
     *  picked for that key (a capture's id); restore(key) gives { sourceId, audio } for getUserMedia's desktop
     *  capture (no picker) when that screen or window is still there, else null. */
    capture: {
      next: (key) => ipcRenderer.invoke("capture:next", key),
      restore: (key) => ipcRenderer.invoke("capture:restore", key)
    },
    /** OBS's engine (docs/native-engine.md): capture, mixing, encoding and the stream to the relay, natively.
     *  null when this install doesn't have it; Studio then keeps its browser capture and encoder. */
    engine: hello.engine
      ? {
          version: 3,
          /** What this build can do beyond version 3. The web keeps today's scenes when a flag is absent.
           *  version stays 3: the web already uses version >= 4 with `pictures: true` for per-platform renditions.
           *  This build can encode extra pictures (`r1`, `r2`, …) but does not advertise them yet, so Studio still
           *  plans one main picture and Go Live stays as it is until the web planner splits destinations.
           *  The contract for each flag is in docs/native-engine.md, "Engine capabilities". */
          capabilities: {
            nativeImages: true,
            nativeMedia: true,
            chromaKey: true,
            circleMask: true,
            maxOverlayPlanes: 2,
            overlayIdleFps: true,
            record: true,
            // Clip is off (engine/host.js CLIPS_ON): its replay buffer could freeze the engine when the stream's link dropped.
            clips: false,
            outputWindow: true,
            // devices(["games"]): one list on its own, without looking at every camera and mic, so it's fine while live.
            liveLists: true,
            // engine.obs: every other source, filter and transition OBS or a plugin has, with settings Studio can draw;
            // `filters` on any source and `transition` on a scene (docs/native-engine.md, "Everything OBS has").
            obs: true,
            virtualCamera: true,
            // replay(): OBS's replay buffer on its own encoder, live or not; clip() saves it. Fires "clips" { ready, seconds }.
            replay: true,
            // "ndi" sources; devices().ndi is null when NDI's runtime isn't installed.
            ndi: true,
            // restart(): a fresh engine without restarting the app (docs/native-engine.md, "Restart").
            restart: true,
          },
          /** preview(rect, show, "vertical") shows the vertical picture's own canvas in Studio's 9:16 tile. */
          verticalPreview: true,
          start: () => engineCall("init"),
          /** A fresh engine (OBS and its host), as restarting the app would give. Studio sends its scene, sound and
           *  preview again afterwards, as after "crashed". */
          restart: () => engineCall("restart"),
          /** Everything there is to pick; only (capabilities.liveLists): just "games", "windows" or "ndi", fine while live. */
          devices: (only) => engineCall("devices", Array.isArray(only) ? { only: only.map(String) } : undefined),
          /** Everything else OBS has. Files and plugins only ever come from the app's own dialogs. */
          obs: {
            /** { sources, filters, transitions: [{ id, name, video, audio }], plugins: [{ id, ok, error? }] } */
            catalog: () => engineCall("obsCatalog"),
            /** { source, filter? } (a live one) or { type: "source" | "filter" | "transition", obsId, settings }, with
             *  set: { name: value } or press: name. Answers { props, settings }. */
            props: (o) => engineCall("obsProps", o),
            /** The app's file dialog: { path } or null. o: { folder?, save?, filter? (OBS's), current? } */
            pick: (o) => ipcRenderer.invoke("engine:pickPath", o),
            plugins: {
              list: () => ipcRenderer.invoke("engine:plugins"),
              /** Turns one on (the app asks the streamer first) or off. The engine restarts to load it. */
              set: (id, on) => ipcRenderer.invoke("engine:pluginSet", id, !!on),
              openFolder: () => ipcRenderer.invoke("engine:pluginFolder"),
            },
          },
          /** OBS's virtual camera. op: "status" | "install" | "start" | "stop". Answers { installed, on }. */
          virtualCamera: (op = "status") => engineCall("virtualCamera", { op }),
          /** The replay buffer. op: "status" | "start" (seconds: 10-120) | "stop". Answers { on, seconds }. */
          replay: (op = "status", seconds) => engineCall("replay", { op, ...(seconds ? { seconds } : {}) }),
          setScene: (scene) => engineCall("setScene", scene),
          /** The vertical picture's scene on the engine's second canvas (null takes it away). */
          setVerticalScene: (scene) => engineCall("setVerticalScene", scene ?? { off: true }),
          setAudio: (map) => engineCall("setAudio", map),
          /** rect: the preview tile in CSS pixels of this page; show false hides the native preview. canvas "vertical":
           *  the vertical picture's own preview (its 9:16 tile), shown once its scene is set (setVerticalScene). */
          preview: (rect, show = true, canvas = "main") => engineCall("preview", { rect, show, canvas: canvas === "vertical" ? "vertical" : "main" }),
          stream: {
            /** cfg.canvas: "vertical" streams the vertical picture (its own output); the main one otherwise. Extra pictures (`r1`, `r2`) are accepted by the engine but not advertised until Studio plans them. */
            start: (cfg) => engineCall("startStream", cfg),
            reconnect: (url, canvas) => engineCall("reconnectStream", { url, canvas }),
            stop: (canvas) => engineCall("stopStream", { canvas })
          },
          /** Record (capabilities.record): OBS records the main picture to an MP4 in Videos\WhosLive Studio, on its own
           *  encoder, live or not. start resolves { ok, encoder, startedAt } once it's recording (with already: true
           *  if it was: Studio reloaded mid-recording); stop resolves with { file, seconds } once the file is finished. Every start and stop, including one OBS makes on its own (a full disk), also arrives as
           *  the "recording" event ({ state: "started", startedAt } / { state: "stopped", file, seconds, error? }). */
          record: {
            start: () => engineCall("startRecording"),
            stop: () => engineCall("stopRecording")
          },
          /** Clip (capabilities.clips): while the main picture is live, saves its last 30 seconds to an MP4 in the same
           *  folder; resolves with { file, seconds }. The "clips" event says when clipping is ready ({ ready: true })
           *  and when it stops ({ ready: false }). */
          clip: () => engineCall("saveClip"),
          /** The vertical picture in a window of its own, "WhosLive Output (TikTok)", for TikTok LIVE Studio's Window
           *  capture (capabilities.outputWindow). OBS draws it there: the same picture the engine streams, and it stays
           *  while the window is open, live or not, even if Studio takes the vertical picture away (setVerticalScene
           *  null); it goes once the window closes. Studio still sends the vertical scene. open() opens it or brings it
           *  forward; close() closes it; isOpen() resolves { open }. The "output-window" event ({ open }) says when it
           *  opens and closes, including when the streamer closes it. */
          outputWindow: {
            open: () => ipcRenderer.invoke("engine:outputWindow", { open: true }),
            close: () => ipcRenderer.invoke("engine:outputWindow", { open: false }),
            isOpen: () => ipcRenderer.invoke("engine:outputWindow", { query: true })
          },
          /** Shows a saved recording or clip in File Explorer (files in the recordings folder only). */
          showFile: (file) => ipcRenderer.invoke("engine:showFile", String(file ?? "")),
          /** Studio's overlays on the engine's stream (src/engine/overlayFeed.js): where the overlay page connects
           *  ({ port, key }), and the compositor's messages for it (pictures as ArrayBuffers). */
          overlay: {
            endpoint: () => ipcRenderer.invoke("engine:overlayEndpoint"),
            post: (msg) => ipcRenderer.send("engine:overlay", msg)
          },
          /** Events: open, relay, closed, format, output, stats, levels, encoder-failed, source-error, crashed,
           *  recording, clips, output-window. */
          onEvent: (fn) => {
            if (typeof fn !== "function") return () => void 0;
            engineFns.add(fn);
            return () => void engineFns.delete(fn);
          }
        }
      : null,
    /** Studio's hotkeys while another app is in front: set({ id, code, alt, ctrl, shift, meta }[]) replaces them all and
     *  answers { refused: ids }; on(fn) gets the id of the one pressed. Never pressed while Studio itself is in front. */
    hotkeys: {
      set: (keys) => ipcRenderer.invoke("hotkeys:set", keys),
      on: (fn) => {
        if (typeof fn !== "function") return () => void 0;
        hotkeyFns.add(fn);
        return () => void hotkeyFns.delete(fn);
      }
    },
    /** Global shortcuts (the agent's talk key while a game has focus). register resolves false when the key is
     *  taken by another app or isn't one Electron knows. */
    shortcuts: {
      register: async (accel, onPress) => {
        if (typeof onPress !== "function") return false;
        shortcutFns.set(accel, onPress);
        const ok = await ipcRenderer.invoke("shortcut:register", accel);
        if (!ok && shortcutFns.get(accel) === onPress) shortcutFns.delete(accel);
        return ok;
      },
      unregister: (accel) => {
        shortcutFns.delete(accel);
        return ipcRenderer.invoke("shortcut:unregister", accel);
      }
    }
  });
  void webFrame.executeJavaScript(`(() => {
    const md = navigator.mediaDevices;
    if (!md || typeof md.getDisplayMedia !== "function") return;
    const real = md.getDisplayMedia.bind(md);
    md.getDisplayMedia = async (c) => {
      try {
        return await real(c);
      } catch (e) {
        if (e && e.name === "AbortError" && /Invalid capture constraints/.test(e.message || "")) throw new DOMException("Permission denied", "NotAllowedError");
        throw e;
      }
    };
  })()`);
  ipcRenderer.on("bs:port", (e, msg) => {
    window.postMessage({ type: "whoslive-desktop:frames", id: msg.id }, window.location.origin, [...e.ports]);
  });
} else if (window.location.protocol === "file:") {
  contextBridge.exposeInMainWorld("whosliveApp", {
    chooseStudio: () => ipcRenderer.send("app:choose-studio")
  });
}
