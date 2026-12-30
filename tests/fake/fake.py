"""Stands in for yt-dlp, ffmpeg and ffprobe, so the helper can be tested without internet, quickly and always the same way.

The test chooses what happens with the link it asks for, for example http://127.0.0.1/v?title=A&seconds=2
Every start is written to its own file in the folder $FAKE_LOG, because many run at once.
"""
import io
import json
import os
import re
import socket
import subprocess
import sys
import time
from urllib.parse import parse_qs, urlsplit

name, args = sys.argv[1], sys.argv[2:]
sys.stdout.reconfigure(encoding='utf-8', newline='\n')


def say(text):
    print(text, flush=True)


def log(**what):
    file = os.path.join(os.environ['FAKE_LOG'], '%020d-%d-%s' % (time.time_ns(), os.getpid(), what['what'].replace(' ', '-')))
    with open(file + '.part', 'w', encoding='utf-8') as f:
        json.dump(dict(what, name=name), f)
    os.rename(file + '.part', file + '.json')  # so the test never reads half a file


def values(flag):
    return [args[i + 1] for i, a in enumerate(args[:-1]) if a == flag]


def video(url):
    q = {k: v[0] for k, v in parse_qs(urlsplit(url).query, keep_blank_values=True).items()}
    return {'id': q.get('id', 'id'), 'title': q.get('title', 'Video'), 'video': q.get('video', 'vp9'), 'audio': q.get('audio', 'opus'), 'site': q.get('site', 'Test'),
            'seconds': float(q.get('seconds', 0.1)), 'delay': float(q.get('delay', 0)), 'joins': float(q.get('joins', 0)), 'converts': float(q.get('converts', 0)), 'pieces': q.get('pieces', ''), 'list': int(q.get('list', 0)) if q.get('list', '0').isdigit() else 25000, 'pause': float(q.get('pause', 0)),
            'n': int(q.get('n', 1)), 'fail': q.get('fail', ''), 'says': q.get('says', 'this %s fails' % q.get('fail')),
            'child': q.get('child', ''), 'line': q.get('line', ''), 'spaces': int(q.get('spaces', 0)), 'url': url, 'subs': q.get('subs', ''), 'auto': q.get('auto', ''), 'chapters': json.loads(q.get('chapters', 'null'))}


def connected(url):
    u = urlsplit(url)
    try:
        socket.create_connection((u.hostname, u.port), 1).close()
        return True
    except OSError:
        return False


def state(kind, v, new=None):
    """Remembers something about a video between two starts. The test can write these files too."""
    file = os.path.join(os.environ['FAKE_LOG'], '%s-%s' % (kind, v['id']))
    if new is not None:
        with open(file, 'w') as f:
            f.write(new)
    if os.path.exists(file):
        with open(file) as f:
            return f.read()


NO_ROUTE = "Failed to establish a new connection: [WinError 10061] No se puede establecer una conexi\u00f3n (caused by TransportError('...'))"


def login():
    """What the login is, and like the real one it writes the cookies back into the file."""
    for file in values('--cookies'):
        with open(file, 'r+', encoding='utf-8') as f:
            text = f.read()
            f.write('changed by yt-dlp')
        return text
    return ''.join(values('--cookies-from-browser'))


def lookup():
    v = video(args[-1])
    log(what='lookup', url=args[-1], args=args, login=login(), tmp=os.environ.get('TMPDIR', ''))
    time.sleep(v['delay'])
    if v['fail'] == 'offline' and not connected(v['url']):
        print('ERROR: [test] Unable to download webpage: ' + NO_ROUTE, file=sys.stderr)
        sys.exit(1)
    if v['fail'] == 'login':
        source = values('--cookies') + values('--cookies-from-browser')
        if v['id'] in ('closed', 'closed2') or not source:
            print("ERROR: [test] %s: Private video. Sign in if you've been granted access to this video. Use --cookies-from-browser or --cookies for the authentication. "
                  'See  https://github.com/yt-dlp/yt-dlp/wiki/FAQ  for how to manually pass cookies' % v['id'], file=sys.stderr)
            sys.exit(1)
    if v['fail'] == 'lookup':
        print('ERROR: [test] ' + v['says'], file=sys.stderr)
        sys.exit(1)
    if v['list'] and '--yes-playlist' in args:
        return playlist(v)
    folder = [o for o in values('-o') if o.startswith('infojson:')][0][9:].replace('%%', '%')
    for i in range(1, v['n'] + 1):
        about = {'id': v['id'], 'title': v['title'] + (' %d' % i if v['n'] > 1 else ''), 'duration': 10, 'webpage_url': v['url'], 'extractor_key': v['site']}
        path = folder.replace('%(video_autonumber)s', str(i)).replace('%(ext)s', 'info.json')
        with open(path, 'w', encoding='utf-8') as f:
            json.dump(dict(v, title=about['title'], links=str(time.time_ns())), f)
        names = [v[k].replace(',', ', ') or 'NA' for k in ('subs', 'auto')]
        say('\t'.join([str(i), json.dumps(about, ensure_ascii=False), json.dumps([{'height': 720, 'ext': 'mp4', 'vcodec': v['video'], 'acodec': 'none'}])] + names))


def playlist(v):
    """100 videos at once, like YouTube. `pause` is the time between them."""
    last = min(v['list'], int(values('--playlist-items')[0][2:] or 10 ** 9))
    if '--lazy-playlist' not in args:
        time.sleep(v['pause'] * last / 100)
    for start in range(1, last + 1, 100):
        for i in range(start, min(start + 100, last + 1)):
            print('%d\t%s\tNA\tNA\tNA' % (i, json.dumps({'id': 'v%d' % i, 'title': 'Video %d' % i, 'url': 'http://127.0.0.1/v?v=v%d&seconds=0.2' % i, 'extractor_key': 'Test', 'playlist_count': last})))
        sys.stdout.flush()
        if '--lazy-playlist' in args:
            time.sleep(v['pause'])
        if v['fail'] == 'list' and start > 100:
            print('ERROR: [test] this page fails', file=sys.stderr)
            sys.exit(1)


def download():
    info = values('--load-info-json')
    if info:
        with open(info[0], encoding='utf-8') as f:
            v = json.load(f)
    else:
        v = video(args[-1])
    # Like the real one, which makes every name in a path fit for Windows
    home, temp = ([p for p in values('-P') if p.startswith(kind)][0][5:] for kind in ('home:', 'temp:'))
    if os.sep == '/':
        home, temp = ('/'.join(re.sub(r'[<>:"|\\?*]|[\s.]$', '#', part) for part in p.split('/')) for p in (home, temp))
    log(what='download', args=args, login=login(), cached=bool(info), url=v['url'], files=sorted(f for f in os.listdir(temp) if f != 'source'))
    if v['child']:
        child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        log(what='child', pid=child.pid)
    sound = '-x' in args
    kind = {'mp3': 'mp3', 'm4a': 'm4a', 'flac': 'flac', 'wav': 'wav'}.get((values('--audio-format') or [''])[0], 'opus')
    merge = (values('--merge-output-format') or [''])[0]
    ext = kind if sound else 'mkv' if merge == 'mkv' else 'mp4' if '--remux-video' in args or merge == 'mp4' else 'webm'
    file = [o for o in values('-o')][0]
    title = re.search(r'%\(title\)\.(\d+)B', file)
    for a, b in ((title.group(), v['title'][:int(title.group(1))].replace('\n', ' ').replace('\r', ' ').replace('<', '\uff1c').replace('>', '\uff1e').replace('\\', '\u29f9').replace('/', '\u29f8').replace('"', '\uff02').replace('?', '\uff1f').replace(':', '\uff1a').replace('|', '\uff5c').replace('*', '\uff0a')), ('%(id).40B', v['id']), ('%(height& {}p|)s', ' 720p'),
                 ('%(vcodec& {}|).5s', ' ' + v['video'][:4]), ('%(ext)s', ext)):
        file = file.replace(a, b)
    file = os.path.join(home, file)
    size = 1000000
    if '--write-subs' in args:
        say('P|finished|500|500|1000')  # yt-dlp tells the progress of these small files too
        if v['fail'] == 'subs':
            print("ERROR: Unable to download video subtitles for 'en': HTTP Error 429: Too Many Requests", file=sys.stderr)
            sys.exit(1)
        os.makedirs(home, exist_ok=True)
        for lang in values('--sub-langs')[0].split(',') if '--embed-subs' not in args else []:
            with open('%s.%s.srt' % (os.path.splitext(file)[0], lang), 'w', encoding='utf-8') as f:
                f.write('1\n00:00:00,000 --> 00:00:04,000\n%s one\n\n2\n00:00:04,000 --> 00:00:08,500\n%s two\nmore\n\n3\n00:00:09,000 --> 00:00:10,000\nlast%s\n' % (lang, lang, ' ' * v['spaces'] + 'x' if v['spaces'] else ''))
    for p in values('--print'):
        if p.startswith('before_dl:N|') and v['line']:
            say(v['line'])
            time.sleep(5)  # the helper ends this program
        if p.startswith('before_dl:N|'):
            say('N|' + json.dumps({'title': v['title'], **({} if v['pieces'] == 'unknown' else {'filesize': size}), 'format_id': state('format', v) or '1',
                                   'filename': os.path.splitext(file)[0] + '.webm' if sound else file}))  # this comes before the sound is converted
        if p.startswith('before_dl:H|'):
            say('H|' + (json.dumps(v['chapters']) if v['chapters'] else 'NA'))
    if v['fail'] == 'download':
        print('ERROR: [test] ' + v['says'], file=sys.stderr)
        sys.exit(1)
    if not os.path.exists(file):
        steps = max(2, int(v['seconds'] / 0.05))
        part = values('--download-sections')
        if part:  # FFmpeg downloads it, and only its own progress shows until the end
            begin, end = part[0][1:].split('-')
            length = (10 if end == 'inf' else float(end)) - float(begin)
            for i in range(1, steps):
                time.sleep(v['seconds'] / steps)
                say('total_size=%d\nout_time_us=%d\nprogress=continue' % (size * i // steps, length * 1000000 * i // steps))
                if v['fail'] == 'offline' and not connected(v['url']):
                    break  # without a connection it just ends, and says that all is well
            else:
                say('total_size=%d\nout_time_us=%d\nprogress=end' % (size, length * 1000000))
        half = os.path.join(temp, 'half.part')  # like the real one, it goes on from what is there
        first = 1
        if os.path.exists(half) and not part:
            with open(half) as f:
                first = int(f.read() or 1)
        log(what='went on', url=v['url'], step=first, steps=steps)
        if v['fail'] == 'stale' and first > 1:
            print('ERROR: Did not get any data blocks', file=sys.stderr)
            sys.exit(1)
        if v['pieces']:
            pieces(v, os.path.join(temp, 'x.mp4.part-Frag'), size)
            first = steps + 1
        for i in range(steps if part else first, steps + 1):
            time.sleep(v['seconds'] / steps)
            with open(half + '.new', 'w') as f:
                f.write(str(i))
            os.replace(half + '.new', half)
            say('P|%s|%d|%d|%d' % ('finished' if i == steps else 'downloading', size * i // steps, size, size))
            if i == steps // 2:
                break_off(v)
        if not v['pieces']:
            os.remove(half)
        if v['fail'] == 'cover' and '--embed-thumbnail' in args:
            print('ERROR: Postprocessing: Error opening output files: Invalid argument', file=sys.stderr)
            sys.exit(1)
        print('C|started', file=sys.stderr, flush=True)
        time.sleep(v['joins'])
        print('C|finished', file=sys.stderr, flush=True)
        os.makedirs(home, exist_ok=True)
        with open(os.path.join(temp, 'ready'), 'w', encoding='utf-8') as f:
            f.write('<html>' if v['fail'] == 'other file' else '')
            json.dump({'video': '' if sound else v['video'], 'audio': v['audio'], 'url': v['url'], 'seconds': v['seconds'], 'converts': v['converts']}, f)
        os.replace(os.path.join(temp, 'ready'), file)  # like the real one, only a whole file gets this name
    say('F|' + file)
    if v['child']:
        child.kill()  # like the real one, which waits for the programs it starts
        child.wait()


def pieces(v, name, size):
    """10 pieces that stay until the end. Like the real one, it does not count what an earlier run got, and its guess is far too high."""
    got = 0
    for i in range(1, 11):
        if not os.path.exists(name + str(i)):
            time.sleep(v['seconds'] / 10)
            with open(name + str(i) + '.new', 'wb') as f:
                f.write(b'x' * (size // 10))
            os.replace(name + str(i) + '.new', name + str(i))
            with open(name[:-5], 'ab') as f:  # joined, and still there as pieces
                f.write(b'x' * (size // 10))
            got += size // 10
        say('P|downloading|%d|%d|%d|%d|10' % (got, size * 5, size, i))
    say('P|finished|%d|%d|NA|NA|NA' % (size, size))


def break_off(v):
    """The ways a download breaks in the middle"""
    why = ''
    if v['fail'] == 'offline' and not connected(v['url']):
        why = NO_ROUTE
    elif v['fail'] == 'expired' and (state('links', v) or state('links', v, v['links'])) == v['links']:
        why = 'HTTP Error 403: Forbidden'
    elif v['fail'] == 'hole' and '--abort-on-unavailable-fragments' in args:
        why = 'HTTP Error 404: Not Found'
    if why:
        print('ERROR: [download] Got error: %s. Giving up after 10 retries' % why, file=sys.stderr, flush=True)
        print('ERROR: fragment 5 not found, unable to continue', file=sys.stderr, flush=True)
        time.sleep(60)  # the real one tries all other pieces first
        sys.exit(1)


def ffmpeg():
    if '-h' in args:
        log(what='asked for options')
        say('  -request_size      <int64>      .D......... size (in bytes) of requests to make')
        sys.exit(0)
    if '-demuxers' in args:
        say(' D   mov,mp4,m4a     QuickTime / MOV\n D   webm_dash_manifest WebM DASH Manifest' + ('' if os.environ.get('FAKE_NO_DASH') else '\n D   dash            Dynamic Adaptive Streaming over HTTP'))
        sys.exit(0)
    encoder = (values('-c:v') or [''])[0]
    card = encoder.endswith(('_nvenc', '_videotoolbox'))
    how = os.environ.get('FAKE_CARD', '')
    if 'lavfi' in args:
        log(what='card test', encoder=encoder)
        sys.exit(0 if how else 1)
    with open(values('-i')[0], encoding='utf-8') as f:
        v = json.load(f)
    log(what='convert', encoder=encoder, args=args, url=v['url'])
    if card and how == 'breaks':
        print('the card gave up', file=sys.stderr)
        sys.exit(1)
    others = []  # subtitles and chapters
    for file in values('-i')[1:]:
        with open(file, encoding='utf-8') as f:
            others.append(f.read())
    for i in range(1, 11):
        time.sleep((v['converts'] or v['seconds']) / 10)
        say('out_time_us=%d\nspeed=2.0x\nprogress=continue' % (i * 1000000))
    with open(args[-1], 'w', encoding='utf-8') as f:
        json.dump(dict(v, converted=encoder, others=others), f)


def ffprobe():
    with open(args[-1], encoding='utf-8') as f:
        v = json.load(f)
    for kind in ('video', 'audio'):
        if v[kind]:
            say('codec_name=%s\ncodec_type=%s' % ({'avc1': 'h264', 'av01': 'av1'}.get(v[kind], v[kind]), kind))
    say('duration=10.000000')


def folder_window():
    """Picks the folder that the test wrote into the file "pick". An empty one is a click on Cancel. helper.cs does the same in tests."""
    if sys.platform == 'darwin':  # nobody can click here, but the script must at least be correct
        lines = [x for a in values('-e') for x in ('-e', a)]
        subprocess.run(['/usr/bin/osacompile', '-o', os.path.join(os.environ['HOME'], 'test.scpt')] + lines, check=True)
        title, start = args[-2:]
    else:
        title, start = values('--title')[0], (values('--filename') or values('--getexistingdirectory'))[0]
    with open(os.path.join(os.environ['HOME'], 'picked'), 'a', encoding='utf-8') as f:
        f.write('%s|%s\n' % (title, start.rstrip('/')))
    with open(os.path.join(os.environ['HOME'], 'pick'), encoding='utf-8') as f:
        path = f.read()
    if not path:
        print('execution error: User canceled. (-128)' if sys.platform == 'darwin' else '', file=sys.stderr)
        sys.exit(1)
    say(path)


if name in ('zenity', 'osascript'):
    folder_window()
elif name == 'ffmpeg':
    ffmpeg()
elif name == 'ffprobe':
    ffprobe()
elif '--version' in args:
    file = os.path.join(os.environ['HOME'], 'version')  # the test can say which version this is
    with open(file) if os.path.exists(file) else io.StringIO('fake') as f:
        say(f.read())
elif '--skip-download' in args:
    lookup()
else:
    download()
