#!/usr/bin/env bash
# Puts ffmpeg, ffprobe and deno into ~/tools. The workflow keeps that folder in a cache, so this rarely runs.
set -euo pipefail
mkdir -p ~/tools && cd ~/tools
case "$RUNNER_OS" in
  Linux)
    curl -fsSL https://github.com/yt-dlp/FFmpeg-Builds/releases/latest/download/ffmpeg-master-latest-linux64-gpl.tar.xz | tar xJ --strip-components=2 --wildcards '*/bin/ffmpeg' '*/bin/ffprobe'
    curl -fsSLo deno.zip https://github.com/denoland/deno/releases/latest/download/deno-x86_64-unknown-linux-gnu.zip ;;
  Windows)
    curl -fsSLo ffmpeg.zip https://github.com/yt-dlp/FFmpeg-Builds/releases/latest/download/ffmpeg-master-latest-win64-gpl.zip
    7z e -y ffmpeg.zip -r ffmpeg.exe ffprobe.exe >/dev/null
    rm ffmpeg.zip
    curl -fsSLo deno.zip https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip ;;
esac
7z e -y deno.zip >/dev/null
rm deno.zip
ls -l
./ffmpeg -version | head -1
./deno --version | head -1
