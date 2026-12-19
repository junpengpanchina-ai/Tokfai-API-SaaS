# TOK-GRSAI-UNIVERSAL-PROXY-01 上线说明

本提交只包含代码、迁移、单测和说明。没有部署生产，没有执行 migration，没有调用 GRSAI 生成。

## 行为

- GRSAI `/v1/models` 是模型、能力、成本和状态的同步来源。进程启动后每 10 分钟同步一次，不需要为新模型重新部署。
- 同步失败时不改已有目录，也不把本地模型标成下架。
- 只有一次成功的完整列表里消失、并且以前同步见过的模型，才标为 `delisted`。
- 上游 `maintenance` / `enabled=false` 的模型不可售，并从 `/v1/models` 隐藏。
- 没有上游成本的模型 `sellable=false`，`POST /v1/api/generate` 在调用上游前返回 `cost_missing`。
- 售价按成本保留至少 30% 毛利，使用当前有效人民币充值套餐里最高的积分汇率。
- `failed` 和 `violation` 全额退回预留积分，扣费为 0。
- `/v1/chat/completions`、充值、API Key、现有文案扣费不走这条代理。
- 现有 `/v1/images/generations` 和 `/v1/videos/generations` 保持原路径。新图片/视频模型走通用代理，不再为每个模型单独写适配器。
- `/v1/models` 仍从数据库里已启用且可见的文案目录生成，并去掉同步结果为下架或维护的模型。
- `GET /v1/catalog/seo-models` 输出 GEO/SEO 批量建页用的结构化目录，不含上游成本和密钥。

## 上线顺序

1. 备份数据库。
2. 确认 `0047` 已存在后，再执行 `supabase/migrations/0048_grsai_universal_proxy.sql`。
3. 部署 DMIT。启动后会自动同步目录。
4. 用接口类型检查，不逐个模型人工点选：
   - `GET /v1/models` 仍返回现有文案模型。
   - `GET /v1/catalog/seo-models` 返回同步目录。
   - 无成本模型调用 `POST /v1/api/generate` 返回 `cost_missing`，且不产生上游任务。
   - 失败或违规任务积分退回。
5. 不要在未完成上述检查前打开新的付费生成。

## 回滚

回滚 DMIT 代码即可停止同步循环和新代理路由。`0048` 表可以保留，不影响充值、API Key 和文案扣费。不要回滚时删除 `credit_ledger` 历史行。
