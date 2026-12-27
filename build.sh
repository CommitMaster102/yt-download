#!/usr/bin/env bash
# Packs the tool into dist/yt-download.zip. The files go in as they are, with your changes that are not committed yet.
# Only a new file has to be known to git first: git add
set -eu
cd "$(dirname "${BASH_SOURCE[0]}")"
mkdir -p dist
changes=$(git stash create)   # makes a snapshot, and leaves your files and stashes alone
git archive --prefix=yt-download/ -o dist/yt-download.zip "${changes:-HEAD}" LICENSE setup.cmd setup.sh setup helper button
echo 'Made dist/yt-download.zip'
