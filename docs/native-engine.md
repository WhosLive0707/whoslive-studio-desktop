# Native engine (downloadable app only)

The app streams with OBS's own engine instead of Chrome's, so its capture, encoding and quality match OBS. That
means game capture with OBS's hook, NVENC / AMF / QuickSync with OBS's tuned settings, and WASAPI audio including
per-app audio. The website's Studio is unchanged: it has no engine and keeps the browser path.

## How it fits

```
Studio (web page in the app)  --whosliveDesktop.engine-->  app main process (src/engine/client.js)
                                                               |
                                                    utility process (src/engine/host.js)
                                                               |
                                    obs-studio-node --> obs64.exe (libobs: capture, scene, encoders)
                                                               | RTMP to 127.0.0.1, random key
                                                     ffmpeg -c copy -> live Matroska
                                                     (or the built-in bridge when ffmpeg.exe can't run)
                                                               | WebSocket, the same token and messages
                                                     wss://relay.whoslive.io (unchanged) -> every platform
```

- **Studio stays the UI.** It sends its scene (sources and layers) and mixer settings, gets devices, levels and
  stats back, and shows OBS's preview in its preview tile. The preview is a native window the app places over the tile.
- **OBS does capture, composition and encoding.** OBS runs in its own process (obs64.exe), so a crashing driver
  can't take Studio down; the engine restarts.
- **The relay doesn't change.** OBS publishes RTMP to an ffmpeg on this PC. ffmpeg rewraps the stream as Matroska
  (nothing is re-encoded), and its bytes go up the same WebSocket, with the same token and messages, that the browser
  encoder uses. Platform keys never reach this PC, and billing, hold/resume and limits work as they do today.
- **When ffmpeg.exe can't run, the app does its job itself.** Antivirus can block or remove the bundled ffmpeg.exe
  (every release re-signs it, so it looks new to them each time). The built-in bridge (src/engine/rtmpBridge.js,
  rtmpSession.js, mkvLive.js) is a small RTMP receiver inside the engine host: OBS's own RTMP output publishes to it
  on 127.0.0.1 with the link's random key, and it rewraps the same H.264 and AAC, untouched, as the same live Matroska
  (clusters of at most half a second). The engine switches to it when ffmpeg.exe couldn't start or stopped before OBS
  sent it anything, twice in a row (relay.js starts a second ffmpeg first; `ffmpegUnusable`): that Go Live starts again
  on it at once, Studio never sees the failed try, every later stream uses it, and the app remembers it if the engine
  restarts. It also switches when ffmpeg.exe
  runs but OBS can't reach it (OBS's "couldn't connect", -2, with nothing received: security software that blocks its
  port); that stream closes as usual and Studio's reconnect goes out on the built-in bridge. Everyone whose ffmpeg.exe works
  keeps it. The `open` event says which one a stream uses (`bridge: "ffmpeg"` or `"js"`), and the switch goes to
  app-events.log. CI's real-engine smoke test streams through it too (scripts/engine-smoke.js).
- **Congestion is handled the way OBS handles it.** If the upload falls behind, reading from ffmpeg pauses. OBS then
  sees a congested connection and drops frames properly. OBS's dynamic bitrate stays off, as OBS's developers advise
  for streams that drop to 0 kbps: it changes the encoder's bitrate mid-stream, which can stop a hardware encoder for
  good (Intel QuickSync did, Dec 16), and stopping a stuck output locks up the engine.
- **OBS starts with the app** (`startEngineEarly` in main.js, `warm()` in client.js), so Studio's page loads while
  OBS starts, and the device list is fetched right after for Studio's first `devices` (src/engine/early.js). No Studio
  page using it within 3 minutes (signed out, say): it stops, and starts again when Studio asks. How long OBS took
  goes to app-events.log (`engine-ready`).
- **OBS starts without its browser source.** Loading obs-browser loads libcef.dll (250 MB), which Windows' antivirus
  checks again after every update and now and then after a restart. Its files stay where they ship: OBS's own Chromium
  helper processes (obs64.exe started with `--type=...`) load `obs-plugins/64bit/obs-browser.dll` by that exact path,
  and moving it broke every overlay page (Chromium then relaunched its GPU process nonstop, and Windows showed the busy
  cursor). The engine parks obs-browser.dll as `obs-browser.dll.wait` only while OBS starts, so OBS's plugin scan
  passes over it, and puts it straight back (a start cut short in between is put right at the next one); if it can't
  be parked, OBS loads it as before. Meanwhile CEF's files are opened once in the background so the antivirus looks at
  them then. obs-browser loads (osn's `ModuleFactory`) once Studio's scene wants an overlay or a browser page and its
  calls have had a quiet moment (src/engine/browserEngine.js): the rest of the setup is up first, overlays join it.
  OBS answers nothing while it loads: the engine sends `busy` and `idle` around it, and the app holds its calls' time
  limits meanwhile (src/engine/callWaits.js). app-events.log gets `engine-startup` (`overlay-files`, `overlay-engine`).

## Studio's side (`window.whosliveDesktop.engine`, null when absent)

| Call | What |
|---|---|
| `start()` | Starts OBS's engine. Returns `{ ready, encoders }`. |
| `devices()` | `{ cameras, mics, speakers, monitors, windows, games, ndi, apps, encoders }`. Each device is `{ id, name }` with the names Windows uses. `ndi` is null when NDI's runtime isn't installed. |
| `devices(["games"])` | (`capabilities.liveLists`) Only the lists asked for: `games`, `windows`, `ndi`. Never looks at the cameras or mics, so a menu can refresh it while live. NDI finds sources over a second or two: ask again shortly after. |
| `setScene(scene)` | Sends the whole active scene (debounce it). The engine only changes what changed. |
| `setAudio({ [sourceId]: { volume, muted, monitor: "off"/"only"/"output", syncMs } })` | Mixer settings. |
| `preview(rect, show)` | Shows OBS's preview over the tile. `rect` is in CSS pixels of the page. Hide it while menus or dialogs cover the tile. |
| `preview(rect, show, "vertical")` | The vertical picture's own preview over Studio's 9:16 tile (`engine.verticalPreview`). It shows once `setVerticalScene` has made the vertical canvas, so Studio sends the vertical scene while that tile is open, not only while live. |
| `stream.start({ url, kbps, audioKbps?, prefer?, width?, height?, fps?, canvas? })` | `url` is the relay URL with a fresh token, minted as today. `prefer` is an encoder id. `canvas` `"r1"` / `"r2"` / … starts an extra horizontal picture (`pictures: true`). |
| `stream.reconnect(url)` | After `closed`: a fresh token, the same as the browser path's reconnect. |
| `stream.stop()` | Ends cleanly: the relay ends every platform, then `closed` with code 1000 arrives. |
| `restart()` | A fresh engine (OBS and its host), as restarting the app would give. Send the scene, sound and preview again afterwards, as after `crashed`. Only when `capabilities.restart`. |
| `onEvent(fn)` | Events: `open`, `relay` (the relay's messages, unchanged), `closed` `{code, reason, wasOpen, why}`, `format`, `output`, `stats` (1/s), `levels` (20/s, dB per source), `encoder-failed`, `source-error`, `crashed`. |

### Scene

```ts
{
  canvas: { width, height, fps },                  // 720p/1080p/1440p/4K, vertical 1080x1920 / 720x1280, 1080x1080
  sources: (
    | { id, kind: "display", monitor, cursor? }    // monitor: devices().monitors[].id
    | { id, kind: "window", window, cursor? }      // window: devices().windows[].id
    | { id, kind: "ndi", name, audio?, lowBandwidth?, chroma?, mask? }  // (capabilities.ndi) name: devices().ndi[].id
    | { id, kind: "game", window? }                // no window: any full-screen game (OBS's game hook)
    | { id, kind: "camera", device, resolution?, fps?, audio? }  // cameras and capture cards; audio: use its sound
    | { id, kind: "mic", device }                  // mics and line-ins (a console's audio), raw like OBS
    | { id, kind: "speakers", device? }            // desktop audio
    | { id, kind: "app-audio", window }            // one app's sound (OBS's Application Audio Capture)
    | { id, kind: "image" | "media", file, loop?, chroma?, mask? } // files on this PC; bytes instead of file when capabilities say so
    | { id, kind: "browser", url, width, height, css?, fps? }
    | { id, kind: "overlay", url }                 // a transparent full-canvas page with Studio's own layers
    | { id, kind: "color", color }
  )[],
  layers: {                                        // bottom to top; sound-only sources have no layer
    id, source, x, y, w, h,                        // the layer's box on the canvas
    fit?: "contain" | "cover" | "fill",
    crop?: { left, top, right, bottom },           // fractions 0-0.95 of the source
    flipX?, flipY?, visible?, opacity?,
    sound?: SoundCfg                               // Scale to sound (scale-to-sound.logic); sound.from: a source id
  }[]
}
```

Studio draws its own layers (chat box, alerts, text, widgets, themes, the VTuber avatar, stickers and 3D effects) on
an **overlay page**: a Studio route that renders only those layers on a transparent background, which the engine
loads as an OBS browser source. That is how StreamElements and Streamlabs overlays run in OBS.

## Phases

1. **Engine** (this branch). The engine process, devices, the scene, the mixer, levels, native Scale to sound,
   the preview, streaming to the relay with encoder fallback, stats, tests, and CI with a real-OBS smoke test.
2. **Studio in engine mode** (web, Lovable). When `whosliveDesktop.engine` exists:
   - sources come from `devices()`;
   - the scene goes to `setScene`;
   - the mixer goes to `setAudio` / `levels`;
   - the preview tile uses `preview`;
   - Go Live, Record and Clip use `stream`.

   Plus the overlay route. The browser path stays for the website.
3. **Parity extras**: recording and replay buffer (OBS's own), vertical output as a second canvas, rounded-corner
   and border masks, and NVIDIA background removal (nv-filters ships with the engine). Per-platform renditions
   are in this build (`pictures: true`): see "Engine capabilities".

## Per-platform pictures

Studio starts one upload per picture. `"main"` is the best picture (Record takes its size from it). `"r1"`, `"r2"`,
… are the others, each with its own `width`, `height`, `fps` and `kbps`. The relay still copies each upload to the
platforms on that token; this PC never sees platform keys.

A second encode runs only when Studio starts that picture. Same size and frame rate as the main mix: the extra
picture shares that mix. A different size or frame rate gets its own canvas, scaled from the main scene.

Kick's ingest is 1920x1080, 60 fps, 8,000 kbps, H.264 CBR, keyframes every 2 s. Twitch standard is 1080p60
(6,000 kbps recommended). YouTube takes 1440p and a higher bitrate. Until Studio plans a separate Kick picture,
one shared encode still has to meet Kick, which is what forces Twitch and YouTube down today.

## License

WhosLive Studio is GPL-3.0-or-later (`LICENSE`), the same model as Streamlabs Desktop, which ships the same engine.
obs-studio-node and OBS Studio are GPL-2.0-or-later and the bundled FFmpeg is GPL-3.0-or-later (built with
`--enable-gpl --enable-version3`), so the app is licensed under a version both allow. Studio's web code (whoslive.io)
is a separate program that talks to the app over `whosliveDesktop`; it isn't part of the app and isn't affected.

`scripts/fetch-osn.mjs` removes the OBS plugins Studio never uses (`UNUSED`: VST, NDI, Spout, OpenVR, DeckLink, VLC,
NVIDIA effects, WebRTC/WHIP, mediasoup, motion transition, CoreAudio AAC) right after the checksum, so we ship, and owe
notices and source for, only what we use. A plugin Studio starts using comes off that list and gets its entries in
`LICENSES/components.json` (check what it links: VST, for one, carries BoringSSL under the OpenSSL license, which
the GPL can't take). It also extracts Chromium's credits page for the engine's CEF build from its `resources.pak` to
`CHROMIUM-CREDITS.html`, which ships next to the engine.

Every build ships, next to the exe:
- `LICENSE.txt`, and `AGREEMENT.txt`, which the installer shows as its license page (GPL notice, third-party
  software, the WhosLive Terms and Privacy Policy, trademarks);
- `LICENSES/`: `THIRD-PARTY-NOTICES.txt` (every engine component and bundled npm package with its license text),
  the GPL, LGPL, Apache and MPL texts, and `components.json`. Help > Open-source licenses opens it.

Every release also carries `engine-sources-<version>.tar.gz` (`scripts/engine-sources.mjs`, about 350 MB): the
complete corresponding source of everything in `components.json` marked `source`, at the exact commits shipped:
obs-studio-node, OBS with its submodules, FFmpeg, x264, every library compiled into them, the obs-deps scripts and
patches that built them, and the FFmpeg inside CEF and inside Electron. Plus `whoslive-studio-desktop-<version>-source.tar.gz`,
this build's own source. CI caches the engine bundle per `components.json`.

`LICENSES/components.json` pins all of it to the engine `scripts/fetch-osn.mjs` fetches. When `OSN_VERSION` changes:
update `components.json` (each component's version, commit and license, from the new obs-studio-node release's
`LibOBSVersion` and the obs-deps it used), run `node scripts/third-party-licenses.mjs`, and commit the result.
`release.yml` refuses to publish while `components.json` and `fetch-osn.mjs` disagree, a notice is missing, a shipped
engine binary matches no entry's `files`, or a removed plugin is back.

**Keep the app thin.** Everything in this repo ships under the GPL, so product logic (AI, encoder tuning, compositing,
anything that sets WhosLive apart) belongs in Studio on whoslive.io or on our servers, not here. The app stays a shell:
the window, the bridge, capture plumbing and the engine host. Never copy OBS (or any GPL) source into whoslive.io's
code; use OBS only through the engine, as a separate program.

## Testing

- `npm test`: unit tests for the pure parts, plus the engine host's whole flow against a stand-in OBS and relay
  (any OS; the flow tests skip on Windows).
- CI (`native-engine.yml`, Windows): the real engine. It fetches the pinned obs-studio-node and starts OBS, then:
  - lists devices;
  - builds a scene (a color plus the runner's screen, flipped);
  - shows the preview;
  - streams 8 s with x264 to a local stand-in relay and ends cleanly;
  - checks with ffprobe that 1080p H.264 + AAC Matroska arrived.

  It also builds the dev installer as an artifact.
- Needs real PCs before release:
  - NVENC, AMF and QuickSync on real GPUs;
  - OBS's game hook in real games, including anti-cheat titles;
  - capture cards;
  - the preview's position at 125% and 150% Windows scaling;
  - an end-to-end stream to Twitch and YouTube through the real relay.

## Overlays

The engine captures game, screen, camera and browser-source layers itself. Everything else Studio draws (text, chat,
alerts, images, widgets, the theme, the agent, the Free plan's mark) is drawn by Studio's own compositor in see-through
overlay pages that the engine shows as browser sources (`kind: "overlay"`), the way OBS shows a StreamElements overlay.
Studio splits its scene into planes: each run of layers the engine doesn't capture is one plane, in the same order, and
there's always a top plane.

`src/engine/overlayFeed.js` serves this on 127.0.0.1 only:

- `/overlay.html` (`overlayPage.js`): starts Studio's compositor script on a see-through canvas and passes it what
  Studio sends. Query: `worker` (Studio's script path), `key`, `w`, `h`, `fps`, `plane`.
- `/assets/<name>.js`: Studio's built scripts, passed on from Studio's site (the origin of the Studio page that asked).
- `/feed?key=…`: a WebSocket with Studio's compositor messages (`engine.overlay.post`), pictures as base64. A page that
  connects late gets the picture as it is first (scene, theme, pictures, chat), then every change.

Studio: `whosliveDesktop.engine.overlay.endpoint()` gives `{ port, key }`; `post(msg)` passes a compositor message on.

An overlay page decodes only the pictures its own plane draws (a background GIF is not decoded again on the chat plane). Stickers go to the top plane only. When a plane has nothing moving (no video track, GIF, 3D, stickers, themed frame, sound-scaled layer, or a chat line or alert that just arrived), the page drops its compositor to 1 fps and asks the engine to sample that browser source at 2 fps. The messages still arrive, so the picture stays as it is. A plane is never sampled faster than the stream. The next chat line, alert, or animation puts it back. Hardware acceleration for every OBS browser source is turned on when the engine starts (`SetBrowserAcceleration`).

While the engine is live, Studio's own window compositor drops to 10 fps (1 fps while that window is minimized or hidden) so it isn't painting at 60 on top of the game. The page's timers keep running, so overlay messages still reach the engine when a game covers the window. Stopping the stream restores 60.

On Windows the engine process (obs64) is raised to Above Normal, which needs no administrator, and the GPU scheduling class OBS asks for is requested (Realtime, or High when hardware-accelerated GPU scheduling is on, then the next class down if Windows refuses it). What landed is on the memory report and on each stats event as `priority: { process, gpu }`. A missing API or a refused class leaves that part unset.

Game capture and browser sources are not kept warm across a scene change: they are released immediately. Other sources (a camera, a window, a display) stay ready for 60 seconds, two at a time. A color is dropped before a camera when a third one would be kept.

## Engine capabilities

`whosliveDesktop.engine.version` is **4** and `pictures` is **true**: Studio may start extra horizontal pictures (`canvas` `"r1"`, `"r2"`, …) beside `"main"`. Each extra picture is its own encode and its own relay upload. A second canvas is made only when that picture's size or frame rate differs from the main mix; the same size and fps share the main mix and only add an encoder. Gate the other behaviour below on `engine.capabilities`. When a flag is missing, keep sending scenes exactly as today: images and GIFs inside overlay planes, videos and phone cameras as overlay WebRTC tracks, cameras with effects on the overlay path. This build still accepts those scenes.

```js
engine.capabilities = {
  nativeImages: true,    // static images and GIFs as OBS image sources
  nativeMedia: true,     // video files as OBS media sources (hardware decode)
  chromaKey: true,       // OBS chroma key on a camera, image or video
  circleMask: true,      // OBS alpha mask, circle or a mask file
  maxOverlayPlanes: 2,   // please send at most two overlay browser sources per canvas
  overlayIdleFps: true,  // the app already slows idle overlay pages; nothing to send
  pictures: true,        // extra horizontal pictures: stream.start canvas "r1", "r2", …
  record: true,          // Record: OBS records the main picture (see below)
  clips: false,          // Clip: off for now (see below)
  outputWindow: true,    // the vertical picture in its own window, for TikTok LIVE Studio (see below)
  liveLists: true,       // devices(["games" | "windows" | "ndi"]): one list on its own, fine while live
  ndi: true,             // NDI sources
  obs: true,             // every other source, filter and transition OBS or a plugin has (see "Everything OBS has")
  virtualCamera: true,   // virtualCamera("status" | "install" | "start" | "stop")
  replay: true,          // replay("status" | "start" | "stop", seconds): the replay buffer, clip() saves it
  restart: true,         // restart(): a fresh engine without restarting the app (see below)
}
```

### `nativeImages`

For each image or GIF, send a scene source and a normal layer. Do not also `overlay.post` an `image` message for that id, and do not put the layer in an overlay plane.

```js
{ id, kind: "image", file: "C:\\path\\logo.png" }
// or, when the page has bytes and no path (32 MB max):
{ id, kind: "image", mime: "image/png" | "image/jpeg" | "image/gif" | "image/webp", bytes: ArrayBuffer }
```

The app writes `bytes` under its own engine data folder and opens OBS's image source, which animates GIFs. The layer uses the normal box (`x`, `y`, `w`, `h`, `fit`, `crop`, `opacity`, `flipX`, `flipY`).

### `nativeMedia`

A video file on this PC is OBS's media source with hardware decode, not a 25 Mbps WebRTC track into an overlay page:

```js
{ id, kind: "media", file: "C:\\path\\clip.mp4", loop: true }
// or bytes, 64 MB max: mime "video/mp4" | "video/webm" | "video/quicktime"
```

A larger file has to use `file`. Phone cameras and live effect cams have no file; keep them as overlay tracks. When `nativeMedia` is true, cap each of those remaining tracks near 8 Mbps (`maxBitrate`) instead of 25 Mbps. The app cannot change a track the page already encoded.

### `chromaKey` and `circleMask`

On a `camera`, `image` or `media` source. A chroma key or a mask file applies to the whole source, so send it only when every visible layer of that source wants the same key or mask. Flip and scale-to-sound are already native layer fields; a camera that only flips or scales does not need an overlay plane.

```js
chroma: { color: "#00ff00", similarity?: 1-1000, smoothness?: 1-1000, spill?: 1-1000 } // defaults 400, 80, 100
mask: "circle" | { file: "C:\\path\\mask.png" }
```

`chroma` is OBS's chroma key. `mask: "circle"` belongs to the picture it's sent in: send it when every visible layer of that source in that picture is round. The app then draws each of those layers through a nested scene of its own with OBS's alpha mask, so the circle sits exactly inside the layer's box after its crop, and the same camera can still be a rectangle in the other picture. `mask: { file }` is OBS's alpha mask on the whole source, with that image's transparency. A bad color is ignored and the source still loads.

### `maxOverlayPlanes`

Send at most two `kind: "overlay"` sources per canvas (the main picture and the vertical picture counted separately). Use one when every Studio-drawn layer can sit above the native sources. Use a second only for layers that must stay behind a native source, such as a background under the game. The app still creates every overlay an older Studio sends, so a page that has not opted in is unchanged.

### `record` and `clips`

Record and Clip in the app are OBS's own recording and replay buffer, so they cost the stream nothing in the page. Both save MP4 files to `Videos\WhosLive Studio` (the app picks the folder, never the page). When `record` is missing (an older app), keep Record hidden in the app as today.

```js
await engine.record.start();            // { ok, encoder, startedAt } once OBS is recording; throws "There's nothing to record yet."
const r = await engine.record.stop();   // { state: "stopped", file, seconds, error? } once the file is finished
const c = await engine.clip();          // while live: { ok: true, file, seconds: 30 }; throws "Clips work while you're live."
await engine.showFile(c.file);          // File Explorer on that file (only files in the recordings folder); false otherwise
```

- **Record** is the main picture on its own encoder, live or not. Starting or ending a stream never touches it, as in OBS. Track 1 is the sound, the same mix the stream has. The file is fragmented MP4, so a crash still leaves a playable file. The bitrate follows the recorded size (15 Mbps at 1080p60, 6 to 40 Mbps).
- Pressing Record while OBS is already recording (Studio reloaded mid-recording) gives that recording back: `{ ok: true, already: true, startedAt }`, so the timer and Stop still work. A second recording never starts.
- While recording, the picture keeps one size: a stream that starts mid-recording goes out at the recording's size instead of scaling the canvas, and a canvas change from Studio waits until both have ended.
- Closing Studio or quitting the app finishes the file first.
- **Clip is off for now** (`capabilities.clips` is `false`, `CLIPS_ON` in `src/engine/host.js`): when the link to the relay dropped mid-stream, tearing down its replay buffer before the stream output stopped could hang OBS, freezing the engine while Studio still showed LIVE. It comes back once that teardown is safe. Until then no replay buffer runs and `clip()` throws.
- **Clip** saves the last 30 seconds of the main stream. It runs on the stream's own encoder (no second encode) from the moment the stream is open until it ends, so it exists only while live. Pressing it twice before the file is written gives one clip.
- Events: `recording` `{ state: "started", encoder, startedAt }` and `{ state: "stopped", file, seconds, error? }` on every start and stop, including one OBS made on its own (a full disk, a failed encoder). Show the result from this event, not from `stop()`, so it shows once. A stop with nothing recording (the engine restarted after a crash) still sends one, with `file: ""`. After a `crashed` event, an app recording is over: what OBS wrote is in the folder. `clips` `{ ready: true, seconds: 30 }` when Clip can be used and `{ ready: false }` when it can't (the stream ended or reconnects).
- A recording whose encoder fails says so in `error`, keeps what was recorded, and the next recording uses the next encoder. The stream keeps its own encoder choice.

### Everything OBS has

Studio's own source kinds stay as they are. On top of them, with `capabilities.obs`, Studio can use any source, filter and transition OBS ships or a plugin adds, and draw its settings itself.

```js
await engine.obs.catalog();   // { sources, filters, transitions: [{ id, name, video, audio }], plugins: [{ id, ok, error? }] }
// A source Studio has no kind for. sound: true for one that only makes sound (it gets its own channel, like a mic).
{ id, kind: "obs", obsId: "text_gdiplus_v3", settings: { text: "hi" }, sound?: true }
// OBS filters, in order, on any source except Studio's overlay pages (mics too: compressor, noise gate, VST).
{ id, kind: "camera", device, filters: [{ id: "f1", obsId: "color_filter_v2", on: true, settings: { saturation: -1 } }] }
// A scene switch with one of OBS's transitions. Without it, a cut.
setScene({ canvas, sources, layers, transition: { obsId: "fade_transition", ms: 300, settings? } })
```

- **Settings.** `obs.props({ source, filter? })` for a live one, or `obs.props({ type: "source" | "filter" | "transition", obsId, settings })` before it's added, answers `{ props, settings }`: OBS's own list of fields, to draw. Add `set: { name: value }` to change one (it shows at once, and OBS says which fields appear or go) or `press: name` for a button. Keep `settings` with the scene and send them every time.
- **Files.** A page can never name a file. `obs.pick({ filter?, folder?, save? })` opens the app's own dialog and only what the streamer picks there (or a file OBS itself lists, like a VST it found) may be opened. Any other path in `settings` is dropped.
- **Not offered:** sources Studio already has a kind for, and anything that runs a script or program (`mayUseSource`, `mayUseFilter` in `src/engine/obsKit.js`).
- **Transitions** run on a copy of what's on screen, so cameras and games are never opened twice. A new switch ends the one running. The vertical picture cuts.

**Plugins** (`src/engine/plugins.js`). `obs.plugins.list()` finds the OBS plugins already on this PC (OBS's own plugin folders, and Studio's `plugins` folder, opened with `obs.plugins.openFolder()`). None loads until the streamer turns it on: `obs.plugins.set(id, true)` makes the app ask them in its own dialog, then answers `{ ok, restart: true }`; call `engine.restart()` to load it. It's refused while live. A plugin that takes the engine down while loading is turned off before the next start, and says why in the list. A plugin made only for OBS's own window (docks, menus) can't work here, as Studio isn't OBS's window; it says so instead of loading.

**Replay buffer** (`capabilities.replay`). `engine.replay("start", 30)` keeps the last 10 to 120 seconds of the main picture in memory, live or not, and `engine.clip()` saves them to the recordings folder. It has an encoder of its own, like Record, so it costs a second encode while it's on and Studio leaves it off until the streamer turns it on. It never shares anything with a stream: the older Clip (`capabilities.clips`) ran on the stream's encoder and could hang OBS when a stream dropped. A `clips` event says `{ ready, seconds, replay: true }` when it can save and `{ ready: false }` when it's off, including when OBS stopped it itself or the engine restarted.

**Virtual camera** (`capabilities.virtualCamera`). `engine.virtualCamera(op)` answers `{ installed, on }`. `install` makes Windows ask for permission once. It shows the main picture, live or not, as a webcam in Zoom, Discord and so on.

### `outputWindow`

For TikTok LIVE Studio (and anything else that captures a window): `engine.outputWindow.open()` opens "WhosLive Output (TikTok)", a 9:16 window with nothing in it but the vertical picture, drawn by OBS straight from the vertical canvas. It is the same picture the engine streams, at the canvas's own size, so it never depends on Studio's page being visible.

- Studio still owns the picture: it sends the vertical scene (`setVerticalScene`) as it does for the 9:16 tile. The window shows it as soon as there is one, and waits if there isn't one yet.
- While the window is open, the vertical picture stays even if Studio takes it away (`setVerticalScene(null)`: the tile closes, going live, a stream ends), so TikTok's picture never goes black mid-stream. `setVerticalScene(null)` then answers `{ changed: false, kept: "output" }`, and the picture goes once the window closes. A new vertical scene in between cancels that.
- `open()` again brings the window forward. `close()` closes it. `isOpen()` resolves `{ open }` (after a Studio reload, say). The `output-window` event `{ open }` says when it opens and closes, including when the streamer closes it. Closing Studio's window closes it too.
- The page never gets the window's handle: the app tells the engine where to draw (`outputWindow` is refused from Studio's `engine:call`). After an engine crash, the open window gets its picture back once Studio starts the engine and sends the vertical scene again.
- A minimized window keeps the picture but draws nothing until it's restored, so a capture of it is black meanwhile: the window can sit behind others, but shouldn't be minimized.

### Why a stream stopped, and getting it back (`restart`)

Every `closed` event carries `why`, a fixed tag with no paths or keys, so Studio can record why a stream stopped:

| `why` | What closed the link |
|---|---|
| `obs:<code>` | OBS stopped the stream output itself, with OBS's code (`-2` couldn't connect, `-4` general error, `-5` disconnected, `-8` encoder error, `-65` outdated driver). |
| `output:start` | OBS refused to start the stream output. |
| `bridge:spawn` | The local ffmpeg bridge couldn't start (missing, or stopped by antivirus). |
| `bridge:exit:<code>` | The local ffmpeg bridge stopped, with its exit code. |
| `relay:<code>` | The relay closed the link, with its close code. |
| `relay:not-open` | The relay never opened while media waited. |
| `ended`, `reconnect` | Studio ended the stream, or asked for a reconnect. |

Every stop Studio didn't ask for also goes to `app-events.log` (`engine-error`, stage `output`) with OBS's code and how many frames went out.

**Encoders that fail are not tried again this session.** OBS's `-8` (encode error) and `-65` (outdated driver) always count; `-4` counts when the output stopped before a single frame went out (the encoder never started). The next start or reconnect uses the next encoder, x264 last. The app remembers these across an engine restart, so a fresh engine skips them too.

**A frozen engine is ended, not left holding a dead stream.** The engine sends `stats` every second. While live, 20 seconds with nothing from it (60 while OBS's browser source loads) means OBS froze inside a call: the app ends the engine, ends this install's own left-over `obs64.exe` (never another OBS), and Studio gets `crashed`. The next call starts a fresh engine.

**`restart()`** gives Studio the same fresh engine on demand: the engine shuts down (ended after 5 seconds if it doesn't), left-over OBS processes are ended, and a new one starts and answers like `start()`. Studio then sends the scene, sound and vertical scene again, and starts the stream with a fresh token. A stream with a hold keeps its platforms while this happens.

**A fresh engine gets Studio's preview back by itself.** The app keeps Studio's last `preview()` placement for each picture and sends it to any new engine (after a crash, the watchdog or `restart()`) as soon as it has started, since Studio only sends it again when its tile moves.

