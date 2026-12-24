# Production observability

The production Compose stack scrapes the internal backend `/metrics` endpoint
with Prometheus and provisions a read-only HealthDoc API dashboard in Grafana.
Neither Prometheus nor `/metrics` is published by Nginx. Grafana binds only to
the host loopback interface.

## Access

Set a unique `GRAFANA_ADMIN_PASSWORD` in the protected production environment
file. On the deployment host open `http://127.0.0.1:3001`, or forward it over
SSH without opening a firewall port:

```bash
ssh -L 3001:127.0.0.1:3001 operator@healthdoc-host
```

Change `GRAFANA_PORT` if 3001 is already allocated. Anonymous access and user
registration are disabled. Prometheus data is retained for 15 days in the
`prometheus-data` volume; Grafana configuration is kept in `grafana-data`.
Grafana update checks, plugin administration, and automatic plugin downloads
are disabled so the production container does not make unapproved background
network requests.

## Initial technical alerts

- `HealthDocBackendDown`: scrape unavailable for one minute (critical).
- `HealthDocHighErrorRate`: aggregate 5xx ratio above 1% for five minutes.
- `HealthDocHighP95Latency`: aggregate p95 latency above two seconds for five
  minutes.

These are service-health baselines, not clinical rules. Do not add a clinical
threshold (for example a critical lab value) without the responsible clinical
owner approving the value, escalation route, and coverage hours.

Prometheus evaluates alerts but this repository does not invent an on-call
receiver. Before go-live, the operator must connect the chosen Alertmanager or
managed notification channel and test one warning and one critical delivery.

## Logs that must be kept

CERT-In can ask for 180 days of logs, of failed events as well as successful
ones, after an incident. The DPDP Rules ask for one year from May 2027, so
HealthDoc keeps a year.

| Log | Where it is | Kept for |
|---|---|---|
| Web requests, without search terms or page contents | `access-YYYY-MM-DD.log` in the `nginx-logs` volume, packed as `.gz` after a day | 365 days, `WEB_LOG_RETENTION_DAYS` (180 or more) |
| Sign-ins, failed sign-ins, changes made in Keycloak | Keycloak's database. Admin console: Realm settings, Events | 365 days |
| Who changed what, who read which patient | HealthDoc's database: `audit_logs`, `data_access_log`, `file_access_log` | Never deleted |
| Messages printed by each service | Docker, at most 20 files of 50 MB per service | Until those are full |
| Performance figures | Prometheus | 15 days |

- **Printed messages** are for finding faults. If an auditor asks for a year of
  these too, send them to a log store on the same server or in India.
- **A Keycloak that was already running** does not re-read the realm file. Run
  `scripts/deploy/keycloak_event_log.py on` once, the same way as
  `keycloak_mfa.py` in `deploy/railway/README.md`. On the control room, add
  `--realm healthdoc-control`.
- **Where:** the directions say logs stay in India. CERT-In's FAQ (question 35)
  allows a copy abroad if it can be handed over in reasonable time.

## Clock

The directions ask every system to follow the time servers of NIC
(`samay1.nic.in`, `samay2.nic.in`) or NPL (`time.nplindia.org`). Containers use
the server's clock, so set it once per server with
[`infra/host/chrony.conf`](../infra/host/chrony.conf) and check it with:

```bash
chronyc sources
```

One line must start with `^*`, and its name must be one of the three. On a cloud
platform such as Railway the clock belongs to the provider. The directions allow
that for systems in several countries, as long as it does not differ from NIC
and NPL. Keep the provider's statement about its time source for the auditor.
