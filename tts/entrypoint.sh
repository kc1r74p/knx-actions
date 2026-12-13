#!/bin/sh
# Download the voice once (kept in /data), then serve it. PIPER_VOICE: see docs/integrations.md "Speech" for licenses.
set -e
VOICE="${PIPER_VOICE:-en_US-joe-medium}"
if [ ! -f "/data/${VOICE}.onnx" ]; then
  python3 -m piper_tts.download_voices --data-dir /data "${VOICE}"
fi
exec python3 -m piper_tts.http_server --host 0.0.0.0 --port 5000 --data-dir /data -m "${VOICE}" "$@"
