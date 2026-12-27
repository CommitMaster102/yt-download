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
VERSION = '3.3.1'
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
    os.chdir(DIR)  # so it does not hold on to the folder it was started from
    if '--managers' in sys.argv:
        print(managers_text())
        sys.exit(0)
    if '--update' in sys.argv or '--deno' in sys.argv:
        trouble = update() if '--update' in sys.argv else get_deno()
        if trouble:
            print(trouble)
        sys.exit(1 if trouble else 0)
    asyncio.run(main())
