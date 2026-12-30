# YT Download

[![CI](https://github.com/CommitMaster102/yt-download/actions/workflows/ci.yml/badge.svg)](https://github.com/CommitMaster102/yt-download/actions/workflows/ci.yml)

A small download button for YouTube and most other video sites. It works inside the page and uses [yt-dlp](https://github.com/yt-dlp/yt-dlp) on your own computer.

## Install

1. Download [yt-download.zip](https://github.com/CommitMaster102/yt-download/releases/latest/download/yt-download.zip) and unpack all of it.
2. On Windows, double click `setup.cmd`. On Mac or Linux, run `bash setup.sh`.

Then follow the page that opens. It checks whether your browser has OrangeMonkey, Tampermonkey or Violentmonkey, helps you get one if not, and turns green when the button works. It knows Brave, Chrome, Edge, Vivaldi, Opera, Opera GX, Arc (Mac) and Chromium. To update, click **Update** in the panel. Versions before 3.5.0 do not have it, so run the setup of the newest zip there. To repair or remove, run the setup again.

## Settings

The gear in the panel opens them.

| Setting | At the start | What it does |
|---|---|---|
| Cover in music files | On | Puts the picture of the video into the file. WAV files cannot hold one. |
| Chapters in videos | On | A player such as VLC can jump between the chapters. |
| Subtitles | Off | Shows the languages below the formats. They go inside the video, or next to it as `.srt`. |
| Choose where to save | Off | You choose one folder for music and one for videos. When this is off, they go to Music and Videos (Movies on a Mac). |
| Videos that need a login | Off | Tries again with your login when a video does not work without it. See [below](#videos-that-need-a-login). |
| Look for new versions | On | Asks GitHub once a day, and shows a line in the panel when there is something new. See [Updates](#updates). |

If the picture or the subtitles cannot be added, you still get the file, and the panel says what is missing. If a folder that you chose is gone, the download waits for **Continue** and says so. It is never saved somewhere else. On Windows a file with its folder can have at most 259 letters, so a long title is cut to fit.

**Only a part**, below the formats, downloads from one time to another. **Now** takes the current time of the video, and the panel stays open while you look for the right place in it. The name of the file says which part it is, for example `1m05s-2m10s`. A part of a video is an MP4 file, because the other types cannot start at an exact time. If a site has nothing but a WebM file, the part stays WebM and can start a few seconds early.

## Playlists

A playlist can have any number of videos. The first ones show at once and the rest follows, which takes about 26 seconds for 6,000 videos. You can click Download before that. The rest is then added as it arrives, as long as the page stays open. A mix on YouTube never ends, so you get 25 videos of it.

3 videos download at a time. With many downloads, one line shows how many are running, waiting and done. **Cancel all** next to it stops them.

## Interrupted downloads

* If the connection is lost, the download waits and goes on by itself when the connection is back.
* If the helper was closed or the computer restarted, the panel shows the download with **Continue** and **Cancel**. Continue keeps what is already here. Cancel deletes it.
* **Only a part** starts again from its beginning, because FFmpeg cannot go on in the middle.
* What you do not continue is deleted after 7 days.

Until a video is done, it is in a hidden folder next to where it will be saved. Most big videos come in pieces and are then joined, so they need up to twice their size there.

## Updates

While the helper runs, it asks `api.github.com` once a day for the newest version of YT Download and of yt-dlp. When there is one, **Update** in the panel installs both and shows each step. **Update** in the settings looks for them at any time.

1. The new yt-dlp has to match the checksum that its makers publish.
2. The zip of the newest YT Download has to match the SHA-256 that GitHub gives for it. The helper unpacks it into a folder of its own, builds it on Windows, and tries it. If that fails, or if it is an older version, your version stays.
3. Running downloads finish first, and so does a playlist that the panel still reads. Then the helper replaces its own files and starts again. The rest of the queue goes on by itself.
4. A page opens, and your script manager asks once before it replaces the button.

If the update is stopped halfway, click **Update** again. FFmpeg and Deno are not updated.

## Videos that need a login

Some videos are private, for members, or for adults only. When you switch this on, the helper first tries every video without your login, and uses the login only if the site refuses.

**YouTube can block an account that is used this way, for a while or forever.** An account that you do not need for anything else is the safest one.

The login can come from a browser that you are logged in with:

* **Windows:** only Firefox. Chrome, Edge, Brave and the other browsers that are built on Chrome lock their cookies, so [yt-dlp cannot read them](https://github.com/yt-dlp/yt-dlp/issues/10927).
* **Mac and Linux:** Firefox, Chrome, Edge, Brave, Vivaldi, Opera and Chromium.

Or it comes from a `cookies.txt` file that you save with a browser extension. yt-dlp [names 2 of them](https://github.com/yt-dlp/yt-dlp/wiki/FAQ#how-do-i-pass-cookies-to-yt-dlp). YouTube often changes the login of an open tab, and then the file stops working. So log in to YouTube in a private window, save the file there, and close the window.

Each cookie goes only to the site that it belongs to. yt-dlp gets a copy of your file, which is deleted when it has ended. What a site answered to your login can hold its cookies too. It stays in the helper's `cache` folder until the helper closes or you switch the login off.

## How it works

* `button/button.js` is the user script. It draws the panel and reads YouTube's formats and queue from the open page, so they show at once.
* On other sites the panel shows the usual formats at once. It asks the site only when you open **Other formats** or start a download, because that takes seconds.
* The helper runs yt-dlp and FFmpeg. It starts when needed and exits after 5 idle minutes.
  * `helper/helper.cs` for Windows, built on your PC by the compiler that comes with Windows. A `ytdl:` link starts it.
  * `helper/helper.py` for Mac and Linux. launchd or systemd starts it when the button connects, so there is no popup.
* The settings are kept by your script manager. The chosen folders and where a login comes from are kept by the helper in `settings.txt`, because only the helper can open a window to choose them. On Linux it needs `zenity` or `kdialog` for that.
* The helper keeps the list of downloads that are not done in `downloads.txt`, in its own folder.
* FFmpeg downloads the parts, because it can start in the middle of a video. From YouTube this is fast with FFmpeg 8.1 or newer. An older one downloads only 1 to 2 times as fast as the video plays.
* They talk over `127.0.0.1:47813`. Every request needs a secret key made during setup. The key is never in this repo.

Both helpers answer the same requests, so a change in one belongs in the other too.

## Change something

Edit the files and run `setup.cmd` or `setup.sh` right here. They install the files next to them, so nothing has to be built first.

`build.sh` (or `build.cmd`) packs the same files into `dist/yt-download.zip`. To publish a version, raise the number in `button.js` (twice), `helper.cs` and `helper.py`, then open Actions, Release, Run workflow. GitHub makes the zip and the release, and the **Update** button of everyone who has 3.5.0 or newer takes it from there. The helper of a new version has to answer `--version` with its number, or older ones refuse it.

## Tests

| Command | What it does |
|---|---|
| `npm ci` | Once. Gets the browser driver for the tests. |
| `npm test` | Files, helper and panel. No internet, about 4 minutes. |
| `npm run test:real` | The same helper with the real yt-dlp and FFmpeg, about 4 minutes. Run the setup first. |
| `WINDOW=1 npm run test:real` | The same, and it also uses the window of Windows that chooses a folder or a file. That covers the screen for 7 seconds. |
| `npm run bench` | Speed and memory on your computer, compared with your last `npm run bench -- --save`. |

The tests use their own port, key and folders, so your installed copy is not touched. On GitHub they also install, update and remove the tool on Windows, Mac and Linux. The Mac runs after a merge and once a week, because GitHub has few of them. To run it for a branch, open Actions, CI, Run workflow. Benchmarks do not run there, because those machines change speed from run to run.

## Mac permissions

| What | Why |
|---|---|
| Background item | Lets macOS start the helper when you click the button |
| Music and Movies folders, and a folder that you choose | To save files there, only if macOS asks |
| Keychain | Only if the login comes from a browser other than Firefox: yt-dlp needs its key to read the cookies |

The setup tests the first 2 and opens the right settings page if one is blocked.

## Memory

For one hour at most, the helper remembers the last 20 videos and the last playlist it looked up, so downloading one of them again starts sooner. The format list on YouTube needs no cache at all.

## License

[MIT](LICENSE)
