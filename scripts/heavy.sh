#!/bin/sh
# Runs a memory-heavy command (render, transcription, browser batch) while no other one runs on this machine.
# Usage: scripts/heavy.sh node src/render/verify.ts draft
exec /usr/bin/lockf -k -t 900 "${TMPDIR:-/tmp}/cutroom-heavy.lock" "$@"
