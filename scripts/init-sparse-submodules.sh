#!/bin/sh
set -eu
exec "$(dirname -- "$0")/sparse-submodule.sh" init "$@"
