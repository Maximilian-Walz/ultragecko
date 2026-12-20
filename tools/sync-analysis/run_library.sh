#!/usr/bin/env bash
# Unattended run over the merged library: restarts run.py if the process dies (it resumes;
# an audio that killed it twice is skipped and recorded as an error). Stop with:
#   kill $(cat .data/sync-analysis-library/supervisor.pid)   (finishes in-flight results, then exits)
# Extra arguments are passed to run.py (e.g. --retry-errors).
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
OUT="$ROOT/.data/sync-analysis-library"
mkdir -p "$OUT"
echo $$ > "$OUT/supervisor.pid"
child=0
trap 'echo "supervisor: stopping"; [ $child -ne 0 ] && kill -TERM $child; wait $child; exit 130' TERM INT
for try in $(seq 1 20); do
  echo "supervisor: start $try at $(date -Is)"
  "$HERE/.venv/bin/python" -u "$HERE/run.py" --library "$ROOT/library" --out "$OUT" "$@" &
  child=$!
  wait $child
  rc=$?
  child=0
  echo "supervisor: run.py exited with $rc at $(date -Is)"
  [ $rc -eq 0 ] && break
  [ $rc -eq 130 ] && break
  sleep 10
done
rm -f "$OUT/supervisor.pid"
