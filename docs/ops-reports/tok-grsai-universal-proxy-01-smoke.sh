#!/usr/bin/env bash
# TOK-GRSAI-UNIVERSAL-PROXY-01 unpaid batch smoke.
# Default checks do not call a paid upstream.
set -euo pipefail
BASE="${BASE:-http://127.0.0.1:8791}"
: "${TOKFAI_API_KEY:?set TOKFAI_API_KEY without printing it}"

code() { curl -sS -o /tmp/tokfai-smoke-body -w "%{http_code}" "$@"; }

test "$(code "$BASE/health")" = 200
test "$(code "$BASE/v1/status")" = 200
test "$(code "$BASE/v1/models")" = 200
grep -q '"data"' /tmp/tokfai-smoke-body

python3 - <<'PY'
import json
body = json.load(open("/tmp/tokfai-smoke-body"))
assert isinstance(body.get("data"), list) and body["data"], "models list empty"
print("text_models", len(body["data"]))
PY

img_code="$(code -X POST "$BASE/v1/api/generate" \
  -H "Authorization: Bearer $TOKFAI_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: smoke-image-cost-missing" \
  -d '{"model":"__no_cost_image__","prompt":"ping","request_id":"smoke-image-cost-missing"}')"
grep -Eq 'cost_missing|model_not_found' /tmp/tokfai-smoke-body
test "$img_code" != 200

VIDEO_MODEL="${SMOKE_VIDEO_MODEL:-__no_cost_video__}"
req='{"model":"'"$VIDEO_MODEL"'","prompt":"ping","duration":1,"request_id":"smoke-video-idem-01"}'
code1="$(code -X POST "$BASE/v1/api/generate" \
  -H "Authorization: Bearer $TOKFAI_API_KEY" \
  -H "Content-Type: application/json" \
  -H "X-Request-Id: smoke-video-idem-01" \
  -d "$req")"
body1="$(cat /tmp/tokfai-smoke-body)"
code2="$(code -X POST "$BASE/v1/api/generate" \
  -H "Authorization: Bearer $TOKFAI_API_KEY" \
  -H "Content-Type: application/json" \
  -H "X-Request-Id: smoke-video-idem-01" \
  -d "$req")"
body2="$(cat /tmp/tokfai-smoke-body)"
if [ -z "${SMOKE_VIDEO_MODEL:-}" ]; then
  printf '%s' "$body1" | grep -Eq 'cost_missing|model_not_found'
  printf '%s' "$body2" | grep -Eq 'cost_missing|model_not_found'
else
  python3 - "$body1" "$body2" <<'PY'
import json, sys
a = json.loads(sys.argv[1])
b = json.loads(sys.argv[2])
assert a.get("id") and a.get("id") == b.get("id")
print("video_idempotent", a.get("id"))
PY
fi

res1="$(code "$BASE/v1/api/result?request_id=smoke-video-idem-01" -H "Authorization: Bearer $TOKFAI_API_KEY")"
res_body1="$(cat /tmp/tokfai-smoke-body)"
res2="$(code "$BASE/v1/api/result?request_id=smoke-video-idem-01" -H "Authorization: Bearer $TOKFAI_API_KEY")"
res_body2="$(cat /tmp/tokfai-smoke-body)"
test "$res_body1" = "$res_body2"
echo "smoke_pass base=$BASE result_status=$res1/$res2 generate_status=$code1/$code2"
