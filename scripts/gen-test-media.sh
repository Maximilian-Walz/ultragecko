#!/usr/bin/env bash
# Generates synthetic sync-test media for the Electron playback spike.
#
# Every clip is DURATION seconds long and carries the same timing pattern:
#   - a large running timecode (pts, HH:MM:SS.mmm) and frame counter,
#   - a full-frame white flash for the first 100 ms of every 2 s,
#   - (audio) a 1 kHz beep in exactly the same 100 ms windows over a quiet 220 Hz drone.
# So a correctly synced player shows the flash at the same moment the beep is heard.
#
# Output: testdata/generated/{video,audio}/...  (gitignored). Existing files are kept;
# pass --force to regenerate everything.
#
# Usage: scripts/gen-test-media.sh [--force]
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/testdata/generated"
DURATION="${DURATION:-60}"
FORCE=0
[[ "${1:-}" == "--force" ]] && FORCE=1

export SVT_LOG=1  # silence SVT-AV1 banner
mkdir -p "$OUT/video" "$OUT/audio"

FONT="$(fc-match -f '%{file}' 'DejaVu Sans Mono:bold' 2>/dev/null || true)"
[[ -f "$FONT" ]] || { echo "need a monospace font (fc-match DejaVu Sans Mono)" >&2; exit 1; }

# Audio signal shared by all files: beep 0..100 ms of every 2 s + quiet drone.
AEXPR='0.5*sin(2*PI*1000*t)*lt(mod(t\,2)\,0.1)+0.08*sin(2*PI*220*t)'
audio_src() { echo "aevalsrc=${AEXPR}|${AEXPR}:s=44100:c=stereo:d=${DURATION}"; }

# video_src WIDTH HEIGHT FPS LABEL
video_src() {
  local w=$1 h=$2 fps=$3 label=$4
  local big=$((h / 6)) small=$((h / 18))
  echo "testsrc2=s=${w}x${h}:r=${fps}:d=${DURATION},\
drawtext=fontfile=${FONT}:text='%{pts\\:hms}':fontsize=${big}:fontcolor=white:box=1:boxcolor=black@0.7:x=(w-tw)/2:y=(h-th)/2,\
drawtext=fontfile=${FONT}:text='frame %{n}  ${label}':fontsize=${small}:fontcolor=yellow:box=1:boxcolor=black@0.7:x=(w-tw)/2:y=h-2*th,\
drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='lt(mod(t\\,2)\\,0.1)'"
}

# encode OUTFILE W H FPS -- <ffmpeg output args...>
encode_video() {
  local file=$1 w=$2 h=$3 fps=$4; shift 5
  local path="$OUT/video/$file"
  if [[ -f "$path" && $FORCE -eq 0 ]]; then echo "skip  $file"; return; fi
  echo "make  $file"
  ffmpeg -hide_banner -loglevel error -y \
    -f lavfi -i "$(video_src "$w" "$h" "$fps" "$file")" \
    -f lavfi -i "$(audio_src)" \
    -shortest "$@" "$path.tmp.${file##*.}"
  mv "$path.tmp.${file##*.}" "$path"
}

encode_audio() {
  local file=$1; shift
  local path="$OUT/audio/$file"
  if [[ -f "$path" && $FORCE -eq 0 ]]; then echo "skip  $file"; return; fi
  echo "make  $file"
  ffmpeg -hide_banner -loglevel error -y -f lavfi -i "$(audio_src)" "$@" "$path.tmp.${file##*.}"
  mv "$path.tmp.${file##*.}" "$path"
}

X264=(-c:v libx264 -preset veryfast -pix_fmt yuv420p -g 60)

# --- video -----------------------------------------------------------------------------
encode_video h264_aac_720p30.mp4      1280  720 30 -- "${X264[@]}" -crf 23 -c:a aac -b:a 128k -movflags +faststart
encode_video h264_aac_1080p60.mp4     1920 1080 60 -- "${X264[@]}" -g 120 -crf 20 -c:a aac -b:a 128k -movflags +faststart
encode_video h264_aac_720p30.mkv      1280  720 30 -- "${X264[@]}" -crf 23 -c:a aac -b:a 128k
encode_video hevc_aac_720p30.mp4      1280  720 30 -- -c:v libx265 -preset veryfast -pix_fmt yuv420p -tag:v hvc1 -x265-params log-level=error -c:a aac -b:a 128k -movflags +faststart
encode_video vp8_vorbis_720p30.webm   1280  720 30 -- -c:v libvpx -deadline realtime -cpu-used 8 -b:v 2M -c:a libvorbis -q:a 4
encode_video vp9_opus_720p30.webm     1280  720 30 -- -c:v libvpx-vp9 -deadline realtime -cpu-used 8 -row-mt 1 -b:v 2M -c:a libopus -b:a 128k
encode_video vp9_opus_1080p60.webm    1920 1080 60 -- -c:v libvpx-vp9 -deadline realtime -cpu-used 8 -row-mt 1 -b:v 6M -c:a libopus -b:a 128k
encode_video av1_opus_720p30.webm     1280  720 30 -- -c:v libsvtav1 -preset 10 -crf 35 -pix_fmt yuv420p -c:a libopus -b:a 128k
encode_video av1_aac_720p30.mp4       1280  720 30 -- -c:v libsvtav1 -preset 10 -crf 35 -pix_fmt yuv420p -c:a aac -b:a 128k -movflags +faststart
encode_video xvid_mp3_640x360p25.avi   640  360 25 -- -c:v libxvid -q:v 4 -tag:v XVID -c:a libmp3lame -b:a 128k
encode_video divx3_mp3_640x360p25.avi  640  360 25 -- -c:v msmpeg4 -q:v 4 -tag:v DIV3 -c:a libmp3lame -b:a 128k
encode_video mpeg1_mp2_352x240p30.mpg  352  240 30 -- -c:v mpeg1video -q:v 4 -c:a mp2 -b:a 192k -f mpeg
encode_video mpeg2_mp2_720x576p25.mpg  720  576 25 -- -c:v mpeg2video -q:v 4 -c:a mp2 -b:a 192k -f vob
encode_video h263_mp3_640x360p25.flv   640  360 25 -- -c:v flv1 -q:v 4 -c:a libmp3lame -b:a 128k -ar 44100
encode_video h264_aac_720p30.flv      1280  720 30 -- "${X264[@]}" -crf 23 -c:a aac -b:a 128k
encode_video wmv2_wma2_640x360p25.wmv  640  360 25 -- -c:v wmv2 -q:v 4 -c:a wmav2 -b:a 128k

# --- audio -----------------------------------------------------------------------------
encode_audio beep.mp3  -c:a libmp3lame -b:a 192k
encode_audio beep.ogg  -c:a libvorbis -q:a 5
encode_audio beep.opus -c:a libopus -b:a 128k
encode_audio beep.m4a  -c:a aac -b:a 192k -movflags +faststart
encode_audio beep.flac -c:a flac
encode_audio beep.wav  -c:a pcm_s16le

echo "done -> $OUT"
