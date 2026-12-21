#!/usr/bin/env bash
# Local runs and CI use the same isolated database. Never accept a connection
# string or a pre-existing container as the integration test target.
set -euo pipefail
cd "$(dirname "$0")/.."

unset INKLEAF_TEST_MONGODB_URI MONGODB_URI MONGODB_DB OPENAI_API_KEY VOYAGE_API_KEY
export NODE_ENV=test SQLITE_PATH=:memory:

if ! command -v docker >/dev/null || ! docker info >/dev/null 2>&1; then
  echo "Atlas Local requires a running Docker engine. Start Docker and retry pnpm test:atlas." >&2
  exit 1
fi

image='mongodb/mongodb-atlas-local:8.2.11@sha256:bb4d49b8828884bc523cab1f4e39ed6fa3615e56d30439410ba1446677c12ffa'
container=$(docker run --detach --rm --publish 127.0.0.1::27017 "$image")
trap 'docker rm --force "$container" >/dev/null' EXIT
trap 'exit 130' INT TERM

# Wait for both mongod and mongot. A listening TCP port alone isn't enough.
deadline=$((SECONDS + 180))
while true; do
  health=$(docker inspect --format '{{.State.Health.Status}}' "$container")
  if [[ $health == healthy ]]; then break; fi
  if (( SECONDS >= deadline )); then
    echo "Atlas Local did not become healthy within 180 seconds." >&2
    exit 1
  fi
  sleep 2
done

binding=$(docker port "$container" 27017/tcp)
if [[ ! $binding =~ ^127\.0\.0\.1:([0-9]+)$ ]]; then
  echo "Expected a single Atlas Local port on 127.0.0.1." >&2
  exit 1
fi
export INKLEAF_TEST_ATLAS_PORT="${BASH_REMATCH[1]}"
node --import tsx --test --test-concurrency=1 tests/live/*.test.ts
