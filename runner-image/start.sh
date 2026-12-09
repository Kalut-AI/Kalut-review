#!/bin/bash
set -euo pipefail
umask 077
cd /home/runner/actions-runner
if (( EUID == 0 || $# != 0 )) || [[ -e .runner || -e /var/run/docker.sock ]]; then
  echo 'Use a fresh non-root container without a Docker socket or command arguments.' >&2
  exit 1
fi

# The controller sends only the one-job credential, never its own GitHub token.
# Runner.Listener removes ACTIONS_RUNNER_INPUT_* from the job environment.
IFS= read -r -n 65537 jit || true
printf '%s' "$jit" | node /usr/local/lib/validate-jit.mjs
export ACTIONS_RUNNER_INPUT_JITCONFIG="$jit"
exec ./bin/Runner.Listener run </dev/null
