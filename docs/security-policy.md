# HealthDoc security policy

**Last checked against the code:** 24 December 2026.
**Applies to:** the HealthDoc HIMS and everything it runs on.
**Follows:** the DPDP Act 2023 and Rules 2025, ABDM's data policies, and CERT-In's directions of
28 April 2022.
**Reviewed:** before every audit and at least once a year. Owner: Tech Lead.

"In place" means built and tested. Each installation still has to switch on what is listed under
[For each installation](#for-each-installation).

## What is in place

| Control | How it works |
|---|---|
| Sign-in | Keycloak with OpenID Connect and PKCE. Passwords have at least 12 characters with mixed kinds, and the last 5 cannot be reused. Five wrong tries lock an account for 15 minutes. |
| Sessions | An access token lasts 15 minutes. Signing out ends it at once, and so does the automatic sign-out after 15 minutes without activity. |
| Access by role | Every endpoint names the roles that may use it. |
| Access by hospital | A record of another hospital answers "not found". Patients see only their own record. |
| Consent | A patient's full history opens only with the patient's consent or an emergency grant. |
| Emergency access | A doctor or emergency staff member gives a written reason and gets two hours. The use is logged, and an auditor or admin reviews it. |
| Encryption | Aadhaar and stored ABDM tokens use AES-256-GCM. Aadhaar is searched by a keyed fingerprint. Keys carry a version, and older versions are still read, so a key can be changed. ABDM transfers are encrypted end to end. TLS 1.3 at the production web server. |
| Files | Private storage, download links that last 5 minutes, and a malware scan of every upload. |
| Audit trail | Who changed what and who read which patient. The database refuses changes to an entry. Entries are chained, signed and checked daily. |
| Limits at the web server | Requests per address: 10 a second for sign-in, 30 for the application, 5 for public pages. |
| Containers | The application runs as an ordinary user, not root. Databases are not public. |

## Not in place

| Gap | State |
|---|---|
| Two-factor sign-in | Built, switched off while HealthDoc is being tested. How to switch it on: `deploy/railway/README.md`. |
| Rules by attribute (ABAC) | A helper and a table exist, but no endpoint uses them. Do not present this as a control. |
| Breach register | The table `data_breach_notifications` exists without a screen. Keep the register by hand for now. |
| Backups | The backup and restore scripts are tested, but nothing runs them on a schedule. The hosting must do it. |
| Disk encryption | Depends on the server or hosting provider. Ask for written proof. |
| Named security contact | The owner must name one before the audit. |

## Logs and clock

Logs are kept for a year. CERT-In asks for 180 days, and Rule 6 of the DPDP Rules asks for one year from
May 2027. Where each log is, and how to set the clock to India's NIC and NPL time servers:
[production-observability.md](production-observability.md#logs-that-must-be-kept).

## Changes and weaknesses

- Work reaches `main` only through `staging`, after a review and four automatic checks. The team follows this
  as a rule. GitHub does not enforce the review yet.
- Dependencies are checked against known weaknesses with `make audit-deps`.
- `.github/workflows/zap-security.yml` runs a signed-in OWASP ZAP scan every Wednesday. Read the latest
  result before quoting it.
- `make sbom` lists the packages in each image and checks them.
- A Critical, High or Medium finding is fixed before release.

## When something goes wrong

The clock starts when anyone on the team notices the incident, not when it is confirmed.

1. **At once:** write down the time and who noticed. Tell the Tech Lead and the hospital's data protection
   officer.
2. **Contain it:** disable the account in Keycloak, take the affected service offline, or go back to the
   previous release. Change any exposed key.
3. **Keep the evidence:** copy the logs above before restarting or redeploying anything.
4. **Within 6 hours: CERT-In.** Email `incident@cert-in.org.in`, phone 1800-11-4949. Send what is known.
   Details can follow.
5. **If personal data is affected:** tell the Data Protection Board and each affected patient without delay.
   The detailed report to the Board is due within 72 hours.
6. **If ABDM data or credentials are affected:** tell NHA as well.
7. **Afterwards:** record the cause, the fix, and a test or alert that would have caught it.

## For each installation

- [ ] `AUDIT_SIGNING_KEY` is set, a copy is kept elsewhere, and `background-workers` is running.
- [ ] `CLAMAV_HOST` is set and the scanner is running.
- [ ] Two-factor sign-in is on for the audit and for real patients.
- [ ] The web server has a volume at `/var/log/healthdoc`.
- [ ] Keycloak keeps its sign-in history: `scripts/deploy/keycloak_event_log.py status`.
- [ ] The clock follows NIC or NPL.
- [ ] Backups run daily, are stored encrypted elsewhere, and a restore has been tried.
- [ ] Alerts reach a person. One test alert was sent.
