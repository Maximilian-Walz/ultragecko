#!/usr/bin/env bash
# Generates the synthetic WAVs used by the phone-mic end-to-end test.
# Usage: scripts/gen-test-audio.sh [out-dir]   (default: testdata/generated/mic-e2e)
set -euo pipefail
export LC_ALL=C
out="${1:-$(dirname "$0")/../testdata/generated/mic-e2e}"
mkdir -p "$out"
ff() { ffmpeg -hide_banner -loglevel error -y "$@"; }

# 440 Hz (A4, MIDI 69) sine, 10 s.
ff -f lavfi -i "sine=frequency=440:sample_rate=48000:duration=10" \
  -af "volume=0.5" -ac 1 -c:a pcm_s16le "$out/sine-a4.wav"

# Stepped melody C4 D4 E4 F4 G4 A4 (MIDI 60 62 64 65 67 69), 0.5 s each with
# a few harmonics, then 0.5 s of silence. Chrome loops the fake capture file.
inputs=() filters="" n=0
for midi in 60 62 64 65 67 69; do
  f=$(awk -v m="$midi" 'BEGIN { printf "%.4f", 440 * 2 ^ ((m - 69) / 12) }')
  inputs+=(-f lavfi -i "aevalsrc='0.30*sin(2*PI*$f*t)+0.15*sin(4*PI*$f*t)+0.08*sin(6*PI*$f*t)':s=48000:d=0.5")
  filters+="[$n:a]"
  n=$((n + 1))
done
inputs+=(-f lavfi -i "anullsrc=r=48000:cl=mono:d=0.5")
filters+="[$n:a]concat=n=$((n + 1)):v=0:a=1[out]"
ff "${inputs[@]}" -filter_complex "$filters" -map "[out]" -ac 1 -c:a pcm_s16le "$out/melody-c4-a4.wav"

ls -l "$out"
