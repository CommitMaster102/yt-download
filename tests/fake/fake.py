"""Stands in for yt-dlp, ffmpeg and ffprobe, so the helper can be tested without internet, quickly and always the same way.

The test chooses what happens with the link it asks for, for example http://127.0.0.1/v?title=A&seconds=2
Every start is written to its own file in the folder $FAKE_LOG, because many run at once.
"""
import json
import os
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
            'seconds': float(q.get('seconds', 0.1)), 'delay': float(q.get('delay', 0)), 'n': int(q.get('n', 1)), 'fail': q.get('fail', ''),
            'child': q.get('child', ''), 'url': url}


def lookup():
    v = video(args[-1])
    log(what='lookup', url=args[-1], args=args)
    time.sleep(v['delay'])
    if v['fail'] == 'lookup':
        print('ERROR: [test] this lookup fails', file=sys.stderr)
        sys.exit(1)
    folder = [o for o in values('-o') if o.startswith('infojson:')][0][9:].replace('%%', '%')
    for i in range(1, v['n'] + 1):
        about = {'id': v['id'], 'title': v['title'] + (' %d' % i if v['n'] > 1 else ''), 'duration': 10, 'webpage_url': v['url'], 'extractor_key': v['site']}
        path = folder.replace('%(video_autonumber)s', str(i)).replace('%(ext)s', 'info.json')
        with open(path, 'w', encoding='utf-8') as f:
            json.dump(dict(v, title=about['title']), f)
        say('%d\t%s\t%s' % (i, json.dumps(about, ensure_ascii=False), json.dumps([{'height': 720, 'ext': 'mp4', 'vcodec': v['video'], 'acodec': 'none'}])))


def download():
    info = values('--load-info-json')
    log(what='download', args=args, cached=bool(info))
    if info:
        with open(info[0], encoding='utf-8') as f:
            v = json.load(f)
    else:
        v = video(args[-1])
    if v['child']:
        child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        log(what='child', pid=child.pid)
    home = [p for p in values('-P') if p.startswith('home:')][0][5:]
    sound = '-x' in args
    kind = {'mp3': 'mp3', 'm4a': 'm4a', 'flac': 'flac', 'wav': 'wav'}.get((values('--audio-format') or [''])[0], 'opus')
    ext = kind if sound else 'mkv' if 'mkv' in values('--merge-output-format') else 'mp4' if '--remux-video' in args else 'webm'
    file = [o for o in values('-o')][0]
    for a, b in (('%(title).150B', v['title'].replace('/', '\u29f8').replace('"', '\uff02').replace('?', '\uff1f').replace(':', '\uff1a').replace('|', '\uff5c').replace('*', '\uff0a')), ('%(id).40B', v['id']), ('%(height& {}p|)s', ' 720p'),
                 ('%(vcodec.:4& {}|)s', ' ' + v['video'][:4]), ('%(ext)s', ext)):
        file = file.replace(a, b)
    file = os.path.join(home, file)
    size = 1000000
    say('T|%d|%s' % (size, v['title']))
    if any(p.startswith('before_dl:N|') for p in values('--print')):
        say('N|' + file)
    if v['fail'] == 'download':
        print('ERROR: [test] this download fails', file=sys.stderr)
        sys.exit(1)
    if not os.path.exists(file):
        steps = max(2, int(v['seconds'] / 0.05))
        for i in range(1, steps + 1):
            time.sleep(v['seconds'] / steps)
            say('P|%s|%d|%d|%d' % ('finished' if i == steps else 'downloading', size * i // steps, size, size))
        os.makedirs(home, exist_ok=True)
        with open(file, 'w', encoding='utf-8') as f:
            json.dump({'video': '' if sound else v['video'], 'audio': v['audio'], 'url': v['url'], 'seconds': v['seconds']}, f)
    say('F|' + file)
    if v['child']:
        child.kill()  # like the real one, which waits for the programs it starts
        child.wait()


def ffmpeg():
    encoder = (values('-c:v') or [''])[0]
    card = encoder.endswith(('_nvenc', '_videotoolbox'))
    how = os.environ.get('FAKE_CARD', '')
    if 'lavfi' in args:
        log(what='card test', encoder=encoder)
        sys.exit(0 if how else 1)
    log(what='convert', encoder=encoder, args=args)
    if card and how == 'breaks':
        print('the card gave up', file=sys.stderr)
        sys.exit(1)
    with open(values('-i')[0], encoding='utf-8') as f:
        v = json.load(f)
    for i in range(1, 11):
        time.sleep(v['seconds'] / 10)
        say('out_time_us=%d\nspeed=2.0x\nprogress=continue' % (i * 1000000))
    with open(args[-1], 'w', encoding='utf-8') as f:
        json.dump(dict(v, converted=encoder), f)


def ffprobe():
    with open(args[-1], encoding='utf-8') as f:
        v = json.load(f)
    for kind in ('video', 'audio'):
        if v[kind]:
            say('codec_name=%s\ncodec_type=%s' % ({'avc1': 'h264', 'av01': 'av1'}.get(v[kind], v[kind]), kind))
    say('duration=10.000000')


if name == 'ffmpeg':
    ffmpeg()
elif name == 'ffprobe':
    ffprobe()
elif '--version' in args:
    say('fake')
elif '--skip-download' in args:
    lookup()
else:
    download()
