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

## Where the folder is

The default is `~/discordrive`. To use another folder (for example `/srv/media`), write its absolute path in
**Folder of the disk**. The folder must exist or be creatable by you and be empty. The change mounts the disk
again.

## Docker

Bind the **subfolder** with the library, read-only, not the whole disk (the disk holds all your Drive files):

```yaml
services:
  jellyfin:
    image: jellyfin/jellyfin
    group_add:
      - "1001"            # the number of the group you gave in the settings (`getent group jellyfin`)
    volumes:
      - type: bind
        source: /srv/media/Anime
        target: /media/anime
        read_only: true
        bind:
          propagation: rslave
```

`rslave` makes a mount that appears or is renewed after the container started visible inside it. Start the app
(and with it the disk) before the container, or restart the container after the disk is remounted.

## Names

- File names are shown as they are in the account. A name longer than Linux allows in one directory entry
  (255 bytes; Japanese and other scripts use 2–4 bytes per character) is shown shortened: its start, `~` and eight
  characters identifying it, then the extension. The shortened name is the same every time as long as the file is the
  same, so the library keeps its watch history.
- Renaming a file in the account changes its path, so the media server sees a new file.
- Names are kept in Unicode normal form NFC.

## What reading costs

- A scan reads the start of each file and, for MP4 with the index at the end, the last piece too: about 10–20 MB
  per file. A library of a thousand episodes is 10–20 GB of downloads for the first scan; schedule scans rather than
  using real-time monitoring (it is not reliable on a FUSE disk).
- Turn off library options that read whole files (video preview thumbnails / trickplay, chapter images, extracting
  embedded subtitles during a scan) for a library on this disk, or they download the library.
- Subtitle files beside a video (`.ass`, `.ssa`, `.srt`, `.vtt`, `.sub`, `.idx`, `.sup`, up to 4 MB each) are kept whole
  on this computer from the first time they are read, in a budget of their own (256 MB, outside the cache limit), and
  when a video is played the files beside it whose names begin with its name (`Name.pl.srt`, `Name.eng.ass`) are fetched
  at once. A media server re-reading them at each start never waits for Discord for them.
- The start and the index of a video you actually play (not one that was only scanned) are kept too, outside the cache
  limit (up to 2 GB for all videos), so playing it again starts at once even after the cache was filled by other files.
- Freeing space: **Free space on this computer** in the menu of a file or a folder (in the app's window) frees everything
  the disk keeps for it here: cached pieces, the kept start and index, the subtitles. Nothing is deleted from the
  account, and the file reads again, fetching its pieces anew. Videos that were not **played** for 60 days (the
  setting *Free videos not played for*, 0 = never) give their kept start and cached pieces back by themselves,
  checked at start and every hour. "Played" means a program read on from the start of the file; a scan by a media
  server (it reads the beginning and the end) does not count, so a library that is only scanned does not stay
  "recently played".
- Subtitles embedded in an MKV are spread over the whole file: extracting one reads most of it (measured: 64 % of
  a 640 MB file). Subtitles as separate `.ass` / `.srt` files next to the video are tiny.
- Seeking in a video costs one piece (about 10 MB) and, at a cold start, a moment to get its link from Discord.
- Your internet connection is the limit: a link negotiated at 100 Mb/s carries one 40 Mb/s 4K stream but not a
  80 Mb/s one, however the disk reads.
