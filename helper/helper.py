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
VERSION = '3.5.3'
MAC = sys.platform == 'darwin'
DIR = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.join(DIR, 'cache')
IDLE_LIMIT = 300
LIST_LIMIT = 60  # a feed can go on forever, so reading ends when no button asks for more
PROBE_LIFE = 3600  # the links a site gives stay good for hours
PROBE_KEEP = 20    # small on purpose: about 4 KB of memory and one small file each
GITHUB = 'https://github.com/'
API = 'https://api.github.com/repos/'
TOOL, TOOL_ZIP, ENGINE = 'CommitMaster102/yt-download', 'yt-download.zip', 'yt-dlp/yt-dlp'
YTDLP = GITHUB + ENGINE + '/releases/latest/download/'
DENO = 'https://github.com/denoland/deno/releases/latest/download/'
SOUNDS = ('sound', 'mp3', 'm4a', 'opus', 'flac', 'wav')
FORCED = {'h264': 'h264', 'h265': 'hevc', 'av1': 'av1'}
# The short name of each language and the long one that MP4 files need, as in yt-dlp. The same list is in helper.cs.
LANGUAGES = ('aaaarababkaeaveafafrakakaamamhanargararaasasmavavaayaymazazebabakbebelbgbulbhbihbibisbmbambnbenbobodbrbrebsboscacat'
             'cechechchacocoscrcrecscescuchucvchvcycymdadandedeudvdivdzdzoeeeweelellenengeoepoesspaetesteueusfafasfffulfifinfjfij'
             'fofaofrfrafyfrygaglegdglaglglggngrngugujgvglvhahauhehebiwhebhihinhohmohrhrvhthathuhunhyhyehzheriainaidindinindieile'
             'igiboiiiiiikipkioidoisislititaiuikujajpnjvjavkakatkgkonkikikkjkuakkkazklkalkmkhmknkankokorkrkaukskaskukurkvkomkwcor'
             'kykirlalatlbltzlgluglilimlnlinlolaoltlitlulublvlavmgmlgmhmahmimrimkmkdmlmalmnmonmrmarmsmsamtmltmymyananaunbnobndnde'
             'nenepngndonlnldnnnnononornrnblnvnavnynyaocociojojiomormororiososspapanpeperpipliplpolpspusptporququermrohrnrunroron'
             'rurusrwkinsasanscsrdsdsndsesmesgsagsisinskslkslslvsmsmosnsnasosomsqsqisrsrpsssswstsotsusunsvsweswswatatamteteltgtgk'
             'ththatitirtktuktltgltntsntotontrturtstsotttattwtwitytahuguigukukrururduzuzbvevenvivievovolwawlnwowolxhxhoyiyidjiyid'
             'yoyorzazhazhzhozuzul')

os.environ['PATH'] = os.pathsep.join([os.path.join(DIR, 'bin'), os.environ.get('PATH', ''), '/opt/homebrew/bin', '/usr/local/bin',
                                      '/usr/bin', '/bin', os.path.expanduser('~/.deno/bin'), '/home/linuxbrew/.linuxbrew/bin'])


class Problem(Exception):
    pass


class NoAnswer(Problem):
    """GitHub could not be reached."""


class Pause(Problem):
    """Why a download stops before its end while its files stay. When the connection is lost it goes on by itself, otherwise you decide."""

    def __init__(self, why, lost):
        super().__init__(why)
        self.lost = lost


class Probe:
    def __init__(self, folder):
        self.folder, self.at = folder, time.monotonic()
        self.items, self.error, self.ms, self.users, self.task = [], None, 0, 0, None
        self.cut = ''  # why only the first videos of a playlist are here
        self.login = False  # it did not work without your login
        self.waiting, self.asked = 0, time.monotonic()  # requests that wait for an answer, and when the last answer was given


class Job:
    # What the button asks for. A button that is older or wants nothing special leaves out everything after the title.
    ASKED = ('url', 'index', 'format', 'style', 'title', 'from', 'to', 'subs', 'beside', 'cover', 'chapters')

    def __init__(self, number, asked):
        self.id, self.asked = number, asked
        self.url, self.index, self.format, self.style, self.title = (asked[k] for k in self.ASKED[:5])
        self.begin, self.end = (float(asked[k] or 0) for k in ('from', 'to'))  # an end of 0 is the end of the video
        self.missing = self.note = ''
        self.state, self.file, self.error, self.how = 'waiting', '', '', ''
        self.base = self.done = self.total = self.speed = self.part = self.pace = 0
        self.site = self.start = self.download = self.convert = self.all = 0
        self.cancelled = self.had = False
        self.proc = self.task = None
        self.temp = self.source = ''  # the folder with its files until it is done, and which file of the site they come from
        self.best = self.stopped = 0  # the most that arrived so far, and since when it waits for Continue, in seconds since 1970
        self.tries = 0  # runs in a row that brought nothing new
        self.resumed = self.skip = self.over = False  # it went on from its files, it may leave out pieces that the site does not have, and it already started over
        self.own = self.format not in SOUNDS and (self.style in FORCED or bool(self.begin or self.end))  # our own FFmpeg makes the final file

    @property
    def ended(self):
        return self.state in ('done', 'error', 'cancelled')

    @property
    def active(self):
        return not self.ended and self.state != 'interrupted'

    def arrived(self, size):
        self.done = max(self.done, size)
        if self.done > self.best:
            self.best, self.tries = self.done, 0


probes = collections.OrderedDict()  # oldest first
jobs = []
gpu = {}
sized = None  # whether FFmpeg can ask for a file in small pieces, once somebody needed to know
dashes = None  # and whether it can read DASH
pick_task = None  # Python forgets a task that nobody holds
picking = pick_problem = ''  # the folder that the open window is for, and what went wrong with the last one
running = set()  # every child process, so none is left behind
converters = update_lock = None
downloading = converting = 0  # how many downloads ask the site, and how many wait for FFmpeg or use it
forgotten = 0  # finished downloads that are not in the list anymore
step = trouble = ''  # what an update does now, and what went wrong with it
looking = update_task = None
restarting = False  # the new version waits, so no more downloads start here
doors = []  # the sockets that we listen on. The new version takes them over
next_job = 1
open_requests = 0
last_use = time.monotonic()
paired = 'no'  # 'old': a button of another version answered, 'yes': this version did
key = ''


# ---------- child processes ----------

async def run(program, args, low=False):
    line = (['nice', '-n', '10'] if low else []) + [program] + args
    begin = asyncio.ensure_future(asyncio.create_subprocess_exec(
        *line, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, limit=16 << 20, cwd=DIR, start_new_session=True,
        env=dict(os.environ, TMPDIR=CACHE)))  # yt-dlp copies the login of a browser there, and nothing of it may stay when it is ended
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


async def finish(p, on_line, on_error=lambda text: None):
    """Reads both outputs until the program ends. Returns the exit code and the error text."""
    err = []

    async def errors():
        size = 0
        async for raw in p.stderr:
            if size < 4000:
                err.append(raw.decode('utf-8', 'replace'))
                size += len(raw)
            on_error(raw.decode('utf-8', 'replace'))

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


def one_line(title):
    """A title of a site can hold line breaks, or be as long as a book."""
    return re.sub('[\x00-\x1f\x7f\u2028\u2029]+', ' ', str(title or ''))[:300]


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
    host = u.hostname.lower().rstrip('.')  # "localhost." is the same as "localhost"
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
    if p and not (p.task.done() and (p.error or p.cut)) and time.monotonic() - p.at < PROBE_LIFE:
        probes.move_to_end(name)
        return p
    if p:
        del probes[name]
        drop(p)
    if whole_list:  # a playlist can have thousands of videos, so only the newest one is remembered
        for old in [k for k in probes if k.startswith('L ') and probes[k].task.done()]:
            drop(probes.pop(old))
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
    await ask_site(p, url, whole_list)
    if p.error:
        said, chosen = p.error, read_settings()
        p.error, closed = without_advice(said), needs_login(said)
        if closed and chosen.get('login') and chosen.get('from'):
            p.error, p.login = None, True
            await ask_site(p, url, whole_list)
            if p.error:
                p.error = 'With your login: ' + without_advice(p.error)
        elif closed and chosen.get('login'):
            p.error = p.error.rstrip('.') + '. To try it with your login, choose where that comes from in the settings'
        elif closed and ('--cookies' in said or 'HTTP Error' not in said):  # an HTTP error can have many reasons
            p.error = p.error.rstrip('.') + '. You can allow your login for such videos in the settings'
    p.ms = int((time.monotonic() - began) * 1000)
    release(p)


async def ask_site(p, url, whole_list):
    copy = ''
    try:
        os.makedirs(p.folder, exist_ok=True)
        mix = 'list=RD' in url
        login, copy = login_args(p) if p.login else ([], '')
        proc = await run(engine(), login + (['--lazy-playlist'] if whole_list else []) + [  # gives each video as soon as it is known. A playlist never ends for some channels
            '--ignore-config', '--encoding', 'utf-8', '--no-warnings', '--flat-playlist',
            '--yes-playlist' if whole_list else '--no-playlist', '--playlist-items', ('1:25' if mix else '1:') if whole_list else '1:50',
            '--socket-timeout', '15', '--no-simulate', '--skip-download', '--write-info-json', '--no-write-playlist-metafiles',
            '--extractor-args', 'youtube:formats=dashy',  # splits YouTube files into pieces, so several can download at once
            '-o', 'infojson:' + p.folder.replace('%', '%%') + '/%(video_autonumber)s.%(ext)s',
            '--print', '%(video_autonumber)s\t%(.{id,title,duration,thumbnail,webpage_url,url,ie_key,extractor_key,live_status,playlist_count})j\t'
                       '%(formats.:.{height,width,fps,ext,filesize,filesize_approx,vcodec,acodec})j\t%(subtitles)l\t%(automatic_captions)l',
            '--', url])

        def line(text):
            c = text.split('\t')
            if len(c) == 5 and c[1].startswith('{'):
                subs, auto = ([k for k in names.split(', ') if re.match(r'^[\w-]+$', k) and k not in ('NA', 'live_chat', 'rechat')] for names in c[3:])
                # YouTube translates its automatic subtitles into every language. Only the ones of the spoken language are useful.
                p.items.append((c[0], c[1], c[2] if c[2].startswith('[') else '[]', subs, [k for k in auto if k.endswith('-orig')] or auto))

        reading, had, news = asyncio.ensure_future(finish(proc, line)), 0, time.monotonic()
        while not (await asyncio.wait([reading], timeout=1))[0]:
            now = time.monotonic()
            if len(p.items) > had:
                had, news = len(p.items), now  # a long playlist still arrives
            why = ('The site took more than 90 seconds to answer' if now - news > 90
                   else 'Nobody waited for the rest' if whole_list and not p.waiting and now - p.asked > LIST_LIMIT else '')
            if why:
                reading.cancel()
                raise Problem(why)
        code, err = await reading
        if not p.items:
            p.error = clean_error(err, 'No video found on this page')
        elif whole_list and code:
            p.cut = clean_error(err, 'The site stopped answering')
    except (Problem, OSError, ValueError) as e:  # ValueError: a line without an end
        why = getattr(e, 'strerror', '') or str(e)
        if whole_list and p.items:
            p.cut = why
        else:
            p.error = why
    finally:
        remove(copy)


def remove(path):
    if path and os.path.exists(path):
        os.remove(path)


async def wait_for_more(p, start):
    """Until there are videos after the first `start`, or the lookup ended.

    Not longer than 20 seconds, because Chrome ends an extension that waits 30 seconds for an answer. The button asks again.
    """
    last = -1
    for _ in range(400):
        if (await asyncio.wait([p.task], timeout=0.05))[0]:
            return
        if len(p.items) > start and (len(p.items) == last or len(p.items) >= start + 500):  # a site gives about 100 at once
            return
        last = len(p.items)


# ---------- login ----------

def needs_login(error):
    """Sites say it in many ways. It decides only whether your login is tried, and only when you switched that on."""
    words = re.sub(r'https?://\S+', '', error)  # a link can hold such a word too
    return not is_lost(error) and bool(re.search('--cookies|sign in|log-?in|logged|log in|members|private|registered|subscri|authenticat|HTTP Error 40[13]', words, re.I))


def without_advice(error):
    return re.sub(r'\.? *Use --.*', '', error)  # yt-dlp's advice is for its own command line


def login_browsers():
    """The browsers here whose login yt-dlp can read. Only looks whether the folder exists. helper.cs has the list for Windows.

    Safari is not one of them, because macOS shows its files only to programs with Full Disk Access.
    """
    home = os.path.expanduser('~')
    config = os.path.join(home, 'Library/Application Support') if MAC else os.environ.get('XDG_CONFIG_HOME') or os.path.join(home, '.config')
    fox = [os.path.join(config, 'Firefox/Profiles')] if MAC else [os.path.join(config, 'mozilla/firefox')] + [os.path.join(home, place) for place in (
        '.mozilla/firefox', '.var/app/org.mozilla.firefox/config/mozilla/firefox', '.var/app/org.mozilla.firefox/.mozilla/firefox', 'snap/firefox/common/.mozilla/firefox')]
    return (['Firefox'] if any(map(os.path.isdir, fox)) else []) + [
        name for name, mac, linux in BROWSERS if name in ('Brave', 'Chrome', 'Edge', 'Vivaldi', 'Opera', 'Chromium') and os.path.isdir(os.path.join(config, mac if MAC else linux))]


def login_args(p):
    """yt-dlp also writes into the file that it gets. So it gets a copy, and the file that you chose never changes. Delete the copy when yt-dlp has ended."""
    now = read_settings()
    source, file = now.get('from'), now.get('cookies') or ''
    if source != 'file':
        return ['--cookies-from-browser', source], ''
    if not os.path.isfile(file):
        raise Problem('The file %s is gone. Choose another one in the settings' % file)
    copy = os.path.join(p.folder, 'login-' + secrets.token_hex(6))
    shutil.copyfile(file, copy)
    return ['--cookies', os.path.relpath(copy, DIR)], copy  # without our folder, because yt-dlp replaces $NAME in a path


def forget_logins():
    """What a site answered to your login holds it too, and yt-dlp would send it again. So these answers go when you change the login or switch it off."""
    for name in [k for k, p in probes.items() if p.login]:
        drop(probes.pop(name))


# ---------- downloading ----------

def start_job(f):
    """One download, or with "items" many of them with the same choices: [["link", "index", "title"], ...]"""
    global next_job
    asked = {k: f.get(k, '') for k in Job.ASKED}
    fmt = asked['format']
    if asked['style'] != 'plays' and asked['style'] not in FORCED:
        asked['style'] = 'small'
    if fmt not in SOUNDS and fmt != 'best' and not (re.match(r'^\d{3,4}$', fmt) and 144 <= int(fmt) <= 4320):
        raise Problem('Unknown format')
    if not all(re.match(r'^(\d{1,6}(\.\d{1,3})?)?$', asked[k]) for k in ('from', 'to')) or asked['to'] and float(asked['to']) <= float(asked['from'] or 0):
        raise Problem('The end of the part has to be after its start')
    if not re.match(r'^([\w-]{1,40}(,[\w-]{1,40}){0,99})?$', asked['subs'], re.ASCII):
        raise Problem('Unknown subtitles')

    one = not f.get('items')
    items = [[asked['url'], asked['index'], asked['title']]] if one else json.loads(f['items'])
    unfinished = {same(j.asked): j for j in jobs if not j.ended}
    added, known, first = [], [], 0
    for url, index, title in items:
        mine, problem = {**asked, 'url': url or '', 'index': index or '', 'title': one_line(title)}, ''
        try:
            check_url(mine['url'])
            if not re.match(r'^[0-9]{0,6}$', mine['index']):
                raise Problem('Unknown video')
        except (Problem, ValueError) as e:
            if one:
                raise
            problem = str(e)  # one bad link must not stop a playlist
        job = unfinished.get(same(mine))
        if job:
            known.append(job)  # a double click must not download the same thing twice
        else:
            job = Job(next_job, mine)
            next_job += 1
            jobs.append(job)
            if problem:
                job.state, job.error = 'error', problem
            else:
                added.append(job)
                unfinished[same(mine)] = job
        first = first or job.id
    remember(added)
    go_on(known)
    start_next()
    return first


def same(asked):
    return tuple(asked[k] for k in Job.ASKED if k != 'title')


def start_next():
    """Starts waiting downloads, three at a time. Asking a site about 200 songs at once would get you blocked.

    While 8 wait for FFmpeg, the ones that need it too stay in the queue. Or a long playlist would fill the disk with files that are not converted yet.
    """
    global downloading
    for job in jobs:
        if downloading >= 3 or restarting:
            return
        if job.state == 'waiting' and not (job.own and converting >= 8):
            job.state = 'reading'
            downloading += 1
            job.task = asyncio.ensure_future(work(job))


async def work(job):
    global downloading, converting, last_use, forgotten
    slot = [True]  # until it converts
    try:
        while True:
            try:
                if not await run_job(job, slot):
                    break
            except Pause as p:
                if not p.lost or not await wait_for_site(job):
                    job.state, job.error, job.stopped = 'interrupted', 'The connection was lost again and again' if p.lost else str(p), time.time()
                    remember([job])
                    break
    except asyncio.CancelledError:
        job.state = 'cancelled'
    except Problem as e:
        job.state, job.error = 'error', str(e)
    except Exception as e:  # never leave a download stuck without a reason
        job.state, job.error = 'error', '%s: %s' % (type(e).__name__, e)
    finally:
        if job.ended:
            forget([job])
        if slot[0]:
            downloading -= 1
        else:
            converting -= 1
        last_use = time.monotonic()
        # The newest 300 stay in the list. The ones that failed stay longer.
        old = sorted((j for j in jobs if j.ended), key=lambda j: j.state == 'error')
        for j in old[:max(0, len(old) - 300)]:
            jobs.remove(j)
            forgotten += j.state == 'done'
        start_next()


def is_lost(error):
    return 'HTTP Error' not in error and bool(re.search(
        r'TransportError|Failed to (resolve|establish)|timed out|Connection (aborted|reset|refused|broken)|more expected|(WinError 1[01]0|Errno 1[01])\d|unreachable|RemoteDisconnected|EOF occurred|took more than', error))


async def wait_for_site(job):
    """After the connection was lost. Says when to try again: as soon as the site can be reached, and every minute anyway, because a proxy can hide it.

    When the site can be reached but 5 runs in a row bring nothing new, it is not the connection, and you decide.
    """
    job.state = 'offline'
    u = urlsplit(job.url)
    for _ in range(20):
        try:
            _, writer = await asyncio.wait_for(asyncio.open_connection(u.hostname, u.port or (443 if u.scheme == 'https' else 80)), 3)
            writer.close()
            break
        except (OSError, asyncio.TimeoutError):
            await asyncio.sleep(3)
    else:
        return True
    job.tries += 1
    if job.tries > 5:
        return False
    await asyncio.sleep(1 << job.tries)
    return True


async def run_job(job, slot):
    """Downloads and converts. Its files stay in job.temp when it stops, so that the next run goes on from them.

    Returns True to run it again at once, because the links of the site do not work anymore.
    """
    global downloading, converting
    probe, way = None, ''
    began = time.monotonic()

    def now():
        return int((time.monotonic() - began) * 1000)

    try:
        final = ''
        sound, forced = job.format in SOUNDS, job.format not in SOUNDS and job.style in FORCED
        part, own = bool(job.begin or job.end), job.own
        home = os.path.dirname(job.temp) or folder(sound)  # before the site is asked, because without its drive a long playlist would ask for every video
        if not os.path.isdir(home):
            raise Pause('The folder %s is gone. Connect its drive, then continue' % home, False)
        job.state = 'reading'
        probe = get_probe(job.url, False)
        probe.users += 1
        await asyncio.shield(probe.task)
        job.site = now()
        if probe.error:
            raise Pause(probe.error, True) if is_lost(probe.error) else Problem(probe.error)
        index = job.index or probe.items[0][0]
        info = os.path.join(probe.folder, index + '.info.json')
        # Plain sites have no real ids: two different videos can both be called "video". A short code from the link keeps them apart.
        name, length, subs = '%(id).40B', 0, []
        for i, about, _, manual, auto in probe.items:
            if i != index:
                continue
            about = json.loads(about)
            if about.get('extractor_key') in ('Generic', 'HTML5MediaEmbed'):
                name = hashlib.sha256((job.url + '#' + index).encode()).hexdigest()[:8]
            length = about.get('duration') or 0
            if not sound:
                subs, job.missing = find_subtitles(job.asked['subs'], manual, auto)
        if part:
            if length and job.begin >= length:
                raise Problem('The part starts after the end of the video')
            length = min(job.end or length, length or job.end) - job.begin
            name += '] ' + stamp(job.begin) + '-' + (stamp(job.end) if job.end else 'end')
        else:
            name += ']'
        # Every download has its own folder on the same drive, so finished files move instantly. yt-dlp never writes outside of it.
        if not job.temp:
            job.temp = os.path.join(home, '.yt-download-' + secrets.token_hex(8))
            remember([job])
        temp, source = job.temp, os.path.join(job.temp, 'source')
        job.resumed = os.path.isdir(temp)
        os.makedirs(temp, exist_ok=True)
        kept = remove_unsure(temp, sound)
        # yt-dlp makes every name fit for Windows, also the one of your folder: "What?" becomes "What#", which is another folder. So it gets a link.
        way = os.path.join(CACHE, os.path.basename(temp))
        if not os.path.islink(way):
            os.makedirs(CACHE, exist_ok=True)
            os.symlink(temp, way)
        args = ['--ignore-config', '--encoding', 'utf-8', '--no-warnings', '--no-playlist', '--newline', '--progress', '--no-simulate',
                '--socket-timeout', '15', '--windows-filenames', '--no-mtime', '-N', '8', '--extractor-args', 'youtube:formats=dashy',
                '--progress-delta', '0.2',
                '--progress-template', 'download:P|%(progress.status)s|%(progress.downloaded_bytes)s|%(progress.total_bytes,progress.total_bytes_estimate)s|%(progress.speed)s'
                                       '|%(progress.fragment_index)s|%(progress.fragment_count)s',
                '--progress-template', 'postprocess:C|%(progress.status)s',
                # JSON, because a site can put a line break or a "|" into the title and the format, and then it would write our lines
                '--print', 'before_dl:N|%(.{title,filesize,filesize_approx,format_id,filename})j', '--print', 'after_move:F|%(filepath)s',
                '-P', 'home:' + os.path.join(way, 'source'), '-P', 'temp:' + way,
                '-o', '%(title).150B [' + name + ('' if sound else '%(height& {}p|)s' + ('' if forced else '%(vcodec& {}|).5s')) + '.%(ext)s']
        # The pieces of a video stay until all are joined, so that they can be joined again. Without "force" it does not repair a file
        # that was finished in an earlier run.
        args += ['--keep-fragments', '--fixup', 'force']
        # yt-dlp leaves out pieces that it cannot get. After a lost connection the video would have a hole.
        if not job.skip:
            args.append('--abort-on-unavailable-fragments')
        picked = pick_format(job, forced, part)
        without = part and not is_youtube(job.url) and not await reads_dash()  # the links of YouTube go to FFmpeg directly
        if without:
            picked[1] = re.sub(r'[^+/]+', r'\g<0>[protocol!*=dash]', picked[1]) + '/' + picked[1]
        args += picked
        if part:
            args += await pick_part(job, sound)
        chapters = []
        if not sound and job.asked['chapters']:
            # yt-dlp does not move the chapters when it takes only a part, so that is done here
            args += ['--print', 'before_dl:H|%(chapters)j'] if part else ['--embed-chapters']
        # Reuse what the lookup already learned, so the site is not asked twice.
        what = ['--load-info-json', info] if os.path.exists(info) else ['--playlist-items', index, '--', job.url]
        extras = []
        if sound and job.asked['cover'] and job.format != 'wav':  # WAV has no place for a picture
            extras = ['--embed-thumbnail', '--convert-thumbnails', 'jpg']
        elif subs:
            extras = ['--write-subs', '--write-auto-subs', '--sub-langs', ','.join(subs), '--sub-format', 'srt/vtt/best']
            if own or job.asked['beside']:
                extras += ['--convert-subs', 'srt']
            else:  # WebM only takes VTT, and the other types take it too
                extras += ['--convert-subs', 'vtt', '--embed-subs', '--compat-options', 'no-keep-subs']

        t = {}

        def line(text):
            nonlocal final, chapters, kept
            c = text.split('|')
            if part and text.startswith('total_size='):  # FFmpeg downloads parts, and tells how far it is
                t['size'] = number(text[11:])
            elif part and text.startswith('out_time_us='):
                t['last'] = now()
                t['first'] = t['first'] or t['last']
                job.state = 'downloading'
                job.arrived(t['size'])
                t['reached'] = max(t['reached'], number(text[12:]) / 1e6)
                share = min(1, t['reached'] / length) if length > 0 else 0
                job.total = job.done / share if share > 0 else 0
                job.speed = job.done * 1000 / max(1, t['last'] - t['first'])
            if len(text) < 2 or text[1] != '|':
                return
            if c[0] == 'H':
                chapters = json.loads(text[2:]) if text[2:3] == '[' else []
            elif c[0] == 'F':
                job.file = text[2:]
            elif c[0] == 'N':
                d = json.loads(text[2:])
                size = d.get('filesize')
                t['ready'], t['whole'] = now(), str(d.get('filesize_approx') if size is None else size)
                job.total = 0 if part else number(t['whole'])
                job.title = one_line(d.get('title')) or job.title
                file = os.path.basename(d['filename'])
                base, end = os.path.splitext(os.path.join(home, file))
                if own:  # only MP4 can start a part exactly where you want it, the others start at the last full picture before that
                    ends = ['.webm' if job.style == 'av1' and not part else '.mp4']
                else:  # the type is not known yet when the sound is copied as it is
                    ends = ['.opus', '.m4a', '.mp3', '.ogg', '.flac'] if job.format == 'sound' else ['.' + job.format] if sound else [end, '.mp4']
                here = [base + (' ' + job.style.upper() if forced else '') + e for e in ends]
                final = next(filter(os.path.exists, here), here[0])
                comes_from = '|'.join([str(d.get('format_id')), t['whole'], file])
                # With subtitles the file is made again, because the one you have may not hold them
                if not subs and os.path.exists(final):
                    t['had'] = True
                    kill(proc)
                elif job.source and job.source != comes_from:
                    t['other'] = True
                    kill(proc)
                elif not job.source:
                    job.source = comes_from
                    remember([job])
            elif c[0] == 'P' and len(c) > 4 and t['ready']:  # before that it only gets subtitles
                t['last'] = now()
                t['first'] = t['first'] or t['last']
                job.state = 'downloading'
                got, whole = number(c[2]), number(c[3])
                if c[1] == 'finished':
                    kept = 0  # it tells the whole size now
                job.arrived(job.base + kept + got)
                # While 8 pieces arrive at once, yt-dlp guesses a size that is several times too high. It also does not count the
                # pieces of an earlier run. So this counts the pieces: the complete ones, and half of each that is on its way.
                count = number(c[6]) if len(c) > 6 else 0
                if count:
                    whole = 0 if number(t['whole']) else (kept + got) * count / (number(c[5]) + min(8, count - number(c[5])) / 2)
                whole = max(whole, kept + got)
                job.total = job.done if part else max(job.total, job.base + whole) if number(t['whole']) else job.base + whole
                job.speed = number(c[4]) or job.speed
                if c[1] == 'finished':
                    job.base += max(got, whole)

        def error(text):
            if text.startswith('C|'):  # yt-dlp tells this here
                if t['first'] and job.state != 'converting':
                    job.state = 'converting'
                    for name in os.listdir(temp):  # now the pieces only take space
                        if '.part-Frag' in name:
                            os.remove(os.path.join(temp, name))
            elif 'unable to continue' in text:
                kill(proc)  # it would still try all other pieces, which can take an hour without a connection

        while True:
            t.update(ready=0, first=0, last=0, size=0, reached=0, whole='', had=False, other=False)
            job.base = job.done = job.total = job.speed = 0
            job.state = 'starting'
            started = now()
            login, copy = login_args(probe) if probe.login and read_settings().get('login') else ([], '')
            try:
                job.proc = proc = await run(engine(), login + args + extras + what)
                code, err = await finish(proc, line, error)
            finally:
                remove(copy)
            job.proc = None
            if t['other']:
                # The site gives another file than the one that is half here, and the two must not be mixed
                shutil.rmtree(temp, ignore_errors=True)
                os.makedirs(temp, exist_ok=True)
                job.source, job.best, job.resumed, kept = '', 0, False, 0
                continue
            if code == 0 or t['had']:
                break
            optional = bool(extras and re.search('rocessing:|subtitles', err))  # it is about the picture or the subtitles
            if is_lost(err) and not (optional and job.tries > 1):
                raise Pause(clean_error(err, 'The connection was lost'), True)
            if optional:
                # A picture or subtitles that the site does not give must not cost you the download
                extras, subs = [], []
                job.note = 'Without a cover, because the picture of this video cannot be used' if sound else 'Without subtitles, because the site did not give them'
                continue
            if t['first'] and 'HTTP Error 4' in err:
                if job.tries == 0:
                    # The links of a site stop working after some hours, for example while the PC sleeps. New ones go on at the same place.
                    job.tries += 1
                    if probes.get('P ' + job.url) is probe:
                        drop(probes.pop('P ' + job.url))
                    return True
                if not job.skip and 'unable to continue' in err and not is_youtube(job.url):
                    job.skip = True
                    job.note = 'The site does not have every piece of this video, so it can jump'
                    return True
            if job.resumed and not job.over:
                job.over, job.source, job.best = True, '', 0  # maybe it is because of the old files, so start over once
                shutil.rmtree(temp, ignore_errors=True)
                return True
            break
        if code == 0 and part and length > 0 and 0 < t['reached'] < length - 1.5 and job.tries < 2:
            shutil.rmtree(source, ignore_errors=True)  # FFmpeg ends without an error when the connection is lost, so yt-dlp calls the short file finished
            raise Pause('The connection was lost', True)
        end = now()
        job.had = t['had']
        first, last = t['first'] or end, t['last'] or end
        job.start = (t['ready'] or first) - started   # yt-dlp starting up
        job.site += first - (t['ready'] or first)     # the site making us wait (YouTube does this on purpose)
        job.download, job.convert = last - first, end - last
        if t['had']:
            job.file = final
            job.state = 'done'
            return False
        if code != 0 and without and 'code 183' in err:  # invalid data
            raise Problem('The part cannot be taken, because the FFmpeg on this computer cannot read what this site sends. Download the whole video instead')
        if code != 0 or not job.file:
            raise Problem(without_advice(clean_error(err, 'The download stopped (code %s)' % code)))
        job.done = job.total
        if not own:
            for name in os.listdir(source):  # subtitles can lie next to the video
                os.replace(os.path.join(source, name), os.path.join(home, name))
            job.file = os.path.join(home, os.path.basename(job.file))
            job.state = 'done'
            return False
        job.state = 'converting'
        if not forced:
            final = os.path.splitext(final)[0] + os.path.splitext(job.file)[1]
        slot[0] = False  # let the next download start while this one converts
        downloading -= 1
        converting += 1
        start_next()
        async with converters:
            await convert(job, final, temp, subs, chapters, length if part else 0)
        job.file = final
        job.convert = now() - last
        job.state = 'done'
        return False
    finally:
        kill(job.proc)
        job.proc = None
        job.all = now()
        if os.path.islink(way):
            os.unlink(way)
        if probe:
            release(probe)


def remove_unsure(temp, sound):
    """Before a download goes on: removes what may be only half there, although it does not look like it. Returns the size of the pieces that are here."""
    kept = 0
    names = [n for n in os.listdir(temp) if os.path.isfile(os.path.join(temp, n))]
    for name in names:
        file = os.path.join(temp, name)
        base, end = os.path.splitext(file)
        end = end.lower()
        if '.part-Frag' in name:
            if os.path.exists(file[:file.rindex('.part-Frag')]):
                os.remove(file)  # all of them are in there
            elif end != '.part':
                kept += os.path.getsize(file)
            continue
        # yt-dlp joins the pieces of a video while others still arrive, and notes how far it is. That note can be wrong when it was ended,
        # and then the video would have a hole. So they are always joined again.
        if end == '.part' and name[:-5] + '.ytdl' not in names and not any(n.startswith(name + '-Frag') for n in names):
            continue
        # Converted files get their final name before they are finished. The one they are made from is still next to them.
        sure = (end in ('.webm', '.mkv') or end == '.mp4' and not os.path.exists(base + '.webm') and not os.path.exists(base + '.mkv')
                or not sound and end in ('.m4a', '.mp3', '.ogg', '.opus', '.aac', '.ts', '.flv', '.mov'))
        if not sure:
            os.remove(file)
    return kept


# ---------- the list on disk ----------

# Every download that is not done has a line in downloads.txt, so that it survives a restart. A later line with the same number replaces
# it, and a line with nothing but the number removes it. So each change is one short line at the end. helper.cs writes the same.
# The line break comes first, so that half a line, from a full disk, does not damage the next one.
LIST = os.path.join(DIR, 'downloads.txt')


def remember(some, ended=False, file=LIST):
    if not some and file == LIST:
        return True
    lines = ['\n' + json.dumps({'id': j.id} if ended else {'id': j.id, **j.asked, 'title': j.title, 'temp': j.temp, 'source': j.source, 'stopped': round(j.stopped)},
                               ensure_ascii=False, separators=(',', ':')) for j in some]
    try:
        with open(file, 'a', encoding='utf-8', errors='replace') as f:
            f.write(''.join(lines))
        return True
    except OSError:
        return False  # without this line the download still works. It only does not survive a restart


def read_list(updated=False):
    """What an earlier helper did not finish. It waits for Continue. Only after an update, what was in the queue goes on by itself."""
    global next_job
    if not os.path.exists(LIST):
        return
    found = {}
    with open(LIST, encoding='utf-8', errors='replace') as f:
        for text in f:
            try:
                d = json.loads(text)
                number = int(d['id'])
                if 'url' in d:
                    check_url(d['url'])
                    d['stopped'] = round(d.get('stopped') or 0)
                    found[number] = Job(number, {k: str(d.get(k) or '') for k in Job.ASKED}), d
                else:
                    found.pop(number, None)
            except Exception:
                continue  # half a line, because the computer lost power
    for number, (job, d) in sorted(found.items()):
        if is_ours(str(d.get('temp') or '')):
            job.temp, job.source = d['temp'], str(d.get('source') or '')
            # Programs of a helper that was ended by force can still be running here. Two of them must not write into the same file.
            if shutil.which('pkill'):
                subprocess.run(['pkill', '-9', '-f', os.path.basename(job.temp).replace('.', '[.]')], stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            job.done = size_of(job.temp)
        if updated and not d['stopped']:
            job.done = 0
        else:
            job.stopped = d['stopped'] or time.time()
            job.state = 'interrupted'
        jobs.append(job)
        next_job = number + 1
    remove(LIST + '.new')
    if remember(jobs, file=LIST + '.new'):  # one line for each again. When the disk is full the old list stays, and it says the same
        os.replace(LIST + '.new', LIST)


def size_of(folder):
    """How much of a download is here. The pieces of a video stay after they were joined, so it counts either them or the joined file."""
    sizes = {}
    for at, _, files in os.walk(folder):
        for f in files:
            both = sizes.setdefault(os.path.join(at, re.sub(r'\.part(-Frag[0-9]+(\.part)?)?$', '', f)), [0, 0])
            try:
                both['.part-Frag' in f] += os.path.getsize(os.path.join(at, f))
            except OSError:
                pass  # it was just deleted
    return sum(max(both) for both in sizes.values())


def is_ours(path):
    """Only folders with such a name are ever deleted."""
    return bool(re.search(r'/\.yt-download-[0-9a-f]{16}$', path))


def forget(some):
    """Downloads that ended. First their lines in the list, so that none comes back when the helper is closed right now, then their files."""
    remember(some, ended=True)
    remove_files(some)


def remove_files(some):
    for j in some:
        for _ in range(5):  # a program that was just ended can still add one file
            if not is_ours(j.temp) or not os.path.exists(j.temp):
                break
            shutil.rmtree(j.temp, ignore_errors=True)


def is_old(j, age):
    return j.state == 'interrupted' and time.time() - j.stopped >= age


def remove_old(old, age):
    """Deletes the files of downloads that nobody continued, and folders that are not in the list, because the computer lost power
    or an older version made them."""
    remove_files(old)
    used = {j.temp for j in list(jobs)}
    chosen = read_settings()
    for place in {usual_folder(True, False), usual_folder(False, False), chosen.get('music') or '', chosen.get('videos') or ''}:
        try:
            for name in os.listdir(place) if place else []:
                path = os.path.join(place, name)
                if is_ours(path) and path not in used and os.path.isdir(path) and not os.path.islink(path):
                    last = max(os.path.getmtime(os.path.join(at, f)) for at, _, files in os.walk(path) for f in ['.'] + files)
                    if time.time() - last >= age:
                        shutil.rmtree(path, ignore_errors=True)
        except OSError:
            pass


def which(f):
    return list(jobs) if f.get('id') == 'all' else [find(f)]


def go_on(some):
    some = [j for j in some if j.state == 'interrupted']
    for j in some:
        j.state, j.error, j.stopped, j.done, j.tries = 'waiting', '', 0, 0, 0
    if some:
        remember(some)
        start_next()


def cancel(some, everything=False):
    some = [j for j in some if not j.ended]
    idle = {j for j in some if j.state in ('waiting', 'interrupted')}
    for j in some:
        j.state = 'cancelled'
        if j not in idle:
            j.task.cancel()  # its own task removes the files
    remember(some, ended=True)
    if everything:  # thousands of lines that only say "Cancelled" help nobody
        jobs[:] = [j for j in jobs if j not in idle]
    remove_files(idle)


def find_subtitles(wanted, manual, auto):
    """Which subtitles of this video fit the wanted languages. Returns their names and the languages that it does not have.

    The ones that people made come first, unless "a-" in front of a language asks for the automatic ones. Any kind of
    English fits when yours is not there. The button chooses in the same way.
    """
    found, missing = [], []
    for code in filter(None, wanted.split(',')):
        spoken = code[2:] if code.startswith('a-') else code
        start = spoken.split('-')[0]
        people = [k for k in manual if k == spoken] + [k for k in manual if k.split('-')[0] == start]
        machine = [k for k in (spoken + '-orig', spoken, start + '-orig', start) if k in auto]
        name = next(iter(people + machine if code == spoken else machine + people), None)
        if not name:
            missing.append(code)
        elif name not in found:
            found.append(name)
    return found, ','.join(missing)


def stamp(seconds):
    """A time for a file name, which cannot hold a colon."""
    whole = int(seconds)
    start = '%dh%02dm' % (whole // 3600, whole // 60 % 60) if whole >= 3600 else '%dm' % (whole // 60)
    return start + ('%02d' % (whole % 60)) + ('%.3f' % (seconds - whole)).strip('0').rstrip('.') + 's'


def is_youtube(url):
    return bool(re.match(r'^https?://([\w-]+\.)*(youtube\.com|youtu\.be)/', url))


async def pick_part(job, sound):
    """yt-dlp lets FFmpeg download a part, because FFmpeg can start in the middle of a video."""
    global sized
    out = 'ffmpeg_o:-loglevel error -nostats -progress pipe:1 -strict -2' + (' -copypriorss:a 0' if sound else '')
    args = ['--download-sections', '*%s-%s' % (job.begin, job.end or 'inf'), '--downloader-args', out]
    if sound:
        args.append('--no-embed-chapters')  # they would be at the wrong places
    if is_youtube(job.url):
        # YouTube slows a long request down to about the speed of watching. FFmpeg 8.1 and newer can ask for small pieces instead.
        if sized is None:
            names = []
            await finish(await run('ffmpeg', ['-hide_banner', '-h', 'protocol=http']), names.append)
            sized = any('-request_size' in n for n in names)
        if sized:
            args += ['--downloader-args', 'ffmpeg_i:-request_size 10000000']
    return args


async def reads_dash():
    """DASH is a list of the pieces of a video. Homebrew builds FFmpeg without it, and then it can only take a part from other formats."""
    global dashes
    if dashes is None:
        names = []
        await finish(await run('ffmpeg', ['-hide_banner', '-demuxers']), names.append)
        dashes = any(re.match(r'\s*D\S*\s+dash\s', n) for n in names)
    return dashes


def pick_format(job, forced, part):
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
        kind = ['-S', size + 'hdr:sdr,' + want, '--merge-output-format', 'mp4' if part else 'mkv']
    elif job.style == 'small':
        kind = ['-S', size + 'vcodec:av01,acodec:opus', '--merge-output-format', 'mp4' if part else 'webm/mp4/mkv']
    else:
        kind = ['-S', size + 'vcodec:h264,acodec:aac', '--merge-output-format', 'mp4' if part else 'mp4/mkv', '--remux-video', 'mp4']
    return ['-f', 'bv*+ba/b'] + kind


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


def read_subtitles(job, names, temp, cut):
    """The .srt files that yt-dlp left next to the video, as (file, language). For a part they are moved to its start."""
    base, out = os.path.splitext(job.file)[0], []
    for name in names:
        file = '%s.%s.srt' % (base, name)
        if not os.path.exists(file):
            continue
        if cut:
            with open(file, encoding='utf-8-sig') as f:
                text = cut_subtitles(f.read(), job.begin, cut)
            if not text:
                continue
            with open(file, 'w', encoding='utf-8') as f:
                f.write(text)
        out.append((file, name))
    return out


def cut_subtitles(text, begin, length):
    kept = []
    # First the blocks and then the time in each. One pattern for all of it needs hours when somebody made a subtitle of 300,000 spaces.
    for block in re.split(r'\n[^\S\n]*\n', text.replace('\r\n', '\n')):
        m = re.search(r'^(\d{1,9}):(\d\d):(\d\d)[,.](\d{3}) --> (\d{1,9}):(\d\d):(\d\d)[,.](\d{3})[^\n]*\n', block, re.M)
        if not m:
            continue
        n = [int(x) for x in m.groups()]
        a, b = (n[i] * 3600 + n[i + 1] * 60 + n[i + 2] + n[i + 3] / 1000 - begin for i in (0, 4))
        if b <= 0 or a >= length:
            continue
        times = []
        for t in (max(0, a), min(length, b)):
            ms = int(round(t * 1000))
            times.append('%02d:%02d:%02d,%03d' % (ms // 3600000, ms // 60000 % 60, ms // 1000 % 60, ms % 1000))
        kept.append('%d\n%s --> %s\n%s\n' % (len(kept) + 1, times[0], times[1], block[m.end():].rstrip()))
    return '\n'.join(kept)


def write_chapters(chapters, begin, length, file):
    """Writes the chapters of a part in the format that FFmpeg reads."""
    out = [';FFMETADATA1']
    for c in chapters:
        a, b = max(0, c['start_time'] - begin), min(length, c['end_time'] - begin)
        if a < b:
            out.append('[CHAPTER]\nTIMEBASE=1/1000\nSTART=%d\nEND=%d\ntitle=%s' % (a * 1000, b * 1000, re.sub(r'([\\=;#\n])', r'\\\1', c.get('title') or '')))
    with open(file, 'w', encoding='utf-8') as f:
        f.write('\n'.join(out) + '\n')
    return len(out) > 1


async def convert(job, final, temp, names, chapters, cut):
    """Makes the final file from the one in "source". `cut` is the length of a part, or 0 for a whole video."""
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
    if not found['kind']:
        raise Problem('The part that arrived cannot be read. Maybe the disk is full, or this site only gives whole videos' if job.begin or job.end
                      else 'The file that arrived cannot be read. Maybe the disk is full, or the site sent something else')
    if not found['video']:
        raise Problem('This download has no picture to convert. Pick a sound format instead')
    copy = found['video'] == FORCED.get(job.style, found['video'])
    encoder = '' if copy else card_encoder(job.style)
    card = await has_card(encoder)
    made = os.path.join(temp, 'made' + os.path.splitext(final)[1])
    subs = read_subtitles(job, names, temp, cut)
    inside = [] if job.asked['beside'] else subs
    listed = os.path.join(temp, 'chapters')
    if not cut or not write_chapters(chapters, job.begin, cut, listed):
        listed = ''
    problem = await encode(job, made, found, copy, encoder if card else '', inside, listed)
    if problem and card:  # some videos are too much for the card, the processor can do all of them
        problem = await encode(job, made, found, copy, '', inside, listed)
    if problem:
        raise Problem('Converting failed: ' + problem)
    if names or not os.path.exists(final):
        os.replace(made, final)
    if not inside:
        for file, name in subs:
            os.replace(file, '%s.%s.srt' % (os.path.splitext(final)[0], name))


async def encode(job, made, found, copy, encoder, subs, chapters):
    style, mp4 = job.style, made.endswith('.mp4')
    a = ['-v', 'error', '-nostdin', '-y', '-nostats', '-progress', 'pipe:1', '-i', job.file]
    for file, _ in subs:
        a += ['-i', file]
    if chapters:
        a += ['-i', chapters, '-map_chapters', str(len(subs) + 1)]
    a += ['-map', '0:v:0', '-map', '0:a:0?']
    for i, (_, name) in enumerate(subs):
        a += ['-map', '%d:0' % (i + 1), '-metadata:s:s:%d' % i, 'language=' + long_language(name)]
    if subs:
        a += ['-c:s', 'mov_text' if mp4 else 'webvtt' if made.endswith('.webm') else 'srt']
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
    if style not in FORCED or found['audio'] == ('opus' if style == 'av1' else 'aac'):
        a += ['-c:a', 'copy']
    else:
        a += ['-c:a', 'libopus', '-b:a', '160k', '-ac', '2'] if style == 'av1' else ['-c:a', 'aac', '-b:a', '192k']
    if mp4:
        a += ['-movflags', '+faststart', '-strict', '-2']  # older versions of FFmpeg ask for the last one when the sound is Opus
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


def long_language(name):
    short = name.split('-')[0]
    at = next((i for i in range(0, len(LANGUAGES), 5) if LANGUAGES[i:i + 2] == short), -1)
    return LANGUAGES[at + 2:at + 5] if at >= 0 else short if len(short) == 3 else 'und'


# ---------- requests ----------

def find(f):
    for j in jobs:
        if str(j.id) == f.get('id'):
            return j
    raise Problem('That download is not in the list anymore')


def about(j):
    return {**j.asked, 'id': j.id, 'title': j.title, 'state': j.state, 'error': j.error, 'missing': j.missing, 'note': j.note,
            'how': j.how, 'part': round(j.part, 4), 'pace': j.pace, 'had': j.had, 'resumed': j.resumed, 'done': round(j.done), 'total': round(j.total), 'speed': round(j.speed),
            'ms': {'site': j.site, 'start': j.start, 'download': j.download, 'convert': j.convert, 'total': j.all}}


# A playlist can have thousands of downloads. So this gives at most 50 of each kind, in the order of the panel, and how many there are.
KINDS = ('running', 'interrupted', 'error', 'waiting', 'done', 'cancelled')


def list_jobs():
    kinds = {k: [] for k in KINDS}
    for j in jobs:
        kinds.get(j.state, kinds['running']).append(j)
    for k in ('error', 'done', 'cancelled'):
        kinds[k].reverse()  # of the ones that ended, the newest come first
    counts = {k: len(v) + (forgotten if k == 'done' else 0) for k, v in kinds.items()}
    return {'ok': True, 'counts': counts, 'jobs': [about(j) for v in kinds.values() for j in v[:50]]}


async def handle(path, f):
    global paired, forgotten
    if path == '/ping':
        if paired != 'yes':
            paired = 'yes' if f.get('version') == VERSION else 'old'
        return {'ok': True, 'version': VERSION}
    if path == '/probe':
        p = get_probe(check_url(f.get('url', '')), f.get('list') == '1')
        start = 0
        p.waiting += 1
        try:
            if f.get('from', '').isdigit():
                start = int(f['from'])
                await wait_for_more(p, start)
            else:
                await asyncio.shield(p.task)
        finally:
            p.waiting, p.asked = p.waiting - 1, time.monotonic()
        ended = p.task.done()
        if ended and p.error:
            return {'ok': False, 'error': p.error, 'ms': p.ms}
        items = p.items[start:start + 1000]
        more = not ended or start + len(items) < len(p.items)
        return '{"ok":true,"ms":%d,"more":%s,"cut":%s,"items":[%s]}' % (p.ms, json.dumps(more), json.dumps('' if more else p.cut), ','.join(
            '{"index":"%s","info":%s,"formats":%s,"subs":%s,"auto":%s}' % (*i[:3], json.dumps(i[3]), json.dumps(i[4])) for i in items))
    if path == '/start':
        return {'ok': True, 'id': start_job(f)}
    if path == '/jobs':
        return list_jobs()
    if path == '/continue':
        go_on(which(f))
        return {'ok': True}
    if path == '/cancel':
        cancel(which(f), f.get('id') == 'all')
        return {'ok': True}
    if path == '/clear':
        jobs[:] = [j for j in jobs if not j.ended]
        forgotten = 0
        return {'ok': True}
    if path == '/show':
        show(find(f).file)
        return {'ok': True}
    if path == '/update':
        if f.get('do'):
            return await updates(f['do'])
        problem = await update_engine()  # a button from before 3.5.0 waits for this
        return {'ok': not problem, 'error': problem}
    if path == '/settings':
        return settings(f)
    if path == '/check':
        return await check()
    raise Problem('Unknown request')


async def check():
    """For the setup: tries everything a download needs, from here, because Mac permissions belong to the program that asks."""
    out = {'ok': True}
    for name, sound in (('music', True), ('videos', False)):
        try:
            try_writing(usual_folder(sound))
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
        if not re.match('^[0-9]{1,5}$', size) or int(size) > 65536:
            return
        body = await asyncio.wait_for(reader.readexactly(int(size)), 5)
        code, kind, text = 403, 'application/json', '{}'
        if h.get('host') == '127.0.0.1:%d' % PORT:
            page = setup_page(path) if method == 'GET' else None
            if page:
                code, (kind, text) = 200, page
            elif method == 'POST' and key and hmac.compare_digest(h.get('x-key', '').encode(), key.encode()):  # an empty key.txt must not let everyone in
                code = 200
                try:
                    text = await handle(path, dict(parse_qsl(body.decode('utf-8'), keep_blank_values=True)))
                except Exception as e:  # the button always gets an answer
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
        r = subprocess.run(['curl', '-fsSL', '--retry', '2', '--connect-timeout', '20', '--speed-limit', '1', '--speed-time', '30', '-o', file, url], stdin=subprocess.DEVNULL, stderr=subprocess.PIPE)
        if r.returncode:
            raise NoAnswer(r.stderr.decode('utf-8', 'replace').strip()[:200])
        return
    import urllib.request
    try:
        with urllib.request.urlopen(url, timeout=30) as r, open(file, 'wb') as f:
            shutil.copyfileobj(r, f)
    except OSError as e:
        raise NoAnswer(str(e))


def checksum(file):
    have = hashlib.sha256()
    with open(file, 'rb') as f:
        for block in iter(lambda: f.read(1 << 20), b''):
            have.update(block)
    return have.hexdigest()


def fetch_checked(base, name, sums, target):
    """Official files only, and only if they match the checksum their makers publish."""
    zipped, listed = target + '.zip', target + '.sum'
    try:
        fetch(base + sums, listed)
        fetch(base + name, zipped)
        with open(listed) as f:
            want = [line.split()[0] for line in f if line.split() and line.split()[-1].lstrip('*') == name]
        if not want or want[0].lower() != checksum(zipped):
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


def remove_leftovers():
    """What earlier updates left here, also one that was stopped halfway."""
    try:
        with open(os.path.join(DIR, 'engine.txt')) as f:
            keep = f.read().strip()
    except OSError:
        return
    for name in os.listdir(DIR):
        path = os.path.join(DIR, name)
        if re.match(r'^(engine|update)-[0-9a-f]{12}$', name) and name != keep:
            shutil.rmtree(path, ignore_errors=True)
        elif re.match(r'^download-[0-9a-f]{12}$|^engine-[0-9a-f]{12}\.(zip|sum)$', name):
            remove(path)


# ---------- updates ----------

def blocking(work, *args):
    return asyncio.get_running_loop().run_in_executor(None, work, *args)


def is_newer(a, b):
    a, b = (tuple(map(int, v.split('.'))) if re.match(r'^\d+(\.\d+)+$', v) else () for v in (a, b))
    return a > b


def newest(project, file=''):
    """The newest release of a project on GitHub, and the checksum of one of its files."""
    answer = os.path.join(DIR, 'download-' + secrets.token_hex(6))
    try:
        fetch(API + project + '/releases/latest', answer)
        with open(answer, encoding='utf-8') as f:
            found = json.load(f)
        version = str(found['tag_name']).lstrip('v')
        digest = next((a.get('digest') or '' for a in found['assets'] if a.get('name') == file), '')
    except (ValueError, KeyError, TypeError, AttributeError):
        version = digest = ''  # half an answer, or the login page of a hotel
    finally:
        remove(answer)
    if not is_newer(version, ''):
        raise Problem('GitHub did not say which version is the newest')
    return version, digest


def engine_version():
    """Empty when it cannot run, because it is gone or damaged. Then every version is newer, so Update repairs it."""
    try:
        return say(engine(), '--version')
    except (Problem, ValueError):
        return ''


def say(*line):
    """Runs a program that ends soon, and gives what it printed, or nothing when it failed."""
    try:
        p = subprocess.run(line, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=120)
        return p.stdout.decode('utf-8', 'replace').strip() if p.returncode == 0 else ''
    except (OSError, subprocess.TimeoutExpired):
        return ''


async def updates(what):
    """"look" asks GitHub for newer versions, once a day at most. "yt-dlp" installs the new one, and "all" also a new version of this tool.
    "page" gives the address of the page that replaces the button.

    An update can take minutes, so nobody waits for it here: the button asks again until "step" is empty.
    """
    global looking, update_task, step, trouble, paired
    page = ''
    if what == 'look':
        if abs(time.time() - number(read_settings().get('checked') or '0')) > 86400 and not step and (not looking or looking.done()):
            looking = asyncio.ensure_future(look())
        if looking:
            await asyncio.wait([looking], timeout=20)
    elif what in ('all', 'yt-dlp') and not step:
        step, trouble = 'Looking for new versions', ''
        update_task = asyncio.ensure_future(install_updates(what == 'all'))
    elif what == 'page':
        secret, paired = secrets.token_hex(16), 'no'  # so that the page does not take another browser for this one
        with open(os.path.join(DIR, 'pair.txt'), 'w') as f:
            f.write(secret)
        page = 'http://127.0.0.1:%d/setup/%s/#update' % (PORT, secret)
    kept = read_settings()
    tool = kept.get('tool') or ''
    return {'ok': True, 'version': VERSION, 'tool': tool if is_newer(tool, VERSION) else '', 'engine': kept.get('engine') or '',
            'step': step, 'problem': trouble, 'page': page}


async def look():
    save_setting('checked', str(int(time.time())))  # first, so that a day without GitHub counts too
    try:
        save_setting('tool', (await blocking(newest, TOOL))[0])
        new = (await blocking(newest, ENGINE))[0]
        save_setting('engine', new if is_newer(new, await blocking(engine_version)) else '')
    except (Problem, OSError, ValueError, AttributeError):
        pass  # no news then, and tomorrow it asks again


async def update_engine():
    async with update_lock:
        problem = await blocking(update)
    if not problem:
        no_engine_news()
    return problem or ''


def no_engine_news():
    if read_settings().get('engine'):
        save_setting('engine', '')


async def install_updates(everything):
    global step, trouble
    problem, place = '', os.path.join(DIR, 'update-' + secrets.token_hex(6))
    try:
        new, _ = await blocking(newest, ENGINE)
        if is_newer(new, await blocking(engine_version)):
            step = 'Downloading yt-dlp ' + new
            problem = await update_engine()
        else:
            no_engine_news()
        if everything:
            version, digest = await blocking(newest, TOOL, TOOL_ZIP)
            save_setting('tool', version)
            if is_newer(version, VERSION):  # an older release never replaces this one
                await prepare(version, digest, place)
                await swap(place)
    except NoAnswer as e:
        problem = 'GitHub could not be reached, so the update did not finish. %s' % e
    except Exception as e:  # never leave the panel waiting without a reason
        problem = str(e)
    finally:
        shutil.rmtree(place, ignore_errors=True)
        step, trouble = '', problem


async def prepare(version, digest, place):
    """Downloads the new version and tries it, all in its own folder. Until then nothing of this version changes."""
    global step
    step = 'Downloading YT Download ' + version
    os.makedirs(place)
    zipped = os.path.join(place, TOOL_ZIP)
    await blocking(fetch, GITHUB + TOOL + '/releases/download/v%s/%s' % (version, TOOL_ZIP), zipped)
    if digest != 'sha256:' + checksum(zipped):
        raise Problem('The new version did not match its checksum, so it was not installed')
    with zipfile.ZipFile(zipped) as z:
        for name in z.namelist():
            if re.match(r'^yt-download/(button/[\w-]+(\.[\w-]+)+|helper/helper\.py)$', name, re.ASCII):
                with open(os.path.join(place, os.path.basename(name)), 'wb') as f:
                    f.write(z.read(name))
    os.remove(zipped)
    step = 'Trying the new version'
    if not {'helper.py', 'button.js', 'setup.html'} <= set(os.listdir(place)) or await blocking(say, sys.executable, os.path.join(place, 'helper.py'), '--version') != version:
        raise Problem('The new version does not work here, so it was not installed. Get its zip from GitHub and run the setup in it')


async def swap(place):
    """Lets the running downloads finish, takes the new files and becomes the new helper. It goes on with the queue."""
    global restarting, step
    restarting = True
    try:
        while True:
            busy = downloading + converting - sum(j.state == 'offline' for j in jobs)  # the ones without a connection only wait
            # A panel still reads a playlist or a page
            read = any(p.waiting or k.startswith('L ') and time.monotonic() - p.asked < 3 for k, p in probes.items())
            if busy <= 0 and not read:
                break
            step = 'Waiting for the site to answer' if busy <= 0 else 'Waiting for 1 download to finish' if busy == 1 else 'Waiting for %d downloads to finish' % busy
            await asyncio.sleep(0.2)
        step = 'Starting the new version'
        # The program comes last, because its version decides whether there is something to update. So after a stop in between, Update repairs everything.
        for name in sorted(os.listdir(place), key=lambda n: n == 'helper.py'):
            os.replace(os.path.join(place, name), os.path.join(DIR, name))
        for _ in range(40):
            if not open_requests:
                break  # the last answers were still on their way
            await asyncio.sleep(0.05)
        for p in list(running):
            kill(p)
        for s in doors:
            s.set_inheritable(True)  # so the port never closes, and it stays the same program for launchd and systemd
        os.execv(sys.executable, [sys.executable, os.path.join(DIR, 'helper.py'), '--updated', '--sockets=' + ','.join(str(s.fileno()) for s in doors)] + [a for a in sys.argv if a == '--link'])
    except BaseException:
        restarting = False
        start_next()
        raise


def folder(sound):
    """Where to save. A folder that you chose and that is gone is told, and never replaced by another one."""
    path = read_settings().get('music' if sound else 'videos') if read_settings().get('choose') else ''
    if path and not os.path.isdir(path):
        raise Pause('The folder %s is gone. Connect its drive, or choose another folder in the settings' % path, False)
    return path or usual_folder(sound)


def usual_folder(sound, make=True):
    path = ''
    if not MAC and shutil.which('xdg-user-dir'):
        path = subprocess.run(['xdg-user-dir', 'MUSIC' if sound else 'VIDEOS'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout.decode().strip()
    if not path or path.rstrip('/') == os.path.expanduser('~').rstrip('/'):
        path = os.path.expanduser('~/Music' if sound else '~/Movies' if MAC else '~/Videos')
    if make:
        os.makedirs(path, exist_ok=True)
    return path


def read_settings():
    """What you chose and what only the helper knows, one "name=value" in each line. helper.cs writes the same."""
    try:
        with open(os.path.join(DIR, 'settings.txt'), encoding='utf-8', errors='replace') as f:  # a damaged file must not stop everything
            return dict(line.rstrip('\n').split('=', 1) for line in f if '=' in line)
    except OSError:
        return {}


def try_writing(path):
    test = os.path.join(path, '.yt-download-test')
    with open(test, 'w') as f:
        f.write('test')
    os.remove(test)


def save_setting(name, value):
    now = dict(read_settings(), **{name: value})
    fresh = os.path.join(DIR, 'settings.txt.new')
    with open(fresh, 'w', encoding='utf-8') as f:
        f.write(''.join('%s=%s\n' % i for i in now.items()))
    os.replace(fresh, os.path.join(DIR, 'settings.txt'))


async def choose(name):
    global picking, pick_problem
    try:
        old = read_settings().get(name) or ''
        if name == 'cookies':
            at = os.path.dirname(old)
            file = await pick_path('Choose your cookies.txt', at if os.path.isdir(at) else os.path.expanduser('~'), True)
            if file:
                with open(file, encoding='utf-8-sig', errors='replace') as f:
                    if '\n' in file or not re.match('#( Netscape)? HTTP Cookie File', f.readline(200)):
                        raise Problem('This is not a cookies.txt file. Its first line has to be: # Netscape HTTP Cookie File')
                save_setting(name, file)
                save_setting('from', 'file')
                forget_logins()
            return
        path = await pick_path('Where to save ' + name, old if os.path.isdir(old) else usual_folder(name == 'music'), False)
        if path:
            if '\n' in path or os.path.expandvars(path) != path:  # yt-dlp would read $HOME in a name as another folder
                raise Problem('This folder has a name that cannot be used')
            try_writing(path)
            save_setting(name, path)
    except Problem as e:
        pick_problem = str(e)
    except OSError as e:
        pick_problem = 'This %s cannot be used: %s' % ('file' if name == 'cookies' else 'folder', e.strerror or e)
    finally:
        picking = ''


def settings(f):
    """Changes one of them if asked to, and tells all of them.

    The folder window can stay open for minutes, and script managers give up on a request that takes so long.
    So this never waits for it. The button asks again until "picking" is empty.
    """
    global picking, pick_problem, pick_task
    name = f.get('pick')
    if name:
        if name not in ('music', 'videos', 'cookies'):
            raise Problem('Unknown folder')
        if picking:
            raise Problem('The window to choose is already open. Look behind the other windows')
        picking, pick_problem = name, ''
        pick_task = asyncio.ensure_future(choose(name))
    elif f.get('choose'):
        save_setting('choose', '1' if f['choose'] == '1' else '')
    elif f.get('login'):
        save_setting('login', '1' if f['login'] == '1' else '')
        forget_logins()
    elif f.get('from'):
        if f['from'] != 'file' and f['from'] not in [b.lower() for b in login_browsers()]:
            raise Problem('The login of this browser cannot be read')
        save_setting('from', f['from'])
        forget_logins()
    now = read_settings()
    cookies = now.get('cookies') or ''
    answer = {'ok': True, 'choose': bool(now.get('choose')), 'picking': picking, 'problem': pick_problem, 'login': bool(now.get('login')), 'from': now.get('from') or '',
              'browsers': login_browsers(), 'cookies': {'path': cookies, 'gone': bool(cookies) and not os.path.isfile(cookies)}}
    for name in ('music', 'videos'):
        path = now.get(name) or usual_folder(name == 'music')
        answer[name] = {'path': path, 'gone': not os.path.isdir(path)}
    return answer


async def pick_path(title, start, file):
    """The window of the system that chooses a folder or a file. Returns an empty text when it was closed without a choice."""
    if MAC:
        program = 'osascript'
        args = [x for line in ('on run argv', 'tell me to activate',
                               'POSIX path of (choose ' + ('file' if file else 'folder') + ' with prompt (item 1 of argv) default location (POSIX file (item 2 of argv)))', 'end run')
                for x in ('-e', line)] + [title, start]
    else:
        ways = [('zenity', ['--file-selection'] + ([] if file else ['--directory']) + ['--title', title, '--filename', start.rstrip('/') + '/']),
                ('kdialog', ['--title', title, '--getopenfilename' if file else '--getexistingdirectory', start])]
        if 'KDE' in os.environ.get('XDG_CURRENT_DESKTOP', ''):
            ways.reverse()
        program, args = next((w for w in ways if shutil.which(w[0])), (None, None))
        if not program:
            raise Problem('Install zenity or kdialog, so that a window to choose can open')
    picked = []
    code, err = await finish(await run(program, args), picked.append)
    if code and (code != 1 or 'open display' in err or MAC and '-128' not in err):
        raise Problem('The window to choose could not open: ' + (err.strip()[:200] or 'code %s' % code))
    return '' if code or not picked else '\n'.join(picked).rstrip('/') or '/'


# ---------- start and stop ----------

def sockets():
    """The system opens the port and hands it to us, so nothing of ours runs until it is needed."""
    given = [a[10:] for a in sys.argv if a.startswith('--sockets=')]
    if given:  # the helper before this one became us
        return [socket.socket(fileno=int(n)) for n in given[0].split(',')]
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
    shutil.rmtree(CACHE, ignore_errors=True)
    os._exit(0)


async def main():
    global converters, update_lock, key, last_use, doors
    with open(os.path.join(DIR, 'key.txt')) as f:
        key = f.read().strip()
    doors = sockets()
    shutil.rmtree(CACHE, ignore_errors=True)
    os.makedirs(CACHE)
    remove_leftovers()
    read_list('--updated' in sys.argv)
    converters, update_lock = asyncio.Semaphore(2), asyncio.Lock()
    loop = asyncio.get_running_loop()
    for s in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(s, stop)
    for s in doors:
        s.setblocking(False)
        await asyncio.start_server(serve, sock=s, limit=16384)
    start_next()  # after an update the queue goes on by itself
    cleaned = 0
    while True:
        await asyncio.sleep(15)
        if time.time() - cleaned > 86400:
            cleaned = time.time()
            old = [j for j in jobs if is_old(j, 7 * 86400)]
            jobs[:] = [j for j in jobs if not is_old(j, 7 * 86400)]
            try:
                await loop.run_in_executor(None, remove_old, old, 7 * 86400)
            except Exception:
                pass  # tomorrow it tries again
            if old:
                remember(old, ended=True)
        if open_requests == 0 and time.monotonic() - last_use > IDLE_LIMIT and not step and not any(j.active for j in jobs):
            stop()


if __name__ == '__main__':
    os.chdir(DIR)  # so it does not hold on to the folder it was started from
    if '--version' in sys.argv:  # an older helper asks this before it lets us take its place
        print(VERSION)
        sys.exit(0)
    if '--managers' in sys.argv:
        print(managers_text())
        sys.exit(0)
    if '--clean' in sys.argv:  # for the setup, before it removes everything
        read_list()
        remove_old(jobs, 0)
        sys.exit(0)
    if '--update' in sys.argv or '--deno' in sys.argv:
        trouble = update() if '--update' in sys.argv else get_deno()
        if trouble:
            print(trouble)
        elif '--update' in sys.argv:
            no_engine_news()
        sys.exit(1 if trouble else 0)
    asyncio.run(main())
