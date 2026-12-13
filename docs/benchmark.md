# Engine benchmark

Compares the cost of a 1080p60 stream in plain OBS Studio, Streamlabs Desktop, and WhosLive Studio's desktop engine. The scene is the same shape in each: a moving picture, a still image, an animated GIF, chat text, and an alert animation. A second program spins on the GPU the whole time. Its frame rate is the stand-in for a game running next to the stream.

The harness does not change how Studio draws a creator's scene. It drives the engine the app already ships.

## Run it

On a Windows PC, from this repo:

```
node scripts/bench/run.mjs
```

That is the whole command. The first run installs dependencies if they are missing, downloads the pinned OBS engine, downloads the latest OBS Studio portable zip, and builds a small D3D11 spinner. Each app then streams for 3 minutes after a 20 second warmup. Results land in `bench-out/summary.md`, `bench-out/results.csv`, and `bench-out/processes.csv`.

On a gaming PC, add the encoder that PC would really use:

```
node scripts/bench/run.mjs --encoder nvenc
```

Other switches:

| Switch | Meaning |
|---|---|
| `--seconds 300` | Measure for 5 minutes instead of 3. Warmup stays 20 seconds. |
| `--encoder nvenc` | NVENC on Studio and OBS. The default is x264 veryfast, which is what a machine with no NVIDIA card can run, including GitHub's runners. |
| `--only obs,studio-overlay` | Run a subset. Names: `obs`, `studio-overlay`, `studio-native`, `streamlabs`. |
| `--only streamlabs --attach` | Sample a Streamlabs stream you started yourself. See below. |
| `--self-test` | Run the checks that do not need Windows or OBS. |

GitHub's `windows-latest` runners have no discrete GPU. A run there is a relative comparison (who costs more on the same CPU), not a prediction of game fps on a gaming PC. The workflow is `.github/workflows/bench.yml`. It starts only from the Actions tab (workflow_dispatch). It does not run on push, and it does not publish a release. GitHub will not list that workflow until the file is on the default branch (`main`). Until then, the same job is the `bench` input on the Native engine workflow, which already lives on `main`, and it runs this branch's file.

## The scene

Canvas 1920×1080 at 60 fps. Video bitrate 6000 kbps CBR, audio 160 kbps AAC, 2 second keyframe interval. x264 preset veryfast, or NVENC when asked. The moving picture is an 8 second test pattern with a tone, looped. The image, the GIF, the chat and the alert sit on top.

| App | How the overlays are drawn |
|---|---|
| OBS Studio | OBS's own image source for the PNG and the GIF, OBS's own text source for the chat (updated twice a second), and one browser source the size of the alert (about 680×200), not the whole canvas. |
| Studio, overlay path | What a stream does today. The moving video is an OBS media source. The image, GIF, chat and alert are drawn by a page inside two full-canvas Chromium overlays (the real overlay page the engine serves). Studio's own window is open and capped at 10 fps while the stream is live, which is what the app does now. |
| Studio, native images and GIF | The same video, and the PNG and GIF as OBS image sources. Chat and the alert stay on one full-canvas overlay, because the engine has no text or alert source yet. The window is still capped at 10 fps. |
| Streamlabs | The same layout, built by hand. Chat and alerts are Streamlabs widgets (those widgets are browser sources, sized to the widget). |

Studio's two modes are harness scenes. They are not a creator's saved scene, and running the harness does not switch anyone's stream over to native sources.

The overlay page is the real one (`src/engine/overlayPage.js`). The drawing script is a stand-in that does the same kind of work (image, GIF frames, text, a sliding alert) because Studio's compositor lives in the web app, not in this repo. The expensive part this measures is the Chromium process and the full-canvas browser source, which is what a real overlay plane costs before the script's own work is added.

OBS and Streamlabs publish to a local RTMP server that discards the bytes. Studio uses the real path: OBS encodes, ffmpeg on this PC copies the stream into a WebSocket, and the socket discards it. That extra ffmpeg is part of Studio's cost and shows up on its own in the process table. Nothing is re-encoded.

## What is recorded

For each app, over the measured window:

- CPU across every process in that app (Electron, obs64, Chromium helpers, ffmpeg). 100 means one core is full.
- RAM, summed working set. Shared libraries are counted in each process, so this is a bit high, the same way for every app.
- GPU 3D utilization of those processes, when Windows reports it.
- Average frame render time, output fps, render-lagged frames, encoder-skipped frames.
- Median fps of the spinner while that app is streaming, divided by the spinner's fps with no streaming app running.

OBS reports render lag as skipped renders divided by rendered frames. Studio's stats event has a lagged-frame counter and no render total, so its render-lag percent is lagged frames divided by 60 × seconds. 100% means every frame missed its deadline, which is the "render lag 100%" a creator sees in OBS's status bar.

`bench-out/processes.csv` splits CPU and RAM by role: `obs64`, `cef-renderer` (a Chromium renderer inside OBS), `electron-main`, `electron-renderer`, `gpu-process`, `utility`, `ffmpeg`.

## Streamlabs by hand

Streamlabs Desktop can be installed, but it will not build this scene on its own. There is no stable unattended API for its widgets. The harness tries a silent install and, if that does not yield a controllable app, says so in the summary instead of timing an empty window.

To measure it:

1. Install Streamlabs Desktop.
2. Set the output to 1920×1080, 60 fps, x264 veryfast (or NVENC), 6000 kbps video, 160 kbps audio.
3. Start `node scripts/bench/run.mjs --only streamlabs --attach`. It prints a local RTMP address and an alert-page address, then waits.
4. In Streamlabs, stream to that RTMP address with stream key `bench`.
5. Add a media source on `bench-out/assets/motion.mp4` (loop), an image on `logo.png`, an image on `spark.gif`, a text source or the chat widget for the chat, and a browser source or alert widget pointed at the alert page. Keep the alert widget about 680×200, not full screen.
6. Go live. The harness samples for the measured window and does not close Streamlabs.
7. Quit OBS and Studio first so their processes are not counted.

## Where the time goes

Studio's desktop app, while live, is four pieces:

1. **The Electron window.** Studio's page. While a stream is live the window is capped at 10 fps (1 fps if it is minimized). Timers keep running so overlay messages still reach the engine when a game covers the window.
2. **obs64.** OBS's engine: capture, the scene, the encode. The process is raised to Above Normal. Browser sources run inside this process tree.
3. **Overlay planes.** Each `kind: "overlay"` source is a full-canvas transparent browser source (CEF). A normal scene uses up to two planes per canvas: one under the game for background art, one on top for chat, alerts, the theme and the agent. Each plane is its own Chromium page at up to 30 fps, or 2 fps when nothing on it is moving.
4. **ffmpeg.** A copy, not a second encode, from OBS's local RTMP into the WebSocket the relay already understands.

Plain OBS is one process tree. Images, GIFs and text are native sources. The only Chromium is the alert browser source, and it is the size of the alert. There is no second Electron app and no ffmpeg copy.

Streamlabs is the same family of engine as Studio (obs-studio-node). Its chat box and alert box are browser widgets. They are sized to the widget. It does not also run WhosLive's full-canvas compositor.

The web app's `buildNativeScene` (whoslive-discovery) still puts every image, GIF, text, chat and alert into those overlay planes. The desktop already advertises `engine.capabilities` (`nativeImages`, `nativeMedia`, `chromaKey`, `circleMask`, `maxOverlayPlanes`, `overlayIdleFps`), but the web's engine client does not read `capabilities` yet. A stream today is still the overlay path on every desktop build.

Chromium is the extra cost when `cef-renderer` is most of the gap between the overlay run and the native-image run, and between Studio and OBS. The native-image run still has one full-canvas plane (chat and the alert), the Electron window, and ffmpeg. Those three are the rest of the gap to OBS. The measured table is the check. On a runner with no discrete GPU, treat the game-fps column as relative. Render time and the process split are the overhead.

## Native overlays, without breaking a scene

Stored scenes stay as they are. A creator does not re-add an overlay, and nothing in the saved scene changes shape. The website in a browser is unchanged. The only change is how a desktop build draws a layer it already has, and only when that build's `engine.capabilities` says it can.

Older desktops do not advertise a flag, so they keep today's overlay planes. The web render adapter (`buildNativeScene`) must treat a missing flag as "send the scene exactly as today". A layer with no native equivalent stays on the overlay path. If a native source fails to open, that layer goes back on the overlay path. A layer is drawn once: if it is promoted, it is removed from the plane so the page does not also paint it.

`scripts/bench/lib/render-route.mjs` is the rule, with tests. The app does not call it. The adapter should follow it:

- Plain PNG, JPEG or WebP, no odd blend, shadow, blur or scale-to-sound: `native-image` when `nativeImages` is set.
- GIFs stay on the overlay until a beta recording shows OBS's image source steps the frames the same way. The harness's "native" run forces the GIF native anyway, so the cost of doing that is visible before anyone's stream changes.
- A video file: `native-media` when `nativeMedia` is set. A phone camera or a live effect cam stays on the overlay.
- A green screen: only a real hex colour, and only when `chromaKey` is set. Blur and background removal stay on the overlay.
- A circle: only when `circleMask` is set and the layer is actually a circle (the same bar the web already uses). A slight corner radius stays on the overlay.
- Chat, alerts, widgets, the theme, the agent, stickers and the 3D avatar stay on the overlay. Their source ids start with `@`, or they are not a file OBS can open.
- Plain text is not promoted until a new `nativeText` flag exists and a font check passes. This build does not advertise `nativeText`. Styled text, outlines, gradients and emoji stay on the overlay even then.

Do not create a browser source for a plane that has no layers left. The top plane stays if it still draws the theme, the agent, chat, alerts or the watermark.

### What can look different

| Risk | Why | What to do |
|---|---|---|
| Fonts | OBS text (GDI+ or FreeType) is not the canvas font. Weight, spacing, stroke, shadow, gradient and emoji will not match. | Keep styled text and chat on the overlay. Add `nativeText` only for a plain string, default off, after the beta font check. |
| GIF timing | The browser's GIF decoder and OBS's image source do not share a clock or a disposal mode. A GIF can stutter or hold the wrong frame. | Leave GIFs on the overlay until a side-by-side recording on beta matches. |
| Alerts and other motion | Slide, fade, bounce and scale-to-sound are the compositor's. OBS has no equivalent for those curves. | Keep them on the overlay page. Scale-to-sound stays there until the engine's curve is shown to match. |
| Chroma | OBS's chroma key (similarity, smoothness, spill) is not the web key. Edges and spill will differ if the numbers are copied blindly. | Promote only a simple hex green screen, and compare the edge on beta. Anything else stays. |
| Masks | OBS's circle mask is a hard ellipse. A rounded rectangle, a feathered edge, or a clip path is not that. | Promote only a real circle. Leave every other mask on the overlay. |
| Empty pixels | A full-canvas page is transparent outside the widgets. A smaller page is only safe if nothing draws outside its box (shadows, stickers). | Shrink a plane to the widget box only after a beta frame shows the overflow is still there. |
| Drawn twice, or missing | Promoting a layer and also leaving it on the plane draws it twice. Dropping it when the native source failed removes it. | One drawer per layer. On failure, put it back on the plane. |

### Check it on beta before anyone depends on it

1. Install WhosLive Studio Beta (the develop build) and open beta.whoslive.io/studio. Use a scene that already exists. Do not rebuild it.
2. Record the same scene twice: once on a desktop that does not advertise the flag (today's planes) and once with the adapter promoting only the layers the rule allows.
3. Compare a 1080p frame at the same moment: the image, the GIF, text, the alert, a green-screen edge, a circle. It should look the same at 100% zoom.
4. On a gaming PC, run `node scripts/bench/run.mjs --encoder nvenc` and read the game-fps column and the `cef-renderer` rows. That is the cost check. The runner in GitHub cannot stand in for that PC.
5. Leave the adapter off for production until that comparison has been done on a real GPU. The website's browser Go Live never reads these flags.

### Order of work

This pull request does not do these. They change a live picture and have to pass the beta check first.

1. **Plain still images.** Teach `buildNativeScene` to send `kind: "image"` for a plain PNG, JPEG or WebP when `nativeImages` is set, and to leave that layer out of the plane. Skip a plane that then has nothing on it. This is the smallest change that removes a full-canvas Chromium page from a scene whose lower plane is only art. The harness's overlay run versus its native run is the estimate of that saving: the difference in CPU, render time, render lag and game fps.
2. **GIFs,** on the same flag, only after the timing check.
3. **Video files,** on `nativeMedia`, with phone cameras and effect cams left on the overlay.
4. **Shrink what is left.** Chat and alerts do not need a 1920×1080 page if the widgets sit in a box. A page the size of the box is how OBS hosts an alert. Do it only when a beta frame shows nothing drawn outside the box.
5. **Plain text,** behind a new `nativeText` flag that this build does not advertise, after the font check. Chat with badges and emotes stays a browser source.

The saving from step 1 is the overlay-versus-native rows in the table below. The saving still on the table after that is the native row minus OBS: the remaining Chromium plane, the Electron window at 10 fps, and the ffmpeg copy.

## Latest measured run

The numbers below are filled from a GitHub Actions run of this workflow on `windows-latest`. That machine has no discrete GPU, so the game-fps column is relative overhead, not a gaming-PC result. Re-run on a gaming PC with `--encoder nvenc` for the number a creator would feel.

Pending the workflow run. The artifact `bench-results` (`bench-out/summary.md`) is the table when this section has not been updated yet.
