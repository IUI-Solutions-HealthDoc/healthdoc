# HealthDoc on one server in AWS Mumbai

[server.yaml](server.yaml) is an AWS CloudFormation file. It makes one Ubuntu
server, a network of its own, an encrypted data disk with daily copies and a
fixed address, all in Mumbai (`ap-south-1`). The server then runs everything
with Docker Compose.

- **[AUDIT-SITE.md](AUDIT-SITE.md)**: a temporary site for the security auditor,
  with invented data. It needs nothing from the live site.
- **[LIVE-MOVE.md](LIVE-MOVE.md)**: moving the live site from Railway to a second
  server like this. A separate decision, and not started.

## What runs

`infra/docker-compose.prod.yml` with `infra/docker-compose.cloud.yml` on top.
Only nginx can be reached from the internet, on ports 80 and 443. There is no
SSH port: a terminal opens in the browser through AWS Session Manager.

| Address | Serves |
|---|---|
| `PUBLIC_HOST` | the application, its API, sign-in and the control room |
| `FILES_HOST` | stored files, only with a signed link that the application made |

The certificate for both comes from Let's Encrypt and renews by itself. The
server asks for it once both names point at the server, and tries every minute
until then. nginx picks up a new certificate without a restart.

## The `healthdoc` command

Run it on the server as root (`sudo -i`). Without arguments it lists what it can do.

| To | Run |
|---|---|
| put a new version online | `healthdoc release main`, or a commit in place of `main` |
| see what runs | `healthdoc compose ps` |
| read a log | `healthdoc compose logs --tail 100 backend` |
| copy both databases now | `healthdoc backup` |
| go back to such a copy | `healthdoc restore` lists them, `healthdoc restore 20261224T203000Z` loads one |
| check or change two-factor sign-in | `healthdoc realm keycloak_mfa.py status` |

`release` copies both databases first, builds, starts, and fails loudly if the
site does not answer within five minutes. The site is away for about a minute.
To undo a release that changed no database structure, release the commit before
it. If it did, also restore the copy it made. `restore` replaces both databases,
so anything entered since that copy is lost; it saves the current state first.

The server never updates HealthDoc by itself. Ubuntu installs its own security
updates every night. Some need a restart (`cat /var/run/reboot-required`); after
`reboot` everything starts again on its own.

## Copies

| What | Where | How long |
|---|---|---|
| The data disk, every night at 02:00 India time | AWS snapshots, encrypted | `BackupDays`, 7 by default |
| Both databases, before each release and restore | `/srv/healthdoc/backups` on the data disk | the newest 10 |
| The settings and keys | `/srv/healthdoc/app/.env.production` | also in every snapshot |

**Keep a second copy of `.env.production` outside AWS**, in a password manager.
Without `PII_ENCRYPTION_KEY` and `AADHAAR_HMAC_KEY` in it, stored identity
numbers can never be read again.

To get a whole disk back: in EC2, make a volume from the snapshot in the same
zone, stop the server, detach the data disk, attach the new volume as
`/dev/sdf`, and start the server.

## Size and cost

AWS's price list for Mumbai on 24 December 2026, paid by the hour, 730 hours a
month, before 18% GST:

| | Audit site | Live site | Live site, larger |
|---|---|---|---|
| Server | `r6a.large`, 2 processors, 16 GB: US$52 | the same: US$52 | `m6a.xlarge`, 4 processors, 16 GB: US$81 |
| Two disks of 40 GB | US$7 | US$7 | US$7 |
| Fixed address | US$4 | US$4 | US$4 |
| Daily copies | about US$1 | about US$3 | about US$3 |
| **A month** | **about US$64, US$76 with GST** | **about US$66, US$78 with GST** | **about US$95, US$112 with GST** |

Traffic out is free up to 100 GB a month, then US$0.11 per GB. Committing to one
year, without paying ahead, lowers the server's price by about a third. Do that
for the live site only, and only once its size has proved right.

In a rehearsal with invented data all parts together used 3.3 GB of memory,
1 GB of it the virus scanner. Keycloak grows with use and is limited to 1.5 GB.
Processors matter during `release`, which builds on the server itself: with two,
the site is slower meanwhile, so release the live site in the evening. If it is
also slow at other times, or releases cannot wait, take `m6a.xlarge`: update the
stack with that `InstanceType`. The server restarts, and data and address stay.

## Other applications in the same account

Each gets a stack, and so a server, network and disk of its own, never a place on
HealthDoc's server. Its faults and updates then cannot touch patient records, and it
can be resized or deleted alone. [server.yaml](server.yaml) installs HealthDoc, so
another application needs its own file. Give every stack the tag `app`.

Anyone with `AdministratorAccess` in the account can reach every server in it.
Somebody who works only on another application should not get that policy.

## Limits

- One server. If its zone in Mumbai fails, the site is away until the zone is
  back or a new server is made from the last snapshot. The two databases can be
  up to a day old then.
- Prometheus and Grafana run on the server but send no messages. Nobody is
  told when the site is down.
