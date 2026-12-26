#!/usr/bin/env python3
"""Puts the sources into the two setup files in dist/. Run it after every change:  python3 build/build.py"""
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def read(*path):
    with open(os.path.join(ROOT, *path), encoding='utf-8', newline='') as f:
        text = f.read().replace('\r\n', '\n').rstrip('\n')
    text.encode('ascii')  # old Windows tools break on anything else
    return text


def build(template, helper, target, newline, marks):
    parts = {'__HELPER__': read('helper', helper), '__BUTTON__': read('button', 'button.js'), '__PAGE__': read('button', 'setup.html')}
    text = read('build', template)
    for mark, part in parts.items():
        assert not any(line in marks for line in part.split('\n')), 'a source line would end the text too early'
        assert text.count(mark) == 1
        text = text.replace(mark, part)
    os.makedirs(os.path.join(ROOT, 'dist'), exist_ok=True)
    path = os.path.join(ROOT, 'dist', target)
    with open(path, 'w', encoding='ascii', newline='') as f:
        f.write((text + '\n').replace('\n', newline))
    os.chmod(path, 0o755)
    print('dist/' + target, len(text) // 1024, 'KB')


build('windows.template', 'helper.cs', 'YT Download.cmd', '\r\n', ("'@",))
build('unix.template', 'helper.py', 'setup.sh', '\n', ('YTDL_HELPER_END', 'YTDL_BUTTON_END', 'YTDL_PAGE_END'))
