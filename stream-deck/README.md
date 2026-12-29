# WhosLive Studio Stream Deck plugin

Official free plugin by WhosLive. Requires Stream Deck 7.1 or later and WhosLive Studio (or Beta) running on the
same PC.

Actions: Switch Scene, Toggle Mic Mute, Toggle Desktop Audio Mute, Start/Stop Recording, Save Clip, Open
Recordings Folder, Start Stream, End Stream, Go Live (Toggle).

The property inspector is local: nothing is loaded from a CDN. If the scene shown as selected is the current
Studio scene, that choice is saved on the key even when the dropdown is never changed. A scene that was deleted
shows a warning instead of failing silently.

```
npm run streamdeck:pack
```

Install `release/com.whoslive.streamdeck.streamDeckPlugin`. Details of the desktop bridge and the Studio page
contract are in `docs/stream-deck.md`.
