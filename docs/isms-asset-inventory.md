# ISMS asset inventory (BA-W8-01)

| # | Asset | Type | Classification | Owner | Status | Controls / delivery state |
|---|-------|------|----------------|-------|--------|---------------------------|
| 1 | PostgreSQL (system of record) | Data store | Restricted (PHI+PII) | B1 | Partial | TLS/RBAC and backups are deployment controls; encrypted volume is planned and must not be assumed. |
| 2 | MongoDB (clinical notes, FHIR, ABDM payloads) | Data store | Restricted | B1 | Partial | Internal-only and TLS/backups are deployment controls to verify per environment. |
| 3 | Redis (queue state, cache, pub/sub) | Cache/broker | Internal | B1 | Partial | Internal-only; no durable PHI by design. |
| 4 | MinIO (files, reports, audit archives) | Object store | Restricted | B7 | Partial | Private buckets, download links that last 5 minutes, and a record of each download. Uploads are scanned for malware where `CLAMAV_HOST` is set. |
| 5 | Orthanc PACS (DICOM) | Imaging store | Restricted | B5 | Pending | Authentication and internal-only deployment must be verified. |
| 6 | Keycloak (identity) | IAM | Restricted (credentials) | B1 | Partial | Accounts lock after five wrong tries. Sign-ins and failed sign-ins are kept for a year. Two-factor sign-in is built and switched off while testing. |
| 7 | FastAPI backend | Application | Confidential | B1 | Partial | Every endpoint checks the token, the role and the hospital. Changes and patient reads are audited. Rules by attribute (ABAC) are not in use. |
| 8 | Next.js/Electron frontend | Application | Internal | F1 | Partial | CORS and route controls depend on deployment configuration. |
| 9 | Nginx edge | Network | Confidential | B1 | Partial | TLS, security headers and rate limits must be verified per deployed environment. Web logs are kept for a year on their own volume. |
| 10 | ABDM Gateway credentials | Secret | Restricted | B1 | Partial | Environment/secret-manager handling is required; never store credentials in the repo. |
| 11 | Crypto keys (Aadhaar/ABHA AES+HMAC) | Secret | Restricted | B1/B2 | Partial | Keys carry a version and older versions are still read. Where the keys are stored and who can read them depends on the installation. |
| 12 | Audit log chain | Data/integrity | Restricted | B7 | Built | `scripts.run_background_workers` seals and verifies it (`app/audit/sealer.py`). It protects a deployment only where that worker runs with its own `AUDIT_SIGNING_KEY`. |
| 13 | Outbox / edge-cloud sync | Data pipeline | Restricted | B1 | Pending | #309 supplies the local outbox; mTLS and conflict rules are not yet operating controls. |
| 14 | CI/CD (GitHub Actions) | Pipeline | Confidential | B1 | Partial | Four checks run on every pull request, CODEOWNERS is set, and a ZAP scan runs weekly. Branch protection is off. |

Classification key: Restricted (health/PII/secrets) > Confidential (system integrity) >
Internal > Public. Review cadence: each release.
