# HealthDoc on Railway

This moves the stack that runs on the owner's Mac today onto Railway, so it
stays up when the PC is off and testers, demos and the NHA sandbox reach a
stable address.

**Scope: testing, demos and the NHA sandbox, with test data only.** Railway has no India
region (the nearest is Singapore), and real patient records under ABDM and the
DPDP Act should stay on Indian infrastructure. Live hospitals go on an
Indian-region server using the existing `infra/docker-compose.prod.yml`
([deploy/aws](../aws/README.md)). Nothing here changes that file.

## Why one Railway project, not Railway + Vercel

The app is built for one origin. `/api/v1` and `/auth` are relative, the CSP is
`default-src 'self'`, and keycloak-js signs in through a same-origin
silent-SSO iframe. With the frontend on a separate Vercel domain, sign-in
hangs at "Preparing sign-in…" (CLAUDE.md, "Serving the app on a second
address"). Vercel could proxy `/api` and `/auth` back to Railway, but then the
nginx rate limits and the Keycloak admin block are lost, and every request
makes an extra hop. Every page renders per request (nonce CSP), so Vercel's
CDN would add little. Keeping nginx as the single public entry on Railway
avoids all of this with no application code changes.

## Services

Create one Railway project with region **Southeast Asia (Singapore)** for
every service. Connect the GitHub repo and set branch **`main`** for the
services built from it. **Railway deploys from `main` only**: work still
merges into `staging` first, and a merge of the reviewed staging → main
promotion is what releases it. Don't point any service at `staging`, and
don't create a second Railway environment for it. Turn on **Wait for CI**
in each repo service's settings, so a push to `main` deploys only after its
checks pass.

| Service name (exact) | Source | Root directory | Config file path | Volume | Public domain |
|---|---|---|---|---|---|
| `Postgres` | Railway PostgreSQL template | | | template's | no (TCP proxy only while migrating) |
| `KeycloakDB` | Railway PostgreSQL template | | | template's | no |
| `MongoDB` | Railway MongoDB template | | | template's | no (TCP proxy only while migrating) |
| `Redis` | Railway Redis template | | | template's | no |
| `minio` | repo | `/` | `/deploy/railway/services/minio.json` | `/data` | **no** |
| `files` | repo | `/` | `/deploy/railway/services/files.json` | none | **yes**, port 8080 (signed download links) |
| `keycloak` | repo | `/` | `/deploy/railway/services/keycloak.json` | none | no |
| `backend` | repo | `/backend` | `/deploy/railway/services/backend.json` | optional, see note | no |
| `clamav` | repo | `/` | `/deploy/railway/services/clamav.json` | `/var/lib/clamav` | no |
| `monitor-capture` | repo | `/backend` | `/deploy/railway/services/monitor-capture.json` | none | no |
| `background-workers` | repo | `/backend` | `/deploy/railway/services/background-workers.json` | none | no |
| `frontend` | repo | `/frontend` | `/deploy/railway/services/frontend.json` | none | no |
| `edge` | repo | `/` | `/deploy/railway/services/edge.json` | `/var/log/healthdoc` | **yes**, port 8080, custom domain |
| `abdm-runner-dev001` | repo | `/backend` | `/deploy/railway/services/abdm-runner.json` | none | no |
| `abdm-runner-dev002` | repo | `/backend` | `/deploy/railway/services/abdm-runner.json` | none | no |

The service names matter: other services reach them as
`<name>.railway.internal`, and the `${{Name.VAR}}` references in
[`variables.example.env`](variables.example.env) use them.

What each piece replaces from the local compose stack:

- `edge` is the same nginx: the same `nginx.conf` (rate limits, log format) and the same locations as `prod-conf.d/healthdoc.conf`.
  Railway's edge terminates TLS, so this listens on plain `$PORT`, resolves
  upstreams through Railway's private DNS, and takes the visitor's address from
  `X-Real-IP`, so rate limits count each visitor and the audit trail records
  them. It also closes **WASA W1** on this host by returning 404 for
  `/auth/admin/` and `/auth/realms/master/`.
- `keycloak` bakes the realm and the login theme into the image, because
  Railway cannot bind-mount files. The realm is rendered by
  `scripts/deploy/render_keycloak_realm.py` for `https://$PUBLIC_HOST`, so
  the strong password policy is forced. TOTP (MFA) is **off while HealthDoc
  is being tested**; see "Turning MFA off and on" below.
- `backend` runs `alembic upgrade head` and bucket creation as its pre-deploy
  command, which replaces the `migrate` and `minio-init` containers. A failed
  migration stops the deploy, and the old version keeps serving.
- `minio` is the same pinned source build as `infra/minio/Dockerfile.source`.
  Its makers no longer publish free security fixes, so it must stay private.
- `files` is the only public way to a stored file. It passes a signed download
  link and refuses everything else: no upload, no listing, no other address.
- `clamav` checks every upload for malware. It is optional: files are stored
  unscanned, and marked `skipped`, until `CLAMAV_HOST` is set on `backend`.
  Start the service first and wait for `clamd started` in its log. Once the
  variable is set, uploads are refused whenever the scanner does not answer.
  Then run `python -m scripts.scan_stored_files` once in `backend` to check
  the files stored before it. An infected one can no longer be opened.
- The command centre (control room) is served on the same address here:
  `backend` runs with `API_MODE=all`, and the edge does not block `/monitor`.
  Officers sign in through the `healthdoc` realm with the `monitor` role. This
  suits test data only. Production keeps it on its own server, address and
  login (`infra/docker-compose.control-room.yml`).
- `background-workers` seals the audit trail every minute, checks it once a
  day, creates the next months' audit partitions and refreshes the KPI
  figures. It needs `AUDIT_SIGNING_KEY`, set to the same value here and on
  `backend`, and stops at once without it. Until this service runs, nobody can
  show that an audit entry was not altered. The first run seals the whole
  backlog. A chain that no longer verifies is logged as
  `audit chain does not verify`.
- `monitor-capture` records the command centre's figures every 15 minutes. In
  the same round it refreshes the KPI figures and seals and checks the audit
  trail, so a project without `background-workers` still gets them, only less
  often. The sealing needs the same `AUDIT_SIGNING_KEY` here; without it the
  service logs a warning and does the rest. Outbox delivery stays with
  `background-workers`. Running both is safe.
- Prometheus and Grafana are not part of this setup.

**Web logs on `edge`.** They are kept for a year, but only on the volume at
`/var/log/healthdoc`. Without it every deploy deletes them, and Railway's own
log view goes back only days. CERT-In can ask for 180 days. A year of light use
fits in 1 GB (about US$0.15 a month).

Note on the `backend` volume: the prod image runs as uid 10001, and Railway
volumes mount as root. To keep the audit fallback log across redeploys, attach
a volume at `/var/log/healthdoc` and set `RAILWAY_RUN_UID=0` on `backend`.
Without a volume the fallback file is lost on each redeploy. It is only written
when the audit store is unreachable.

## Steps

### 1. Accounts and domain (owner)

1. Create a Railway account and a project. **Pro** (US$20/month) is the
   right plan: Hobby caps each volume at 5 GB, which Postgres and MinIO
   outgrow, and has no team members. Both plans count the fee as usage
   credit, so at this stack's usage they bill about the same (see Cost).
2. Choose the public hostname under `healthdoc.world`, which is already on
   Cloudflare. These files use `app.healthdoc.world` as the example. Set it as the shared
   variable `PUBLIC_HOST`.

### 2. Create the services

Add the four database templates first, then the repo services from the table.
For each repo service, set **Root Directory** in its Settings.

Railway no longer accepts a config-file path for new services (it answers
"Config as Code is deprecated"). So the files in `services/*.json` serve as the
**record of each service's settings**: copy their Dockerfile path, start command,
pre-deploy command, health check, restart policy and watch paths into the
service's Settings by hand, or through Railway's API.

The backend has **no Railway health check**. Its start command listens on
`::` so Railway's private network (IPv6) reaches it, but that socket refuses
IPv4, and Railway's health probe uses IPv4. With the health check set, a
healthy backend fails every deploy. The edge service still health-checks
`/api/v1/health` through the backend, so a broken backend still fails the
edge deploy.

Paste each block of `variables.example.env` into the matching
service's Raw Editor and fill every blank.

**Copy the secrets marked COPY from the PC's `.env` exactly.** If
`PII_ENCRYPTION_KEY` or the `AADHAAR_*` keys differ, encrypted fields already
in the database cannot be decrypted, and the backend may still start without
any visible error.

Don't deploy `abdm-runner-*` yet. If Railway deploys them on creation, remove
the deployment or scale the service to zero until step 7.

### 3. Freeze the PC

On the Mac, stop the app containers but leave the data stores running. The
two ABDM runners run inside the backend container, so stopping it stops them:

```bash
cd ~/Desktop/healthdoc
docker stop healthdoc-backend-1 healthdoc-frontend-1 healthdoc-nginx-1
# keep postgres, mongo, minio and keycloak running; never recreate keycloak:
# its users live only inside that container (start-dev, embedded H2)
```

From here until step 7, the PC accepts no new writes, so nothing is lost
between the dump and the restore.

### 4. Move the data

Turn on the **TCP Proxy** for `Postgres` and `MongoDB` (Settings
→ Networking) for the copy, and read each one's public URL from its
Variables tab. All commands run on the Mac.

```bash
# HealthDoc PostgreSQL. Dump in custom format, no owners: Railway's role differs.
docker exec healthdoc-postgres-1 pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc --no-owner --no-acl > healthdoc.dump
pg_restore --no-owner --no-acl --clean --if-exists -d "<Postgres DATABASE_PUBLIC_URL>" healthdoc.dump

# MongoDB
docker exec healthdoc-mongo-1 mongodump --archive --gzip -u "$MONGO_ROOT_USER" -p "$MONGO_ROOT_PASSWORD" --authenticationDatabase admin > mongo.archive.gz
mongorestore --archive=mongo.archive.gz --gzip --drop --uri "<MongoDB MONGO_PUBLIC_URL>"

# MinIO files (uploads, reports). Give `minio` a temporary public domain on
# port 9000 for this copy, and delete it straight afterwards.
mc alias set local  http://localhost:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD"
mc alias set railway https://<temporary minio domain> <railway MINIO_ROOT_USER> <railway MINIO_ROOT_PASSWORD>
mc mirror --preserve local/hd-files   railway/hd-files
mc mirror --preserve local/hd-reports railway/hd-reports
```

Container names follow compose project `healthdoc`. Check them with
`docker ps` first. Use a `pg_restore` of the same major version (16), or run it
from `docker run --rm postgres:16-alpine`. Keep the dump files private and
delete them once step 7 passes. They contain the whole database.

Check the counts match before going on. For example, compare
`SELECT count(*) FROM patients` and `SELECT version_num FROM alembic_version`
on both sides.

Turn the TCP proxies off and delete the `minio` domain when done.

### 5. Copy the staff logins

Deploy `keycloak` now (it needs only `KeycloakDB`). The PC's Keycloak runs in `start-dev`, so its users are stored in an embedded
H2 file inside the container, not in a database you can dump. On Railway,
`keycloak` starts with the hardened realm baked into its image (strong
password policy, TOTP off for testing, redirects only to `https://$PUBLIC_HOST`). Users are
then copied across with
[`scripts/copy_keycloak_users.py`](scripts/copy_keycloak_users.py), which:

- reads users and their realm roles from the PC through the admin API
  (read-only, while the server keeps running);
- keeps each user's **Keycloak id**. HealthDoc's `users.keycloak_sub` is that
  id, so the restored Postgres rows still match. New ids would make every
  signed-in call return 401;
- does **not** copy `devpass`. Each user gets a random temporary password and
  must set a new one at first sign-in (and enrol TOTP, if exported with
  `--mfa on`).

```bash
export KEYCLOAK_ADMIN_PASSWORD='<the PC keycloak admin password, from .env>'
python3 deploy/railway/scripts/copy_keycloak_users.py export \
  --source http://127.0.0.1:8081/auth --out kc-users.json --passwords-out kc-temp-passwords.txt

# The admin API is not on the public address (W1). Give the keycloak service a
# temporary Railway domain (Settings -> Networking, port 8080), import, then
# delete that domain.
export KEYCLOAK_ADMIN_PASSWORD='<the Railway keycloak admin password>'
python3 deploy/railway/scripts/copy_keycloak_users.py import \
  --target https://<temporary keycloak domain>/auth --file kc-users.json
```

The import checks that every user exists on Railway with its original id, and
exits non-zero if any is missing. Running it again is safe: existing users are
skipped. Hand out the temporary passwords from `kc-temp-passwords.txt`
privately, then delete both files.

### 6. Deploy and check

Deploy in this order: `minio` → `files` → `keycloak` (already up from step 5) → `backend` (runs migrations) →
`monitor-capture` → `background-workers` → `frontend` → `edge`. Then:

- `https://app.healthdoc.world/api/v1/health` → `{"status":"ok",…}`
- `/api/v1/health/deep` reports Postgres OK
- `https://app.healthdoc.world/auth/admin/` → 404 (W1)
- sign in as one role, open a patient, download a stored file. The link starts
  with the `files` address
- `minio` has no domain under Settings → Networking

### Adding `files` to a site that is already running

No downloads are interrupted if it is done in this order:

1. Create `files` from the table above, give it a Railway domain on port 8080,
   and check that `https://<files domain>/healthz` answers `ok`.
2. Set `MINIO_PUBLIC_ENDPOINT=${{files.RAILWAY_PUBLIC_DOMAIN}}` on `backend` and
   let it redeploy.
3. Open a stored file in the app. The link must start with the `files` address.
4. Delete the public domain of `minio`.

### Upgrading `keycloak`

The new version converts its database when it first starts, and the old
version cannot read it afterwards. So:

1. Choose a quiet time. Nobody can sign in for about a minute, and everyone
   signs in once more.
2. Turn on the TCP proxy of `KeycloakDB`, make a copy, and turn it off again:
   `pg_dump -Fc --no-owner --no-acl -d "<KeycloakDB DATABASE_PUBLIC_URL>" -f keycloak.dump`
3. Release the new version. Its log must say `migrated realm healthdoc`.
4. Sign in as one role, change that account's password, and sign out.

To go back, restore `keycloak.dump` into `KeycloakDB` with
`pg_restore --clean --if-exists --no-owner --no-acl`, and redeploy the previous
version of `keycloak`. Delete the copy once the check has passed: it holds
every account and its password hash.

### 7. Move ABDM callbacks (needs owner approval at the time)

NHA's bridge points at `https://abdm.healthdoc.world`, which today is a
Cloudflare tunnel to the Mac. To move it, add `abdm.healthdoc.world` as a
second custom domain on `edge`, then change that DNS record in Cloudflare from
the tunnel to the CNAME Railway shows. Set Cloudflare SSL to **Full** if the
record is proxied. The bridge URL at NHA stays the same, so there is no
re-registration. Check that a callback GET still returns 405, as it did
locally.

After that, deploy `abdm-runner-dev001` and `abdm-runner-dev002`. **Never run
the runners on the Mac and on Railway at the same time.** They would claim
the same jobs. Both use the `--created-since` values from the work summary.

### 8. Desktop app

`frontend/electron/main.ts` is a thin window that loads `HEALTHDOC_URL`. Point
it at the hosted address:

```bash
cd frontend && HEALTHDOC_URL=https://app.healthdoc.world npm run electron:dev
```

The backend already allows the `app://healthdoc` origin. Building a signed
installer (electron-builder) is a separate follow-up.

## A separate site for the security audit

An auditor must not test the site that holds patients.
[deploy/aws/AUDIT-SITE.md](../aws/AUDIT-SITE.md) describes a temporary site in AWS
Mumbai with invented data. It has not been created.

[deploy/aws/LIVE-MOVE.md](../aws/LIVE-MOVE.md) is the plan for moving the live site
there too, and back.

## Rollback

Until step 7, the Mac is untouched: `docker start healthdoc-backend-1
healthdoc-frontend-1 healthdoc-nginx-1` puts it back. After step 7, switch the `abdm` DNS record back
to the tunnel, stop the Railway runners, and restart the Mac runners.

## Cost

Railway bills by the minute for what each service actually uses
([pricing](https://docs.railway.com/pricing/plans)): RAM US$10 per GB-month,
CPU US$20 per vCPU-month, volumes US$0.15 per GB-month, egress US$0.05 per
GB. Builds are free. Pro's US$20 fee **is** US$20 of usage credit, so the
bill is the larger of US$20 and the usage.

Estimate for test and demo use (light traffic). These are expected steady
memory figures, not measurements:

| Service | RAM | RAM cost |
|---|---|---|
| keycloak (JVM) | ~0.8 GB | $8 |
| backend | ~0.4 GB | $4 |
| frontend (Next.js) | ~0.3 GB | $3 |
| Postgres | ~0.3 GB | $3 |
| MongoDB | ~0.3 GB | $3 |
| minio | ~0.2 GB | $2 |
| clamav (optional) | ~1.2 GB | $12 |
| monitor-capture | ~0.2 GB | $2 |
| background-workers | ~0.2 GB | $2 |
| abdm-runner ×2 | ~0.2 GB each | $4 |
| KeycloakDB | ~0.15 GB | $1.5 |
| Redis, edge, files | <0.1 GB | $1 |
| **RAM total** | **~3.3 GB** | **~$33** |

Add about $10 of CPU (roughly 0.5 vCPU used on average across all services
when idle or lightly used), about $1.50 for ~10 GB of volumes, and under $1
of egress. That is **about US$45 a month in total**, and the US$20 fee is
part of it, not added on top. Heavier use (many testers, large uploads, load
tests) pushes the CPU and egress lines up, to roughly US$60–80.

To keep it down, don't deploy the two ABDM runners until they're needed (−$4),
and set a usage limit under Workspace → Usage so a mistake cannot run up a
bill. Check the usage page after the first week and replace these guesses with
real figures.

## Turning MFA off and on

MFA (authenticator codes at sign-in) is **off while HealthDoc is being
tested** (December 2026). Three places carry the switch, and all three must
agree:

| Where | Off (now) | On (later) |
|---|---|---|
| Live realms (`healthdoc`, `healthdoc-control`) | `python keycloak_mfa.py off` | `python keycloak_mfa.py on` |
| Realm baked into a new Keycloak image | `MFA` build variable unset or `off` | `MFA=on` on the `keycloak` service |
| API (break-glass, HOD `admin_override`) | `MFA_REQUIRED` unset or `false` | `MFA_REQUIRED=true` on `backend` |

[`scripts/deploy/keycloak_mfa.py`](../../scripts/deploy/keycloak_mfa.py)
changes a running realm through the admin API, which this deployment only
serves on the private network, so run it from a service inside the project
(for example `railway ssh --service backend`) with `KEYCLOAK_URL` set to the
internal Keycloak address and `KEYCLOAK_ADMIN_PASSWORD`. `off` disables the
OTP step of the sign-in flow and clears pending authenticator enrolment; it
**keeps** every authenticator already set up, so `on` brings them back
without anyone scanning a new QR code. `status` shows the current state.

**New installation with MFA on.** Run `python keycloak_mfa.py on` once there
too. A fresh realm asks for the code but does not write that into the sign-in
token, and with `MFA_REQUIRED=true` the API then refuses emergency access and
the HOD priority override to everyone. `on` sets the missing part. Someone who
has just set up an authenticator is asked for one more code before emergency
access opens.

**Change password button.** A realm created before 24 December 2026 never
registered Keycloak's change-password page, so the button in the header sends
people straight back. Run
[`scripts/deploy/keycloak_password_change.py`](../../scripts/deploy/keycloak_password_change.py)
`on` once, the same way as above (it needs `keycloak_mfa.py` beside it). Nobody
is made to change a password at sign-in.

**Sign-in history.** A realm created before 24 December 2026 keeps no record of
failed sign-ins. Run
[`scripts/deploy/keycloak_event_log.py`](../../scripts/deploy/keycloak_event_log.py)
`on` once, the same way. It then keeps a year. `status` only reports.
