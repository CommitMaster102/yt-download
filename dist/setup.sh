#!/usr/bin/env bash
# YT Download setup for Mac and Linux. Run it with:  bash setup.sh
# Run it again to update, repair or remove, or add --update or --remove to skip the question. On Windows (Git Bash) it starts the Windows setup.
# It never asks for your password by itself. Only your package manager may, and it says so first.
set -eu

say()  { printf '  %s\n' "$*"; }
fail() { printf '\n  %s\n' "$*" >&2; exit 1; }
ask()  { printf '  %s (y/n) ' "$1"; read -r reply </dev/tty || reply=n; [ "$reply" = y ] || [ "$reply" = Y ]; }

HERE=$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)
NAME=local.ytdownload
URL=http://127.0.0.1:47813
case "$(uname -s)" in
  Darwin) SYSTEM=mac; DIR="$HOME/Library/Application Support/YT Download" ;;
  Linux)  SYSTEM=linux; DIR="${XDG_DATA_HOME:-$HOME/.local/share}/yt-download" ;;
  MINGW*|MSYS*|CYGWIN*)
    [ -f "$HERE/YT Download.cmd" ] || fail 'Put "YT Download.cmd" next to this file and run it again.'
    exec cmd.exe //c "$(cygpath -w "$HERE/YT Download.cmd")" ;;
  *) fail 'This works on Mac, Linux and Windows.' ;;
esac
[ "$(id -u)" != 0 ] || fail 'Run this as your normal user, not with sudo.'
AGENT="$HOME/Library/LaunchAgents/$NAME.plist"
UNITS="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
DESKTOP="${XDG_DATA_HOME:-$HOME/.local/share}/applications/yt-download.desktop"

stop_helper() {
  if [ "$SYSTEM" = mac ]; then
    launchctl bootout "gui/$(id -u)/$NAME" 2>/dev/null || true
  elif command -v systemctl >/dev/null; then
    systemctl --user stop yt-download.socket yt-download.service 2>/dev/null || true
  fi
  pkill -f "$DIR/helper.py" 2>/dev/null || true
}

printf '\n  YT Download setup\n\n'
if [ -f "$DIR/helper.py" ]; then
  case "${1:-}" in
    --update) pick=1 ;;
    --remove) pick=2 ;;
    *) say 'It is already installed.'; say '  1  Update or repair'; say '  2  Remove'
       printf '  Choose 1 or 2: '; read -r pick </dev/tty || pick= ;;
  esac
  case "$pick" in
    1) ;;
    2) stop_helper
       if [ "$SYSTEM" = linux ] && [ -f "$UNITS/yt-download.socket" ]; then systemctl --user disable yt-download.socket 2>/dev/null || true; fi
       rm -f "$AGENT" "$UNITS/yt-download.socket" "$UNITS/yt-download.service" "$DESKTOP"
       rm -rf "${DIR:?}"
       say 'Removed. Delete the script in OrangeMonkey too.'
       say 'FFmpeg stays, because other programs may use it.'
       exit 0 ;;
    *) exit 0 ;;
  esac
fi

# ---------- what it needs ----------

if [ "$SYSTEM" = mac ]; then
  cat <<'TEXT'
  What this needs from your Mac:
    - Run in the background: macOS shows "Background Items Added". Leave it on.
      It only lets macOS start the helper when you click the button.
    - Your Music and Movies folders: to save files there. If macOS asks, click Allow.
  It does not need your password, the screen, the keyboard, Full Disk Access or your browser data.

TEXT
fi

# A Mac without Apple's command line tools has a fake python3 that only opens an install window.
if [ "$SYSTEM" = mac ] && ! xcode-select -p >/dev/null 2>&1; then
  if [ -x /opt/homebrew/bin/python3 ]; then PYTHON=/opt/homebrew/bin/python3
  else
    say "Apple's command line tools are missing. An Apple window opens now: click Install."
    xcode-select --install 2>/dev/null || true
    fail 'When that finishes, run this file again.'
  fi
elif [ "$SYSTEM" = mac ]; then PYTHON=/usr/bin/python3
else PYTHON=$(command -v python3 || true); fi
[ -n "$PYTHON" ] && "$PYTHON" -c 'import sys; sys.exit(sys.version_info < (3, 8))' 2>/dev/null || fail 'Python 3.8 or newer is needed. Install python3 and run this again.'

PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
if ! command -v ffmpeg >/dev/null || ! command -v ffprobe >/dev/null; then
  if [ "$SYSTEM" = mac ]; then
    command -v brew >/dev/null || fail 'FFmpeg is missing. Install Homebrew from https://brew.sh and run this again.'
    get='brew install ffmpeg'
  elif command -v apt-get >/dev/null; then get='sudo apt-get install -y ffmpeg'
  elif command -v dnf >/dev/null; then get='sudo dnf install -y ffmpeg-free'
  elif command -v pacman >/dev/null; then get='sudo pacman -S --needed ffmpeg'
  elif command -v zypper >/dev/null; then get='sudo zypper install -y ffmpeg'
  elif command -v apk >/dev/null; then get='sudo apk add ffmpeg'
  else fail 'FFmpeg is missing. Install it with your package manager and run this again.'; fi
  say 'FFmpeg is missing. It joins and converts files.'
  ask "Run \"$get\" now?" || fail 'It is needed, so nothing was installed.'
  $get
fi

# ---------- files ----------

say 'Copying the helper'
stop_helper
mkdir -p "$DIR"
chmod 700 "$DIR"
cat > "$DIR/helper.py" <<'YTDL_HELPER_END'
#!/usr/bin/env python3
"""YT Download helper for Mac and Linux.

The system starts it when the browser button connects, and it exits after a few idle minutes.
It listens only on 127.0.0.1 and ignores every request that does not carry the secret key.

Everything runs in one thread (asyncio). Shared data only changes between two `await`s,
so two requests can never change the same thing at the same time. No locks are needed.
"""
import asyncio
import collections
import ctypes
import glob
import hashlib
import hmac
import ipaddress
import json
import os
import platform
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import time
import zipfile
from urllib.parse import parse_qsl, quote, urlsplit

PORT = 47813
VERSION = '3.3.0'
MAC = sys.platform == 'darwin'
DIR = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.join(DIR, 'cache')
IDLE_LIMIT = 300
PROBE_LIFE = 3600  # the links a site gives stay good for hours
PROBE_KEEP = 20    # small on purpose: about 4 KB of memory and one small file each
YTDLP = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/'
DENO = 'https://github.com/denoland/deno/releases/latest/download/'
SOUNDS = ('sound', 'mp3', 'm4a', 'opus', 'flac', 'wav')
FORCED = {'h264': 'h264', 'h265': 'hevc', 'av1': 'av1'}

os.environ['PATH'] = os.pathsep.join([os.path.join(DIR, 'bin'), os.environ.get('PATH', ''), '/opt/homebrew/bin', '/usr/local/bin',
                                      '/usr/bin', '/bin', os.path.expanduser('~/.deno/bin'), '/home/linuxbrew/.linuxbrew/bin'])


class Problem(Exception):
    pass


class Probe:
    def __init__(self, folder):
        self.folder, self.at = folder, time.monotonic()
        self.items, self.error, self.ms, self.users, self.task = [], None, 0, 0, None


class Job:
    def __init__(self, number, url, index, fmt, style, title):
        self.id, self.url, self.index, self.format, self.style, self.title = number, url, index, fmt, style, title
        self.state, self.file, self.error, self.how = 'waiting', '', '', ''
        self.base = self.done = self.total = self.speed = self.part = self.pace = 0
        self.site = self.start = self.download = self.convert = self.all = 0
        self.cancelled = self.had = False
        self.proc = None

    @property
    def active(self):
        return self.state not in ('done', 'error', 'cancelled')


probes = collections.OrderedDict()  # oldest first
jobs = []
gpu = {}
running = set()  # every child process, so none is left behind
slots = converters = update_lock = None
next_job = 1
open_requests = 0
last_use = time.monotonic()
paired = 'no'  # 'old': a button of another version answered, 'yes': this version did
key = ''


# ---------- child processes ----------

async def run(program, args, low=False):
    line = (['nice', '-n', '10'] if low else []) + [program] + args
    begin = asyncio.ensure_future(asyncio.create_subprocess_exec(
        *line, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, limit=16 << 20, cwd=DIR, start_new_session=True))
    try:
        p = await asyncio.shield(begin)
    except asyncio.CancelledError:
        kill(await begin)  # cancelled in the same moment it started, so nobody else knows about it
        raise
    except OSError as e:
        raise Problem('%s could not start (%s)' % (os.path.basename(program), e.strerror))
    running.add(p)
    return p


def kill(p):
    if p and p.returncode is None:
        try:
            os.killpg(p.pid, signal.SIGKILL)  # also stops the programs it started
        except (ProcessLookupError, PermissionError):
            pass


async def finish(p, on_line):
    """Reads both outputs until the program ends. Returns the exit code and the error text."""
    err = []

    async def errors():
        size = 0
        async for raw in p.stderr:
            if size < 4000:
                err.append(raw.decode('utf-8', 'replace'))
                size += len(raw)

    try:
        side = asyncio.ensure_future(errors())
        async for raw in p.stdout:
            on_line(raw.decode('utf-8', 'replace').rstrip('\r\n'))
        await side
        return await p.wait(), ''.join(err)
    finally:
        kill(p)
        running.discard(p)


def clean_error(text, fallback):
    for line in text.splitlines():
        if line.startswith('ERROR:'):
            return line[6:].strip()[:300]
    return fallback


def number(text):
    try:
        v = float(text)
        return v if v == v and abs(v) != float('inf') else 0
    except ValueError:
        return 0


# ---------- finding videos ----------

def check_url(url):
    u = urlsplit(url) if len(url) <= 8000 else None
    if not u or u.scheme not in ('http', 'https') or not u.hostname or re.search(r'[\s"<>\x00-\x1f]', url):
        raise Problem('That is not a web link')
    # Pages choose these links, so do not let one point at this computer or the home router.
    host = u.hostname.lower()
    try:
        local = not ipaddress.ip_address(host).is_global
    except ValueError:
        local = '.' not in host or host.endswith(('.local', '.localhost')) or bool(re.match(r'^[\d.]+$|^0x', host))
    if local and not ALLOW_LOCAL:
        raise Problem('Links to this computer or your home network are not allowed')
    return url


ALLOW_LOCAL = False


def drop(probe):
    if probe.users == 0:
        shutil.rmtree(probe.folder, ignore_errors=True)


def get_probe(url, whole_list):
    """Two requests for the same link share one lookup, whoever asks first."""
    name = ('L ' if whole_list else 'P ') + url
    p = probes.get(name)
    if p and not (p.task.done() and p.error) and time.monotonic() - p.at < PROBE_LIFE:
        probes.move_to_end(name)
        return p
    if p:
        del probes[name]
        drop(p)
    p = probes[name] = Probe(os.path.join(CACHE, secrets.token_hex(8)))
    p.users += 1  # its own lookup counts as a user until it ends
    p.task = asyncio.ensure_future(run_probe(p, url, whole_list))
    while len(probes) > PROBE_KEEP:
        drop(probes.popitem(last=False)[1])
    return p


def release(p):
    p.users -= 1
    if p.users == 0 and p not in probes.values():
        drop(p)


async def run_probe(p, url, whole_list):
    began = time.monotonic()
    try:
        os.makedirs(p.folder)
        mix = 'list=RD' in url
        proc = await run(engine(), [
            '--ignore-config', '--encoding', 'utf-8', '--no-warnings', '--flat-playlist',
            '--yes-playlist' if whole_list else '--no-playlist', '--playlist-items', ('1:25' if mix else '1:200') if whole_list else '1:50',
            '--socket-timeout', '15', '--no-simulate', '--skip-download', '--write-info-json', '--no-write-playlist-metafiles',
            '--extractor-args', 'youtube:formats=dashy',  # splits YouTube files into pieces, so several can download at once
            '-o', 'infojson:' + p.folder.replace('%', '%%') + '/%(video_autonumber)s.%(ext)s',
            '--print', '%(video_autonumber)s\t%(.{id,title,duration,thumbnail,webpage_url,url,ie_key,extractor_key,live_status})j\t'
                       '%(formats.:.{height,width,fps,ext,filesize,filesize_approx,vcodec,acodec})j',
            '--', url])

        def line(text):
            c = text.split('\t')
            if len(c) == 3 and c[1].startswith('{'):
                p.items.append((c[0], c[1], c[2] if c[2].startswith('[') else '[]'))

        try:
            _, err = await asyncio.wait_for(finish(proc, line), 90)
        except asyncio.TimeoutError:
            raise Problem('The site took more than 90 seconds to answer')
        if not p.items:
            p.error = clean_error(err, 'No video found on this page')
    except Problem as e:
        p.error = str(e)
    except OSError as e:
        p.error = e.strerror or str(e)
    p.ms = int((time.monotonic() - began) * 1000)
    release(p)


# ---------- downloading ----------

def start_job(f):
    global next_job
    url, fmt, index, style = check_url(f.get('url', '')), f.get('format', ''), f.get('index', ''), f.get('style', '')
    if style != 'plays' and style not in FORCED:
        style = 'small'
    if fmt not in SOUNDS and fmt != 'best' and not (re.match(r'^\d{3,4}$', fmt) and 144 <= int(fmt) <= 4320):
        raise Problem('Unknown format')
    if index and not re.match(r'^\d{1,4}$', index):
        raise Problem('Unknown video')
    for j in jobs:  # a double click must not download the same thing twice
        if j.active and (j.url, j.format, j.style, j.index) == (url, fmt, style, index):
            return j.id
    job = Job(next_job, url, index, fmt, style, f.get('title', ''))
    next_job += 1
    jobs.append(job)
    for old in [j for j in jobs if not j.active][:max(0, len(jobs) - 300)]:
        jobs.remove(old)
    job.task = asyncio.ensure_future(run_job(job))
    return job.id


async def run_job(job):
    global last_use
    temp = probe = None
    began = time.monotonic()

    def now():
        return int((time.monotonic() - began) * 1000)

    try:
        final = ''
        # Three downloads at a time. Asking a site about 200 songs at once would get you blocked.
        async with slots:
            began = time.monotonic()
            job.state = 'reading'
            probe = get_probe(job.url, False)
            probe.users += 1
            await asyncio.shield(probe.task)
            job.site = now()
            if probe.error:
                raise Problem(probe.error)
            index = job.index or probe.items[0][0]
            info = os.path.join(probe.folder, index + '.info.json')
            sound, forced = job.format in SOUNDS, job.format not in SOUNDS and job.style in FORCED
            home = folder(sound)
            # Every download has its own folder on the same drive, so finished files move instantly.
            temp = os.path.join(home, '.yt-download-' + secrets.token_hex(8))
            os.makedirs(temp)
            # Plain sites have no real ids: two different videos can both be called "video". A short code from the link keeps them apart.
            name = '%(id).40B'
            for i, about, _ in probe.items:
                if i == index and json.loads(about).get('extractor_key') in ('Generic', 'HTML5MediaEmbed'):
                    name = hashlib.sha256((job.url + '#' + index).encode()).hexdigest()[:8]
            args = ['--ignore-config', '--encoding', 'utf-8', '--no-warnings', '--no-playlist', '--newline', '--progress', '--no-simulate',
                    '--socket-timeout', '15', '--windows-filenames', '--no-mtime', '-N', '8', '--extractor-args', 'youtube:formats=dashy',
                    '--progress-delta', '0.2',
                    '--progress-template', 'download:P|%(progress.status)s|%(progress.downloaded_bytes)s|%(progress.total_bytes,progress.total_bytes_estimate)s|%(progress.speed)s',
                    '--progress-template', 'postprocess:C|%(progress.status)s',
                    '--print', 'before_dl:T|%(filesize,filesize_approx)s|%(title)s', '--print', 'after_move:F|%(filepath)s',
                    '-P', 'home:' + (os.path.join(temp, 'source') if forced else home), '-P', 'temp:' + temp,
                    '-o', '%(title).150B [' + name + ']' + ('' if sound else '%(height& {}p|)s' + ('' if forced else '%(vcodec.:4& {}|)s')) + '.%(ext)s']
            args += pick_format(job, forced)
            # Reuse what the lookup already learned, so the site is not asked twice.
            args += ['--load-info-json', info] if os.path.exists(info) else ['--playlist-items', index, '--', job.url]

            job.state = 'starting'
            started = now()
            t = {'ready': 0, 'first': 0, 'last': 0, 'had': False}
            job.proc = proc = await run(engine(), args)

            def line(text):
                nonlocal final
                c = text.split('|')
                if len(text) < 2 or text[1] != '|':
                    return
                if c[0] == 'T':
                    t['ready'] = now()
                    job.total = number(c[1])
                    if len(c) > 2 and c[2] != 'NA':
                        job.title = text[len(c[1]) + 3:]
                elif c[0] == 'F':
                    job.file = text[2:]
                elif c[0] == 'N':
                    base = os.path.splitext(os.path.basename(text[2:]))[0]
                    final = os.path.join(home, base + ' ' + job.style.upper() + ('.webm' if job.style == 'av1' else '.mp4'))
                    if os.path.exists(final):
                        t['had'] = True
                        kill(proc)
                elif c[0] == 'P' and len(c) > 4:
                    t['last'] = now()
                    t['first'] = t['first'] or t['last']
                    job.state = 'downloading'
                    part, whole = number(c[2]), number(c[3])
                    job.done = max(job.done, job.base + part)
                    job.total = max(job.total, job.base + whole)
                    job.speed = number(c[4]) or job.speed
                    if c[1] == 'finished':
                        job.base += max(part, whole)
                elif c[0] == 'C' and t['first']:
                    job.state = 'converting'

            code, err = await finish(proc, line)
            job.proc = None
            end = now()
            job.had = t['had'] or (not t['first'] and code == 0)
            first, last = t['first'] or end, t['last'] or end
            job.start = (t['ready'] or first) - started   # yt-dlp starting up
            job.site += first - (t['ready'] or first)     # the site making us wait (YouTube does this on purpose)
            job.download, job.convert = last - first, end - last
            if t['had']:
                job.file = final
                job.state = 'done'
                return
            if code != 0 or not job.file:
                raise Problem(clean_error(err, 'The download stopped (code %s)' % code))
            job.done = job.total
            if not forced:
                job.state = 'done'
                return
            job.state = 'converting'
        # The slot is free again here, so the next download starts while this one converts.
        async with converters:
            await convert(job, final, temp)
        job.file = final
        job.convert = now() - last
        job.state = 'done'
    except asyncio.CancelledError:
        job.state = 'cancelled'
    except Problem as e:
        job.state, job.error = 'error', str(e)
    except Exception as e:  # never leave a download stuck without a reason
        job.state, job.error = 'error', '%s: %s' % (type(e).__name__, e)
    finally:
        kill(job.proc)
        job.proc = None
        job.all = now()
        if probe:
            release(probe)
        if temp:
            shutil.rmtree(temp, ignore_errors=True)
        last_use = time.monotonic()


def pick_format(job, forced):
    f = job.format
    if f == 'mp3':
        return ['-f', 'ba/b', '-x', '--audio-format', 'mp3', '--audio-quality', '0', '--embed-metadata']
    # yt-dlp copies the sound when it already is what you asked for, and converts it when it is not.
    if f == 'm4a':
        return ['-f', 'ba[ext=m4a]/ba/b', '-x', '--audio-format', 'm4a', '--embed-metadata']
    if f == 'opus':
        return ['-f', 'ba[acodec=opus]/ba/b', '-x', '--audio-format', 'opus', '--audio-quality', '160K', '--embed-metadata']
    if f in ('flac', 'wav'):
        return ['-f', 'ba/b', '-x', '--audio-format', f, '--embed-metadata']
    if f == 'sound':
        return ['-f', 'ba[acodec=opus]/ba/b', '-x', '--embed-metadata']
    size = ('res' if f == 'best' else 'res:' + f) + ',fps,'
    if forced:
        # Take the wanted codec if the site has it. SDR first, because HDR colors look washed out after converting.
        want = {'h264': 'vcodec:h264,acodec:aac', 'h265': 'vcodec:h265,acodec:aac', 'av1': 'vcodec:av01,acodec:opus'}[job.style]
        return ['-f', 'bv*+ba/b', '-S', size + 'hdr:sdr,' + want, '--merge-output-format', 'mkv', '--print', 'before_dl:N|%(filename)s']
    if job.style == 'small':
        return ['-f', 'bv*+ba/b', '-S', size + 'vcodec:av01,acodec:opus', '--merge-output-format', 'webm/mp4/mkv']
    return ['-f', 'bv*+ba/b', '-S', size + 'vcodec:h264,acodec:aac', '--merge-output-format', 'mp4/mkv', '--remux-video', 'mp4']


# ---------- converting ----------

def card_encoder(style):
    if MAC:
        return {'h264': 'h264_videotoolbox', 'h265': 'hevc_videotoolbox', 'av1': ''}[style]
    return {'h264': 'h264_nvenc', 'h265': 'hevc_nvenc', 'av1': 'av1_nvenc'}[style]


async def test_card(encoder):
    try:
        p = await run('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'color=black:s=640x360:d=0.2', '-c:v', encoder, '-f', 'null', '-'])
        return (await asyncio.wait_for(finish(p, lambda _: None), 15))[0] == 0
    except (Problem, asyncio.TimeoutError):
        return False


async def has_card(encoder):
    """Tries a tiny video once, then remembers the answer."""
    if not encoder:
        return False
    if encoder not in gpu:
        gpu[encoder] = asyncio.ensure_future(test_card(encoder))
    return await asyncio.shield(gpu[encoder])


async def convert(job, final, temp):
    found = {'video': '', 'audio': '', 'kind': '', 'length': 0}

    def line(text):
        name, _, value = text.strip().partition('=')
        if name == 'codec_name':
            found['kind'] = value
        elif name == 'codec_type' and value in ('video', 'audio') and not found[value]:
            found[value] = found['kind']
        elif name == 'duration':
            found['length'] = number(value)

    job.proc = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,codec_type:format=duration', '-of', 'default=nw=1', job.file])
    await finish(job.proc, line)
    if not found['video']:
        raise Problem('This download has no picture to convert. Pick a sound format instead')
    copy = found['video'] == FORCED[job.style]
    encoder = card_encoder(job.style)
    card = not copy and await has_card(encoder)
    made = os.path.join(temp, 'made' + os.path.splitext(final)[1])
    problem = await encode(job, made, found, copy, encoder if card else '')
    if problem and card:  # some videos are too much for the card, the processor can do all of them
        problem = await encode(job, made, found, copy, '')
    if problem:
        raise Problem('Converting failed: ' + problem)
    if not os.path.exists(final):
        os.replace(made, final)


async def encode(job, made, found, copy, encoder):
    style = job.style
    a = ['-v', 'error', '-nostdin', '-y', '-nostats', '-progress', 'pipe:1', '-i', job.file, '-map', '0:v:0', '-map', '0:a:0?']
    if copy:
        a += ['-c:v', 'copy']
    else:
        a += ['-vf', 'crop=trunc(iw/2)*2:trunc(ih/2)*2']  # encoders need even sizes
        if encoder.endswith('_videotoolbox'):
            a += ['-c:v', encoder, '-q:v', '65']
        elif encoder:
            a += ['-c:v', encoder, '-preset', 'p6', '-tune', 'hq', '-rc', 'vbr', '-b:v', '0', '-cq', {'h264': '21', 'h265': '25', 'av1': '31'}[style]]
        elif style == 'h264':
            a += ['-c:v', 'libx264', '-preset', 'fast', '-crf', '20']
        elif style == 'h265':
            a += ['-c:v', 'libx265', '-preset', 'fast', '-crf', '23', '-x265-params', 'log-level=error']
        else:
            a += ['-c:v', 'libsvtav1', '-preset', '8', '-crf', '30']
        if style == 'h264':
            a += ['-pix_fmt', 'yuv420p']
    if style == 'h265':
        a += ['-tag:v', 'hvc1']  # Apple devices need this name
    if style == 'av1':
        a += ['-c:a', 'copy'] if found['audio'] == 'opus' else ['-c:a', 'libopus', '-b:a', '160k', '-ac', '2']
    else:
        a += (['-c:a', 'copy'] if found['audio'] == 'aac' else ['-c:a', 'aac', '-b:a', '192k']) + ['-movflags', '+faststart']
    job.part = job.pace = 0
    job.how = 'copy' if copy else 'gpu' if encoder else 'cpu'
    length = found['length']

    def line(text):
        if not length:
            return
        if text.startswith('out_time_us='):
            job.part = max(job.part, min(1, number(text[12:]) / 1e6 / length))
        elif text.startswith('speed='):
            job.pace = number(text[6:].strip().rstrip('x')) / length or job.pace

    job.proc = await run('ffmpeg', a + [made], low=True)  # low priority, so the computer stays quick
    code, err = await finish(job.proc, line)
    job.proc = None
    return None if code == 0 else (err.strip() or 'code %s' % code)[:200]


# ---------- requests ----------

def find(f):
    for j in jobs:
        if str(j.id) == f.get('id'):
            return j
    raise Problem('That download is not in the list anymore')


def about(j):
    return {'id': j.id, 'title': j.title, 'url': j.url, 'index': j.index, 'format': j.format, 'style': j.style, 'state': j.state, 'error': j.error,
            'how': j.how, 'part': round(j.part, 4), 'pace': j.pace, 'had': j.had, 'done': round(j.done), 'total': round(j.total), 'speed': round(j.speed),
            'ms': {'site': j.site, 'start': j.start, 'download': j.download, 'convert': j.convert, 'total': j.all}}


async def handle(path, f):
    global paired
    if path == '/ping':
        if paired != 'yes':
            paired = 'yes' if f.get('version') == VERSION else 'old'
        return {'ok': True, 'version': VERSION}
    if path == '/probe':
        p = get_probe(check_url(f.get('url', '')), f.get('list') == '1')
        await asyncio.shield(p.task)
        if p.error:
            return {'ok': False, 'error': p.error, 'ms': p.ms}
        return '{"ok":true,"ms":%d,"items":[%s]}' % (p.ms, ','.join('{"index":"%s","info":%s,"formats":%s}' % i for i in p.items))
    if path == '/start':
        return {'ok': True, 'id': start_job(f)}
    if path == '/jobs':
        return {'ok': True, 'jobs': [about(j) for j in jobs]}
    if path == '/cancel':
        j = find(f)
        if j.active:
            j.state = 'cancelled'
            j.task.cancel()
        return {'ok': True}
    if path == '/clear':
        jobs[:] = [j for j in jobs if j.active]
        return {'ok': True}
    if path == '/show':
        show(find(f).file)
        return {'ok': True}
    if path == '/update':
        async with update_lock:
            problem = await asyncio.get_running_loop().run_in_executor(None, update)
        return {'ok': not problem, 'error': problem or ''}
    if path == '/check':
        return await check()
    raise Problem('Unknown request')


async def check():
    """For the setup: tries everything a download needs, from here, because Mac permissions belong to the program that asks."""
    out = {'ok': True}
    for name, sound in (('music', True), ('videos', False)):
        try:
            path = folder(sound)
            test = os.path.join(path, '.yt-download-test')
            with open(test, 'w') as f:
                f.write('test')
            os.remove(test)
            out[name] = ''
        except OSError as e:
            out[name] = e.strerror or str(e)
    for name in ('ffmpeg', 'ffprobe', 'deno'):
        out[name] = '' if shutil.which(name) else 'missing'
    try:
        code, err = await finish(await run(engine(), ['--version']), lambda _: None)
        out['engine'] = '' if code == 0 else err.strip()[:200] or 'code %s' % code
    except Problem as e:
        out['engine'] = str(e)
    return out


def show(file):
    if not os.path.exists(file):
        raise Problem('The file was moved or deleted')
    if MAC:
        subprocess.Popen(['open', '-R', file], stdin=subprocess.DEVNULL)
        return
    link = 'file://' + quote(file)  # commas must be written as %2C here, and quote() does that
    try:
        ok = subprocess.run(['dbus-send', '--session', '--print-reply', '--dest=org.freedesktop.FileManager1', '/org/freedesktop/FileManager1',
                             'org.freedesktop.FileManager1.ShowItems', 'array:string:' + link, 'string:'],
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        ok = False
    if not ok:
        subprocess.Popen(['xdg-open', os.path.dirname(file)], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


MANAGERS = (('OrangeMonkey', 'ekmeppjgajofkpiofbebgcbohbmfldaf'),
            ('Tampermonkey', 'dhdgffkkebhmkfjojejmpbldmpobfkfo', 'iikmkjmpaadaobahmlepeloendndfphd'),  # the second one is from Edge's own store
            ('Violentmonkey', 'jinjaccalgkegednnccohejagnlnfdag', 'eeagobfjdenkkddmbclomhiblgggliao'))

# Name, folder on Mac, folder on Linux. The same list for Windows is in helper.cs.
BROWSERS = (('Brave', 'BraveSoftware/Brave-Browser', 'BraveSoftware/Brave-Browser'),
            ('Brave Beta', 'BraveSoftware/Brave-Browser-Beta', 'BraveSoftware/Brave-Browser-Beta'),
            ('Brave Nightly', 'BraveSoftware/Brave-Browser-Nightly', 'BraveSoftware/Brave-Browser-Nightly'),
            ('Chrome', 'Google/Chrome', 'google-chrome'),
            ('Edge', 'Microsoft Edge', 'microsoft-edge'),
            ('Vivaldi', 'Vivaldi', 'vivaldi'),
            ('Opera', 'com.operasoftware.Opera', 'opera'),
            ('Opera GX', 'com.operasoftware.OperaGX', 'opera-gx'),
            ('Arc', 'Arc/User Data', ''),
            ('Chromium', 'Chromium', 'chromium'))


def find_managers():
    """Which browsers are here, and which script managers they have in which profiles.

    Only looks whether the folders exist, and reads nothing in them.
    """
    home = os.path.expanduser('~')
    if MAC:
        places = [os.path.join(home, 'Library', 'Application Support')]
    else:  # normal packages, Flatpak and Snap
        places = [os.environ.get('XDG_CONFIG_HOME') or os.path.join(home, '.config')]
        places += sorted(glob.glob(os.path.join(glob.escape(home), '.var/app/*/config')))
        places += [os.path.join(home, 'snap/brave/current/.config'), os.path.join(home, 'snap/chromium/common')]
    browsers, found = [], []
    for browser, mac, linux in BROWSERS:
        for place in places:
            root = os.path.join(place, mac if MAC else linux)
            try:
                profiles = [''] + sorted(os.listdir(root)) if (mac if MAC else linux) else []  # an older Opera has no folder for its only profile
            except OSError:
                continue
            if profiles and browser not in browsers:
                browsers.append(browser)
            for profile in profiles:
                for name, *numbers in MANAGERS:
                    for number in numbers:
                        folder = os.path.join(root, profile, 'Extensions', number)
                        try:
                            # An empty folder can stay behind after removing an extension
                            if any(os.path.isdir(os.path.join(folder, v)) for v in os.listdir(folder)):
                                found.append({'browser': browser, 'name': name, 'profile': profile or 'Default'})
                        except OSError:
                            pass
    return browsers, found


def managers_text():
    browsers, found = find_managers()
    if not browsers:
        return 'No browser was found in the usual places, so OrangeMonkey could not be checked.'
    if not found:
        return 'No script manager in %s yet. The page that opens helps you add one.' % ', '.join(browsers)
    return 'Found ' + ', '.join('%s in %s (%s)' % (m['name'], m['browser'], m['profile']) for m in found)


def setup_page(path):
    """The page that installs the button. Its address is random and works for 15 minutes after setup."""
    pair = os.path.join(DIR, 'pair.txt')
    try:
        if time.time() - os.path.getmtime(pair) > 900:
            return None
        with open(pair) as f:
            start = '/setup/' + f.read().strip() + '/'
    except OSError:
        return None
    if len(start) < 30 or not path.startswith(start):
        return None
    rest = path[len(start):]
    if rest == 'status':
        browsers, found = find_managers()
        return 'application/json', json.dumps({'button': paired, 'browsers': browsers, 'managers': found})
    if rest == 'YT-Download-Button.user.js':
        with open(os.path.join(DIR, 'button.js'), encoding='utf-8') as f:
            return 'text/javascript', f.read().replace('__KEY__', key).replace('__MODE__', 'link' if '--link' in sys.argv or LINKED else 'socket')
    if rest == '':
        with open(os.path.join(DIR, 'setup.html'), encoding='utf-8') as f:
            return 'text/html', f.read()
    return None


LINKED = os.path.exists(os.path.join(DIR, 'link-mode'))


async def serve(reader, writer):
    global open_requests, last_use
    open_requests += 1
    last_use = time.monotonic()
    try:
        head = (await asyncio.wait_for(reader.readuntil(b'\r\n\r\n'), 5)).decode('latin-1').split('\r\n')
        method, path = (head[0].split(' ') + ['', ''])[:2]
        h = {k.strip().lower(): v.strip() for k, _, v in (line.partition(':') for line in head[1:])}
        size = h.get('content-length', '0')
        if not size.isdigit() or int(size) > 65536:
            return
        body = await asyncio.wait_for(reader.readexactly(int(size)), 5)
        code, kind, text = 403, 'application/json', '{}'
        if h.get('host') == '127.0.0.1:%d' % PORT:
            page = setup_page(path) if method == 'GET' else None
            if page:
                code, (kind, text) = 200, page
            elif method == 'POST' and hmac.compare_digest(h.get('x-key', '').encode(), key.encode()):
                code = 200
                try:
                    text = await handle(path, dict(parse_qsl(body.decode('utf-8'), keep_blank_values=True)))
                except (Problem, ValueError, OSError) as e:
                    text = {'ok': False, 'error': str(e)}
                if not isinstance(text, str):
                    text = json.dumps(text)
        data = text.encode('utf-8')
        writer.write(('HTTP/1.1 %d X\r\nContent-Type: %s; charset=utf-8\r\nContent-Length: %d\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n'
                      'Cross-Origin-Resource-Policy: same-origin\r\nX-Frame-Options: DENY\r\nConnection: close\r\n\r\n' % (code, kind, len(data))).encode() + data)
        await asyncio.wait_for(writer.drain(), 5)
    except (asyncio.TimeoutError, asyncio.IncompleteReadError, asyncio.LimitOverrunError, ConnectionError):
        pass
    finally:
        writer.close()
        open_requests -= 1
        last_use = time.monotonic()


# ---------- yt-dlp and Deno ----------

def engine():
    try:
        with open(os.path.join(DIR, 'engine.txt')) as f:
            return os.path.join(DIR, f.read().strip(), 'yt-dlp_macos' if MAC else linux_name())
    except OSError:
        raise Problem('yt-dlp is missing. Run the setup again')


def linux_name():
    musl = 'musl' if os.path.exists('/etc/alpine-release') else ''
    return 'yt-dlp_%slinux%s' % (musl, '_aarch64' if platform.machine() in ('aarch64', 'arm64') else '')


def fetch(url, file):
    if shutil.which('curl'):
        r = subprocess.run(['curl', '-fsSL', '--retry', '2', '-o', file, url], stdin=subprocess.DEVNULL, stderr=subprocess.PIPE)
        if r.returncode:
            raise Problem(r.stderr.decode('utf-8', 'replace').strip()[:200])
        return
    import urllib.request
    with urllib.request.urlopen(url, timeout=60) as r, open(file, 'wb') as f:
        shutil.copyfileobj(r, f)


def fetch_checked(base, name, sums, target):
    """Official files only, and only if they match the checksum their makers publish."""
    zipped, listed = target + '.zip', target + '.sum'
    try:
        fetch(base + sums, listed)
        fetch(base + name, zipped)
        with open(listed) as f:
            want = [line.split()[0] for line in f if line.split() and line.split()[-1].lstrip('*') == name]
        have = hashlib.sha256()
        with open(zipped, 'rb') as f:
            for block in iter(lambda: f.read(1 << 20), b''):
                have.update(block)
        if not want or want[0].lower() != have.hexdigest():
            raise Problem(name + ' did not match its checksum, so it was not installed')
        if MAC:
            subprocess.run(['/usr/bin/ditto', '-x', '-k', zipped, target], check=True)  # keeps the links inside the package
        else:
            with zipfile.ZipFile(zipped) as z:
                z.extractall(target)
    finally:
        for f in (zipped, listed):
            if os.path.exists(f):
                os.remove(f)


def update():
    """Returns None when it worked."""
    name = 'engine-' + secrets.token_hex(6)
    target = os.path.join(DIR, name)
    program = 'yt-dlp_macos' if MAC else linux_name()
    try:
        fetch_checked(YTDLP, program + '.zip', 'SHA2-256SUMS', target)
        os.chmod(os.path.join(target, program), 0o755)
        fresh = os.path.join(DIR, 'engine.txt.' + name)
        with open(fresh, 'w') as f:
            f.write(name)
        os.replace(fresh, os.path.join(DIR, 'engine.txt'))  # running downloads keep the old copy
        return None
    except (Problem, OSError, subprocess.CalledProcessError, zipfile.BadZipFile) as e:
        shutil.rmtree(target, ignore_errors=True)
        return 'Could not update yt-dlp: %s' % e


def get_deno():
    if shutil.which('deno'):
        return None
    chip = 'aarch64' if platform.machine() in ('aarch64', 'arm64') else 'x86_64'
    name = 'deno-%s-%s.zip' % (chip, 'apple-darwin' if MAC else 'unknown-linux-gnu')
    target = os.path.join(DIR, 'bin')
    try:
        fetch_checked(DENO, name, name + '.sha256sum', target)
        os.chmod(os.path.join(target, 'deno'), 0o755)
        return None
    except (Problem, OSError, subprocess.CalledProcessError, zipfile.BadZipFile) as e:
        return 'Could not install Deno: %s' % e


def remove_old_engines():
    try:
        with open(os.path.join(DIR, 'engine.txt')) as f:
            keep = f.read().strip()
    except OSError:
        return
    for name in os.listdir(DIR):
        if re.match(r'^engine-[0-9a-f]{12}$', name) and name != keep:
            shutil.rmtree(os.path.join(DIR, name), ignore_errors=True)


def folder(sound):
    path = ''
    if not MAC and shutil.which('xdg-user-dir'):
        path = subprocess.run(['xdg-user-dir', 'MUSIC' if sound else 'VIDEOS'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout.decode().strip()
    if not path or path.rstrip('/') == os.path.expanduser('~').rstrip('/'):
        path = os.path.expanduser('~/Music' if sound else '~/Movies' if MAC else '~/Videos')
    os.makedirs(path, exist_ok=True)
    return path


# ---------- start and stop ----------

def sockets():
    """The system opens the port and hands it to us, so nothing of ours runs until it is needed."""
    if os.environ.get('LISTEN_PID') == str(os.getpid()):  # Linux, systemd
        return [socket.socket(fileno=3)]
    if MAC:  # launchd
        fds, count = ctypes.POINTER(ctypes.c_int)(), ctypes.c_size_t()
        lib = ctypes.CDLL(None)
        if lib.launch_activate_socket(b'Listener', ctypes.byref(fds), ctypes.byref(count)) == 0:
            return [socket.socket(fileno=fds[i]) for i in range(count.value)]
    s = socket.socket()
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        s.bind(('127.0.0.1', PORT))
    except OSError:
        sys.exit(0)  # another helper is already running
    s.listen(64)
    return [s]


def stop(*_):
    for p in list(running):
        kill(p)
    os._exit(0)


async def main():
    global slots, converters, update_lock, key
    with open(os.path.join(DIR, 'key.txt')) as f:
        key = f.read().strip()
    listeners = sockets()
    shutil.rmtree(CACHE, ignore_errors=True)
    os.makedirs(CACHE)
    remove_old_engines()
    slots, converters, update_lock = asyncio.Semaphore(3), asyncio.Semaphore(2), asyncio.Lock()
    loop = asyncio.get_running_loop()
    for s in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(s, stop)
    for s in listeners:
        s.setblocking(False)
        await asyncio.start_server(serve, sock=s, limit=16384)
    while True:
        await asyncio.sleep(15)
        if open_requests == 0 and time.monotonic() - last_use > IDLE_LIMIT and not any(j.active for j in jobs):
            stop()


if __name__ == '__main__':
    if '--managers' in sys.argv:
        print(managers_text())
        sys.exit(0)
    if '--update' in sys.argv or '--deno' in sys.argv:
        trouble = update() if '--update' in sys.argv else get_deno()
        if trouble:
            print(trouble)
        sys.exit(1 if trouble else 0)
    asyncio.run(main())
YTDL_HELPER_END
cat > "$DIR/button.js" <<'YTDL_BUTTON_END'
// ==UserScript==
// @name         YT Download Button
// @namespace    CommitMaster102
// @version      3.3.0
// @description  Download videos and music from YouTube and most other sites, inside the page. Uses yt-dlp on your own PC.
// @match        *://*/*
// @icon         data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2048%2048%22%3E%3Cdefs%3E%3ClinearGradient%20id%3D%22g%22%20x1%3D%220%22%20y1%3D%220%22%20x2%3D%221%22%20y2%3D%221%22%3E%3Cstop%20offset%3D%220%22%20stop-color%3D%22%237c5cff%22%2F%3E%3Cstop%20offset%3D%221%22%20stop-color%3D%22%2319c8b9%22%2F%3E%3C%2FlinearGradient%3E%3C%2Fdefs%3E%3Crect%20x%3D%222%22%20y%3D%222%22%20width%3D%2244%22%20height%3D%2244%22%20rx%3D%2213%22%20fill%3D%22url%28%23g%29%22%2F%3E%3Cpath%20d%3D%22M24%2011v17M16.5%2021.5%2024%2029l7.5-7.5M13%2031v3.5a2.5%202.5%200%200%200%202.5%202.5h17a2.5%202.5%200%200%200%202.5-2.5V31%22%20fill%3D%22none%22%20stroke%3D%22%23fff%22%20stroke-width%3D%224%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%2F%3E%3C%2Fsvg%3E
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      127.0.0.1
// @noframes
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  const BASE = 'http://127.0.0.1:47813';
  const KEY = '__KEY__';
  const VERSION = '3.3.0'; // same as above, so the setup page can tell an old button from the new one
  // On Mac and Linux the system starts the helper when we connect. On Windows a ytdl: link starts it.
  const SOCKET = '__MODE__' === 'socket';
  const HOST = location.hostname;
  const YT = HOST === 'www.youtube.com' || HOST === 'music.youtube.com';

  // Until you need it, this script is only the few listeners at the bottom.
  // The whole panel below is built the first time a button must appear.
  let ui = null;
  const getUi = () => ui || (ui = buildUi());

  // Opening the helper is not leaving the page, so skip the "Leave site?" box while doing it.
  let opening = false;
  window.addEventListener('beforeunload', (e) => { if (opening) e.stopImmediatePropagation(); }, true);

  // ---------- talking to the helper ----------

  function api(path, params, timeout) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'POST', url: BASE + path, timeout: timeout || 10000,
        headers: { 'X-Key': KEY, 'Content-Type': 'application/x-www-form-urlencoded' },
        data: new URLSearchParams(params || {}).toString(),
        onload: (r) => {
          if (r.status === 403) return reject(new Error('The helper has a different key. Run the setup file again.'));
          try {
            const j = JSON.parse(r.responseText);
            j.ok ? resolve(j) : reject(new Error(j.error || 'Unknown error'));
          } catch (e) { reject(new Error('The helper gave a strange answer')); }
        },
        onerror: () => reject(new Error('The helper is not running')),
        ontimeout: () => reject(new Error('The helper did not answer')),
      });
    });
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let lastSeen = 0;
  let starting = null;

  const ping = (timeout) => api('/ping', { version: VERSION }, timeout).then(() => { lastSeen = Date.now(); });

  // Every caller shares the same start, so two clicks can never open two helpers.
  function ready(launch, onWait) {
    if (Date.now() - lastSeen < 5000) return Promise.resolve();
    if (starting) return starting;
    starting = (async () => {
      if (SOCKET) return ping(15000).catch((e) => { throw /key/.test(e.message) ? e : new Error('The helper did not answer. Run setup.sh again.'); });
      try { return await ping(600); } catch (e) { if (/key/.test(e.message)) throw e; }
      launch();
      const hint = setTimeout(onWait, 1200);
      try {
        for (const end = Date.now() + 45000; Date.now() < end;) {
          await sleep(150);
          try { return await ping(600); } catch (e) { if (/key/.test(e.message)) throw e; }
        }
        throw new Error('The helper did not start. If you have not done it yet, run the setup file.');
      } finally { clearTimeout(hint); }
    })().finally(() => { starting = null; });
    return starting;
  }

  // ---------- finding videos ----------

  const EMBED = /^https?:\/\/([^/]+\.)?(youtube(-nocookie)?\.com\/embed\/|player\.vimeo\.com\/video\/|dailymotion\.com\/embed|geo\.dailymotion\.com|streamable\.com\/|player\.twitch\.tv|clips\.twitch\.tv\/embed|rumble\.com\/embed|odysee\.com\/\$\/embed|tiktok\.com\/(embed|player)|facebook\.com\/plugins\/video|fast\.wistia\.(net|com)\/embed|players\.brightcove\.net|w\.soundcloud\.com\/player|bandcamp\.com\/EmbeddedPlayer|platform\.twitter\.com\/embed)/i;
  const POST = /\/(status|reel|reels|p|tv|video|videos|watch|shorts|clip|comments|post|posts)\/[^/?#]+/i;
  const ID = /^[\w-]{11}$/;
  const plain = (u) => { try { const x = new URL(u, location.href); return x.host.replace(/^www\./, '') + x.pathname.replace(/\/$/, '') + (x.searchParams.get('v') || ''); } catch (e) { return u; } };

  function youTube() {
    const u = new URL(location.href);
    const m = u.pathname.match(/^\/(?:shorts|live)\/([^/]+)/);
    const id = m ? m[1] : u.pathname === '/watch' ? u.searchParams.get('v') : null;
    let list = u.searchParams.get('list');
    if (!/^[\w-]{2,64}$/.test(list || '') || list === 'WL' || list === 'LL') list = null; // private lists need your login
    if (id && ID.test(id)) {
      return { url: `https://www.youtube.com/watch?v=${id}`, thumb: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
        list: list && `https://www.youtube.com/watch?v=${id}&list=${list}`, mix: /^RD/.test(list || '') };
    }
    return list && u.pathname === '/playlist' ? { list: `https://www.youtube.com/playlist?list=${list}` } : null;
  }

  // YouTube's own page already holds every format and size, so the list can show without asking anyone.
  function formatsInPage(id) {
    let r = null;
    try {
      const w = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
      r = w.document.getElementById('movie_player').getPlayerResponse();
    } catch (e) { /* this script manager keeps us apart from the page */ }
    if (!r || !r.videoDetails || r.videoDetails.videoId !== id) {
      r = null;
      for (const s of document.scripts) {
        const t = s.textContent;
        if (!t.startsWith('var ytInitialPlayerResponse')) continue;
        const end = t.indexOf('};var ');
        try { r = JSON.parse(t.slice(t.indexOf('{'), end < 0 ? t.lastIndexOf('}') + 1 : end + 1)); } catch (e) { r = null; }
        break;
      }
      if (!r || !r.videoDetails || r.videoDetails.videoId !== id) return null;
    }
    const dur = +r.videoDetails.lengthSeconds || 0;
    const formats = [];
    for (const f of (r.streamingData || {}).adaptiveFormats || []) {
      const m = /^(video|audio)\/(\w+); codecs="([^"]+)"/.exec(f.mimeType || '');
      if (!m || f.isDrc || (f.audioTrack && !f.audioTrack.audioIsDefault)) continue;
      const video = m[1] === 'video';
      formats.push({ height: f.height, width: f.width, fps: f.fps, ext: !video && m[2] === 'mp4' ? 'm4a' : m[2], vcodec: video ? m[3] : 'none', acodec: video ? 'none' : m[3],
        filesize: +f.contentLength || Math.round((f.averageBitrate || f.bitrate || 0) * dur / 8) });
    }
    return formats.length ? { dur, formats } : null;
  }

  // The queue exactly as you see it, with the songs before the current one. YouTube builds a mix again
  // for everyone who asks, starting at the current song, so only your open page knows the earlier ones.
  function queueInPage() {
    const now = new URL(location.href).searchParams;
    const list = now.get('list');
    const found = new Map();
    for (const a of document.querySelectorAll('a[href*="list="][href*="index="]')) {
      const q = new URL(a.href, location.href).searchParams;
      const id = q.get('v');
      if (q.get('list') !== list || !ID.test(id || '')) continue;
      const at = +q.get('index');
      const heading = a.querySelector('#video-title, h4, h3');
      const title = heading ? heading.textContent.replace(/\s+/g, ' ').trim() : '';
      const time = ((a.textContent || '').match(/(?:^|\s)((?:\d+:)?\d{1,2}:\d{2})(?=\s|$)/) || [])[1];
      const old = found.get(id);
      if (old && (old.title || !title)) continue; // each song has two links, and only one has the title
      found.set(id, { at, title: title || id, dur: time ? time.split(':').reduce((t, n) => t * 60 + +n, 0) : 0,
        url: `https://www.youtube.com/watch?v=${id}`, thumb: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`, now: id === now.get('v') });
    }
    return [...found.values()].sort((a, b) => a.at - b.at);
  }

  // The post a video belongs to, for feeds like X, Instagram or Reddit.
  function postOf(video) {
    for (let n = video.parentElement, i = 0; n && i < 14; n = n.parentElement, i++) {
      if (n.querySelectorAll('video').length > 1) return null;
      for (const a of n.querySelectorAll('a[href]')) {
        if (a.host === location.host && POST.test(a.pathname)) {
          const post = a.pathname.match(/^.*?\/(?:status|reel|reels|p|tv|video|videos|watch|shorts|clip|comments|post|posts)\/[^/?#]+/i)[0];
          return { url: a.origin + post, text: (n.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 90) };
        }
      }
    }
    return null;
  }

  function onScreen(n) {
    const r = n.getBoundingClientRect();
    return Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
  }

  // Runs only when you open the panel.
  function videosInPage() {
    const yt = YT && youTube();
    if (yt) return yt.url ? [{ ...formatsInPage(new URL(yt.url).searchParams.get('v')), url: yt.url, thumb: yt.thumb, title: document.title.replace(/^\(\d+\)\s*/, '').replace(/ - YouTube( Music)?$/, '') }] : [];
    const found = new Map();
    for (const n of document.querySelectorAll('video,iframe[src]')) {
      const box = n.getBoundingClientRect();
      let item = null;
      if (n.tagName === 'IFRAME') {
        if (EMBED.test(n.src)) item = { url: n.src, title: n.title || new URL(n.src).hostname };
      } else if (box.width >= 120) {
        const post = postOf(n);
        const src = n.currentSrc || (n.querySelector('source') || {}).src || '';
        if (post) item = { url: post.url, title: post.text || post.url };
        else if (/^https?:/.test(src)) item = { url: src, title: n.title || n.getAttribute('aria-label') || document.title };
        if (item) { item.thumb = n.poster; item.dur = n.duration; item.media = src; item.post = !!post; }
      }
      if (!item || found.has(plain(item.url))) continue;
      item.el = n;
      item.rank = onScreen(n) * (n.paused === false ? 4 : 1);
      found.set(plain(item.url), item);
    }
    return [...found.values()];
  }

  // ---------- the panel ----------

  function buildUi() {
    const SVG = 'http://www.w3.org/2000/svg';
    const svg = (tag, attrs, ...kids) => {
      const n = document.createElementNS(SVG, tag);
      for (const k in attrs) n.setAttribute(k, attrs[k]);
      n.append(...kids);
      return n;
    };
    // YouTube blocks innerHTML, so every element is built by hand.
    const el = (tag, props, ...kids) => {
      const n = Object.assign(document.createElement(tag), props);
      n.append(...kids.filter((k) => k != null));
      return n;
    };

    const CSS = `
      :host{all:initial;position:relative;display:inline-flex;align-items:center;margin:0 6px;font:400 13px/1.4 Roboto,system-ui,Arial,sans-serif;color:#f1f1f1;color-scheme:dark}
      :host([hidden]){display:none}
      :host(.float){position:fixed;right:18px;bottom:18px;margin:0;z-index:2147483600}
      *{box-sizing:border-box}
      [hidden]{display:none!important}
      button{all:unset;box-sizing:border-box;cursor:pointer}
      button:focus-visible,input:focus-visible{outline:2px solid #19c8b9;outline-offset:2px}
      button[disabled]{opacity:.45;cursor:default}
      .main{width:40px;height:40px;display:grid;place-items:center;border-radius:50%;position:relative}
      .main:hover,.main[aria-expanded=true]{background:rgba(128,128,128,.25)}
      :host(.float) .main{background:#212121;box-shadow:0 2px 10px rgba(0,0,0,.4);width:46px;height:46px}
      .ring{position:absolute;inset:0;width:100%;height:100%;transform:rotate(-90deg);pointer-events:none}
      .ring circle{fill:none;stroke:#19c8b9;stroke-width:3;stroke-linecap:round;stroke-dasharray:0 100;transition:stroke-dasharray .25s linear}
      .panel{position:absolute;top:48px;right:0;width:380px;max-width:calc(100vw - 24px);max-height:min(720px,calc(100vh - 80px));display:flex;flex-direction:column;border-radius:14px;background:#1f1f1f;box-shadow:0 10px 36px rgba(0,0,0,.55);z-index:2147483600;overflow:hidden}
      :host(.float) .panel{top:auto;bottom:56px}
      .panel[hidden]{display:none}
      .head{display:flex;align-items:center;justify-content:space-between;padding:12px 14px 8px;font-weight:500;font-size:14px}
      .ver{margin-left:8px;color:#aaa;font-size:12px;font-weight:400}
      .link{color:#6fd9cf;font-size:12px;font-weight:400}.link:hover{text-decoration:underline}
      .part{padding:0 14px 8px}
      .now{color:#6fd9cf}
      .scroll{overflow-y:auto;overscroll-behavior:contain;min-height:0}
      .row{display:flex;gap:10px;align-items:center;padding:7px 14px;cursor:pointer}
      .row:hover{background:#2b2b2b}
      .row input{accent-color:#19c8b9;width:16px;height:16px;margin:0;flex:none;cursor:pointer}
      .thumb{width:72px;height:41px;border-radius:6px;object-fit:cover;background:#383838;flex:none}
      .text{min-width:0;flex:1}
      .name{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
      .sub{color:#aaa;font-size:12px;font-variant-numeric:tabular-nums}
      .note{padding:4px 14px 10px;color:#bbb}
      .note.bad{color:#ff9c8f}
      .spin{display:inline-block;width:12px;height:12px;margin-right:8px;vertical-align:-1px;border-radius:50%;border:2px solid #555;border-top-color:#19c8b9;animation:s .8s linear infinite}
      @keyframes s{to{transform:rotate(1turn)}}
      @media (prefers-reduced-motion:reduce){.spin{animation-duration:3s}}
      .chips{padding:4px 14px 8px}.group{margin-top:8px}.set{display:flex;flex-wrap:wrap;gap:6px;margin-top:4px}.trade{margin-top:10px;min-height:36px;color:#ccc}
      .chip{padding:4px 9px;border-radius:9px;background:#333;text-align:center;min-width:52px}
      .chip:hover{background:#3f3f3f}
      .chip[aria-pressed=true]{background:#19c8b9;color:#062523}
      .chip small{display:block;font-size:11px;opacity:.75}
      .go{display:block;margin:4px 14px 12px;padding:10px;border-radius:10px;background:#7c5cff;color:#fff;text-align:center;font-weight:500;font-size:14px}
      .go:hover{background:#8d70ff}
      .jobs{border-top:1px solid #333;flex:none;max-height:230px;overflow-y:auto}
      .jobs:empty{display:none}
      .job{padding:9px 14px}
      .top{display:flex;gap:8px;align-items:baseline}
      .top .name{-webkit-line-clamp:1;flex:1}
      .bar{height:5px;border-radius:3px;background:#3a3a3a;overflow:hidden;margin:6px 0 4px}
      .bar i{display:block;height:100%;width:100%;transform-origin:0;background:#19c8b9;transition:transform .25s linear}
      .bar.busy i{width:35%;transform:none!important;animation:b 1.1s ease-in-out infinite}
      @keyframes b{from{margin-left:-35%}to{margin-left:100%}}
      .foot{padding:8px 14px;border-top:1px solid #333;display:flex;justify-content:space-between}`;

    const host = el('div', { id: 'yt-download-button', hidden: true });
    const root = host.attachShadow({ mode: 'closed' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS);
    root.adoptedStyleSheets = [sheet];

    const circle = svg('circle', { cx: 18, cy: 18, r: 15.9155 });
    circle.style.display = 'none';
    const main = el('button', { type: 'button', className: 'main', title: 'Download' },
      svg('svg', { viewBox: '0 0 48 48', width: 26, height: 26, 'aria-hidden': 'true' },
        svg('defs', {}, svg('linearGradient', { id: 'g', x1: 0, y1: 0, x2: 1, y2: 1 },
          svg('stop', { offset: 0, 'stop-color': '#7c5cff' }), svg('stop', { offset: 1, 'stop-color': '#19c8b9' }))),
        svg('rect', { x: 2, y: 2, width: 44, height: 44, rx: 13, fill: 'url(#g)' }),
        svg('path', { d: 'M24 11v17M16.5 21.5 24 29l7.5-7.5M13 31v3.5a2.5 2.5 0 0 0 2.5 2.5h17a2.5 2.5 0 0 0 2.5-2.5V31',
          fill: 'none', stroke: '#fff', 'stroke-width': 4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })),
      svg('svg', { class: 'ring', viewBox: '0 0 36 36', 'aria-hidden': 'true' }, circle));
    main.setAttribute('aria-label', 'Download');
    main.setAttribute('aria-expanded', 'false');

    const count = el('span');
    const listLink = el('button', { type: 'button', className: 'link', hidden: true });
    const rows = el('div');
    const part = el('div', { className: 'part', hidden: true });
    const note = el('div', { className: 'note' });
    const chips = el('div', { className: 'chips' });
    const go = el('button', { type: 'button', className: 'go' });
    const jobBox = el('div', { className: 'jobs' });
    const clear = el('button', { type: 'button', className: 'link', textContent: 'Clear finished' });
    const hide = el('button', { type: 'button', className: 'link', textContent: 'Hide on this site' });
    hide.hidden = YT;
    const scroller = el('div', { className: 'scroll' }, rows, note);
    const panel = el('div', { className: 'panel', hidden: true },
      el('div', { className: 'head' }, el('div', {}, count, el('span', { className: 'ver', textContent: 'ver: ' + VERSION })), listLink), part,
      scroller, chips, go, jobBox,
      el('div', { className: 'foot' }, clear, hide));
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Download');
    const frame = el('div'); // outline over the video a row belongs to
    Object.assign(frame.style, { position: 'fixed', border: '3px solid #19c8b9', borderRadius: '8px', pointerEvents: 'none', display: 'none', zIndex: 2147483599 });
    root.append(main, panel, frame);

    const launcher = el('a', { href: 'ytdl:start' });
    launcher.hidden = true;
    root.append(launcher);
    function launch() {
      opening = true;
      setTimeout(() => { opening = false; }, 1500);
      launcher.click();
    }

    // ---------- state ----------
    // `visit` changes when the panel opens or the page changes. An answer that belongs
    // to an older visit is thrown away, so a slow site cannot overwrite the new video.
    let visit = 0;
    let items = [];
    let chosen = new Set();
    let touched = false;
    let busy = '';
    let problem = '';
    let format = String(GM_getValue('format', 'best'));
    const FORCED = { h264: 'H.264', h265: 'H.265', av1: 'AV1' };
    const SOUNDS = ['sound', 'm4a', 'mp3', 'opus', 'flac', 'wav'];
    let style = String(GM_getValue('style', 'small'));
    if (style !== 'plays' && !FORCED[style]) style = 'small';
    let jobs = [];
    let polling = false;
    const idOf = (i) => plain(i.url) + '#' + (i.index || '');

    // Which part of a queue to take. `cut` is where the current song is.
    let queue = String(GM_getValue('queue', 'after'));
    const parts = () => {
      const cut = items.findIndex((i) => i.now);
      return cut < 0 ? null : { before: items.slice(0, cut), after: items.slice(cut), all: items };
    };
    function takePart(name) {
      const p = parts();
      const take = !p ? items : p[name] && p[name].length ? p[name] : p.after;
      chosen = new Set(take.map(idOf));
    }

    const TIERS = [144, 240, 360, 480, 720, 1080, 1440, 2160, 4320];
    const tier = (f) => {
      const r = Math.min(f.height || 0, f.width || f.height || 0);
      return r ? TIERS.find((t) => t >= r * 0.97) || 4320 : 0;
    };
    const sizeOf = (f) => f.filesize || f.filesize_approx || 0;
    const has = (c) => c && c !== 'none';
    const mb = (b) => (b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : b >= 1e7 ? Math.round(b / 1e6) + ' MB' : (b / 1e6).toFixed(1) + ' MB');
    const secs = (s) => (s < 10 ? s.toFixed(1) + ' s' : s < 90 ? Math.round(s) + ' s' : Math.floor(s / 60) + ' min ' + Math.round(s % 60) + ' s');
    const clock = (s) => { s = Math.round(s); const m = Math.floor(s / 60) % 60; const h = Math.floor(s / 3600); return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s % 60).padStart(2, '0'); };

    const rank = { small: [/^av0?1/, /^vp0?9/, /^(hev|hvc|h265)/, /^(avc|h264)/], plays: [/^(avc|h264)/, /^(hev|hvc|h265)/, /^vp0?9/, /^av0?1/] };
    rank.h264 = rank.plays;
    rank.h265 = [rank.plays[1], rank.plays[0], rank.plays[2], rank.plays[3]];
    rank.av1 = rank.small;
    const codecName = (c) => (/^av0?1/.test(c) ? 'AV1' : /^vp0?9/.test(c) ? 'VP9' : /^(hev|hvc|h265)/.test(c) ? 'H.265' : /^(avc|h264)/.test(c) ? 'H.264' : /^opus/.test(c) ? 'Opus' : /^mp4a/.test(c) ? 'AAC' : '');
    const biggest = (list) => list.reduce((a, f) => (!a || sizeOf(f) > sizeOf(a) ? f : a), null);

    // Which of the site's own files the helper will take. Same order as the helper: size, fps, codec.
    function pick(item, fmt, kind) {
      const all = item.formats || [];
      const sounds = all.filter((f) => has(f.acodec) && !has(f.vcodec));
      const aac = sounds.filter((f) => f.ext === 'm4a');
      const opus = sounds.filter((f) => /^opus/.test(f.acodec));
      if (fmt === 'm4a') return { sound: biggest(aac.length ? aac : sounds) };
      if (fmt === 'sound' || fmt === 'opus') return { sound: biggest(opus.length ? opus : sounds) };
      if (SOUNDS.includes(fmt)) return { sound: biggest(sounds) };
      const top = Math.max(0, ...all.map(tier).filter((t) => fmt === 'best' || t <= +fmt));
      let same = all.filter((f) => top && tier(f) === top && f.vcodec !== 'none');
      const fps = Math.max(0, ...same.map((f) => f.fps || 0));
      same = same.filter((f) => (f.fps || 0) === fps);
      const codec = rank[kind].find((r) => same.some((f) => r.test(f.vcodec || '')));
      const video = biggest(codec ? same.filter((f) => codec.test(f.vcodec || '')) : same);
      const first = kind === 'small' || kind === 'av1' ? opus : aac;
      return { video, sound: video && has(video.acodec) ? null : biggest(first.length ? first : sounds) };
    }

    // The size of one item in one format, or 0 when the site does not say.
    function estimate(item, fmt, kind) {
      const p = pick(item, fmt, kind);
      const perSecond = { mp3: 30600, flac: 115000, wav: 192000 }[fmt]; // converted, so it depends only on the length
      if (perSecond) return (item.dur || 0) * perSecond;
      if (fmt === 'opus' && p.sound && !/^opus/.test(p.sound.acodec)) return (item.dur || 0) * 20000;
      if (p.video && FORCED[kind] && codecName(p.video.vcodec || '') !== FORCED[kind]) return 0; // nobody knows before converting
      if (p.video === undefined) return p.sound ? sizeOf(p.sound) : 0;
      return p.video && sizeOf(p.video) ? sizeOf(p.video) + (p.sound ? sizeOf(p.sound) : 0) : 0;
    }

    // One plain sentence about what you get and what you give up.
    function tradeOff(item, fmt, kind) {
      const p = item ? pick(item, fmt, kind) : {};
      const v = p.video && codecName(p.video.vcodec || '');
      const a = codecName((p.sound || p.video || {}).acodec || '');
      if (fmt === 'mp3') return 'MP3. Plays on anything, even old devices. It must be converted, so it is slower and loses a little quality.';
      if (fmt === 'm4a') return a && a !== 'AAC' ? 'M4A. This site has no AAC sound, so it will be converted.' : 'AAC sound in .m4a. Good for iPhone, cars and TVs. Copied as it is when the site has it.';
      if (fmt === 'sound') return `${a || 'The site\'s own'} sound, copied as it is. Best quality and fastest. Some cars and old devices cannot play Opus.`;
      if (fmt === 'opus') return a === 'Opus' ? 'The site already has Opus, so it is copied without loss.' : 'Opus. Small and good. Converted only if the site does not have it.';
      if (fmt === 'flac') return 'FLAC. Much bigger and does not sound better, because the site already compressed it. Useful for editing.';
      if (fmt === 'wav') return 'WAV. The biggest, and does not sound better. Only for programs that need it.';
      if (FORCED[kind]) {
        if (!v) return `${FORCED[kind]}. If the site does not have it, it is converted on your PC after the download.`;
        if (v === FORCED[kind]) return `The site already has ${v}, so the picture is copied without loss.`;
        return `The site has no ${FORCED[kind]} at this size, so your PC converts the ${v} version. ${kind === 'h264' ? 'Plays everywhere, but the file is usually bigger.' : v === 'H.264' ? 'Usually a smaller file.' : 'The file can get bigger.'} Takes longer and loses a little quality.`;
      }
      const got = v ? `${v}${a ? ' + ' + a : ''}. ` : '';
      if (kind === 'small') return got + (v === 'H.264' ? 'This is all the site has at this size, so it plays everywhere too.' : 'Same quality in less space. Plays in your browser and VLC. Old TVs and phones may not play it.');
      return got + (v && v !== 'H.264' ? 'The site has no H.264 at this size, so old devices may not play it. 1080p or lower is safer.' : 'Plays on almost everything. The file is bigger.');
    }

    function draw() {
      const picked = items.filter((i) => chosen.has(idOf(i)));
      count.textContent = items.length > 1 ? `${items.length} videos, ${picked.length} selected` : items.length ? 'Download' : busy ? 'Looking for videos' : 'No video found';

      const yt = YT && youTube();
      listLink.hidden = !(yt && yt.list && yt.url && items.length < 2) && items.length < 2;
      listLink.textContent = items.length > 1 ? (picked.length === items.length ? 'Select none' : 'Select all') : 'Choose from the queue';

      const p = items.length > 1 && parts();
      part.hidden = !p;
      if (p) {
        part.replaceChildren(el('div', { className: 'set' }, ...[['before', 'Before this one'], ['after', 'This one and after'], ['all', 'All']].map(([k, label]) => {
          const c = el('button', { type: 'button', className: 'chip', textContent: `${label} (${p[k].length})`, disabled: !p[k].length });
          c.setAttribute('aria-pressed', String(p[k].length > 0 && chosen.size === p[k].length && p[k].every((i) => chosen.has(idOf(i)))));
          c.addEventListener('click', () => { touched = true; queue = k; GM_setValue('queue', k); takePart(k); draw(); });
          return c;
        })));
      }

      rows.replaceChildren(...items.map((item) => {
        const box = el('input', { type: 'checkbox', checked: chosen.has(idOf(item)) });
        box.hidden = items.length < 2;
        box.addEventListener('change', () => { touched = true; box.checked ? chosen.add(idOf(item)) : chosen.delete(idOf(item)); draw(); });
        let img;
        if (!item.thumb && item.el && item.el.readyState >= 2) { // no picture from the site, so use the current frame
          img = el('canvas', { className: 'thumb', width: 144, height: 82 });
          img.getContext('2d').drawImage(item.el, 0, 0, 144, 82);
        } else {
          img = el(item.thumb ? 'img' : 'div', { className: 'thumb' });
          if (item.thumb) {
            img.addEventListener('error', () => { img.style.visibility = 'hidden'; });
            Object.assign(img, { alt: '', loading: 'lazy', referrerPolicy: 'no-referrer', src: item.thumb });
          }
        }
        const row = el('label', { className: 'row' }, box, img, el('div', { className: 'text' },
          el('div', { className: 'name', textContent: item.title || item.url }),
          el('div', { className: 'sub' }, item.now ? el('span', { className: 'now', textContent: 'Playing now ' }) : null, [item.dur > 0 && isFinite(item.dur) && clock(item.dur), item.site].filter(Boolean).join(' \u00b7 '))));
        row.addEventListener('pointerenter', () => {
          if (!item.el || !item.el.isConnected || items.length < 2) return;
          const r = item.el.getBoundingClientRect();
          Object.assign(frame.style, { display: 'block', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
        });
        row.addEventListener('pointerleave', () => { frame.style.display = 'none'; });
        return row;
      }));

      note.className = 'note' + (problem ? ' bad' : '');
      note.replaceChildren(...(problem ? [problem] : busy ? [el('span', { className: 'spin' }), busy] : []));
      note.hidden = !problem && !busy;

      const known = picked.filter((i) => i.formats && i.formats.length);
      const tiers = known.length && known.length === picked.length ? new Set(known.flatMap((i) => i.formats.map(tier))) : null;
      const top = tiers ? Math.max(...tiers) : 0;
      const options = ['best', '2160', '1440', '1080', '720', '480'].filter((o) => o === 'best' || (top ? tiers.has(+o) && +o !== top : o === '1080' || o === '720'));
      const shown = [...options, ...SOUNDS];
      const active = shown.includes(format) ? format : 'best';
      const speed = +GM_getValue('speed', 0);
      const total = (o, k) => (picked.length && picked.every((i) => estimate(i, o, k)) ? picked.reduce((a, i) => a + estimate(i, o, k), 0) : 0);
      const cost = (t) => (t ? el('small', { textContent: mb(t) + (speed ? ', ~' + Math.max(1, Math.round(t / speed)).toLocaleString() + ' s' : '') }) : null);
      const chip = (label, on, size, set) => {
        const c = el('button', { type: 'button', className: 'chip' }, label, cost(size));
        c.setAttribute('aria-pressed', String(on));
        c.addEventListener('click', () => { set(); draw(); });
        return c;
      };
      const label = (o) => ({ best: top ? `Best (${top === 2160 ? '4K' : top === 4320 ? '8K' : top + 'p'})` : 'Best', sound: 'Original', m4a: 'M4A', mp3: 'MP3', opus: 'Opus', flac: 'FLAC', wav: 'WAV', 2160: '4K' }[o] || o + 'p');
      const row = (title, list) => el('div', { className: 'group' }, el('div', { className: 'sub', textContent: title }), el('div', { className: 'set' }, ...list));
      const make = (o) => chip(label(o), o === active, total(o, style), () => { format = o; GM_setValue('format', o); });
      const isSound = SOUNDS.includes(active);
      const kinds = (list) => list.map(([k, text]) => chip(text, k === style, total(active, k), () => { style = k; GM_setValue('style', k); }));
      chips.replaceChildren(row('Video', options.map(make)), row('Only sound', SOUNDS.map(make)),
        isSound ? '' : row('File type', kinds([['small', 'Smaller file'], ['plays', 'Plays everywhere']])),
        isSound ? '' : row('Force a codec', kinds(Object.entries(FORCED))),
        el('div', { className: 'sub trade', textContent: tradeOff(known[0], active, style) }));
      chips.hidden = go.hidden = !items.length;
      go.disabled = !picked.length;
      go.textContent = picked.length > 1 ? `Download ${picked.length}` : 'Download';
      go.onclick = () => start(picked, active);
    }

    // ---------- lookups ----------

    function fromProbe(answer, url) {
      return answer.items.map(({ index, info, formats }) => {
        const whole = formats.length > 0; // false for playlist entries, which have their own link
        return { url: whole ? url : info.url || info.webpage_url, index: whole ? index : '', media: info.url, page: info.webpage_url,
          title: info.title || info.id, dur: info.duration, thumb: info.thumbnail || (info.ie_key === 'Youtube' && ID.test(info.id) ? `https://i.ytimg.com/vi/${info.id}/mqdefault.jpg` : ''),
          site: (info.extractor_key || '').replace(/^(Generic|HTML5MediaEmbed)$/, ''), formats };
      });
    }

    // Puts what the site said first and keeps videos only the page knows about.
    function merge(inPage, fromSite) {
      const left = [...inPage];
      for (const s of fromSite) {
        const keys = [s.media, s.page, s.url].filter(Boolean).map(plain);
        let at = left.findIndex((d) => keys.includes(plain(d.url)) || (/^https?:/.test(d.media || '') && keys.includes(plain(d.media))));
        if (at < 0 && fromSite.length === 1 && left.length === 1) at = 0;
        if (at < 0) continue;
        const d = left.splice(at, 1)[0];
        s.el = d.el; s.rank = d.rank; s.thumb = s.thumb || d.thumb; s.dur = s.dur || d.dur;
        if (d.post && !s.site) s.title = d.title; // the post says more than "Page (1)"
      }
      return [...fromSite, ...left];
    }

    function setItems(next) {
      const before = items.filter((i) => chosen.has(idOf(i))).map((i) => i.el).filter(Boolean);
      items = next;
      const ids = new Set(items.map(idOf));
      const keep = new Set([...chosen].filter((c) => ids.has(c)));
      if (touched) for (const i of items) if (i.el && before.includes(i.el)) keep.add(idOf(i));
      if (!touched || !keep.size) {
        keep.clear();
        if (items.length) keep.add(idOf(items.reduce((a, i) => ((i.rank || 0) > (a.rank || 0) ? i : a))));
      }
      chosen = keep;
    }

    async function look(url, list) {
      const mine = ++visit;
      touched = false; problem = '';
      const yt = YT && youTube();
      const here = list ? queueInPage() : videosInPage();
      setItems(here);
      if (list && items.length) takePart(queue);
      busy = items.length ? '' : list ? 'Reading the playlist' : 'Looking for videos';
      // Answers from memory come in a few milliseconds. Say "checking" only when it really takes time.
      const slow = setTimeout(() => {
        if (mine === visit && !busy && !(items[0] && items[0].formats)) { busy = list ? 'Reading the playlist' : 'Checking formats'; draw(); }
      }, 200);
      const mixReady = list && yt.mix && here.length > 1; // the page already knows everything, so nobody is asked
      if (mixReady) busy = '';
      draw();
      if (list) goToCurrent();
      if (mixReady) return clearTimeout(slow);
      try {
        await ready(launch, () => { if (mine === visit) { busy = 'Your browser may ask to open the helper. Tick "Always allow" and click Open.'; draw(); } });
        if (mine !== visit) return;
        poll();
        const answer = await api('/probe', { url, list: list ? 1 : 0 }, 95000);
        if (mine !== visit) return;
        let got = fromProbe(answer, url);
        if (list) {
          const seen = new Set();
          got = got.filter((i) => !seen.has(idOf(i)) && seen.add(idOf(i))); // a playlist can hold the same video twice
          for (const i of got) i.now = !!yt.url && plain(i.url) === plain(yt.url);
          // A very long playlist may not reach the current video. Then your page knows better.
          if (here.length < 2 || !yt.url || got.some((i) => i.now)) {
            const kept = touched && [...chosen];
            setItems(got);
            if (kept) chosen = new Set(kept.filter((c) => items.some((i) => idOf(i) === c)));
            else takePart(queue);
          }
        } else setItems(merge(items, got));
        busy = '';
      } catch (e) {
        if (mine !== visit) return;
        busy = '';
        // A feed page has no video of its own, but its posts do. Then this is not a problem.
        problem = items.length && (!YT || list) && !/helper/i.test(e.message) ? '' : e.message;
      } finally { clearTimeout(slow); }
      draw();
      if (list && !touched) goToCurrent();
    }

    function goToCurrent() {
      const row = rows.children[items.findIndex((i) => i.now)];
      if (row) scroller.scrollTop = row.offsetTop - rows.offsetTop - 60;
    }

    async function start(picked, fmt) {
      if (go.disabled) return;
      go.disabled = true; // until drawn again, so a double click counts once
      const mine = visit;
      problem = '';
      try {
        await ready(launch, () => {});
        await Promise.all(picked.map((i) => api('/start', { url: i.url, index: i.index || '', format: fmt, style, title: i.title || '' })));
        poll(true);
      } catch (e) { if (mine === visit) problem = e.message; }
      if (mine === visit) draw();
      else go.disabled = false;
    }

    // ---------- progress ----------

    const isActive = (j) => !['done', 'error', 'cancelled'].includes(j.state);
    let again = false;

    // One loop per tab. It asks again only after the last answer came, so answers never
    // arrive out of order. It stops completely when nothing is downloading.
    async function poll(force) {
      if (force) again = true;
      if (polling) return;
      polling = true;
      let misses = 0;
      try {
        do {
          again = false;
          try {
            const before = new Map(jobs.map((j) => [j.id, j]));
            jobs = (await api('/jobs')).jobs;
            lastSeen = Date.now();
            misses = 0;
            for (const j of jobs) {
              const old = before.get(j.id);
              if (j.state === 'done' && old && isActive(old) && j.ms.download > 300) GM_setValue('speed', Math.round(j.total / j.ms.download * 1000));
            }
          } catch (e) {
            if (++misses > 3) { jobs = jobs.filter((j) => !isActive(j)); problem = 'The helper stopped. Try the download again.'; if (!panel.hidden) draw(); break; }
          }
          drawJobs();
          if (jobs.some(isActive)) await sleep(panel.hidden ? 1000 : 250);
        } while (again || jobs.some(isActive));
      } finally { polling = false; }
    }

    const act = (path, params) => api(path, params, 120000).then(() => poll(true), (e) => { problem = e.message; draw(); });
    const cards = new Map();

    function card(id) {
      const name = el('div', { className: 'name' });
      const side = el('button', { type: 'button', className: 'link' });
      const fill = el('i');
      const bar = el('div', { className: 'bar' }, fill);
      const sub = el('div', { className: 'sub' });
      const more = el('button', { type: 'button', className: 'link', textContent: 'Update yt-dlp and retry' });
      const c = { node: el('div', { className: 'job' }, el('div', { className: 'top' }, name, side), bar, sub, more), name, side, fill, bar, sub, more, job: null };
      const retry = () => api('/start', { url: c.job.url, index: c.job.index, format: c.job.format, style: c.job.style, title: c.job.title }).then(() => poll(true));
      side.addEventListener('click', () => {
        if (isActive(c.job)) act('/cancel', { id });
        else if (c.job.state === 'done') act('/show', { id });
        else retry().catch((e) => { problem = e.message; draw(); });
      });
      more.addEventListener('click', async () => {
        more.disabled = true; more.textContent = 'Updating yt-dlp';
        try { await api('/update', null, 180000); await retry(); } catch (e) { problem = e.message; draw(); }
        more.disabled = false; more.textContent = 'Update yt-dlp and retry';
      });
      return c;
    }

    // Changes only what is different, so it stays cheap while a download runs.
    function drawJobs() {
      const live = jobs.filter(isActive);
      const all = live.reduce((a, j) => a + (j.state === 'converting' && j.how ? j.part : j.total ? Math.min(1, j.done / j.total) : 0), 0);
      circle.style.display = live.length ? '' : 'none';
      circle.style.strokeDasharray = live.length ? `${Math.max(3, all / live.length * 100)} 100` : '0 100';
      if (panel.hidden) return;
      const seen = new Set();
      for (const j of jobs) {
        seen.add(j.id);
        let c = cards.get(j.id);
        if (!c) { c = card(j.id); cards.set(j.id, c); jobBox.prepend(c.node); }
        c.job = j;
        const share = j.total ? Math.min(1, j.done / j.total) : 0;
        c.name.textContent = j.title || j.url;
        c.side.textContent = isActive(j) ? 'Cancel' : j.state === 'done' ? 'Show in folder' : 'Retry';
        c.bar.hidden = !isActive(j);
        const turning = j.state === 'converting' && j.part > 0;
        c.bar.classList.toggle('busy', isActive(j) && j.state !== 'downloading' && !turning);
        c.fill.style.transform = `scaleX(${turning ? j.part : share})`;
        c.more.hidden = j.state !== 'error';
        const m = j.ms;
        const ours = Math.max(0, m.total - m.site - m.download - m.convert);
        c.sub.textContent = {
          waiting: 'Waiting for its turn', reading: 'Asking the site', starting: 'Starting',
          converting: !j.how ? 'Converting' : j.how === 'copy' ? 'Finishing the file' : `Converting ${Math.floor(j.part * 100)}% on your ${j.how === 'gpu' ? 'graphics card' : 'processor'}` + (j.pace ? ` \u00b7 ${secs(Math.max(0, (1 - j.part) / j.pace))} left` : ''),
          downloading: `${Math.floor(share * 100)}% of ${mb(j.total)}` + (j.speed ? ` \u00b7 ${mb(j.speed)}/s \u00b7 ${secs(Math.max(0, (j.total - j.done) / j.speed))} left` : ''),
          done: j.had ? 'You already had this file' : `Done in ${secs(m.total / 1000)}. Site ${secs(m.site / 1000)}, download ${secs(m.download / 1000)}, convert ${secs(m.convert / 1000)}, this tool ${secs(ours / 1000)}`,
          cancelled: 'Cancelled', error: j.error,
        }[j.state] || j.state;
      }
      for (const [id, c] of cards) if (!seen.has(id)) { c.node.remove(); cards.delete(id); }
    }

    // ---------- open and close ----------

    const pageLink = () => { const yt = YT && youTube(); return yt ? yt.url || yt.list : location.href.split('#')[0]; };
    const isList = () => { const yt = YT && youTube(); return !!yt && !yt.url; };

    function open() {
      panel.hidden = false;
      main.setAttribute('aria-expanded', 'true');
      document.addEventListener('pointerdown', outside, true);
      drawJobs();
      look(pageLink(), isList());
    }
    function close() {
      if (panel.hidden) return;
      visit++; // drop answers that are still on their way
      panel.hidden = true;
      frame.style.display = 'none';
      main.setAttribute('aria-expanded', 'false');
      document.removeEventListener('pointerdown', outside, true);
    }
    function outside(e) { if (!e.composedPath().includes(host)) close(); }

    main.addEventListener('click', () => (panel.hidden ? open() : close()));
    // If the helper is already awake, ask the site while your mouse is still on its way.
    main.addEventListener('pointerenter', () => { if (panel.hidden && Date.now() - lastSeen < 300000) api('/probe', { url: pageLink(), list: isList() ? 1 : 0 }, 95000).catch(() => {}); });
    host.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape') { close(); main.focus(); } });
    listLink.addEventListener('click', () => {
      if (items.length < 2) return look(youTube().list, true);
      touched = true;
      chosen = new Set(chosen.size === items.length ? [] : items.map(idOf));
      draw();
    });
    clear.addEventListener('click', () => act('/clear'));
    hide.addEventListener('click', () => { GM_setValue('hidden', [...GM_getValue('hidden', []), HOST]); close(); host.hidden = true; });

    return { host, open, close };
  }

  // ---------- what runs on every page ----------

  // On YouTube the button lives in the top bar.
  if (YT) {
    const refresh = () => {
      const want = !!youTube();
      if (!ui && !want) return;
      const { host, close } = getUi();
      if (!host.isConnected) place();
      if (refresh.last !== location.href) close();
      refresh.last = location.href;
      host.hidden = !want;
    };
    let tries = 0, waiting = false;
    const place = () => {
      const { host } = getUi();
      const bar = document.querySelector('ytd-masthead #end, ytmusic-nav-bar #right-content');
      if (bar) bar.prepend(host);
      else if (++tries < 40) { if (!waiting) { waiting = true; setTimeout(() => { waiting = false; if (!host.isConnected) place(); }, 250); } }
      else if (document.body) { host.classList.add('float'); document.body.append(host); }
    };
    if (window.navigation) navigation.addEventListener('currententrychange', refresh);
    document.addEventListener('yt-navigate-finish', refresh);
    refresh();
    return;
  }

  // On other sites it appears only when a real video loads. No scanning and no timers.
  const show = () => {
    const { host } = getUi();
    if (!host.isConnected) { host.classList.add('float'); (document.body || document.documentElement).append(host); }
    host.hidden = false;
  };
  const stop = () => { for (const t of ['loadedmetadata', 'load']) document.removeEventListener(t, notice, true); };
  function notice(e) {
    const n = e.target;
    const video = n.tagName === 'VIDEO' && n.clientWidth >= 200 && !(n.muted && n.loop && !n.controls); // skips silent background loops
    if (!video && !(n.tagName === 'IFRAME' && EMBED.test(n.src))) return;
    stop();
    if (!GM_getValue('hidden', []).includes(HOST)) show();
  }
  for (const t of ['loadedmetadata', 'load']) document.addEventListener(t, notice, true);
  GM_registerMenuCommand('Download from this page', () => { show(); getUi().open(); });

  // The setup page waits for this hello.
  if (HOST === '127.0.0.1' && location.port === '47813') ping(3000).catch(() => {});
})();
YTDL_BUTTON_END
cat > "$DIR/setup.html" <<'YTDL_PAGE_END'
<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>YT Download setup</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #141414; color: #f1f1f1; font: 16px/1.5 system-ui, sans-serif }
  main { max-width: 480px; padding: 24px }
  h1 { font-size: 24px; margin: 0 0 6px }
  p, li { color: #bbb; margin: 8px 0 }
  ul { padding-left: 20px }
  code { background: #2a2a2a; padding: 1px 6px; border-radius: 6px; color: #f1f1f1; user-select: all }
  .go { display: inline-block; margin: 14px 0; padding: 12px 20px; border-radius: 12px; background: #7c5cff; color: #fff; text-decoration: none; font-weight: 600 }
  button { all: unset; cursor: pointer; color: #6fd9cf }
  button:hover { text-decoration: underline }
  a:focus-visible, button:focus-visible { outline: 2px solid #19c8b9; outline-offset: 2px }
  .box { margin-top: 18px; padding: 12px 14px; border-radius: 12px; background: #222 }
  #done { background: #123b37; color: #7ff0e2 }
  [hidden] { display: none !important }
</style>
<main>
  <section id="missing" hidden>
    <h1>First, get OrangeMonkey</h1>
    <p>The button needs a script manager, and <span class="browser">this browser</span> has none yet. This page goes on by itself when you have added it.</p>
    <p id="other" hidden></p>
    <a class="go" id="get" target="_blank" rel="noreferrer" href="https://chromewebstore.google.com/detail/orangemonkey/ekmeppjgajofkpiofbebgcbohbmfldaf">Get OrangeMonkey</a>
    <p>Tampermonkey works too. <button id="have">I already have one</button></p>
  </section>

  <section id="add" hidden>
    <h1 id="title">One last step</h1>
    <p id="found" hidden></p>
    <p>Add the button to <span class="manager">OrangeMonkey</span>.</p>
    <a class="go" id="install" href="YT-Download-Button.user.js">Add to <span class="manager">OrangeMonkey</span></a>
    <p>If you see code instead of an install page, come back and <button id="copy">copy the script</button>. Then paste it into a new script and save.</p>
    <div class="box" id="wait">Come back to this page after you install it. It checks the connection by itself.</div>
    <div class="box" id="stuck" hidden>
      Not connected yet. The usual reasons:
      <ul>
        <li><b>Allow User Scripts is off.</b> It starts off in a new script manager. Open <code><span class="scheme">chrome</span>://extensions</code>, click Details on <span class="manager">OrangeMonkey</span> and turn it on.</li>
        <li><b>Another profile.</b> <span id="where"></span> The profile of this window is under Profile Path in <code><span class="scheme">chrome</span>://version</code>.</li>
        <li><b>The script is off or was not saved.</b> Open <span class="manager">OrangeMonkey</span> and look for YT Download Button.</li>
      </ul>
      Then <button id="again">check again</button>.
    </div>
  </section>

  <div class="box" id="done" hidden>Connected. Open any video and click the new icon. You can close this page.
    <p id="twice" hidden>You had an older button. If your script manager now shows two called YT Download Button, delete the one with the lower version.</p>
  </div>
</main>
<script>
  const $ = (id) => document.getElementById(id);
  // Private windows can refuse to remember things. The page works without it.
  const memory = { get(k) { try { return sessionStorage.getItem(k); } catch { return null; } }, set(k, v) { try { sessionStorage.setItem(k, v); } catch { /* not needed */ } } };
  const opened = Date.now();

  // Which browser this is. Empty when it cannot be known for sure: then the page never claims that something is missing.
  function thisBrowser(browsers) {
    const agent = navigator.userAgent;
    const brands = ((navigator.userAgentData || {}).brands || []).map((b) => b.brand).join();
    if (navigator.brave) return 'Brave';
    if (/Edg\//.test(agent)) return 'Edge';
    if (/OPR\//.test(agent)) return browsers.includes('Opera') && browsers.includes('Opera GX') ? '' : browsers.includes('Opera GX') ? 'Opera GX' : 'Opera';
    if (/Vivaldi/.test(agent + brands)) return 'Vivaldi';
    // Vivaldi and Arc say that they are Chrome
    if (/Google Chrome/.test(brands)) return browsers.includes('Vivaldi') || browsers.includes('Arc') ? '' : 'Chrome';
    return '';
  }
  const SCHEME = { Brave: 'brave', Edge: 'edge', Vivaldi: 'vivaldi', Opera: 'opera', 'Opera GX': 'opera' };

  function draw({ button, browsers, managers }) {
    if (button === 'old') memory.set('old', '1');
    if (button === 'yes') { $('twice').hidden = !memory.get('old'); for (const id of ['missing', 'add']) $(id).hidden = true; $('done').hidden = false; return true; }
    const here = thisBrowser(browsers);
    const isHere = (b) => b === here || (here === 'Brave' && b.startsWith('Brave ')); // Beta and Nightly look the same from in here
    const mine = here ? managers.filter((m) => isHere(m.browser)) : managers;
    const none = !!here && browsers.some(isHere) && !mine.length && !memory.get('have');
    const list = (all) => all.map((m) => `${m.name} in ${m.browser} (${m.profile})`).join(', ');
    for (const n of document.querySelectorAll('.browser')) n.textContent = here || 'this browser';
    for (const n of document.querySelectorAll('.scheme')) n.textContent = SCHEME[here] || 'chrome';
    $('other').hidden = !managers.length;
    $('other').textContent = `You do have ${list(managers)}. You can also open this page there.`;
    $('missing').hidden = !none;
    $('add').hidden = none;
    const names = [...new Set(mine.map((m) => m.name))];
    for (const n of document.querySelectorAll('.manager')) n.textContent = names.length === 1 ? names[0] : names.length ? 'your script manager' : 'OrangeMonkey';
    const places = list(mine);
    $('found').hidden = !places;
    $('found').textContent = `Found ${places}.`;
    $('where').textContent = places ? `You have ${places}.` : 'The script manager must be in the profile you are using now.';
    if (button === 'old') $('title').textContent = 'Update the button';
    const stuck = memory.get('clicked') && Date.now() - opened > 3000;
    $('stuck').hidden = !stuck;
    $('wait').hidden = !!stuck;
    return false;
  }

  (async function check() {
    for (;;) {
      try { if (draw(await (await fetch('status')).json())) return; } catch { /* the helper sleeps or restarts */ }
      await new Promise((r) => setTimeout(r, 1000));
    }
  })();

  $('have').onclick = () => { memory.set('have', '1'); $('missing').hidden = true; $('add').hidden = false; };
  $('install').onclick = () => memory.set('clicked', '1');
  $('again').onclick = () => location.reload();
  $('copy').onclick = async (e) => {
    memory.set('clicked', '1');
    await navigator.clipboard.writeText(await (await fetch('YT-Download-Button.user.js')).text());
    e.target.textContent = 'copied';
  };
  // A new script only runs in a page that loads after it was installed
  document.addEventListener('visibilitychange', () => { if (!document.hidden && memory.get('clicked') && $('done').hidden) location.reload(); });
</script>
</html>
YTDL_PAGE_END

# The secret key stops websites from talking to the helper. It stays the same when you update.
umask 077
[ -s "$DIR/key.txt" ] || "$PYTHON" -c 'import secrets; print(secrets.token_hex(32))' > "$DIR/key.txt"
KEY=$(cat "$DIR/key.txt")

say 'Downloading the newest yt-dlp and checking it'
"$PYTHON" "$DIR/helper.py" --update || fail 'yt-dlp was not installed. See the message above.'
if ! command -v deno >/dev/null && [ ! -x "$DIR/bin/deno" ]; then say 'Downloading Deno, which YouTube needs, and checking it'; fi
"$PYTHON" "$DIR/helper.py" --deno || fail 'Deno was not installed. See the message above.'

# ---------- start only when needed ----------

rm -f "$DIR/link-mode"
if [ "$SYSTEM" = mac ]; then
  mkdir -p "$HOME/Library/LaunchAgents"
  xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
  cat > "$AGENT" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$NAME</string>
  <key>ProgramArguments</key><array><string>$(xml "$PYTHON")</string><string>$(xml "$DIR/helper.py")</string></array>
  <key>Sockets</key><dict><key>Listener</key><dict>
    <key>SockNodeName</key><string>127.0.0.1</string><key>SockServiceName</key><string>47813</string>
    <key>SockFamily</key><string>IPv4</string><key>SockType</key><string>stream</string></dict></dict>
  <key>ProcessType</key><string>Interactive</string>
</dict></plist>
PLIST
  plutil -lint -s "$AGENT" || fail 'The start file is broken. Tell Claude about this message.'
  launchctl enable "gui/$(id -u)/$NAME" 2>/dev/null || true
  # macOS needs a moment after removing the old one
  for try in 1 2 3 4 5; do launchctl bootstrap "gui/$(id -u)" "$AGENT" 2>/dev/null && break; [ $try = 5 ] && fail 'macOS did not accept the helper. Restart the Mac and run this again.'; sleep 1; done
elif command -v systemctl >/dev/null && systemctl --user show-environment >/dev/null 2>&1; then
  mkdir -p "$UNITS"
  printf '[Unit]\nDescription=YT Download\n\n[Socket]\nListenStream=127.0.0.1:47813\n\n[Install]\nWantedBy=sockets.target\n' > "$UNITS/yt-download.socket"
  printf '[Unit]\nDescription=YT Download helper\n\n[Service]\nExecStart="%s" "%s"\n' "$PYTHON" "${DIR//%/%%}/helper.py" > "$UNITS/yt-download.service"
  systemctl --user daemon-reload
  systemctl --user enable --now yt-download.socket 2>/dev/null
else
  # No systemd: the browser starts the helper with a ytdl: link, as on Windows
  touch "$DIR/link-mode"
  mkdir -p "$(dirname "$DESKTOP")"
  printf '[Desktop Entry]\nType=Application\nName=YT Download\nExec="%s" "%s"\nNoDisplay=true\nMimeType=x-scheme-handler/ytdl;\n' "$PYTHON" "$DIR/helper.py" > "$DESKTOP"
  xdg-mime default yt-download.desktop x-scheme-handler/ytdl
  nohup "$PYTHON" "$DIR/helper.py" >/dev/null 2>&1 &
  sleep 1
fi

# ---------- test it the way the browser will use it ----------

say 'Testing it (the first time can take a minute, because macOS or your antivirus scans the new files)'
result=$(printf 'X-Key: %s\n' "$KEY" | curl -s --max-time 180 -X POST -H @- --data '' "$URL/check" || true)
if [ -z "$result" ]; then
  if [ "$SYSTEM" = mac ]; then
    say 'The helper could not start. In the settings page that opens, turn on "python3" under Allow in the Background.'
    open 'x-apple.systempreferences:com.apple.LoginItems-Settings.extension'
  fi
  fail 'The helper did not answer. Fix that and run this again.'
fi
bad=$(printf '%s' "$result" | "$PYTHON" -c '
import json, sys
names = {"music": "Saving in Music", "videos": "Saving in Movies or Videos", "ffmpeg": "FFmpeg", "ffprobe": "FFprobe", "deno": "Deno", "engine": "yt-dlp"}
r = json.load(sys.stdin); blocked = ""
for k, label in names.items():
    print("    %-28s %s" % (label, "ok" if not r[k] else "PROBLEM: " + r[k]), file=sys.stderr)
    if r[k]: blocked += k + " "
print(blocked)')
case "$bad" in *music*|*videos*)
  if [ "$SYSTEM" = mac ]; then
    say 'macOS blocks saving files. In the settings page that opens, find "python3" and turn on the folders.'
    open 'x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders'
  fi ;;
esac
[ -z "${bad// /}" ] || fail 'Fix the lines marked PROBLEM and run this again.'

# ---------- add the button ----------

say 'Looking for OrangeMonkey'
say "$("$PYTHON" "$DIR/helper.py" --managers)"

"$PYTHON" -c 'import secrets; print(secrets.token_hex(16))' > "$DIR/pair.txt"
PAGE="$URL/setup/$(cat "$DIR/pair.txt")/"
if [ "$SYSTEM" = mac ]; then open -a 'Brave Browser' "$PAGE" 2>/dev/null || open "$PAGE"
else (brave-browser "$PAGE" || brave "$PAGE" || xdg-open "$PAGE") >/dev/null 2>&1 & fi
printf '\n'
say 'Done. Finish in the browser page that just opened. If it did not open, go to:'
say "$PAGE"
