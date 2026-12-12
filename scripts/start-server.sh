#!/bin/sh
set -eu
umask 077
# A newly attached Railway volume can have root ownership.
if [ "$(id -u)" = 0 ]; then
    chown transit:transit "${DATA_DIR:?}"
    exec setpriv --reuid=transit --regid=transit --clear-groups --no-new-privs /app/server
fi
exec /app/server
