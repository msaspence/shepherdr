#!/bin/sh
# task.sh <get|save> <spec.json>: a draft card's agent (draft.js) reads and writes its Notion task's spec through
# the project board. It writes the command to <spec>.go and prints the board's answer from <spec>.result, failing
# when it starts "Error:".
# task.sh status <spec.json> <explore|draft|questions|ready> [count]: its stage, for the Discovery Mode box under its
# chat's prompt, written to <spec>.status (the board publishes it; no answer to wait for).
cmd="$1" spec="$2"
usage="usage: task.sh <get|save> <spec.json> | task.sh status <spec.json> <explore|draft|questions|ready> [count]"
case "$cmd" in get|save|status) ;; *) echo "$usage" >&2; exit 2 ;; esac
[ -n "$spec" ] || { echo "$usage" >&2; exit 2; }
if [ "$cmd" = status ]; then
  case "$3" in explore|draft|ready) ;; questions) case "$4" in ''|*[!0-9]*) echo "questions needs a count" >&2; exit 2 ;; esac ;; *) echo "$usage" >&2; exit 2 ;; esac
  printf '%s %s\n' "$3" "${4:-0}" > "$spec.status" && echo "Status: $3${4:+ ($4)}"
  exit $?
fi
[ "$cmd" = get ] || [ -f "$spec" ] || { echo "No such spec file: $spec (run get first)" >&2; exit 1; }
rm -f "$spec.result"
printf '%s\n' "$cmd" > "$spec.go"
i=0
while [ $i -lt 240 ]; do
  if [ -f "$spec.result" ]; then
    cat "$spec.result"
    ! grep -q '^Error:' "$spec.result"
    exit $?
  fi
  sleep 0.5
  i=$((i + 1))
done
rm -f "$spec.go"
echo "The project board didn't answer in 2 minutes. Is its tab open?" >&2
exit 1
