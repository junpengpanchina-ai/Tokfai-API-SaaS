#!/usr/bin/env bash
# Deploy the universal GRSAI proxy after 0048 has already been applied
# in the Supabase SQL Editor. This script never runs migrations and never
# requires DB_URL.
set -euo pipefail

OLD_COMMIT=04c94808fa88f4637b38e9637d1e0e149d1524eb
OLD_RELEASE="/opt/tokfai-releases/$OLD_COMMIT"
OLD_ENV="$OLD_RELEASE/apps/dmit-api/.env"
CANDIDATE_PORT=8791
PUBLIC_PORT=8790
BASE="http://127.0.0.1:${CANDIDATE_PORT}"

if [[ -z "${TOKFAI_API_KEY:-}" ]]; then
  if [[ -t 0 ]]; then
    read -r -s -p "TOKFAI_API_KEY: " TOKFAI_API_KEY
    printf '\n'
  else
    echo "TOKFAI_API_KEY is required" >&2
    exit 1
  fi
fi
if [[ -z "${TOKFAI_API_KEY}" ]]; then
  echo "TOKFAI_API_KEY is required" >&2
  exit 1
fi

read_env_value() {
  local file="$1"
  local key="$2"
  local line
  line="$(grep -E "^${key}=" "$file" | tail -n 1 || true)"
  line="${line#*=}"
  line="${line%$'\r'}"
  if [[ "$line" == \"*\" && "$line" == *\" ]]; then
    line="${line:1:${#line}-2}"
  elif [[ "$line" == \'*\' && "$line" == *\' ]]; then
    line="${line:1:${#line}-2}"
  fi
  printf '%s' "$line"
}

rest_status() {
  local path="$1"
  curl -sS -o /tmp/tokfai-0048-rest.json -w '%{http_code}' \
    "${SUPABASE_URL%/}/rest/v1/${path}" \
    -H "apikey: ${SUPABASE_SERVICE_ROLE_KEY}" \
    -H "Authorization: Bearer ${SUPABASE_SERVICE_ROLE_KEY}" \
    -H "Accept: application/json"
}

http_code() {
  curl -sS -o /tmp/tokfai-smoke-body -w '%{http_code}' "$@"
}

echo "0048 must already be applied in the Supabase SQL Editor"
test -d /opt/tokfai-recovery
test -f "$OLD_ENV"
id deploy >/dev/null

SUPABASE_URL="$(read_env_value "$OLD_ENV" SUPABASE_URL)"
SUPABASE_SERVICE_ROLE_KEY="$(read_env_value "$OLD_ENV" SUPABASE_SERVICE_ROLE_KEY)"
if [[ -z "$SUPABASE_URL" || -z "$SUPABASE_SERVICE_ROLE_KEY" ]]; then
  echo "production .env is missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY" >&2
  exit 1
fi

synced_code="$(rest_status "grsai_synced_models?select=model_id&limit=1")"
jobs_code="$(rest_status "grsai_proxy_jobs?select=id&limit=1")"
lock_code="$(rest_status "grsai_catalog_sync_lock?id=eq.default&select=id")"
if [[ "$synced_code" != 200 || "$jobs_code" != 200 || "$lock_code" != 200 ]]; then
  echo "0048 REST check failed synced=$synced_code jobs=$jobs_code lock=$lock_code" >&2
  echo "apply supabase/migrations/0048_grsai_universal_proxy.sql in the SQL Editor first" >&2
  exit 1
fi
python3 - <<'PY'
import json
rows = json.load(open("/tmp/tokfai-0048-rest.json"))
assert isinstance(rows, list) and rows and rows[0].get("id") == "default", "0048 lock row missing"
print("0048_rest_ok")
PY

cd /opt/tokfai-recovery
git fetch origin
NEW_COMMIT="$(git rev-parse origin/main)"
test -n "$NEW_COMMIT"
test "$NEW_COMMIT" != "$OLD_COMMIT"
echo "origin/main $NEW_COMMIT"

RELEASE="/opt/tokfai-releases/$NEW_COMMIT"
test ! -e "$RELEASE"
git worktree add --detach "$RELEASE" "$NEW_COMMIT"
test "$(git -C "$RELEASE" rev-parse HEAD)" = "$NEW_COMMIT"
test -f "$RELEASE/docs/ops-reports/deploy-after-0048.sh"
test -f "$RELEASE/supabase/migrations/0048_grsai_universal_proxy.sql"

install -m 600 "$OLD_ENV" "$RELEASE/apps/dmit-api/.env"
chown -R deploy:deploy "$RELEASE"
chmod 600 "$RELEASE/apps/dmit-api/.env"
echo "copied .env from $OLD_COMMIT"

sudo -u deploy -H bash -lc "
  set -euo pipefail
  cd '$RELEASE/apps/dmit-api'
  npm ci
  npm run typecheck
  npm run build
"

ss -lntp | grep -E '8790|8791|8789' || true
if ss -lntp | grep -q ":${CANDIDATE_PORT}"; then
  echo "${CANDIDATE_PORT} is already in use; stop" >&2
  exit 1
fi
if sudo -u deploy -H pm2 describe tokfai-api-candidate >/dev/null 2>&1; then
  echo "tokfai-api-candidate already exists; stop" >&2
  exit 1
fi

sudo -u deploy -H bash -lc "
  set -euo pipefail
  cd '$RELEASE/apps/dmit-api'
  HOST=127.0.0.1 PORT=${CANDIDATE_PORT} COMMIT_SHA='$NEW_COMMIT' pm2 start dist/index.js \
    --name tokfai-api-candidate \
    --node-args='--env-file=.env' \
    --update-env
"

ready=0
for _ in $(seq 1 40); do
  if curl -sf "$BASE/health" >/dev/null; then
    ready=1
    break
  fi
  sleep 1
done
test "$ready" = 1

test "$(http_code "$BASE/health")" = 200
test "$(http_code "$BASE/v1/status")" = 200
test "$(http_code "$BASE/v1/models")" = 200
python3 - <<'PY'
import json
body = json.load(open("/tmp/tokfai-smoke-body"))
assert isinstance(body.get("data"), list) and body["data"], "models list empty"
print("models", len(body["data"]))
PY

test "$(http_code "$BASE/v1/catalog/seo-models")" = 200
python3 - <<'PY'
import json
body = json.load(open("/tmp/tokfai-smoke-body"))
assert isinstance(body.get("data"), list), "seo-models data missing"
print("seo_models", len(body["data"]))
PY

gen_code="$(http_code -X POST "$BASE/v1/api/generate" \
  -H "Authorization: Bearer $TOKFAI_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: smoke-0048-schema" \
  -d '{"model":"__tokfai_schema_probe__","prompt":"ping","request_id":"smoke-0048-schema"}')"
test "$gen_code" != 200
test "$gen_code" != 401
grep -Eq 'model_not_found|cost_missing' /tmp/tokfai-smoke-body

res_code="$(http_code "$BASE/v1/api/result?request_id=smoke-0048-schema" \
  -H "Authorization: Bearer $TOKFAI_API_KEY")"
test "$res_code" != 200
test "$res_code" != 401
grep -Eq 'result_not_found' /tmp/tokfai-smoke-body
echo "candidate_smoke_pass generate=$gen_code result=$res_code"

NGINX_CONF="$(grep -Rl "api.tokfai.com" /etc/nginx | head -n 1)"
test -n "$NGINX_CONF"
BACKUP="/root/nginx-api-tokfai-before-8791.conf"
cp -a "$NGINX_CONF" "$BACKUP"
grep -q "127.0.0.1:${PUBLIC_PORT}" "$NGINX_CONF"
sed -i "s/127.0.0.1:${PUBLIC_PORT}/127.0.0.1:${CANDIDATE_PORT}/" "$NGINX_CONF"
if ! nginx -t; then
  cp -a "$BACKUP" "$NGINX_CONF"
  echo "nginx -t failed; restored previous config" >&2
  exit 1
fi
nginx -s reload

test "$(curl -sS -o /dev/null -w '%{http_code}' https://api.tokfai.com/health)" = 200
test "$(curl -sS -o /dev/null -w '%{http_code}' https://api.tokfai.com/v1/status)" = 200
test "$(curl -sS -o /dev/null -w '%{http_code}' https://api.tokfai.com/v1/models)" = 200
test "$(curl -sS -o /dev/null -w '%{http_code}' https://api.tokfai.com/v1/catalog/seo-models)" = 200
ss -lntp | grep -q ":${PUBLIC_PORT}"
sudo -u deploy -H pm2 describe tokfai-api-final >/dev/null
sudo -u deploy -H pm2 save
sudo -u deploy -H pm2 status
echo "kept rollback process tokfai-api-final on ${PUBLIC_PORT}"
