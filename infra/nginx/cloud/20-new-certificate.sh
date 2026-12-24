#!/bin/sh
# Docker nginx entrypoint hook. nginx reads its certificate only when it starts
# or reloads, and the `certificates` service replaces the files while it runs.
set -eu
current() { cat /etc/nginx/certs/tls.crt /etc/nginx/certs/tls.key | cksum; }
(
    loaded=$(current)
    while sleep 30; do
        found=$(current)
        [ "$found" != "$loaded" ] || continue
        # Between the two files being written they do not match, and the test
        # fails. The old certificate stays in use and the next round tries again.
        nginx -t -q 2>/dev/null && nginx -s reload && loaded=$found \
            && echo "certificate replaced, nginx reloaded" >&2 || true
    done
) &
