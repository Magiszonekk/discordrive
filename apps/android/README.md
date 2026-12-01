# discordrive for Android

The Android app of discordrive. It starts from the DiscorDrive Gallery app (its history is kept in this
directory): the gallery UI below is reused, the network and account layer is being rewritten for
discordrive (operation log, device keys, QR pairing, uploads straight to the storage backends).

## Modules

| module        | type    | contents                                                                 |
|---------------|---------|--------------------------------------------------------------------------|
| `:core:ddn`   | JVM     | the discordrive account and network layer: device keys (Ed25519), sealed objects, the encrypted operation log, the webhook vault, device names, QR pairing, snapshots (pointer, base, segments), rescue kits, the instance's HTTP API, reads from Discord, joining an account (snapshot + log tail) |
| `:syncjs`     | Android | the sync core (`packages/sync-core`) in an embedded JS engine behind `JsEngine`: the WebView's V8 sandbox where available (`JsEngines.open`), QuickJS otherwise |
| `:app`        | Android | the app (gallery UI; network layer still the old one, being replaced)    |
| `:core:crypto`| JVM     | key hierarchy and AES-GCM packing of the old gallery (to be replaced)     |
| `:core:api`   | JVM     | the old gallery's server client (to be replaced)                          |

## Sync rules on the phone

The phone does not reimplement the sync rules: it runs the same TypeScript core as the web app, the
desktop app and the instance. `syncjs/src/main/assets/sync-core.js` is generated from `packages/sync-core`:

    cd packages/sync-core && npx tsx scripts/android-assets.ts

It is committed (building the app needs no Node); CI fails when it is stale. The compatibility test
(`./gradlew :syncjs:connectedDebugAndroidTest`, emulator or phone) replays random operation logs from the
sync-core simulator in every available engine and requires exactly the state Node reaches; its vectors
are generated at build time (needs Node and `npm ci` at the repository root). A benchmark of a large
account runs in the same test APK (`-e syncBenchFiles 2000,20000,50000` with `am instrument`).

## What the app does now

Two launcher icons, one app: **discordrive** (the account's files and folders) and **Galeria** (every photo and
video of the account, newest first); each is its own card in Recents. Join an account from the menu of the old
gallery screen or on first start: the phone shows a QR code; on a signed-in device (web or desktop app):
Devices → scan or paste → Pair, compare the 6-digit codes. Then: folders, the photo grid with the thumbnails
stored by the device that uploaded each file, the viewer (low-resolution preview first, then the photo; videos
play and seek, only the fragments needed are fetched), Download → the phone's Downloads. Metadata only.
The index lives in the phone's JS engine and a local copy on disk (lists open without the network).

**Places.** Gallery ⋮ → Places: the photos by the town (or country) they were taken in. The GPS position of a photo is read once from the head of its file that the manifest carries (no fragment is downloaded) and kept on the phone; the town comes from a list of 65 000 towns inside the app (`app/src/main/assets/places/cities.bin`, built by `tools/build-places.py` from GeoNames, CC BY 4.0, see `NOTICE.txt` there), so nothing is sent to any server: no geocoder, no map tiles. A district counts as its city (Nowa Huta is Kraków), farther than 25 km from every town a photo has no place. Info shows the town, search finds photos by town and country. Photos in private albums are left out.

**Uploads (from PR 4).**
- "Share → discordrive" from any app, and the upload button in Files: the files go into a queue (copied into the app's storage) and then into the open folder, or into "Z telefonu" from the Gallery.
- The automatic copy of photos and videos: off by default. Settings: the folders (Camera by default), Wi-Fi only, while charging only, "Copy now". Copies go to "Telefon – <device name>/<folder>"; each photo is copied once.
- Both run in one background job (WorkManager, a dataSync foreground job with a notification). It starts on new media, every 6 hours, or when asked, in runs of at most 30 minutes.
- The files use the web app's formats: 10 MiB fragments, the manifest with a WebP thumbnail and preview made on the phone, and one group operation. The web and desktop apps read them as their own.

## Account layer and compatibility

`:core:ddn` implements the formats of `packages/metadata-client` in Kotlin. They are checked two ways:

- **vectors**: `packages/metadata-client/scripts/android-vectors.ts` writes `core/ddn/src/test/resources/account-vectors.json`
  with every format made by the TypeScript code from fixed keys; `./gradlew :core:ddn:test` must read (and, where the
  format is deterministic, write) the same bytes. CI fails when the vectors are stale.
- **live interop**: `npx tsx apps/android/interop/harness.mts` (repository root) starts a real instance and a fake
  Discord; a TypeScript device creates an account with a snapshot, the phone's code pairs with it by the QR offer,
  joins (base from Discord + log tail from the instance), must reach the same state hash, then makes a folder, names
  itself and adds a channel, which the TypeScript device sees. `--device` runs the same scenario on a phone or emulator
  (the installed `:syncjs` test APK, index in its own JS engine; `--engine quickjs` forces QuickJS); `--app` runs the app's own screens (BrowseUiTest: Files, a folder, the Gallery
with the thumbnail of a web upload, the viewer; screenshots under the app's external files dir); `--discord-hooks
  <file>` uses real Discord webhooks of a test server instead of the fake (everything posted is deleted afterwards).

## Builds and signing

`./gradlew :app:assembleDebug` / `:app:assembleRelease` (JDK 17, Android SDK 35). The release build is
signed only when `ANDROID_KEYSTORE_FILE`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and
`ANDROID_KEY_PASSWORD` are set (CI takes them from the repository secrets). The application ID is
`io.github.magiszonekk.discordrive`, so the app installs next to the old gallery.

---

## Gallery (inherited)

Mobile gallery that syncs phone photos/videos to a DiscorDrive server
instance — zero-knowledge E2EE cloud with a "free up space" workflow.

### Modules

| module        | type    | contents                                                                 |
|---------------|---------|--------------------------------------------------------------------------|
| `:core:crypto`| JVM     | DiscorDrive key hierarchy: Argon2id (BouncyCastle), HKDF, AES-GCM packing |
| `:core:api`   | JVM     | GraphQL + blob client: login/device sessions, gallery delta/state, resume |
| `:app`        | Android | App shell: Keystore ARK store, MainActivity stub (Phases 3–5 land here)   |

`:core:*` are pure JVM — `./gradlew :core:crypto:test :core:api:test` runs on
any machine with JDK 17. `:app` is included only when the Android SDK is
present (`ANDROID_HOME` or `local.properties`).

### Crypto compatibility

`core/crypto/src/test/resources/crypto-vectors.json` is the byte-exact
contract with the web client, generated in the discordrive repo by
`scripts/generate-crypto-vectors.mts`. Regenerate + copy it here whenever the
crypto in `@ddv4/processing` changes. `CryptoVectorsTest` must stay green —
a failure means this client would corrupt or fail to read web-client data.

Key facts mirrored from `@ddv4/processing`:
- Argon2id v1.3, 32-byte output → ARK wrap key; serverAuthProof = HKDF(info `ddv4-server-auth-v1`)
- AES-256-GCM everywhere, packed as `IV(12B) || ciphertext || tag(16B)`, no AAD
- per-file subkeys: HKDF infos `ddv4-file-content-v1` / `ddv4-file-metadata-v1`
- `filesKey == ARK` until domain keys are wired in core

### Server requirements

A DiscorDrive server with the gallery plugin enabled
— provides `galleryDelta`, `galleryState[s]`, `setGalleryState` on top of core
device sessions (`login(deviceName)` → refresh token), `uploadStatus` resume
and the preview/dedupe/trash pipeline.

### Roadmap

- **Phase 3 — sync engine**: MediaStore scan + ContentObserver, bucket→folder
  mirroring, BLAKE3 dedupe tokens, WorkManager (charger+WiFi defaults),
  foreground service for the initial backup, "free up space" after health check
- **Phase 4 — media UX**: local thumbnails (permanent cache), encrypted medium
  previews, ExoPlayer streaming via custom DataSource (8 MiB chunk = natural
  seek unit), FullHD preview transcode for >1080p videos (Media3 Transformer)
- **Phase 5 — AI & search**: ML Kit OCR (always), Gemini Nano on-device or a
  user-configured OpenAI-format endpoint (URL + key) for self-hosted models,
  SQLite FTS5 + encrypted index synced via gallery state
