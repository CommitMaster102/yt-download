#!/usr/bin/env bash
# Packs the tool into dist/yt-download.zip. The files go in as they are, with your changes that are not committed yet.
set -eu
cd "$(dirname "${BASH_SOURCE[0]}")"
mkdir -p dist
# Git packs a snapshot that is made with an index of its own, so what you have added or stashed stays as it is.
export GIT_INDEX_FILE="$PWD/dist/index"
git read-tree HEAD
git add .gitattributes LICENSE setup.cmd setup.sh setup helper button
tree=$(git write-tree)
git archive --prefix=yt-download/ -o dist/yt-download.zip "$tree" LICENSE setup.cmd setup.sh setup helper button
echo 'Made dist/yt-download.zip'
