#!/usr/bin/env bash
# Measures Ora Tray's memory (RSS) and CPU on Linux, including its WebKitGTK child processes.
#   ./scripts/measure.sh "idle, panel closed" 120 5
# Ora must already be running. Prints min / median / max of the summed RSS (MB) and CPU %.
set -euo pipefail
label="${1:-idle}"; seconds="${2:-120}"; interval="${3:-5}"
root=$(pgrep -o -x ora-tray || true)
[ -z "$root" ] && { echo "ora-tray is not running"; exit 1; }

tree() { # root pid + all descendants
  local pids="$1" frontier="$1"
  while [ -n "$frontier" ]; do
    local next=""
    for p in $frontier; do next="$next $(pgrep -P "$p" || true)"; done
    frontier=$(echo $next); pids="$pids $frontier"
  done
  echo $pids
}
ticks() { local t=0; for p in $(tree "$root"); do [ -r /proc/$p/stat ] && t=$((t + $(awk '{print $14+$15}' /proc/$p/stat))); done; echo $t; }
rss() { local k=0; for p in $(tree "$root"); do k=$((k + $(ps -o rss= -p "$p" 2>/dev/null || echo 0))); done; echo $((k / 1024)); }

hz=$(getconf CLK_TCK); cores=$(nproc)
mem=(); cpu=()
prev=$(ticks)
for ((t = 0; t < seconds; t += interval)); do
  sleep "$interval"
  cur=$(ticks)
  cpu+=("$(awk -v d=$((cur - prev)) -v hz="$hz" -v i="$interval" -v c="$cores" 'BEGIN{printf "%.3f", d/hz/i/c*100}')")
  mem+=("$(rss)")
  prev=$cur
done
stat() { sort -n | awk '{a[NR]=$1} END{printf "min %s  median %s  max %s\n", a[1], a[int((NR+1)/2)], a[NR]}'; }
echo "== $label (${#mem[@]} samples)"
printf "RSS MB : "; printf '%s\n' "${mem[@]}" | stat
printf "CPU %%  : "; printf '%s\n' "${cpu[@]}" | stat
