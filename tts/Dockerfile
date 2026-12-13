# Optional text-to-speech sidecar for the "say" action: Piper's HTTP server (https://github.com/OHF-Voice/piper1-gpl).
# Piper is GPL-3.0 software. It runs here as a separate program that knx-actions only talks to over HTTP; nothing of it
# is part of the knx-actions image or chart. Built on your machine from PyPI: docker compose --profile tts up -d --build
FROM python:3.12-slim

RUN pip install --no-cache-dir 'piper-tts[http]' \
 && useradd --uid 1000 --create-home piper \
 && mkdir /data && chown piper /data

COPY entrypoint.sh /entrypoint.sh
USER piper
VOLUME /data
EXPOSE 5000
ENTRYPOINT ["/entrypoint.sh"]
