#!/usr/bin/env bash
# One-off cut-over of SCH-PINCÉR from the hand-applied `kir-prod` deployment in
# `vc-kirdev` to the `schpincer` app in `vc2` (README.md, "First-time setup /
# migration from the old deployment", step 5).
#
#   OLD_CONTEXT=<vc-kirdev context> NEW_CONTEXT=<vc2 context> ./migrate-from-kir-prod.sh --check
#   OLD_CONTEXT=<vc-kirdev context> NEW_CONTEXT=<vc2 context> ./migrate-from-kir-prod.sh
#
# Both contexts must be in $KUBECONFIG (e.g. KUBECONFIG=~/.kube/config:vc2.kubeconfig).
#
#   --check   only run the preflight checks (read-only)
#   --yes     don't ask for confirmation
#
# What it does:
#   1. preflight: both clusters reachable, old app running, new app healthy with
#      its Secrets filled in, new database and uploads volume still empty
#   2. stops the old app (scale to 0): downtime starts here
#   3. dumps the old database, drops the empty schema Hibernate created in the new
#      one and restores the dump as the `schpincer` role (single transaction)
#   4. copies the uploads from the old PVC (via a temporary pod) to the new one
#   5. verifies row counts per table and an md5 over all uploaded files
#   6. restarts the new app, smoke-tests it through the new ingress, starts an
#      on-demand Barman backup
#
# If anything fails after step 2, the old app is scaled back up (DNS still points
# to it, so that is a full rollback). After success the old app stays down until
# DNS is switched; the script prints what's next.
#
# Set FORCE=1 to run even though the new database/volume already has data (e.g.
# to redo a migration before the DNS switch). It overwrites them.

# The single-quoted `$(...)`/`$1`/`$@` are expanded inside the pods, not here.
# shellcheck disable=SC2016

set -Eeuo pipefail

HOST="schpincer.sch.bme.hu"
OLD_NS="kir-prod"
NEW_NS="schpincer"
OLD_APP="schpincer"                            # StatefulSet
OLD_DB_POD="schpincer-postgres-postgresql-0"   # Bitnami Helm release `schpincer-postgres`
OLD_UPLOADS_PVC="schpincer-pv-schpincer-0"     # mounted at /permanent in the old pod
UPLOADS="/permanent/external"
COPY_POD="schpincer-migrate-uploads"

CHECK_ONLY=0
ASSUME_YES=0
for arg in "$@"; do
    case "$arg" in
        --check) CHECK_ONLY=1 ;;
        --yes) ASSUME_YES=1 ;;
        *) echo "unknown argument: $arg" >&2; exit 2 ;;
    esac
done

: "${OLD_CONTEXT:?set OLD_CONTEXT to the vc-kirdev kubectl context}"
: "${NEW_CONTEXT:?set NEW_CONTEXT to the vc2 kubectl context}"
FORCE="${FORCE:-0}"
WORK_DIR="${WORK_DIR:-./schpincer-migration-$(date +%Y%m%d-%H%M%S)}"

old() { kubectl --context "$OLD_CONTEXT" -n "$OLD_NS" "$@"; }
new() { kubectl --context "$NEW_CONTEXT" -n "$NEW_NS" "$@"; }

old_psql() {
    old exec -i "$OLD_DB_POD" -c postgresql -- sh -c \
        'PGPASSWORD="$(cat /opt/bitnami/postgresql/secrets/password)" exec psql -U admin -d schpincer -v ON_ERROR_STOP=1 -Atq "$@"' \
        sh "$@"
}
new_psql() { new exec -i "$PRIMARY" -c postgres -- psql -U postgres -d schpincer -v ON_ERROR_STOP=1 -Atq "$@"; }

step() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
info() { printf '    %s\n' "$*"; }
fail() { printf '\033[1;31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

# --- rollback -------------------------------------------------------------

OLD_STOPPED=0
DONE=0

cleanup() {
    local status=$?
    old delete pod "$COPY_POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true
    if [[ $OLD_STOPPED == 1 && $DONE == 0 ]]; then
        printf '\n\033[1;31mMigration failed (exit %s): scaling the old app back up.\033[0m\n' "$status" >&2
        # The copy pod must release the RWO volume before the old pod can mount it.
        old wait --for=delete "pod/$COPY_POD" --timeout=2m >/dev/null 2>&1 || true
        if old scale "statefulset/$OLD_APP" --replicas=1; then
            echo "The old deployment is serving again; DNS was not touched. The new database/volume may be" >&2
            echo "half-migrated: rerun with FORCE=1 once the cause is fixed." >&2
        else
            echo "Could not scale it back up! Run: kubectl --context $OLD_CONTEXT -n $OLD_NS scale statefulset/$OLD_APP --replicas=1" >&2
        fi
    fi
}
trap cleanup EXIT

# --- 1. preflight ---------------------------------------------------------

step "Preflight"
for tool in kubectl jq curl; do command -v "$tool" >/dev/null || fail "$tool is not installed"; done

old get "statefulset/$OLD_APP" >/dev/null || fail "cannot read $OLD_NS/$OLD_APP in context $OLD_CONTEXT"
new get deployment/schpincer >/dev/null || fail "cannot read $NEW_NS/schpincer in context $NEW_CONTEXT"

[[ "$(old get "statefulset/$OLD_APP" -o jsonpath='{.status.readyReplicas}')" == 1 ]] ||
    fail "old app $OLD_NS/$OLD_APP is not running (already migrated?)"
old get "pvc/$OLD_UPLOADS_PVC" >/dev/null || fail "old uploads PVC $OLD_UPLOADS_PVC not found"
[[ "$(old_psql -c 'select 1')" == 1 ]] || fail "cannot query the old database"
info "old: app running, database reachable"

sync_status="$(kubectl --context "$NEW_CONTEXT" -n argocd get application schpincer -o jsonpath='{.status.sync.status}/{.status.health.status}')"
[[ "$sync_status" == "Synced/Healthy" ]] || fail "Argo CD application schpincer is $sync_status, expected Synced/Healthy"
[[ "$(new get cluster schpincer-db -o jsonpath='{.status.phase}')" == "Cluster in healthy state" ]] ||
    fail "CNPG cluster schpincer-db is not healthy"
PRIMARY="$(new get pod -l cnpg.io/cluster=schpincer-db,cnpg.io/instanceRole=primary -o name)"
[[ -n "$PRIMARY" ]] || fail "no primary pod for schpincer-db"
new rollout status deployment/schpincer --timeout=10s >/dev/null || fail "new deployment is not ready"

require_keys() {
    local secret="$1"; shift
    local keys; keys="$(new get secret "$secret" -o json | jq -r '.data // {} | keys | join(" ")')"
    for key in "$@"; do [[ " $keys " == *" $key "* ]] || fail "secret $secret has no $key"; done
}
require_keys schpincer-secrets SCHPINCER_AUTHSCH_ID SCHPINCER_AUTHSCH_KEY
require_keys schpincer-db-backup-secrets ACCESS_KEY_ID ACCESS_SECRET_KEY
require_keys schpincer-uploads-backup-secrets RESTIC_PASSWORD AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
info "new: Argo CD Synced/Healthy, database healthy ($PRIMARY), app ready, secrets filled in"

new_users="$(new_psql -c "select case when to_regclass('public.users') is null then 0 else (select count(*) from public.users) end")"
new_files="$(new exec deployment/schpincer -c schpincer -- find "$UPLOADS" -type f | wc -l)"
if [[ "$new_users" != 0 || "$new_files" != 0 ]]; then
    [[ "$FORCE" == 1 ]] || fail "new side already has data ($new_users users, $new_files files); set FORCE=1 to overwrite it"
    info "new side has data ($new_users users, $new_files files): FORCE=1, it will be overwritten"
else
    info "new: database and uploads volume are empty"
fi

NEW_IP="$(new get ingress schpincer -o jsonpath='{.status.loadBalancer.ingress[0].ip}')"
[[ -n "$NEW_IP" ]] || fail "new ingress has no address yet"
info "DNS: $HOST -> $(getent hosts "$HOST" | awk '{print $1}' | tr '\n' ' ')(new ingress: $NEW_IP)"

old_tables=()
while IFS= read -r table; do old_tables+=("$table"); done < <(
    old_psql -c "select tablename from pg_tables where schemaname = 'public' order by 1")
info "old database: ${#old_tables[@]} tables, $(old_psql -c 'select count(*) from users') users"

if [[ $CHECK_ONLY == 1 ]]; then
    step "Preflight passed (--check: nothing changed)"
    exit 0
fi

if [[ $ASSUME_YES != 1 ]]; then
    printf '\nThis stops the old app (%s/%s): %s is down until DNS points to %s.\n' "$OLD_NS" "$OLD_APP" "$HOST" "$NEW_IP"
    read -rp 'Type "migrate" to continue: ' answer
    [[ "$answer" == migrate ]] || fail "aborted"
fi

mkdir -p "$WORK_DIR"
chmod 700 "$WORK_DIR"

# --- 2. stop the old app --------------------------------------------------

step "Stopping the old app"
OLD_STOPPED=1
old scale "statefulset/$OLD_APP" --replicas=0
old wait --for=delete "pod/$OLD_APP-0" --timeout=3m
info "old app stopped at $(date +%T)"

# --- 3. database ----------------------------------------------------------

step "Dumping the old database"
old exec "$OLD_DB_POD" -c postgresql -- sh -c \
    'PGPASSWORD="$(cat /opt/bitnami/postgresql/secrets/password)" exec pg_dump -U admin -d schpincer -Fc --no-owner --no-acl' \
    >"$WORK_DIR/schpincer.dump"
[[ -s "$WORK_DIR/schpincer.dump" ]] || fail "empty dump"
info "$WORK_DIR/schpincer.dump ($(du -h "$WORK_DIR/schpincer.dump" | cut -f1))"

step "Restoring into the new database"
# Hibernate (ddl-auto=update) created an empty schema on first start; drop it.
# The app's idle connections hold no locks; don't wait forever if one does.
new_psql -c "SET client_min_messages = warning; SET lock_timeout = '30s';
    DROP SCHEMA public CASCADE; CREATE SCHEMA public AUTHORIZATION schpincer;"
new exec -i "$PRIMARY" -c postgres -- pg_restore -U postgres -d schpincer \
    --no-owner --no-acl --role=schpincer --single-transaction --exit-on-error <"$WORK_DIR/schpincer.dump"
info "restored"

step "Comparing row counts"
for table in "${old_tables[@]}"; do
    count_sql="select count(*) from public.\"$table\""
    old_count="$(old_psql -c "$count_sql")"
    new_count="$(new_psql -c "$count_sql")"
    [[ "$old_count" == "$new_count" ]] || fail "$table: $old_count rows in the old database, $new_count in the new one"
    info "$(printf '%-25s %8s' "$table" "$new_count")"
done
foreign="$(new_psql -c "select count(*) from pg_tables where schemaname = 'public' and tableowner <> 'schpincer'")"
[[ "$foreign" == 0 ]] || fail "$foreign tables are not owned by schpincer"

# --- 4. uploads -----------------------------------------------------------

step "Copying the uploads"
old apply -f - >/dev/null <<EOF
apiVersion: v1
kind: Pod
metadata:
  name: $COPY_POD
spec:
  restartPolicy: Never
  automountServiceAccountToken: false
  containers:
    - name: copy
      image: busybox:1.37
      command: ["sleep", "3600"]
      resources:
        requests: { cpu: 10m, memory: 16Mi, ephemeral-storage: "0" }
        limits: { cpu: 500m, memory: 128Mi, ephemeral-storage: 100Mi }
      volumeMounts:
        - { name: data, mountPath: /permanent, readOnly: true }
  volumes:
    - name: data
      persistentVolumeClaim: { claimName: $OLD_UPLOADS_PVC, readOnly: true }
EOF
old wait --for=condition=Ready "pod/$COPY_POD" --timeout=5m

if [[ "$FORCE" == 1 ]]; then
    new exec deployment/schpincer -c schpincer -- sh -c "find '$UPLOADS' -mindepth 1 -delete"
fi
old exec "$COPY_POD" -- tar -C "$UPLOADS" -cf - . |
    new exec -i deployment/schpincer -c schpincer -- tar -C "$UPLOADS" -xf -

checksum='cd "$1" && find . -type f -exec md5sum {} + | sort | md5sum | cut -d" " -f1; find . -type f | wc -l'
old_sum="$(old exec "$COPY_POD" -- sh -c "$checksum" sh "$UPLOADS")"
new_sum="$(new exec deployment/schpincer -c schpincer -- sh -c "$checksum" sh "$UPLOADS")"
[[ "$old_sum" == "$new_sum" ]] || fail "uploads differ after the copy (old: ${old_sum//$'\n'/ }, new: ${new_sum//$'\n'/ })"
info "$(echo "$new_sum" | tail -1) files copied, checksums match"
old delete pod "$COPY_POD" --wait=false >/dev/null

# The first VolSync backup ran on the empty volume; if it had failed, its source
# snapshot would be reused by the retry. Drop it so the next backup is fresh.
new delete volumesnapshot volsync-schpincer-uploads-backup-src --ignore-not-found >/dev/null

# --- 5. restart and smoke test --------------------------------------------

step "Restarting the new app"
new rollout restart deployment/schpincer >/dev/null
new rollout status deployment/schpincer --timeout=5m

code() { curl -sk -o /dev/null -w '%{http_code}' --resolve "$HOST:443:$NEW_IP" "https://$HOST$1"; }
[[ "$(code /)" == 200 ]] || fail "https://$HOST/ via $NEW_IP did not return 200"
[[ "$(code /actuator/env)" == 403 ]] || fail "/actuator/env via $NEW_IP is not blocked"
info "/ returns 200, /actuator/env returns 403 (via $NEW_IP)"

DONE=1

# --- 6. backup ------------------------------------------------------------

step "Starting an on-demand database backup"
backup="schpincer-db-migration-$(date +%Y%m%d%H%M%S)"
new create -f - >/dev/null <<EOF
apiVersion: postgresql.cnpg.io/v1
kind: Backup
metadata:
  name: $backup
spec:
  cluster: { name: schpincer-db }
  method: plugin
  pluginConfiguration: { name: barman-cloud.cloudnative-pg.io }
EOF
if new wait --for=jsonpath='{.status.phase}'=completed "backup/$backup" --timeout=10m >/dev/null 2>&1; then
    info "backup $backup completed"
else
    info "WARNING: backup $backup did not complete in 10 minutes: kubectl -n $NEW_NS describe backup $backup"
fi

step "Migration done; the old app stays scaled down"
cat <<EOF
    Next:
    1. Change the DNS record of $HOST to $NEW_IP, then wait for the certificate:
         kubectl --context $NEW_CONTEXT -n $NEW_NS get certificate schpincer-tls-cert
    2. Log in with AuthSCH and check an order.
    3. Delete $WORK_DIR when you no longer need it: the dump contains personal data.

    Rollback before the DNS switch (writes made to the new app since then are lost):
      kubectl --context $OLD_CONTEXT -n $OLD_NS scale statefulset/$OLD_APP --replicas=1
EOF
