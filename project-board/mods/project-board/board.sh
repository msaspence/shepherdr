#!/bin/sh
# board.sh: an agent puts things on its space's project board. The board does it (main.js watchRequests): this
# writes the request to data/project-board/requests/<id>.go and prints the board's answer from <id>.result, failing
# when it starts "Error:". The space is the calling agent's (HC_TERMINAL_ID), else the one shown.
usage() {
  cat >&2 <<'EOF'
usage: board.sh draft "<title>" ["<description>"] [--near <ID>]   a draft card (made a Notion task from the board)
       board.sh add <ID> [--near <ID>]                              an existing task's card, e.g. OI-42
       board.sh sticky "<text>" [--near <ID>]                       a yellow sticky note
       board.sh text "<text>" [--near <ID>]                         handwritten text on the board
--near puts it beside that card (a task ID, or a key this printed); else by the board's spawn marker.
EOF
  exit 2
}
cmd="$1"; [ $# -gt 0 ] && shift
case "$cmd" in draft|add|sticky|text) ;; *) usage ;; esac
near=""; a=""; b=""; n=0
while [ $# -gt 0 ]; do
  case "$1" in
    --near) [ -n "$2" ] || usage; near="$2"; shift 2 ;;
    *) n=$((n + 1)); [ $n = 1 ] && a="$1"; [ $n = 2 ] && b="$1"; shift ;;
  esac
done
[ -n "$a" ] || usage
[ $n -le 1 ] || [ "$cmd" = draft ] || usage
[ $n -le 2 ] || usage

dir="${HERDR_APP_HOME:-$HOME/.config/herdr-app}/data/project-board/requests"
mkdir -p "$dir" || exit 1
id="r-$(date +%s)-$$"
# JSON by python3, so any text survives quoting.
python3 -c 'import json,sys; print(json.dumps(dict(zip(["cmd","a","b","near","terminal"], sys.argv[1:]))))' \
  "$cmd" "$a" "$b" "$near" "${HC_TERMINAL_ID:-}" > "$dir/$id.tmp" && mv "$dir/$id.tmp" "$dir/$id.go" || exit 1
i=0
while [ $i -lt 60 ]; do
  if [ -f "$dir/$id.result" ]; then
    out=$(cat "$dir/$id.result"); rm -f "$dir/$id.result"
    printf '%s\n' "$out"
    case "$out" in Error:*) exit 1 ;; esac
    exit 0
  fi
  sleep 0.5
  i=$((i + 1))
done
rm -f "$dir/$id.go"
echo "The project board didn't answer in 30 seconds. Is a Board tab open in Herdr?" >&2
exit 1
