#!/bin/sh
# Docker nginx entrypoint hook. Only our own dated access logs are pruned.
#
# A year by default: CERT-In's directions ask for 180 days of logs, and the DPDP
# Rules ask for one year from May 2027.
set -eu
dir=/var/log/healthdoc
days=${WEB_LOG_RETENTION_DAYS:-365}
case $days in ''|*[!0-9]*) days=0 ;; esac
if [ "$days" -lt 180 ]; then
    # A typing mistake must neither delete evidence nor stop the web server.
    echo "WEB_LOG_RETENTION_DAYS must be a number of at least 180; keeping 365 days" >&2
    days=365
fi
mkdir -p "$dir"
chown nginx:nginx "$dir"
chmod 0700 "$dir"
umask 077
prune_logs() {
    find "$dir" -maxdepth 1 -type f \( -name 'access-????-??-??.log' -o -name 'access-????-??-??.log.gz' \) \
        -mtime +$((days - 1)) -delete
    # nginx is done with a file a day after its last line. gzip here does not
    # keep the file's date, which the line above goes by, so copy it over.
    find "$dir" -maxdepth 1 -type f -name 'access-????-??-??.log' -mtime +0 -exec sh -c \
        'gzip -c "$1" > "$1.part" && touch -r "$1" "$1.part" && mv "$1.part" "$1.gz" && rm "$1"' _ '{}' ';'
    find "$dir" -maxdepth 1 -type f -name 'access-????-??-??.log*' -exec chmod 0600 '{}' ';'
}
prune_logs
# The container stops this child with nginx. No daemon/socket/host mount access.
(while sleep 3600; do prune_logs || echo "web log upkeep failed" >&2; done) &
