# Optional backup sidecar: an encrypted, deduplicated daily backup of config/ and data/ with restic (BSD-2-Clause), to
# anything restic or rclone can reach (S3, Backblaze B2, SFTP, WebDAV, Nextcloud, Google Drive, a USB disk, ...).
# restic, rclone and sqlite are separate programs; nothing of them is part of the knx-actions image or chart.
# Built on your machine: docker compose --profile backup up -d --build   (docs/operations.md "Backup")
FROM alpine:3.20

RUN apk add --no-cache restic rclone sqlite tzdata \
 && adduser -D -u 1000 backup

COPY backup.sh /backup.sh
RUN chmod 0755 /backup.sh
USER backup
ENV RESTIC_CACHE_DIR=/tmp/restic-cache
ENTRYPOINT ["/backup.sh"]
