# Stream Deck

WhosLive Studio talks to the official Elgato Stream Deck plugin over a loopback HTTP bridge. The plugin never
loads remote UI code: its property inspector is local HTML, CSS and JavaScript.

## Desktop bridge

The app listens on `127.0.0.1` only:

| App | Port |
|---|---|
| WhosLive Studio | `48127` |
| WhosLive Studio Beta | `48128` |

After the port is listening, the app writes a random bearer token to `streamdeck.json` in its userData folder
(`%APPDATA%\WhosLive Studio\streamdeck.json` or `%APPDATA%\WhosLive Studio Beta\streamdeck.json`). The token stays
on this PC, is readable by the signed-in user, and is deleted when the app quits. A port that is already taken is
logged; Electron keeps running.

Every request needs `Authorization: Bearer <token>`. Scene switches and control actions return HTTP 200 only after
the trusted Studio page applies them and confirms. Studio not ready is 409, a deleted scene is 404, and a renderer
that never answers is 504. Go Live (`start_stream`) waits up to two minutes so Studio can run its pre-live check.

| Method | Path | Body |
|---|---|---|
| `GET` | `/v1/scenes` | `{ scenes: [{ id, name }], active, ready }` |
| `POST` | `/v1/scenes/switch` | `{ id }` |
| `GET` | `/v1/controls` | `{ micMuted, desktopMuted, recording, live, canGoLive?, ready }` |
| `POST` | `/v1/controls/action` | `{ action }` where action is `toggle_mic_mute`, `toggle_desktop_mute`, `toggle_record`, `save_clip`, `start_stream` or `end_stream` |
| `POST` | `/v1/recordings/open` | Creates `Videos\WhosLive Studio` if needed and opens it in File Explorer |

## Studio page contract

The trusted Studio page (whoslive-discovery) uses `window.whosliveDesktop`:

```js
await whosliveDesktop.scenes.register({
  scenes: [{ id: "camera", name: "Camera" }, { id: "brb", name: "BRB" }],
  active: "camera",
});
const stopScenes = whosliveDesktop.scenes.onSwitch(async (sceneId) => {
  // Apply the scene, including BRB.
  return { ok: true, active: sceneId };
});

await whosliveDesktop.controls.register({
  micMuted: false,
  desktopMuted: false,
  recording: false,
  live: true,
  canGoLive: true,
});
const stopControls = whosliveDesktop.controls.onAction(async (action) => {
  // toggle_mic_mute | toggle_desktop_mute | toggle_record | save_clip | start_stream | end_stream
  // start_stream must run the same Go Live flow as Studio's button, including the pre-live check.
  // If no destination is connected, or the check fails, return { ok: false, error }.
  return { ok: true, state: { micMuted: true, desktopMuted: false, recording: false, live: true, canGoLive: true } };
});
```

`onSwitch` and `onAction` return an unsubscribe function. The preload script owns the requestId round-trip with
the main process. IPC from the page is accepted only from trusted Studio origins.

Mute, record and live keys set `DisableAutomaticStates` and paint from Studio's reported state, including when
mute or live is changed inside Studio. End Stream needs a one-second hold so a tap does not stop the stream.
Go Live (Toggle) is a single two-state key: tap while offline runs the same `start_stream` Go Live flow, and
ending while live still needs that one-second hold. A tap while live shows Hold to end and does not stop the stream.

## Plugin

Source: `stream-deck/com.whoslive.streamdeck.sdPlugin/`.

```
npm run streamdeck:pack
```

That writes `release/com.whoslive.streamdeck.streamDeckPlugin`. Install it by opening the file, or with
`streamdeck install` if Elgato's CLI is on the PC. The packaged file is a build artifact and is not committed.

Actions: Switch Scene (live picker, including BRB), Toggle Mic Mute, Toggle Desktop Audio Mute, Start/Stop
Recording, Save Clip, Open Recordings Folder (`Videos\WhosLive Studio`), Start Stream (Go Live), End Stream,
Go Live (Toggle).
