#!/bin/sh
set -eu
export LC_ALL=C
exec python3 "$(dirname -- "$0")/sparse_submodule.py" "$@"
