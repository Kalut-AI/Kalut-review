#!/usr/bin/env bash
# Run from the repository root on the image's native architecture.
set -euo pipefail
image=${1:?image}
version=${2:?version}
options=(--rm --pull=never --network=none --cap-drop=ALL --security-opt=no-new-privileges)
docker run "${options[@]}" --entrypoint /bin/bash "$image" -euc '
  test "$(id -u)" -eq 1001
  test ! -w /usr/local/bin/kalut
  test ! -e /var/run/docker.sock
  test ! -e .runner
  test ! -e .credentials
  test -w .
  git --version
  node --version
  test "$(kalut --version)" = "$1"
  ./bin/Runner.Listener --version | grep -Fx "2.338.2"
' smoke "$version"

# Exercise the real entrypoint without registering a runner or making network calls.
for bad in '' 'malformed-do-not-log'; do
  if message=$(printf '%s\n' "$bad" | docker run -i "${options[@]}" "$image" 2>&1); then
    echo 'Invalid JIT configuration was accepted' >&2
    exit 1
  fi
  [[ "$message" == *'Expected one ephemeral GitHub encoded_jit_config on stdin.'* ]]
  [[ "$message" != *'malformed-do-not-log'* ]]
done

# Only the synthetic MCP and provider endpoints on container loopback are reachable.
for host in github gitlab; do
  docker run "${options[@]}" --entrypoint node -e KALUT_FIXTURE_HOST="$host" \
    --mount "type=bind,src=$PWD/tests/container-pilot.mjs,dst=/tmp/pilot.mjs,readonly" \
    "$image" /tmp/pilot.mjs --api /usr/local/bin/kalut
done
