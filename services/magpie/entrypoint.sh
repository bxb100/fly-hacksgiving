#!/bin/sh
set -eu

# Fly Volumes mount as root:root on first boot; ensure UID/GID 65532 (nonroot) owns /config.
mkdir -p /config/home /config/cache /config/data /config/state
chown -R 65532:65532 /config

# Drop privileges without forking so PID 1 receives SIGTERM directly for MAGPIE_DRAIN.
exec setpriv --reuid=65532 --regid=65532 --init-groups /magpie "$@"
