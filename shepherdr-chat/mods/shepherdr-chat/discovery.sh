#!/bin/sh
# discovery.sh status <spec.md> <explore|draft|questions|ready> [count]: a board-free discovery agent's stage, for
# the Discovery Mode box under its chat's prompt (shepherdr-chat reads <spec>.status). Runs outside Claude Code's
# sandbox (the chat's agentArgs), as the spec sits in Herdr's data.
usage="usage: discovery.sh status <spec.md> <explore|draft|questions|ready> [count]"
[ "$1" = status ] && [ -n "$2" ] || { echo "$usage" >&2; exit 2; }
case "$3" in explore|draft|ready) ;; questions) case "$4" in ''|*[!0-9]*) echo "questions needs a count" >&2; exit 2 ;; esac ;; *) echo "$usage" >&2; exit 2 ;; esac
mkdir -p "$(dirname "$2")" && printf '%s %s\n' "$3" "${4:-0}" > "$2.status" && echo "Status: $3${4:+ ($4)}"
