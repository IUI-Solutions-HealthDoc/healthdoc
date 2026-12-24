# A separate site for the security audit

A WASA auditor scans the application, tries to break in and may damage or
delete what they find. That must not happen on `app.healthdoc.world`, which
holds real patient records. This page describes a second, temporary copy for
the auditor with invented data only.

**Nothing here has been created.** Creating the site costs money and needs the
owner's go-ahead. It is about US$45 a month, or US$57 with the malware
scanner, billed by the minute, so delete it when the certificate arrives.

## What must be different from the live site

| | Live site | Audit site |
|---|---|---|
| Railway project | the existing one | **a new project**, never a second environment in the live one |
| Address | `app.healthdoc.world` | its own, for example `audit.healthdoc.world` |
| Data | real patients | invented only. **Never restore a live backup here** |
| Secrets | the live ones | all new. Never copy one from the live site |
| Two-factor sign-in | off until the owner turns it on | **on** |
| ABDM credentials | set | **blank**, and no `abdm-runner-*` service |
| Release | each merge to `main` | one fixed version for the whole audit |

ABDM stays blank so that nothing the auditor does reaches NHA. The callback
addresses still answer, so they can be tested. NHA's own functional test does
not use this site.

## Create it

Follow [README.md](README.md) steps 1, 2 and 6. Skip steps 3, 4, 5 and 7: they
move data, staff logins and the ABDM callbacks. In step 2:

1. Leave out `abdm-runner-dev001` and `abdm-runner-dev002`. Create `clamav` and
   `background-workers`: the auditor will upload a test virus and ask whether
   the audit trail can be altered.
2. Attach a volume at `/var/log/healthdoc` to `edge`, so that web logs survive a
   restart.
3. Fill in `variables.example.env` with these differences:

   ```bash
   # shared
   PUBLIC_HOST=audit.healthdoc.world

   # backend, monitor-capture and background-workers
   # These are marked COPY in the example. Here, generate each one:
   #   openssl rand -base64 32
   PII_ENCRYPTION_KEY=
   AADHAAR_HMAC_KEY=
   AUDIT_SIGNING_KEY=
   MFA_REQUIRED=true
   CLAMAV_HOST=clamav.railway.internal
   # Leave ABDM_CLIENT_ID, ABDM_CLIENT_SECRET, ABDM_HFR_FACILITY_ID,
   # ABDM_HIP_ID, ABDM_HIU_ID and every MSG91_* value blank.

   # keycloak (a build variable: set it before the first deploy)
   MFA=on
   ```

4. Once everything runs, turn off automatic deploys on every repo service.
   The certificate names one version, so the code must not change during the
   audit except for fixes the auditor asked for.

## Fill it

1. Run `scripts/deploy/keycloak_mfa.py on` once. A new Keycloak asks for the
   authenticator code but does not record it, and emergency access then stays
   closed. The README section "Turning MFA off and on" says how to run it.
2. In the `backend` service (`railway ssh --service backend`, with the **audit**
   project selected):

   ```bash
   python -m scripts.seed_audit_site --credentials-out /tmp/audit-logins.csv
   python -m scripts.seed_demo_clinic
   ```

   The first command makes one account for each role, a second hospital with
   three accounts, and a password for each. It refuses to run if any other
   hospital exists, which protects the live site. The second adds a day of
   invented patients.
3. Give the auditor the contents of `/tmp/audit-logins.csv` over a private
   channel, then delete the file. Each account sets up its own authenticator at
   the first sign-in.

## Check it before handing it over

- `https://<address>/api/v1/health` answers `{"status":"ok",…}`.
- `https://<address>/auth/admin/` answers 404.
- Signing in as `dev.doctor` asks for an authenticator code.
- `audit2.doctor` cannot find a patient of the first hospital.
- A normal upload works, and its answer says `"scan_status": "clean"`, not
  `skipped`.
- The live site's address, keys and passwords appear nowhere in the variables.

## Tell the auditor

- The address, that all data is invented, and that they may change or delete it.
- The accounts, and that `dev.*` and `audit2.*` belong to two hospitals that must
  never see each other's records.
- Too many requests from one address get HTTP 429. That is a control under test,
  not a fault. If their scanner needs a higher limit, raise it here only and
  put it back before they test the limit itself.
- `app.healthdoc.world` and `abdm.healthdoc.world` are out of scope for any
  active test.

## Afterwards

Save the report, then delete the whole Railway project and its DNS record.
