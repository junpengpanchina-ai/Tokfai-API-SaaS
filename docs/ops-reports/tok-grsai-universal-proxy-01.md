# TOK-GRSAI-UNIVERSAL-PROXY-01 上线说明

本文只描述安全上线步骤。不要在 `/opt/tokfai-api-saas` 执行 `git pull`。不要 `pm2 reload tokfai-api`。不要在服务器上执行 migration。不要在候选端口验证通过前切换 Nginx。

生产 DMIT 使用 REST：`.env` 只有 `SUPABASE_URL` 和 `SUPABASE_SERVICE_ROLE_KEY`。没有 `DB_URL` 是正常状态。不要新增 `DB_URL`。不要把 `SUPABASE_SERVICE_ROLE_KEY` 当作数据库密码。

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

## 上线拆成两步

### A. 在 Supabase SQL Editor 手工执行 0048

文件：`supabase/migrations/0048_grsai_universal_proxy.sql`

1. 打开 Supabase SQL Editor。
2. 先跑下面的前置检查。
3. 把 0048 全文一次性贴进去执行。文件内部已有 `begin;` / `commit;`，不要拆开，不要重跑。
4. 再跑后面的验收 SQL。
5. 确认通过后，才进入 B。

不要用 `psql`，不要准备 `DB_URL`，不要把 service role key 填进数据库连接串。

### B. 服务器执行 `deploy-after-0048.sh`

脚本不执行 migration，不要求 `DB_URL`。它只隐藏输入 `TOKFAI_API_KEY`，然后创建 immutable release、复制旧 `.env`、构建、在 `8791` 启动 `tokfai-api-candidate`、验证候选服务和 0048 REST 可读，通过后才把 Nginx 从 `8790` 切到 `8791`。`tokfai-api-final` 留在 `8790` 回滚。默认不调用付费 GRSAI 模型。

## 0048 前置检查 SQL

在 SQL Editor 执行：

```sql
select to_regclass('public.grsai_synced_models') as synced_models,
       to_regclass('public.grsai_proxy_jobs') as proxy_jobs,
       to_regclass('public.grsai_catalog_sync_lock') as sync_lock;
```

三列都必须是 `null`。任一对象已存在就停止，不要重跑 0048。

若 `grsai_proxy_jobs` 已经存在，再查未结算任务；必须为 0，否则停止：

```sql
select count(*) as unsettled_jobs
from public.grsai_proxy_jobs
where settled_at is null;
```

0048 本身不改 `profiles`、`credit_ledger`、`usage_logs`、`recharge_plans`、`api_keys`。这些表不要在本次 migration 里重写。

## 0048 验收 SQL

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

## 服务器脚本做什么

`docs/ops-reports/deploy-after-0048.sh` 按这个顺序执行：

1. 隐藏输入 `TOKFAI_API_KEY`。
2. 用当前生产 `.env` 的 `SUPABASE_URL` 和 service role，经 REST 确认 0048 三张表可读。这一步不是数据库直连。0048 未就绪时立即停止，不创建 release。
3. 从 `/opt/tokfai-recovery` 读取 `origin/main`，创建 `/opt/tokfai-releases/<NEW_COMMIT>`。
4. 从当前生产 release 复制 `apps/dmit-api/.env`，权限 `600`。
5. `deploy` 用户执行 `npm ci`、`typecheck`、`build`。
6. 确认 `8791` 空闲后，启动 `tokfai-api-candidate`。
7. 在 `8791` 验证 `/health`、`/v1/status`、`/v1/models`、`/v1/catalog/seo-models`，并用未知模型探测 generate/result。未知模型在扣费和上游调用之前就会被拒绝。
8. 验证通过后才改 Nginx，`nginx -t` 失败则恢复原配置。
9. 公网复验后 `pm2 save`。保留 `tokfai-api-final`。

候选验证失败时脚本停止，不改 Nginx。

## Nginx 回滚

1. 把 `api.tokfai.com` 的 `proxy_pass` 从 `127.0.0.1:8791` 改回 `127.0.0.1:8790`。
2. `nginx -t` 成功后 `nginx -s reload`。
3. 确认公网 `/health` 和 `/v1/status` 恢复。
4. 保留 `tokfai-api-candidate`，先不要删除。
5. `tokfai-api-final` 必须仍在 `8790`。不要 reload 或 delete `tokfai-api`。

备份文件：`/root/nginx-api-tokfai-before-8791.conf`。

## Migration 回滚

1. 若 SQL Editor 执行 0048 失败，文件内事务会整段回滚。先跑前置检查，确认三张表都不存在，再决定是否重跑。
2. 若 0048 已成功但尚未切 Nginx，旧进程 `tokfai-api-final` 不使用新表。保持 8790 即可，不要删表。
3. 若已切到 8791 且需要回退：先做 Nginx 回滚，再在 SQL Editor 查 `grsai_proxy_jobs`。有未结算任务时只退回预留积分，不删 `credit_ledger`。
4. 没有未结算任务、并且确认不再使用新代理后，才可以考虑停用新函数。不要删除已有 ledger 行。

## 0048 风险

- 新表和新 RPC 不改 `record_usage_and_debit`。
- 预留写负向 ledger，退款写正向 refund。
- 若先启动新代码、后执行 0048，同步和代理会失败，聊天主路径仍可用。所以上线顺序是先在 SQL Editor 执行 0048，再跑 `deploy-after-0048.sh`。
- 同步成功后，没有明确成本的模型会从公开目录消失。
