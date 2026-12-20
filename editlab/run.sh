#!/usr/bin/env bash
set -euo pipefail

unset npm_config_prefix

if [[ " $* " != *" --help "* && " $* " != *" -h "* && "${PLURNK_BENCHLET_SHELL_READY:-0}" != "1" ]]; then
    operator_rc="${PLURNK_BENCHLET_SHELL_RC:-${HOME}/.bashrc}"
    if [ -f "$operator_rc" ]; then
        export PLURNK_BENCHLET_SHELL_READY=1
        exec bash --noprofile --rcfile "$operator_rc" -i -c 'exec "$@"' bash "$0" "$@"
    fi
fi

BENCH_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SERVICE_ROOT="$(cd "${PLURNK_BENCHLET_SERVICE_ROOT:-$BENCH_ROOT/../plurnk-service}" && pwd)"
SERVICE_CORE="$SERVICE_ROOT/plurnk-core"
OPERATOR_ENV="${PLURNK_BENCHLET_OPERATOR_ENV:-${XDG_CONFIG_HOME:-$HOME/.config}/plurnk/.env}"

export PLURNK_TIERS_SERVICE_ROOT="$SERVICE_CORE"
export PLURNK_SERVICE_CHECKOUT="$SERVICE_ROOT"

env_flags=(
    --env-file-if-exists="$SERVICE_CORE/.env.defaults"
    --env-file-if-exists="$BENCH_ROOT/.env.defaults"
)
if [ -f "$OPERATOR_ENV" ]; then
    env_flags+=(--env-file-if-exists="$OPERATOR_ENV")
fi
if [ -f "${OPERATOR_ENV}.local" ]; then
    env_flags+=(--env-file-if-exists="${OPERATOR_ENV}.local")
fi
env_flags+=(--env-file-if-exists="$SERVICE_CORE/.env.test")

exec node \
    --conditions=plurnk-dev \
    "${env_flags[@]}" \
    --import="$BENCH_ROOT/tiers/loader.ts" \
    --import="$SERVICE_CORE/test/floor.ts" \
    "$BENCH_ROOT/editlab/runner.ts" "$@"
