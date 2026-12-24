#!/usr/bin/env bash
# Runs HealthDoc on a single server. Installed as `healthdoc` by server.yaml.
#
#   healthdoc setup --purpose audit --public-host NAME --files-host NAME [--email ADDRESS]
#                          make the settings with new secrets, build and start
#   healthdoc release [VERSION]
#                          back up, then build and start VERSION (a commit, tag or
#                          branch), or what is checked out if none is given
#   healthdoc fill-audit   make the auditor's accounts and invented patients
#   healthdoc backup       copy both databases into /srv/healthdoc/backups
#   healthdoc restore TIME put both databases back as they were in the backup of
#                          that TIME, e.g. 20261224T203000Z
#   healthdoc copy-live FILE [--rehearsal]
#                          replace everything here with the old live site's data
#                          (LIVE-MOVE.md says what goes into FILE)
#   healthdoc copy-back FILE
#                          the other way: replace the old site's data with this
#   healthdoc realm SCRIPT ...
#                          run a script from scripts/deploy against this sign-in
#                          server, e.g. healthdoc realm keycloak_mfa.py status
#   healthdoc compose ...  docker compose with the right files, e.g. ps, logs
set -euo pipefail
cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/../.."
ENV_FILE=.env.production
BACKUPS=${HEALTHDOC_BACKUPS:-/srv/healthdoc/backups}

compose() {
    docker compose --env-file "$ENV_FILE" -f infra/docker-compose.prod.yml -f infra/docker-compose.cloud.yml "$@"
}
setting() { sed -n "s/^$1=//p" "$ENV_FILE" | sed "s/^'\(.*\)'\$/\1/"; }
running() { [ -n "$(compose ps --status running -q "$1" 2>/dev/null)" ]; }

setup() {
    if [ -e "$ENV_FILE" ]; then
        echo "$ENV_FILE exists already. Its keys open the stored data, so it is never replaced." >&2
        echo "To finish a setup that stopped half way: healthdoc release" >&2
        exit 1
    fi
    # Into a new file first: a refused setting must not leave a half-written one.
    (umask 077 && python3 deploy/aws/make_env.py "$@" > "$ENV_FILE.new")
    mv "$ENV_FILE.new" "$ENV_FILE"
    release
}

# nginx does not start without a certificate, and the certificate authority
# needs nginx to answer. This one is replaced as soon as the names point here.
placeholder_certificate() {
    local certificate key
    certificate=$(setting TLS_CERT_PATH) key=$(setting TLS_KEY_PATH)
    [ ! -e "$certificate" ] || return 0
    mkdir -p "$(dirname "$certificate")" "$(dirname "$key")"
    (umask 077 && openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 30 \
        -subj "/CN=$(setting PUBLIC_HOST)" -keyout "$key" -out "$certificate" 2>/dev/null)
}

release() {
    if [ $# -gt 0 ]; then
        git fetch --quiet --tags origin
        # A branch means its newest commit on GitHub, not an old local copy.
        git checkout --quiet --detach "$(git rev-parse --verify --quiet "origin/$1^{commit}" || git rev-parse --verify "$1^{commit}")"
    fi
    placeholder_certificate
    if running postgres; then backup; fi
    compose build --pull
    compose up -d --remove-orphans
    # nginx looks up the others' addresses once, and a rebuilt one has a new one.
    compose restart nginx
    wait_until_healthy
    if [ "$(setting KEYCLOAK_MFA)" = on ]; then
        # A new realm asks for the code but does not say so in the token, and
        # emergency access then stays closed (deploy/railway/README.md).
        realm keycloak_mfa.py on
    fi
    mkdir -p "$BACKUPS"
    for service in postgres keycloak-db; do
        find "$BACKUPS" -name "$service-2*.dump" | sort -r | tail -n +11 | xargs -r rm --
    done
    docker image prune -f >/dev/null
    docker builder prune -f --filter until=168h >/dev/null
    echo "Running $(git log -1 --format='%h of %cs, %s')"
}

wait_until_healthy() {
    local host answer
    host=$(setting PUBLIC_HOST)
    for _ in $(seq 60); do
        # -k: the certificate may still be the placeholder. This never leaves the server.
        answer=$(curl -sk --noproxy "*" --max-time 5 --resolve "$host:443:127.0.0.1" "https://$host/api/v1/health/deep" || true)
        if grep -Eq '"status": ?"ok"' <<<"$answer" && curl -skf --noproxy "*" --max-time 5 -o /dev/null \
            --resolve "$host:443:127.0.0.1" "https://$host/auth/realms/healthdoc/.well-known/openid-configuration"; then
            return 0
        fi
        sleep 5
    done
    echo "Not healthy after five minutes. Last answer: ${answer:-none}. See: healthdoc compose logs --tail 100" >&2
    return 1
}

backup() (
    umask 077
    mkdir -p "$BACKUPS"
    rm -f "$BACKUPS"/*.part
    stamp=$(date -u +%Y%m%dT%H%M%SZ)
    for service in postgres keycloak-db; do
        file="$BACKUPS/$service-$stamp.dump"
        # Single quotes: the names are looked up inside the container.
        # shellcheck disable=SC2016
        compose exec -T "$service" sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc --no-owner --no-acl' > "$file.part"
        # A cut-off copy can look fine until the day it is needed.
        compose exec -T "$service" pg_restore --list < "$file.part" > /dev/null
        mv "$file.part" "$file"
        echo "$file"
    done
)

# Stops the site and loads both databases from one backup. Leaves it stopped, so
# that nobody works in a half-restored site and the caller can compare first.
load() {
    local service
    for service in postgres keycloak-db; do
        if [ ! -s "$BACKUPS/$service-$1.dump" ]; then
            echo "There is no $BACKUPS/$service-$1.dump" >&2
            exit 1
        fi
    done
    echo "First a backup of what is replaced:"
    backup
    compose stop
    compose up -d --wait postgres keycloak-db
    for service in postgres keycloak-db; do
        # shellcheck disable=SC2016
        compose exec -T "$service" sh -c 'dropdb --force -U "$POSTGRES_USER" "$POSTGRES_DB" && createdb -U "$POSTGRES_USER" "$POSTGRES_DB"'
        # shellcheck disable=SC2016
        compose exec -T "$service" sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --single-transaction --exit-on-error --no-owner --no-acl' \
            < "$BACKUPS/$service-$1.dump"
    done
}

start() {
    compose up -d
    compose restart nginx
    wait_until_healthy
}

restore() {
    if [ $# -ne 1 ]; then
        echo "Give the time of the backup. There are:" >&2
        find "$BACKUPS" -name 'postgres-*.dump' -printf '%f\n' | sed 's/^postgres-\(.*\)\.dump$/  \1/' | sort >&2
        exit 2
    fi
    load "$1"
    start
    echo "Restored the backup of $1"
}

# One line per table with its number of rows. Takes the command that opens the database.
count_rows() {
    compose exec -T -e PGSSLMODE -e OLD_URL "$1" sh -c "$2" <<'SQL'
select schemaname || '.' || relname || ' ' || (xpath('/row/n/text()', query_to_xml(
    format('select count(*) as n from %I.%I', schemaname, relname), false, true, '')))[1]
from pg_stat_user_tables order by 1;
SQL
}

# Reads the addresses of the old databases and storage. Patients' records cross
# the internet between the two sites, so never without encryption.
read_old_site() {
    local file=${1:-} name value
    for name in OLD_DATABASE_URL OLD_SIGN_IN_DATABASE_URL OLD_FILES_HOST OLD_FILES_USER OLD_FILES_PASSWORD; do
        value=$(sed -n "s/^$name=//p" "$file")
        if [ -z "$value" ]; then
            echo "$file has no $name. LIVE-MOVE.md says what goes into it." >&2
            exit 1
        fi
        export "$name=$value"
    done
    export PGSSLMODE=require OLD_URL
}
use_old() {
    case $1 in
        postgres) OLD_URL=$OLD_DATABASE_URL ;;
        keycloak-db) OLD_URL=$OLD_SIGN_IN_DATABASE_URL ;;
    esac
}

# Prints the tables that differ, with their number of rows on both sites.
same_rows() {
    local service here there
    here=$(mktemp) there=$(mktemp)
    for service in postgres keycloak-db; do
        use_old "$service"
        # shellcheck disable=SC2016
        count_rows "$service" 'psql -At -d "$OLD_URL"' >> "$there"
        # shellcheck disable=SC2016
        PGSSLMODE=prefer count_rows "$service" 'psql -At -U "$POSTGRES_USER" -d "$POSTGRES_DB"' >> "$here"
    done
    diff --label "old site" --label "this site" -U0 "$there" "$here" || return 1
    echo "All $(wc -l < "$here") tables have the same number of rows on both sites, $(awk '{n += $2} END {print n}' "$here") in total."
}

copy_files() {
    compose up -d --wait minio
    compose run --rm --no-deps -T -v "$PWD/deploy/aws/copy_files.py:/copy_files.py:ro" -e OLD_FILES_HOST \
        -e OLD_FILES_USER -e OLD_FILES_PASSWORD --entrypoint python backend /copy_files.py "$1"
}

copy_live() {
    local stamp service
    read_old_site "${1:-}"
    stamp=live-$(date -u +%Y%m%dT%H%M%SZ)
    mkdir -p "$BACKUPS"
    for service in postgres keycloak-db; do
        use_old "$service"
        # shellcheck disable=SC2016
        (umask 077 && compose exec -T -e PGSSLMODE -e OLD_URL "$service" \
            sh -c 'pg_dump -d "$OLD_URL" -Fc --no-owner --no-acl' > "$BACKUPS/$service-$stamp.dump")
    done
    load "$stamp"
    if ! same_rows; then
        if [ "${2:-}" != --rehearsal ]; then
            echo "Somebody was still working on the old site. Stop it there and run this again. This site stays stopped." >&2
            exit 1
        fi
        echo "Different, because the old site is still in use. For a rehearsal that is fine."
    fi
    copy_files here
    start
}

copy_back() {
    local service answer
    read_old_site "${1:-}"
    read -rp "This replaces everything on the OLD site with what is here. Type yes to go on: " answer
    [ "$answer" = yes ] || exit 1
    compose stop
    compose up -d --wait postgres keycloak-db
    backup
    for service in postgres keycloak-db; do
        use_old "$service"
        # All or nothing: if it fails, the old site still has its own data. Not
        # pg_restore --clean, which cannot drop tables that are split by month.
        # shellcheck disable=SC2016
        compose exec -T -e PGSSLMODE -e OLD_URL "$service" sh -ec '
            trap "rm -f /tmp/back.sql" EXIT
            pg_restore --no-owner --no-acl -f /tmp/back.sql
            PGOPTIONS="-c client_min_messages=warning" psql -d "$OLD_URL" -q -o /dev/null -v ON_ERROR_STOP=1 --single-transaction \
                -c "drop schema public cascade" -c "create schema public" -f /tmp/back.sql' \
            < "$(find "$BACKUPS" -name "$service-2*.dump" | sort | tail -n 1)"
    done
    same_rows
    copy_files back
    echo "The old site has everything. This one stays stopped, so that nobody works in both."
}

realm() (
    script=$1
    shift
    KEYCLOAK_ADMIN=$(setting KEYCLOAK_ADMIN)
    KEYCLOAK_ADMIN_PASSWORD=$(setting KEYCLOAK_ADMIN_PASSWORD)
    export KEYCLOAK_ADMIN KEYCLOAK_ADMIN_PASSWORD
    compose run --rm --no-deps -T -v "$PWD/scripts/deploy:/realm:ro" -e KEYCLOAK_URL=http://keycloak:8080/auth \
        -e KEYCLOAK_ADMIN -e KEYCLOAK_ADMIN_PASSWORD --entrypoint python realm-init "/realm/$script" "$@"
)

fill_audit() {
    compose exec -T backend python -m scripts.seed_audit_site --credentials-out /tmp/audit-logins.csv
    compose exec -T backend python -m scripts.seed_demo_clinic
    echo "Show the logins:   healthdoc compose exec backend cat /tmp/audit-logins.csv"
    echo "Then delete them:  healthdoc compose exec backend rm /tmp/audit-logins.csv"
}

case ${1:-} in
    setup) shift; setup "$@" ;;
    release) shift; release "$@" ;;
    fill-audit) fill_audit ;;
    backup) backup ;;
    restore) shift; restore "$@" ;;
    copy-live) shift; copy_live "$@" ;;
    copy-back) shift; copy_back "$@" ;;
    realm) shift; realm "$@" ;;
    compose) shift; compose "$@" ;;
    *) sed -n '2,/^set /{/^#/s/^# \{0,1\}//p}' "${BASH_SOURCE[0]}"; exit 2 ;;
esac
