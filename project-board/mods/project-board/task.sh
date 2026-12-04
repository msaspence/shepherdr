#!/bin/sh
# task.sh <get|save|create> <spec.json>: a draft card's agent (draft.js) works on its task's spec through the project
# board, which shows it in its side panel and writes it to Notion. It writes the command to <spec>.go and prints the
# board's answer from <spec>.result, failing when it starts "Error:".
cmd="$1" spec="$2"
case "$cmd" in get|save|create) ;; *) echo "usage: task.sh <get|save|create> <spec.json>" >&2; exit 2 ;; esac
[ -n "$spec" ] || { echo "usage: task.sh <get|save|create> <spec.json>" >&2; exit 2; }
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
