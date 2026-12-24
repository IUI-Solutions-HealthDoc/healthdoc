#!/usr/bin/env bash
# Build every image we ship, list everything inside them as CycloneDX, and fail
# on a high or critical vulnerability that already has a fix.
#
# The images are listed rather than the lock files because the audit covers
# what runs, including operating-system packages no lock file mentions.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
OUT="${SBOM_DIR:-$REPO_ROOT/backups/sbom/$(date -u +%Y%m%dT%H%M%SZ)}"
# By digest: this tool's tags have been replaced by an attacker before.
TRIVY="aquasec/trivy@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36"
mkdir -p "$OUT"
SAVED="$(mktemp -d "${TMPDIR:-/tmp}/healthdoc-sbom.XXXXXX")"
trap 'rm -rf "$SAVED"' EXIT

trivy() {
  # The image is read from a saved file, so the scanner never gets the Docker socket.
  docker run --rm -v "$SAVED:/in:ro" -v "$OUT:/out" -v healthdoc-trivy-cache:/root/.cache/trivy "$TRIVY" "$@"
}

names=(backend frontend)
for name in "${names[@]}"; do
  docker build --quiet --target prod -t "healthdoc-$name:sbom" "$REPO_ROOT/$name"
done
# Every service that is built for the hosted site, including ones added later.
for file in "$REPO_ROOT"/deploy/railway/*/Dockerfile; do
  name="$(basename "$(dirname "$file")")"
  docker build --quiet --build-arg PUBLIC_HOST=sbom.invalid -f "$file" -t "healthdoc-$name:sbom" "$REPO_ROOT"
  names+=("$name")
done

for name in "${names[@]}"; do
  docker save -o "$SAVED/$name.tar" "healthdoc-$name:sbom"
  trivy image --quiet --input "/in/$name.tar" --format cyclonedx --output "/out/$name.cdx.json"
done

status=0
for name in "${names[@]}"; do
  echo "== $name =="
  trivy image --quiet --input "/in/$name.tar" --scanners vuln --severity HIGH,CRITICAL \
    --ignore-unfixed --table-mode detailed --exit-code 1 && continue
  # Listed, but it cannot pass: its makers stopped publishing free fixes. It has
  # no public address for that reason (deploy/railway/README.md).
  [ "$name" = minio ] || status=1
done
echo "Component lists: $OUT"
exit "$status"
