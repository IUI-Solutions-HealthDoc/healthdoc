# HealthDoc file downloads for Railway. Build context: repository root.
#
# A browser opens a stored file with a signed link that lasts five minutes.
# This is the only public way to the storage server, and it passes nothing
# but those links, so the storage server itself needs no public address.
FROM nginx:1.30.9-alpine
# The base image is rebuilt less often than its packages are fixed.
RUN apk upgrade --no-cache && rm -f /etc/nginx/conf.d/default.conf
COPY deploy/railway/files/files.conf.template /etc/nginx/templates/files.conf.template
# envsubst replaces only names that exist here, so nginx's own $variables stay.
ENV NGINX_ENVSUBST_OUTPUT_DIR=/etc/nginx/conf.d \
    MINIO_HOST=minio.railway.internal \
    MINIO_BUCKET_FILES=hd-files \
    MINIO_BUCKET_REPORTS=hd-reports \
    RAILWAY_DNS_RESOLVER=[fd12::10] \
    PORT=8080
