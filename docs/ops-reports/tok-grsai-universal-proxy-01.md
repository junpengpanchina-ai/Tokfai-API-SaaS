# TOK-GRSAI-UNIVERSAL-PROXY-01 上线说明

本文只描述安全上线步骤。不要在 `/opt/tokfai-api-saas` 执行 `git pull`。不要 `pm2 reload tokfai-api`。不要自动执行 migration，也不要在候选端口验证通过前切换 Nginx。

## 当前生产事实

- 公网入口：Nginx `api.tokfai.com` → `127.0.0.1:8790`
- 当前生产进程：`tokfai-api-final`
- 当前生产版本目录：`/opt/tokfai-releases/04c94808fa88f4637b38e9637d1e0e149d1524eb`
- `tokfai-api` 已停止
- `tokfai-api-next` 是 `8789` 回滚版本
- 发布方式：immutable release + 端口切换
- 发布提交：以执行时的 `origin/main` 为准，且必须包含本说明

旧 `ecosystem.config.cjs` 把 `8791` 留给 STT worker。启动候选进程前必须确认 `8791` 没有监听。若已被占用，立即停止，不要改用其他端口。

## 审计后的行为

- 同步覆盖 GRSAI 返回的全部模型：文本、图片、视频、多模态和其他类型。
- 新增、下架和价格变化通过 `model_id` upsert 幂等更新，并有同步锁。
- 没有明确上游成本的模型不可售，生成接口返回 `cost_missing`。
- 文本继续走现有 `/v1/chat/completions` 计费。
- 相同 `request_id` 重试不会再次创建上游任务。成功只结算一次。失败、违规、取消扣费为 0。
- 充值、API Key、现有聊天计费链路未改。

## 安全上线步骤

1. 确认最新 commit 已 push 至 `origin/main`。
2. 从 `/opt/tokfai-recovery` 的 `origin/main` 创建 detached worktree：`/opt/tokfai-releases/<NEW_COMMIT>`。
3. 从当前生产 release 复制 `apps/dmit-api/.env`。
4. `deploy` 用户执行 `npm ci`、`typecheck`、`build`。
5. 执行 0048 前备份受影响表，并检查无未结算 `grsai_proxy_jobs`。
6. 0048 使用 `ON_ERROR_STOP=1`，只执行一次。
7. 新版本先启动在临时端口 `8791`，PM2 名称 `tokfai-api-candidate`。
8. 在 `8791` 批量验证 health、status、models、文本、图片 `cost_missing`、视频幂等、result 不重复扣费。
9. 验证通过后才把 Nginx 从 `8790` 切到 `8791`。
10. `nginx -t` 成功后 reload。
11. 公网复验通过后 `pm2 save`。
12. 保留 `8790` 的 `tokfai-api-final` 作为回滚版本，不立即删除。

## Termius 命令

在生产主机以有权限的运维账号执行。`deploy` 步骤已标明。不要打印 `.env` 或数据库连接串。

一次性脚本见下一节。执行前在当前 shell 设置 `DB_URL` 和 `TOKFAI_API_KEY`，不要 echo。脚本在候选端口验证失败时停止，不会改 Nginx。

## 一次性 Termius 脚本

```bash
#!/usr/bin/env bash
set -euo pipefail
: "${DB_URL:?set DB_URL without printing it}"
: "${TOKFAI_API_KEY:?set TOKFAI_API_KEY without printing it}"

OLD_COMMIT=04c94808fa88f4637b38e9637d1e0e149d1524eb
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
test -f "$RELEASE/docs/ops-reports/tok-grsai-universal-proxy-01-smoke.sh"

install -m 600 \
  "/opt/tokfai-releases/$OLD_COMMIT/apps/dmit-api/.env" \
  "$RELEASE/apps/dmit-api/.env"

sudo -u deploy -H bash -lc "
  set -euo pipefail
  cd '$RELEASE/apps/dmit-api'
  npm ci
  npm run typecheck
  npm run build
"

psql "$DB_URL" -v ON_ERROR_STOP=1 <<'SQL'
do $$
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public'
      and table_name = 'model_cost_versions'
      and column_name = 'variant_key'
  ) then
    raise exception '0047 variant_key is missing';
  end if;
  if to_regclass('public.grsai_synced_models') is not null
     or to_regclass('public.grsai_proxy_jobs') is not null
     or to_regclass('public.grsai_catalog_sync_lock') is not null then
    raise exception '0048 objects already exist';
  end if;
end$$;
SQL

psql "$DB_URL" -v ON_ERROR_STOP=1 -f "$RELEASE/supabase/migrations/0048_grsai_universal_proxy.sql"

psql "$DB_URL" -v ON_ERROR_STOP=1 <<'SQL'
select to_regclass('public.grsai_synced_models') as synced_models,
       to_regclass('public.grsai_proxy_jobs') as proxy_jobs,
       to_regclass('public.grsai_catalog_sync_lock') as sync_lock;
select count(*) as unsettled_jobs from public.grsai_proxy_jobs where settled_at is null;
SQL

ss -lntp | grep -E '8790|8791|8789' || true
if ss -lntp | grep -q ':8791'; then
  echo "8791 is already in use; stop"
  exit 1
fi

sudo -u deploy -H bash -lc "
  set -euo pipefail
  cd '$RELEASE/apps/dmit-api'
  HOST=127.0.0.1 PORT=8791 pm2 start dist/index.js \
    --name tokfai-api-candidate \
    --node-args='--env-file=.env' \
    --update-env
"

BASE=http://127.0.0.1:8791 TOKFAI_API_KEY="$TOKFAI_API_KEY" \
  bash "$RELEASE/docs/ops-reports/tok-grsai-universal-proxy-01-smoke.sh"

NGINX_CONF="$(grep -Rl "api.tokfai.com" /etc/nginx | head -n 1)"
test -n "$NGINX_CONF"
cp -a "$NGINX_CONF" "/root/nginx-api-tokfai-before-8791.conf"
grep -q "127.0.0.1:8790" "$NGINX_CONF"
sed -i "s/127.0.0.1:8790/127.0.0.1:8791/" "$NGINX_CONF"
nginx -t
nginx -s reload

test "$(curl -sS -o /dev/null -w '%{http_code}' https://api.tokfai.com/health)" = 200
test "$(curl -sS -o /dev/null -w '%{http_code}' https://api.tokfai.com/v1/status)" = 200
curl -sS https://api.tokfai.com/v1/models >/dev/null
sudo -u deploy -H pm2 save
sudo -u deploy -H pm2 status
echo "kept rollback process tokfai-api-final on 8790"
```

0048 文件内部已有 `begin;` / `commit;`。`psql -v ON_ERROR_STOP=1` 只执行一次。若前置检查发现 0048 对象已存在，停止，不要重跑。

## Migration 前置检查 SQL

```sql
-- 0047 必须已在库中
select column_name
from information_schema.columns
where table_schema = 'public'
  and table_name = 'model_cost_versions'
  and column_name = 'variant_key';

-- 0048 必须尚未执行
select to_regclass('public.grsai_synced_models') as synced_models,
       to_regclass('public.grsai_proxy_jobs') as proxy_jobs,
       to_regclass('public.grsai_catalog_sync_lock') as sync_lock;

-- 若 proxy_jobs 尚不存在，下面查询应跳过。
-- 若表已存在，未结算行必须为 0，否则停止。
select count(*) as unsettled_jobs
from public.grsai_proxy_jobs
where settled_at is null;
```

备份：

```bash
# 表不存在时 pg_dump 会失败，这是预期；0048 执行前通常还没有这些表。
# 若前置检查显示表已存在，先备份再决定是否停止。
pg_dump "$DB_URL" --no-owner --table=public.grsai_synced_models \
  --table=public.grsai_proxy_jobs \
  --table=public.grsai_catalog_sync_lock \
  > "/root/tokfai-0048-pre-$(date +%Y%m%d%H%M%S).sql"
```

0048 本身不改 `profiles`、`credit_ledger`、`usage_logs`、`recharge_plans`、`api_keys`。这些表不要在本次 migration 里重写。

## Migration 后验收 SQL

```sql
select to_regclass('public.grsai_synced_models') as synced_models,
       to_regclass('public.grsai_proxy_jobs') as proxy_jobs,
       to_regclass('public.grsai_catalog_sync_lock') as sync_lock;

select id, locked_until
from public.grsai_catalog_sync_lock
where id = 'default';

select p.proname
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in (
    'try_grsai_catalog_sync_lock',
    'release_grsai_catalog_sync_lock',
    'reserve_grsai_proxy_credits',
    'settle_grsai_proxy_credits',
    'refund_grsai_proxy_credits'
  )
order by 1;

select count(*) as unsettled_jobs
from public.grsai_proxy_jobs
where settled_at is null;

select grantee, privilege_type
from information_schema.role_table_grants
where table_schema = 'public'
  and table_name in ('grsai_synced_models', 'grsai_proxy_jobs', 'grsai_catalog_sync_lock')
  and grantee in ('anon', 'authenticated', 'public');
```

验收标准：三张表都存在，锁行存在，五个函数都在，未结算任务为 0，anon/authenticated/public 没有表权限。

## 批量冒烟脚本

把下面内容存成候选机本地脚本后执行。默认不调用付费上游。文本只检查 `/v1/models`。图片使用不存在或无成本模型，期望 `cost_missing` 或 `model_not_found`。视频幂等只在显式设置 `SMOKE_VIDEO_MODEL` 时才会请求生成。

```bash
#!/usr/bin/env bash
# docs/ops-reports/tok-grsai-universal-proxy-01-smoke.sh
set -euo pipefail
BASE="${BASE:-http://127.0.0.1:8791}"
: "${TOKFAI_API_KEY:?set TOKFAI_API_KEY without printing it}"

code() { curl -sS -o /tmp/tokfai-smoke-body -w "%{http_code}" "$@"; }

test "$(code "$BASE/health")" = 200
test "$(code "$BASE/v1/status")" = 200
test "$(code "$BASE/v1/models")" = 200
grep -q '"data"' /tmp/tokfai-smoke-body

# 文本：只验证公开列表，不发起聊天补全
python3 - <<'PY'
import json
body=json.load(open("/tmp/tokfai-smoke-body"))
assert isinstance(body.get("data"), list) and body["data"], "models list empty"
print("text_models", len(body["data"]))
PY

# 图片：无成本或未知模型不得创建任务
img_code="$(code -X POST "$BASE/v1/api/generate" \
  -H "Authorization: Bearer $TOKFAI_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: smoke-image-cost-missing" \
  -d '{"model":"__no_cost_image__","prompt":"ping","request_id":"smoke-image-cost-missing"}')"
grep -Eq 'cost_missing|model_not_found' /tmp/tokfai-smoke-body
test "$img_code" != 200

# 视频幂等：未指定可售模型时，只验证拒绝路径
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
  python3 - <<PY
import json
a=json.loads('''$body1''')
b=json.loads('''$body2''')
assert a.get("id") and a.get("id")==b.get("id")
print("video_idempotent", a.get("id"))
PY
fi

# result 重复查询不得改变结算；无任务时 404
res1="$(code "$BASE/v1/api/result?request_id=smoke-video-idem-01" -H "Authorization: Bearer $TOKFAI_API_KEY")"
res_body1="$(cat /tmp/tokfai-smoke-body)"
res2="$(code "$BASE/v1/api/result?request_id=smoke-video-idem-01" -H "Authorization: Bearer $TOKFAI_API_KEY")"
res_body2="$(cat /tmp/tokfai-smoke-body)"
test "$res_body1" = "$res_body2"
echo "smoke_pass base=$BASE result_status=$res1/$res2 generate_status=$code1/$code2"
```

执行：

```bash
BASE=http://127.0.0.1:8791 TOKFAI_API_KEY="$TOKFAI_API_KEY" \
  bash /opt/tokfai-releases/80b08e30f37586e03779fc6e5030ddd756dfa9b7/docs/ops-reports/tok-grsai-universal-proxy-01-smoke.sh
```

公网复验把 `BASE` 换成 `https://api.tokfai.com`。不要在验证阶段设置 `SMOKE_VIDEO_MODEL`，除非已经接受一次付费视频调用。

## Nginx 回滚

1. 把 `api.tokfai.com` 的 `proxy_pass` 从 `127.0.0.1:8791` 改回 `127.0.0.1:8790`。
2. `nginx -t` 成功后 `nginx -s reload`。
3. 确认公网 `/health` 和 `/v1/status` 恢复。
4. 保留 `tokfai-api-candidate`，先不要删除。
5. `tokfai-api-final` 必须仍在 `8790`。不要 reload 或 delete `tokfai-api`。

## Migration 回滚

1. 若 `psql` 在 0048 中途失败，文件内事务会整段回滚。先跑前置检查，确认三张表都不存在，再决定是否重跑。
2. 若 0048 已成功但尚未切 Nginx，旧进程 `tokfai-api-final` 不使用新表。保持 8790 即可，不要删表。
3. 若已切到 8791 且需要回退：先做 Nginx 回滚，再查 `grsai_proxy_jobs`。有未结算任务时只退回预留积分，不删 `credit_ledger`。
4. 没有未结算任务、并且确认不再使用新代理后，才可以考虑停用新函数。不要删除已有 ledger 行。

## 0048 风险

- 新表和新 RPC 不改 `record_usage_and_debit`。
- 预留写负向 ledger，退款写正向 refund。
- 若先启动新代码、后执行 0048，同步和代理会失败，聊天主路径仍可用。所以上线顺序是先 migration，再启动 8791。
- 同步成功后，没有明确成本的模型会从公开目录消失。
