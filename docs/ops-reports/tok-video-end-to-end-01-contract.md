# TOK-VIDEO-END-TO-END-01

## 上游

只调用已确认的 minimax-h3：

- `POST {VIDEO_GRSAI_API_BASE}/v1/api/generate`
- `GET {VIDEO_GRSAI_API_BASE}/v1/api/result?id=`

使用独立的 `VIDEO_GRSAI_API_KEY`，不复用聊天密钥，也不把密钥写入日志或响应。`replyType` 固定 `async`。

sora-2 与其他未确认模型不开放。

## 客户 API

- `POST /v1/videos/generations`，必须带 `Idempotency-Key`
- `GET /v1/videos/generations/:id`
- `GET /v1/videos/variants` 只读可售规格

客户开关 `TOKFAI_VIDEO_GENERATION_ENABLED` 默认关闭。

## 状态

`reserved` → `submitted` → `processing` → `succeeded`。

明确失败走 `failed`、`blocked`（violation）、`timed_out`，并退回未结算积分，终态记为 `refunded` 的金额字段，状态保留失败原因。

上游结果不明确、成功但没有 `result_url`、或传输中断无法判断是否已创建任务时，进入 `manual_review`，不退款、不二次扣费。

## 计费单位

minimax-h3 为 `per_second`。预扣积分 = ceil(每秒积分 × 请求秒数)。`per_request` 规格预扣 = ceil(每次积分)。两种单位不能混用。

成功时按上游回传的秒数结算，但不超过预扣。差额退回。失败、违规、超时且已确认终态时，`credits_charged = 0`，退回全部预扣。

积分是整数。人民币参考价 = 积分 / 10000，只用于看板，不反向猜测售价列。

## 幂等

`user_id + idempotency_key` 只预扣一次。`provider + upstream_job_id` 唯一。结算和退款各自只记一笔账。

## 文件锁

- `supabase/migrations/0045_video_generation_billing.sql`
- `apps/dmit-api/src/video/**`
- `apps/dmit-api/src/routes/videos.ts`
- `apps/dmit-api/src/routes/adminVideo.ts`
- `apps/dmit-api/src/routes/models.ts`（只追加可售视频）
- `apps/dmit-api/src/app.ts`（只挂路由和可选 reconciler）
- `apps/dmit-api/src/routes/admin.ts`（只挂 Admin 路由）
- `apps/web/app/admin/video/page.tsx`
- `apps/web/components/admin/admin-video-panel.tsx`
- `apps/web/lib/admin/client.ts`（只加视频 Admin 类型）
- `apps/web/lib/admin-nav.ts`
- `scripts/tok-video-e2e-unit.mts`
- `scripts/tok-video-dmit-smoke.mjs`
- 本目录两份报告

不改 Chat/Image 扣费函数，不占用 0043、0044。

## 数据库回滚

未执行过 0045 时，回滚代码即可。若已执行，按依赖删除 `video_generation_jobs`、`video_model_variants` 和三个 RPC。不删除 `profiles`、`credit_ledger`、`usage_logs`。已产生的账本行保留。

## 烟测上限

默认只允许 `node scripts/tok-video-dmit-smoke.mjs --probe`。真实生成必须同时具备 `TOKFAI_VIDEO_SMOKE_LIVE=1`、模型、规格、`TOKFAI_VIDEO_SMOKE_MAX_POINTS` 和测试 API key，且预计积分不超过上限，只创建 1 个任务。

## 禁止

不 push、不建 PR、不 merge、不执行生产 migration、不部署、不在未设上限时调用真实生成。不打印 GRSAI、Supabase、Stripe 或客户 API key。
