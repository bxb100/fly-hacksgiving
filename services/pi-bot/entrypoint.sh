#!/bin/sh
set -eu

DATA_DIR="${DATA_DIR:-/data}"
mkdir -p "$DATA_DIR/threads"
chown -R 1000:1000 "$DATA_DIR"

exec setpriv --reuid=1000 --regid=1000 --init-groups "$@"
