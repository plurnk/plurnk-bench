#!/usr/bin/env bash
set -euo pipefail

# AppWorld pure-MCP runner (SPEC {§appworld}). Re-execs under the operator's rc so provider
# credentials and endpoints from ~/.bashrc are present, matching swebench/run.sh.
if [ "${PLURNK_BENCH_APPWORLD_SHELL_READY:-0}" != "1" ]; then
    operator_rc="${PLURNK_BENCH_APPWORLD_SHELL_RC:-${HOME}/.bashrc}"
    if [ -f "$operator_rc" ]; then
        export PLURNK_BENCH_APPWORLD_SHELL_READY=1
        exec bash --noprofile --rcfile "$operator_rc" -i -c 'exec "$@"' bash "$0" "$@"
    fi
fi

exec node "$(dirname "$0")/run.ts" "$@"
