#!/bin/sh
# Claude Code runs this beside a question to its user: hook `PermissionRequest`, matcher `AskUserQuestion`. The question stands in its window all the same, and
# whichever answer comes first counts. This hands the question to `a2a-net user report --say` on this machine and waits; an answer given on the owner's page goes
# to Claude Code from here. When the question is over otherwise, or no report program runs, it ends without a word, and Claude Code does what it did before.
umask 077
dir=$HOME/.a2a/asking ask=$HOME/.a2a/asking/$$ gone=0
# Whether a report program runs: each has a file here with the number of its process in the name.
heard() { for on in "$dir"/on.*; do kill -0 "${on##*.}" 2>/dev/null && return; done; return 1; }
heard || exit 0
trap 'rm -f "$ask.json" "$ask.new" "$ask.answer"' EXIT
trap 'exit 0' HUP INT TERM
cat > "$ask.new" && mv "$ask.new" "$ask.json" || exit 0
# The report program takes the question away when it is over. Started anew, it finds it again.
while [ -e "$ask.json" ] && [ "$gone" -lt 60 ]; do
  if [ -e "$ask.answer" ]; then cat "$ask.answer"; exit 0; fi
  if heard; then gone=0; else gone=$((gone + 1)); fi
  sleep 1
done
