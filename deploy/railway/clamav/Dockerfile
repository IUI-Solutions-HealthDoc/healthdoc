# ClamAV for uploads (backend/app/files/scanner.py). Same image as
# infra/docker-compose.prod.yml; keep the two digests equal.
FROM clamav/clamav-debian@sha256:cae7b04f62d66416f2355847b4b300df1d6c18244a15cc6ec1733665eafac9a4
# Railway's private network is IPv6 and clamd listens on IPv4 alone by default.
RUN printf 'TCPAddr ::\n' >> /etc/clamav/clamd.conf
