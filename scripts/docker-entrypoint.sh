#!/bin/sh
set -eu

# Preserve the familiar command without leaving npm between Docker and the
# supervisor. Kubernetes should keep this entrypoint and use args if needed.
if [ "$#" -eq 3 ] && [ "$1" = "npm" ] && [ "$2" = "run" ] && [ "$3" = "start:prod" ]; then
    exec node scripts/start-stack.cjs
fi

exec "$@"
