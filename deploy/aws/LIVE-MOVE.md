# Moving the live site from Railway to AWS Mumbai

**Not started. It needs the owner's go-ahead twice:** before step 3, because
real patient records then exist on AWS as well, and before step 5, the switch
itself. It is planned for after the security audit and any retest, once the
audit site ([AUDIT-SITE.md](AUDIT-SITE.md)) is deleted, so that only one HealthDoc
server is paid for at a time.

Steps 1 to 4 do not touch the site that people use. Step 5 takes it offline for
about half an hour, so choose a night. Until staff work on the new site, going
back takes minutes and loses nothing.

## What moves

| | How |
|---|---|
| Main database: patients, visits, bills, audit trail | copied, and every table's rows counted on both sites |
| Sign-in database: accounts, passwords, authenticators | the same. Staff keep their logins |
| Stored files, radiology included | copied, and each one read back and compared |
| The keys that open stored identity numbers and check the audit trail | taken over unchanged. The other passwords are new |
| MongoDB and Redis | not copied. MongoDB holds nothing, Redis only what expires by itself |
| `app.healthdoc.world` and `control.healthdoc.world` | the same addresses, on the new server |
| `abdm.healthdoc.world` | **not changed here.** Look up where it points before step 5. If it reaches Railway, plan its move with the ABDM runners: they must never run in two places |

The new server always runs the virus scanner for uploads and the workers that seal
the audit trail (`clamav` and `background-workers`).

## 1. Make the server

AWS limits how many processors an account may run at once: usually 5, for some
new accounts fewer. This server uses 2. Under *Service Quotas → EC2 → Running
On-Demand Standard instances* ask for 16, a week ahead, to leave room for a larger
server.

As in [AUDIT-SITE.md, step 2](AUDIT-SITE.md#2-make-the-server), but name the stack
`healthdoc-live` and fill in:

| Field | Value |
|---|---|
| Purpose | `live` |
| Address of the site | `app.healthdoc.world` |
| Address for file downloads | `files.healthdoc.world` |
| Version | the commit that runs on Railway, so that only the hosting changes |
| InstanceType | `r6a.large`, or `m6a.xlarge` from the start ([when](README.md#size-and-cost)) |
| BackupDays | `30` |

On the next page add the tag `app` with the value `healthdoc-live`.

The server then waits. In Cloudflare add only `files` now: an A record with the
address from `AddressForDns`, **DNS only**.

## 2. Give it the old site's keys

On a computer with the Railway command line, signed in to the live project:

```bash
railway variables --service backend --json | base64 | fold -w 76
```

On the server (`Terminal` in the stack's *Outputs*), run `sudo -i`, then
`umask 077; base64 -d > /root/backend.json`, paste the lines and press Ctrl+D.
Nothing is saved on the computer that way. Then:

```bash
healthdoc setup --purpose live --public-host app.healthdoc.world \
  --files-host files.healthdoc.world --extra-host control.healthdoc.world \
  --copy-from /root/backend.json
rm /root/backend.json
```

It refuses to start without the keys that open the stored data. Keep a copy of
`/srv/healthdoc/app/.env.production` in the password manager.

**Certificate.** The new server cannot get one by itself while the addresses
still point at Railway, and visitors would see a warning. So prove ownership
through DNS once:

```bash
healthdoc compose run --rm --entrypoint certbot certificates certonly --manual \
  --preferred-challenges dns --agree-tos --register-unsafely-without-email --cert-name healthdoc \
  -d app.healthdoc.world -d files.healthdoc.world -d control.healthdoc.world
healthdoc compose restart certificates
```

It names three TXT records, to be added in Cloudflare one after the other and
deleted afterwards. The certificate lasts 90 days, and the server renews it by
itself once the addresses point at it.

## 3. Rehearse with a copy

Needs the owner's go-ahead: this puts real patient records on AWS.

In Railway, *Postgres*, *KeycloakDB* and the storage service each need a public
address (*Settings → Networking*). Then write `/root/old.env` on the server, with
`umask 077` as before:

```bash
OLD_DATABASE_URL=         # Postgres: DATABASE_PUBLIC_URL
OLD_SIGN_IN_DATABASE_URL= # KeycloakDB: DATABASE_PUBLIC_URL
OLD_FILES_HOST=           # the storage service's address, without https://
OLD_FILES_USER=           # its MINIO_ROOT_USER
OLD_FILES_PASSWORD=       # its MINIO_ROOT_PASSWORD
```

Leave the comments out of the real file. Copy, while the old site stays in use:

```bash
healthdoc copy-live /root/old.env --rehearsal
```

To open the copy before the world does, add this line to `/etc/hosts` on one
computer, and remove it after the test:

```
<the server's address>  app.healthdoc.world control.healthdoc.world files.healthdoc.world
```

Check that:

- staff can sign in with their usual password, and the control room opens at
  `control.healthdoc.world`;
- a known patient, their last bill and a stored file open;
- a new upload can be opened again.

Do not send a one-time code or anything to NHA from the copy: both would be
real. What is entered here is thrown away by step 5.

## 4. Choose the night

- Tell the hospital when the site will be away, for about half an hour.
- In Railway, turn off automatic deploys for every service. Otherwise the next
  merge to `main` starts the old site again next to the new one.
- Decide who checks the site, and until when going back is the plan.

## 5. Switch

Needs the owner's go-ahead for that night.

1. **Stop the old site.** In Railway, remove the running deployment of `edge`,
   `backend`, `monitor-capture` and `keycloak`. Leave the databases and the
   storage running.
2. **Copy.** `healthdoc copy-live /root/old.env`. It must say that all tables have
   the same number of rows on both sites, and how many files it copied. If the
   numbers differ, something still writes to the old site.
3. **Look at it** through `/etc/hosts` as in step 3. The newest visit of the day
   must be there.
4. **Point the addresses at it.** In Cloudflare, write down the two CNAME records
   `app` and `control`, then replace each with an A record with the server's
   address, **DNS only**. It takes up to five minutes to reach everyone.
5. **Check from a phone** on mobile data: sign in, open a patient.
6. In Railway, remove the public addresses of both databases again. Leave the
   rest as it is.

## Going back

**Nobody has worked on the new site yet:** put the two CNAME records back, start
the four Railway services again, and run `healthdoc compose stop` on the server.
Nothing is lost.

**Staff have worked on the new site:** repairing it is nearly always better,
because going back means another half hour offline. If it must be:

1. Give both Railway databases their public address again.
2. `healthdoc copy-back /root/old.env`. It stops the new site, saves its databases,
   replaces the old site's data with them, and counts and compares again. The
   new site stays stopped.
3. Start the four Railway services and put the CNAME records back.

This works while Railway runs the same HealthDoc version. After a release on
AWS that changed the database, first put that version on Railway too.

## Afterwards

- Scripts that were run with `railway ssh` now run with
  `healthdoc compose exec backend python -m …`, and new versions go online with
  `healthdoc release main` instead of by themselves.
- After two weeks without trouble, with the owner's go-ahead: delete the Railway
  project, `/root/old.env` and the `*-live-*` files in `/srv/healthdoc/backups`.
