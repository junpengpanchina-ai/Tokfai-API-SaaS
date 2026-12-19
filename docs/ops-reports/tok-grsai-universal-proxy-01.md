# TOK-GRSAI-UNIVERSAL-PROXY-01 上线说明

本说明对应上线前审计后的代码。不要在本文步骤之外自动执行生产 migration，也不要自动切换 Nginx。

## 审计后的行为

- 同步覆盖 GRSAI 返回的全部模型：文本、图片、视频、多模态和其他类型。`type=model` 不会被当成业务类型。
- 新增、下架和价格变化通过 `model_id` upsert 幂等更新。同步有进程内防重入，以及数据库锁 `try_grsai_catalog_sync_lock`。
- 上游列表请求失败或返回空列表时，不把已有模型标成下架。
- 文本和带 input/output 成本的多模态按 token 成本判断可售，不使用单一标量。图片按次。视频必须带上游单位，按秒或按次。
- 没有明确上游成本的模型 `sellable=false`。生成接口在调用上游前返回 `cost_missing`。
- 文本模型继续走现有 `/v1/chat/completions` 计费。`POST /v1/api/generate` 不按标量给文本扣费。
- `request_id`、`X-Request-Id` 或 `Idempotency-Key` 相同的重试不会再次创建上游任务。
- 成功只结算一次。失败、违规、取消退回预留积分，实际扣费为 0。
- `/v1/models` 在同步表已有数据后，只保留已同步、可售、且原本可见的模型。同步表尚不存在或仍为空时，保持现有文案列表，避免目录被清空。
- `/v1/catalog/seo-models` 只输出已同步、可售、可见模型，不含成本、密钥和内部字段。
- 充值、API Key、现有聊天计费链路未改。

## 0048 风险

- 新表和新 RPC 不影响 `record_usage_and_debit`。
- 预留会写 `credit_ledger` 负向 debit，退款写正向 refund。
- 若先部署代码、后执行 0048，同步和代理会失败，但聊天主路径仍可用。
- 同步成功后，没有明确成本的模型会从公开目录消失。

## 回滚

1. 回滚 DMIT 到上一提交并 reload `tokfai-api`。
2. 保留 0048 表和已产生的 ledger 行，不要删历史扣费记录。
3. 如需停用新表，先确认没有未结算的 `grsai_proxy_jobs`。

## 生产部署命令

在生产 DMIT 主机执行。先备份，再人工执行 migration。不要切换 Nginx。

```bash
cd /opt/tokfai-api-saas
git fetch origin
git rev-parse HEAD
git pull --ff-only origin main

# 人工执行，确认 0047 已在库中之后：
# psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/migrations/0048_grsai_universal_proxy.sql

cd apps/dmit-api
npm run build
pm2 reload tokfai-api --update-env
pm2 status tokfai-api
```

## 四类接口批量冒烟

不要逐模型人工测试。下面命令只验证接口类型。把 `BASE` 和 `KEY` 换成生产值，不要把密钥写进日志。

```bash
# 1. 文本：现有聊天列表和聊天计费入口
curl -sS "$BASE/v1/models" | head
curl -sS "$BASE/v1/chat/completions" \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"ping"}],"max_tokens":8}'

# 2. 图片：无成本必须失败，且不创建任务
curl -sS "$BASE/v1/api/generate" \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: smoke-image-cost-missing" \
  -d '{"model":"__no_cost_image__","prompt":"ping","request_id":"smoke-image-cost-missing"}'

# 3. 视频生成：同一 request_id 重试不得创建第二个任务
curl -sS "$BASE/v1/api/generate" \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -H "X-Request-Id: smoke-video-idem-01" \
  -d '{"model":"__sellable_video__","prompt":"ping","duration":1,"request_id":"smoke-video-idem-01"}'

# 4. 结果查询 / 退款：重复查询不得重复扣费；失败、违规、取消扣费为 0
curl -sS "$BASE/v1/api/result?request_id=smoke-video-idem-01" \
  -H "Authorization: Bearer $KEY"
curl -sS "$BASE/v1/catalog/seo-models"
```

`__no_cost_image__` 和 `__sellable_video__` 换成同步后的真实模型 id。没有可售视频时，第 3 步应返回 `cost_missing` 或 `model_not_found`，不要改用未标价模型强行生成。
