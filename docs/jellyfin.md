# The disk as a media library (Jellyfin and other media servers)

On Linux the desktop app can show your account as a folder (**Settings → Desktop app → Disk in the system**,
mounted at `~/discordrive` unless you pick another folder). A media server reads that folder like any other:
files are downloaded from Discord piece by piece when something reads them, decrypted on this computer, and kept
in a cache. Nothing is downloaded when a folder is only listed.

The disk is read-only by default. A media server only needs to read it.

## Letting the media server read the disk

A mounted disk belongs to your user: other users, a media server running as its own user or inside a container
included, get "Permission denied". To let one group in:

1. Once, as an administrator, add this line to `/etc/fuse.conf` (it is commented out on most systems):

   ```
   user_allow_other
   ```

   It lets any user of this computer mount a FUSE disk that other users can read. Remove it again if you stop
   using the sharing.

2. In **Settings → Desktop app → Who else may read the disk** type the group's name (for example `jellyfin`) or its
   number, or `all` for every user of the computer. Empty means only you.

   - A group: its members read files (modes `0550` for folders, `0440` for files); everybody else, including the
     listing, is refused.
   - `all`: everyone on this computer reads (`0555` / `0444`). Anyone with a login on the machine can then read your
     decrypted files, so prefer a group.
   - Sharing works only while **Writing to the disk** is off. A writable disk stays private.

   If the line in `/etc/fuse.conf` is missing, the disk is not mounted and the settings say so (add the line, then
   switch the disk off and on). If the group does not exist, the disk is mounted for you only, and the settings say
   "Not shared". It is never mounted more open than asked for.

3. Make the media server's user a member of that group (`usermod -aG <group> <user>`, then restart the server).

The settings live in `desktop-settings.json` (`vdiskShare`, `vdiskMountpoint`) next to the app's other settings.

## Without the desktop app: `ddn mount`

A server with no desktop runs the same disk from the command line (Linux). You need the executable `ddn`, the helper
`ddn-fuse` (the release has `ddn-fuse-linux-x64` and `ddn-fuse-linux-arm64`: `chmod +x` it, then save it next to `ddn`
as `ddn-fuse`, or point `DDN_FUSE` / `--helper` at it), the package `fuse3`, and an API key (`ddn login`, docs/cli.md).

```
ddn mount /srv/media --share jellyfin --cache-gb 20
```

- `--share GROUP|all` is the sharing of the section above (it needs `user_allow_other` in `/etc/fuse.conf` too).
- `--cache-gb N` (default 10) is the cache; `--pin-gb N` the budget for kept starts and indexes (default 2);
  `--read-ahead N` (default 4) and `--parallel N` (default 8) as in the app; `--auto-release-days N` frees videos not played
  for N days (default 60, 0 = never); `--cache-dir DIR` moves the cache (default: inside the profile).
- It runs until stopped (SIGTERM / Ctrl+C) and then unmounts. One process at a time uses a profile: while `ddn mount`
  runs, every other `ddn` command on that profile (`ls`, `get`, `put`, `serve`, …) stops with exit code 7 and does
  nothing; a second profile with the same key (`ddn login --profile NAME`) is the way to use the command line next to
  it. The folder must be empty (a mount left by a killed run is taken down first).
- `ddn cache drop /Anime/Show` frees what the cache holds for a folder (when `ddn mount` is not running on the profile).
- As a service: `ddn mount --systemd --share jellyfin /srv/media` prints a systemd user unit; with `--install` it is
  written to `~/.config/systemd/user/ddn-mount.service`. Then
  `systemctl --user daemon-reload && systemctl --user enable --now ddn-mount.service`, and once
  `loginctl enable-linger $USER` so it runs when nobody is logged in. Start Jellyfin after it (for a container:
  `depends_on` is not enough across the host; `Restart=` on the container and `rslave` below cover a late mount).

## Where the folder is

The default is `~/discordrive`. To use another folder (for example `/srv/media`), write its absolute path in
**Folder of the disk**. The folder must exist or be creatable by you and be empty. The change mounts the disk
again.

## Docker

Bind the folder **above** the mount point, never the mount point itself or a folder inside it. With the disk at
`/srv/media` bind `/srv`:

```yaml
services:
  jellyfin:
    image: jellyfin/jellyfin
    user: "1000:1000"     # your user and group (`id`); see below for the shared disk
    volumes:
      - ./config:/config  # must belong to the user above
      - ./cache:/cache
      - type: bind
        source: /srv             # the folder that holds the mount point /srv/media
        target: /srv
        read_only: true
        bind:
          propagation: rslave
          create_host_path: false
```

The library is then `/srv/media/Anime` inside the container. Why above the mount:

- A bind of the mount point or of a folder inside it is made once, to the mount that exists at that moment. When the
  disk is stopped and started again (`ddn mount` restarted, the app restarted, the helper killed) the container keeps
  the old, dead one and answers "Transport endpoint is not connected" until it is restarted. A bind of the folder above
  with `rslave` follows the new mount. (Measured with the shared disk and a bind of the subfolder: dead until
  `docker restart`; with the folder above: back by itself.)
- `create_host_path: false` makes Docker refuse to start when the folder is missing. Without it a container that starts
  before the disk creates an empty folder, owned by root, inside the mount point, and `ddn mount` then refuses to
  mount ("not empty") until you delete it.
- Everything in `/srv` is visible to the container, so keep nothing else there.
- `./config` and `./cache` must belong to the user in `user:` (a `/config` left by an earlier run as root makes
  Jellyfin stop with "Access to the path '/config/log' is denied").

**Not shared** (nothing in `/etc/fuse.conf`). Only your user can enter the disk, so the container must run as that
user, as above. As root, or as another user, it gets "Permission denied"; a bind of `/srv/media/Anime` alone is refused
by Docker (`stat …: permission denied`) because its daemon runs as root.

**Shared with a group** (`user_allow_other`, above): the same file, but `user:` may be any user that belongs to the
group, or add the group to the container's user: `group_add: ["1001"]` (the number from `getent group jellyfin`).
Checked with a user that is not the disk's owner, with `group_add`, and the same stop / start / kill tests as below.
The group does **not** keep out the container's root: with `allow_other` root reads the disk without being in the
group, so do not run the container as root if the group is meant to be the limit.

Checked with Jellyfin 12.4.0 in a container started before the mount: the library listed and read; when `ddn mount`
was stopped the folder disappeared inside the container (`No such file or directory`), and when it was started again
the files were back **without restarting the container**. When the helper process was killed (`kill -9`), `ddn mount`
started it again within 4 seconds and the container read files through the same path. A scan while the disk is away
did not remove the library items in Jellyfin 12.4.0 (it logs that the folder is missing or empty and skips it), but
other versions may differ, so start the disk before Jellyfin and schedule scans.

## Names

- File names are shown as they are in the account. A name longer than Linux allows in one directory entry
  (255 bytes; Japanese and other scripts use 2–4 bytes per character) is shown shortened: its start, `~` and eight
  characters identifying it, then the extension. The shortened name is the same every time as long as the file is the
  same, so the library keeps its watch history.
- Renaming a file in the account changes its path, so the media server sees a new file.
- Names are kept in Unicode normal form NFC.

## Library settings that matter

In the library's settings in Jellyfin (names as in the API of 12.4.0; the web page words them a little differently):

- **Real-time monitoring** (`EnableRealtimeMonitor`): off. Changes made on other devices are not announced to a FUSE
  folder reliably; use a scheduled scan.
- **Trickplay** (`EnableTrickplayImageExtraction`, `ExtractTrickplayImagesDuringLibraryScan`) and **chapter images**
  (`EnableChapterImageExtraction`, `ExtractChapterImagesDuringLibraryScan`): off. Measured on three test videos
  (540 MB together), a full refresh read 154 MB with these off and **540 MB, every byte, with both on** (78 s against
  39 s). On a library of hundreds of episodes this is the whole library.
- **Save artwork / metadata into media folders** (`SaveLocalMetadata`, `SaveTrickplayWithMedia`): off. The disk is
  read-only; Jellyfin keeps its images in its own folders.
- A library created through the API of 12.4.0 had all of these off; the setup page of the web interface may preselect
  others, so look.

## What reading costs

Measured with Jellyfin 12.4.0 (in a container) and `ddn mount` 0.1.646 against a real Discord server, on a computer
whose internet link carries about 10.8 MB/s (about 100 Mb/s; measured with a download from a speed-test server). Three
test videos of 40 s each: A = MP4 with the index at the end, 80 Mb/s, 382 MiB; B = MKV with an embedded ASS subtitle and
a font, 20 Mb/s, 95 MiB; C = MP4 with the index first, 8 Mb/s, 38 MiB, with a `.ass` file beside it. Every figure is
from a cold cache (nothing downloaded before) unless it says otherwise; one run each, so treat the second digit as noise.

- **A first scan** (library scan, trickplay and chapter images off) read 186 MB of the 540 MB: 11 of 39 pieces of A, 5
  of 10 of B, 3 of 4 of C, plus the `.ass`. Of A that is the first 10 pieces and the last one: more than "the start and
  the end", about a quarter of an 80 Mb/s file. The three items were listed 9 to 36 s after the scan started (two runs, two computers). For a planning figure use tens of MB per file, not 10–20, and schedule the first scan; a later scan of
  files that did not change read nothing.
- Jellyfin's scan read enough of A and B (more than the first two pieces) for the disk to record them as **played**;
  C, which it read less of, was not. See "Freeing space" below.
- **Direct play** (the client asks `Range: bytes=0-` and reads at 10 MB/s, an 80 Mb/s file): the first byte after
  0.4 s; 94 MB in 20 s; a request for the index at the end of the file was answered in 0.02 s (it was already on this
  computer); a seek into the middle, cold, 3.3 s to the first byte. (The 0.4 s is for the first few KB; a first read of 1 MiB
  takes about 1.5 s.)
- **Transcoding** to 3 Mb/s (Jellyfin's HLS): the first segment after 2.3 s for C, 4.0 s for B and 8.3 s for A; four
  segments in 4.1 s / 7.9 s / 17.9 s.
  By the time the first four segments were out, 70 % of the MKV (B) had been read; all of it about 25 s later.
- **What the link allows** (a reader that takes the file at its own bitrate, cold, 40 s):

  | stream | gaps longer than 0.4 s | worst gap | first 1 MiB |
  |---|---|---|---|
  | one stream 40 Mb/s (5 MB/s) | 2 | 2.3 s | 1.5 s |
  | one stream 80 Mb/s (10 MB/s) | 18 (falls 23 s behind) | 3.6 s | 1.6 s |
  | three streams of 20 Mb/s (7.5 MB/s together) | 4, 4, 8 | 7–9 s | 3 s |

  So a 100 Mb/s link carries one 40 Mb/s stream with an occasional pause, but not an 80 Mb/s one and not three streams
  at once from a cold cache. All of the 80 Mb/s case and most of the three-stream case are the link and Discord's
  speed, not the disk: read as fast as possible, the same file came at 5.1 MB/s (78 s for 382 MiB). With a link twice as
  fast, the earlier measurements on a 44 MB/s server had no gaps at 40, 80 and 128 Mb/s. Choose **direct play** for what
  fits and let Jellyfin **transcode** the rest to a lower bitrate; it is the only way to a smooth picture from a cold
  cache at 100 Mb/s with a 4K source.
- Subtitle files beside a video (`.ass`, `.ssa`, `.srt`, `.vtt`, `.sub`, `.idx`, `.sup`, up to 4 MB each) are kept whole
  on this computer from the first time they are read, in a budget of their own (256 MB, outside the cache limit), and
  the ones beside a video whose names begin with its name (`Name.pl.srt`, `Name.eng.ass`) are fetched at the first read
  of that video, **a scan included**. A media server re-reading them at each start never waits for Discord for them.
- The start and the index of a video that was read on from its beginning are kept too, outside the cache limit (up to
  2 GB for all videos), so playing it again starts at once even after the cache was filled by other files.
- Freeing space: **Free space on this computer** in the menu of a file or a folder (in the app's window) frees everything
  the disk keeps for it here: cached pieces, the kept start and index, the subtitles. Nothing is deleted from the
  account, and the file reads again, fetching its pieces anew. Videos that were not **played** for 60 days (the
  setting *Free videos not played for*, 0 = never) give their kept start and cached pieces back by themselves,
  checked at start and every hour. "Played" means a program read on from the start of the file: a scan that reads several of
  the first pieces counts as that (Jellyfin's did for two of the three test files), so a scanned library is freed 60 days
  after the **last** scan, not 60 days after it was last watched.
- Subtitles embedded in an MKV are spread over the whole file: extracting one reads all of it (measured: the 95 MiB
  test file, 15 s; earlier, 64 % of a 640 MB file). Subtitles as separate `.ass` / `.srt` files next to the video are tiny.
  Jellyfin did not extract them during the scan.
- Seeking in a video costs one piece (about 10 MB) and, at a cold start, a moment to get its link from Discord.
- Your internet connection is the limit, whatever the disk does.

## Not verified here

Two hours of play and the expiry of Discord's download links during it; a gigabit link; the sharing through `allow_other`
with a second real user of the host (only through a container user with `group_add`); more than three streams; real
4K files; other media servers; a library of thousands of files (the scan figures above are for three).
