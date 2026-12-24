# MinIO for Railway. Build context: repository root.
#
# Same pinned source build as infra/minio/Dockerfile.source (keep MINIO_REF
# and the version flags identical to it: changing them is a storage upgrade).
# It differs only in carrying its own CMD, because a Railway start command
# would replace the entrypoint and the volume path must be given here.
FROM golang:1.27.5-alpine3.25 AS build
ARG MINIO_REF=07c3a429bfed433e49018cb0f78a52145d4bedeb
ENV CGO_ENABLED=0
RUN go install -ldflags="-s -w \
    -X github.com/minio/minio/cmd.Version=2025-09-07T16:13:09Z \
    -X github.com/minio/minio/cmd.ReleaseTag=RELEASE.2025-09-07T16-13-09Z \
    -X github.com/minio/minio/cmd.CommitID=${MINIO_REF} \
    -X github.com/minio/minio/cmd.ShortCommitID=07c3a429bfed \
    -X github.com/minio/minio/cmd.CopyrightYear=2025" \
    github.com/minio/minio@${MINIO_REF}

# curl is for the health check. Alpine's does not bring the Kerberos and LDAP
# libraries, which had most of the known vulnerabilities in this image.
FROM alpine:3.25.1
RUN apk upgrade --no-cache && apk add --no-cache ca-certificates curl
COPY --from=build /go/bin/minio /usr/local/bin/minio
EXPOSE 9000 9001
# Attach a Railway volume at /data. ":9000" listens on IPv4 and IPv6, which
# Railway's private network needs.
ENTRYPOINT ["/usr/local/bin/minio"]
CMD ["server", "/data", "--address", ":9000", "--console-address", ":9001"]
