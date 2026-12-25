#!/usr/bin/env bash
# Requires the built console and local test dependencies. Never use a live drive.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$PWD/scripts/node_modules/.bin:$PATH"
export OPENDRIVE_URL="http://127.0.0.1:${QA_PORT:-8975}"
unset OPENDRIVE_API_KEY
scratch="$(mktemp -d "${TMPDIR:-/tmp}/opendrive-test.XXXXXXXX")"
worker=""
stop_worker() {
  if [[ -n "$worker" ]]; then
    kill -TERM "$worker" 2>/dev/null || true
    wait "$worker" 2>/dev/null || true
    worker=""
  fi
}
cleanup() {
  stop_worker
  rm -rf -- "$scratch"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

for suite in e2e-smoke browser-smoke; do
  if curl --silent --max-time 2 "$OPENDRIVE_URL/health" >/dev/null; then
    echo "Local test port already in use. Pick a different QA_PORT." >&2
    exit 1
  fi
  wrangler dev --config wrangler.jsonc --local --ip 127.0.0.1 --port "${QA_PORT:-8975}" \
    --persist-to "$scratch/$suite" --show-interactive-dev-session=false >"$scratch/worker.log" 2>&1 &
  worker=$!
  ready=false
  for _ in {1..45}; do
    if ! kill -0 "$worker" 2>/dev/null; then break; fi
    if curl --fail --silent --max-time 2 "$OPENDRIVE_URL/health" | grep -q opendrive; then
      ready=true
      break
    fi
    sleep 1
  done
  if [[ "$ready" != true ]]; then
    tail -30 "$scratch/worker.log" >&2
    exit 1
  fi
  node "scripts/$suite.mjs"
  stop_worker
done
