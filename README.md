# YT Download

[![CI](https://github.com/CommitMaster102/yt-download/actions/workflows/ci.yml/badge.svg)](https://github.com/CommitMaster102/yt-download/actions/workflows/ci.yml)

A small download button for YouTube and most other video sites. It works inside the page and uses [yt-dlp](https://github.com/yt-dlp/yt-dlp) on your own computer.

## Install

1. Download [yt-download.zip](https://github.com/CommitMaster102/yt-download/releases/latest/download/yt-download.zip) and unpack all of it.
2. On Windows, double click `setup.cmd`. On Mac or Linux, run `bash setup.sh`.

Then follow the page that opens. It checks whether your browser has OrangeMonkey, Tampermonkey or Violentmonkey, helps you get one if not, and turns green when the button works. It knows Brave, Chrome, Edge, Vivaldi, Opera, Opera GX, Arc (Mac) and Chromium. To update, do the same with the newest zip. To repair or remove, run the setup again.

## How it works

* `button/button.js` is the user script. It draws the panel and reads YouTube's formats and queue from the open page.
* The helper runs yt-dlp and FFmpeg. It starts when needed and exits after 5 idle minutes.
  * `helper/helper.cs` for Windows, built on your PC by the compiler that comes with Windows. A `ytdl:` link starts it.
  * `helper/helper.py` for Mac and Linux. launchd or systemd starts it when the button connects, so there is no popup.
* They talk over `127.0.0.1:47813`. Every request needs a secret key made during setup. The key is never in this repo.

Both helpers answer the same requests, so a change in one belongs in the other too.

## Change something

Edit the files and run `setup.cmd` or `setup.sh` right here. They install the files next to them, so nothing has to be built first.

`build.sh` (or `build.cmd`) packs the same files into `dist/yt-download.zip`. To publish a version, raise the number in `button.js` (twice), `helper.cs` and `helper.py`, then open Actions, Release, Run workflow. GitHub makes the zip and the release.

## Tests

| Command | What it does |
|---|---|
| `npm ci` | Once. Gets the browser driver for the tests. |
| `npm test` | Files, helper and panel. No internet, about a minute. |
| `npm run test:real` | The same helper with the real yt-dlp and FFmpeg. Run the setup first. |
| `npm run bench` | Speed and memory on your computer, compared with your last `npm run bench -- --save`. |

The tests use their own port, key and folders, so your installed copy is not touched. On GitHub they also install, update and remove the tool on Windows, Mac and Linux. The Mac runs after a merge and once a week, because GitHub has few of them. To run it for a branch, open Actions, CI, Run workflow. Benchmarks do not run there, because those machines change speed from run to run.

## Mac permissions

| What | Why |
|---|---|
| Background item | Lets macOS start the helper when you click the button |
| Music and Movies folders | To save files there, only if macOS asks |

The setup tests both and opens the right settings page if one is blocked.

## Memory

The helper remembers the last 20 videos for up to an hour, so opening one again is instant. The format list on YouTube needs no cache at all.

## License

[MIT](LICENSE)
