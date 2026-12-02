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
                                                               | WebSocket, the same token and messages
                                                     wss://relay.whoslive.io (unchanged) -> every platform
```

- **Studio stays the UI.** It sends its scene (sources and layers) and mixer settings, gets devices, levels and
  stats back, and shows OBS's preview in its preview tile. The preview is a native window under the page
  (`renderAtBottom`), and the window is transparent, so the page's handles receive the mouse and the picture shows through.
- **OBS does capture, composition and encoding.** OBS runs in its own process (obs64.exe), so a crashing driver
  can't take Studio down; the engine restarts.
- **The relay doesn't change.** OBS publishes RTMP to an ffmpeg on this PC. ffmpeg rewraps the stream as Matroska
  (nothing is re-encoded), and its bytes go up the same WebSocket, with the same token and messages, that the browser
  encoder uses. Platform keys never reach this PC, and billing, hold/resume and limits work as they do today.
- **Congestion is handled the way OBS handles it.** If the upload falls behind, reading from ffmpeg pauses. OBS then
  sees a congested connection and uses its dynamic bitrate, then drops frames properly.

## Studio's side (`window.whosliveDesktop.engine`, null when absent)

| Call | What |
|---|---|
| `start()` | Starts OBS's engine. Returns `{ ready, encoders }`. |
| `devices()` | `{ cameras, mics, speakers, monitors, windows, games, apps, encoders }`. Each device is `{ id, name }` with the names Windows uses. |
| `setScene(scene)` | Sends the whole active scene (debounce it). The engine only changes what changed. |
| `setAudio({ [sourceId]: { volume, muted, monitor: "off"/"only"/"output", syncMs } })` | Mixer settings. |
| `preview(rect, show)` | Shows OBS's preview in the tile, under the page. `rect` is in CSS pixels of the page. Hide it while menus or dialogs cover the tile. |
| `preview(rect, show, "vertical")` | The vertical picture's own preview over Studio's 9:16 tile (`engine.verticalPreview`). It shows once `setVerticalScene` has made the vertical canvas, so Studio sends the vertical scene while that tile is open, not only while live. |
| `stream.start({ url, kbps, audioKbps?, prefer?, width?, height? })` | `url` is the relay URL with a fresh token, minted as today. `prefer` is an encoder id. |
| `stream.reconnect(url)` | After `closed`: a fresh token, the same as the browser path's reconnect. |
| `stream.stop()` | Ends cleanly: the relay ends every platform, then `closed` with code 1000 arrives. |
| `onEvent(fn)` | Events: `open`, `relay` (the relay's messages, unchanged), `closed` `{code, reason, wasOpen}`, `format`, `output`, `stats` (1/s), `levels` (20/s, dB per source), `encoder-failed`, `source-error`, `crashed`. |

### Scene

```ts
{
  canvas: { width, height, fps },                  // 720p/1080p/1440p/4K, vertical 1080x1920 / 720x1280, 1080x1080
  sources: (
    | { id, kind: "display", monitor, cursor? }    // monitor: devices().monitors[].id
    | { id, kind: "window", window, cursor? }      // window: devices().windows[].id
    | { id, kind: "game", window? }                // no window: any full-screen game (OBS's game hook)
    | { id, kind: "camera", device, resolution?, fps?, audio? }  // cameras and capture cards; audio: use its sound
    | { id, kind: "mic", device }                  // mics and line-ins (a console's audio), raw like OBS
    | { id, kind: "speakers", device? }            // desktop audio
    | { id, kind: "app-audio", window }            // one app's sound (OBS's Application Audio Capture)
    | { id, kind: "image" | "media", file, loop? } // files on this PC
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
   and border masks, per-platform renditions, and NVIDIA background removal (nv-filters ships with the engine).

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
