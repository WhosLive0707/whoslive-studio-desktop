# whoslive-studio-desktop
WhosLive Studio for Windows installer downloads
Windows installer for WhosLive Studio. Download WhosLive-Studio-Setup.exe below, run it, and Studio installs and opens.

New: the app updates itself. It checks for new versions and downloads them in the background. A notice in the title bar shows the download (`Downloading update vX.Y.Z… NN%`) and, when it is ready, Restart now or Later. Later still installs the update the next time you quit. Restart stays disabled while a stream is live. Help > Check for updates… checks now.

Until the app is code-signed, Windows may show "Windows protected your PC". Click More info, then Run anyway.

## Two apps, one per branch

| Branch | App | Opens | Download |
|---|---|---|---|
| `main` | WhosLive Studio | whoslive.io/studio | [WhosLive-Studio-Setup.exe](https://github.com/WhosLive0707/whoslive-studio-desktop/releases/latest/download/WhosLive-Studio-Setup.exe) |
| `develop` | WhosLive Studio Beta (not the official app) | beta.whoslive.io/studio | [WhosLive-Studio-Beta-Setup.exe](https://github.com/WhosLive0707/whoslive-studio-desktop/releases/download/dev/WhosLive-Studio-Beta-Setup.exe) |

The two install side by side. The app is a shell around the web Studio, so a Studio deploy reaches it without a new installer; only changes under `src/` need one.

## Remembered screen shares

A browser asks which screen to share every time Studio opens. The app remembers each Studio screen share's pick (the
screen or window, its name, and whether system sound came along) in its settings and shares the same one again by
itself the next time Studio opens: no chooser. A window that was closed, or a name that now matches several windows,
isn't guessed: Studio shows that share's "Share again" instead. `src/captureMemory.js`; the bridge is `capture.next`
and `capture.restore` in `src/preload.js`.

## Talk key

Studio's hotkeys (scenes, mute, record, clip, go live) go through `hotkeys.set` (`src/hotkeys.js`): the app holds them with
the system only while another app is in front, so they work in a game and never take a key from typing in Studio.

Studio registers the agent's talk key with the app (`shortcuts.register` in `src/preload.js`) so it works while a game
has focus. A key another app already holds isn't taken from it, and a page's keys are let go when it reloads or closes.

## Stream Deck

The official free Stream Deck plugin switches scenes (including BRB), mutes mic and desktop audio, starts or stops
recording, saves a clip, opens `Videos\WhosLive Studio`, starts or ends the live stream, and has a single Go Live
toggle key. The desktop app listens
on loopback (`48127` prod, `48128` Beta) and writes a per-user token to `streamdeck.json`. Studio confirms each
switch and action through `whosliveDesktop.scenes` and `whosliveDesktop.controls` (`docs/stream-deck.md`).

```
npm run streamdeck:pack    # release/com.whoslive.streamdeck.streamDeckPlugin
```

## Building

```
npm ci
npm start                          # dev app against beta, on this computer
WL_CHANNEL=prod npm start          # prod app
WL_CHANNEL=prod npm run dist       # Windows installer into release/
```

## Releasing

`.github/workflows/release.yml` builds on Windows on every push to `main` or `develop`.

- `main`: every push publishes a new release as GitHub's latest, which is the download link and the update feed of every installed copy. It is `v<version>` from `package.json`, or one patch past the newest release when that version is taken, so no bump is needed to ship; bump `version` to start a new minor or major.
- `develop`: builds `<version>-dev.<run>` and replaces the files on the `dev` pre-release, which is the dev app's download link and update feed.

Prod keeps the appId `io.whoslive.studio` that 0.1.1 shipped with: change it and updates install a second copy instead of replacing the first.

Every release attaches `engine-sources-<version>.tar.gz` and ships `LICENSE.txt`, `AGREEMENT.txt` and `LICENSES/`
next to the app. The build fails when they are missing or describe a different engine: see "License" in
`docs/native-engine.md`.

## License

GPL-3.0-or-later (`LICENSE`); the bundled third-party components keep their own licenses (`LICENSES/`). The WhosLive
name and logo are trademarks of WhosLive, Inc. and are not licensed under the GPL. Keep this app thin: product logic
belongs in Studio on whoslive.io, because everything here ships under the GPL.
