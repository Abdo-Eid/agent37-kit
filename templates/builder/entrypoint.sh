#!/bin/bash
# Boot of the builder template: Agent37's two documented hooks in the background
# (same order and time limits as agent37-base), then wait. No browser terminal.
set -u

HOOKS="${HOME}/.agent37/hooks"

run_hooks() {
  local ref="${AGENT37_RUNTIME_IMAGE_REF:-}"
  # post-image-update.sh: on the first boot of a new image, again on the next boot until it succeeds.
  if [ -n "${ref}" ] && [ -f "${HOOKS}/post-image-update.sh" ] \
      && [ "$(cat "${HOOKS}/.last-image-ref" 2>/dev/null)" != "${ref}" ]; then
    timeout 900 bash "${HOOKS}/post-image-update.sh" && printf '%s\n' "${ref}" > "${HOOKS}/.last-image-ref"
  fi
  # post-restart.sh: on every boot.
  if [ -f "${HOOKS}/post-restart.sh" ]; then
    timeout 300 bash "${HOOKS}/post-restart.sh"
  fi
}

run_hooks &

# The main process must keep running, or the instance stops. Waiting in bash
# (rather than exec'ing sleep) also reaps the hooks when they finish.
while true; do
  sleep 86400 &
  wait $!
done
