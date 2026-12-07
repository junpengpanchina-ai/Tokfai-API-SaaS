# TOKFAI-CHAT-BILLING-UNIT-FIX-02

未 commit，未 push，未部署，未执行 migration，未改生产数据库。

## 代码

生产代码：

- `apps/dmit-api/src/lib/computePoints.ts`
- `apps/dmit-api/src/catalog/modelPricing.ts`
- `apps/dmit-api/src/catalog/modelCatalog.ts`
- `apps/dmit-api/src/lib/executeChatCompletion.ts`
- `apps/dmit-api/src/lib/chatUsageFallback.ts`
- `apps/dmit-api/src/routes/images.ts`

测试：

- `scripts/tokfai-chat-billing-unit-fix-02-unit.mts`

未执行的 schema 文件：

- `supabase/migrations/0043_chat_cached_rmb_per_million.sql`

前端目录文件没有改。后台 `VIDEO_MODELS` 和种子 `veo` 没有删除。

## 计费规则

`rmbToComputePoints` 是唯一的人民币转积分函数。非有限值或负数抛出 `InvalidRmbAmountError`。0 返回 0。正数返回 `Math.max(1, Math.ceil(amountRmb * 10000))`。

Chat 的 `input_credits_per_million_tokens`、`output_credits_per_million_tokens`、`cached_input_rmb_per_million_tokens` 都按人民币 / 1,000,000 tokens 解释。三段人民币相加后再转换一次。已删除 `asComputeCredits` 和按 `value < 1` 猜单位。

成功请求的同一个整数进入 API `credits_charged`、`usage_logs.credits_charged` 和 `record_usage_and_debit`。余额减去该整数。`credit_ledger.amount` 沿用现有借记符号，写入该整数的相反数。

失败请求不调用扣费。用量和 API 的 `credits_charged` 为 0，余额不减，不插入借记分录。

Image 使用 `imageFixedChargePoints`。`nano-banana` 的 1400 仍是 1400。失败、超时、没有结果 URL 仍是 0。Image 不调用 `rmbToComputePoints`。

`billing_type=video` 或 `model_type=video` 不进入 Chat/Image 结算，也不进入客户目录和 `/v1/models`。请求返回 `video_billing_not_available`，`credits_charged` 为 0。

当前数据库还没有 cached 列时，读取会退回 0，input 和 output 仍按人民币计费。`0043` 只是未执行的列定义。

## 验算

`TOKFAI_CHAT_BILLING_UNIT_FIX_02_PASS`

| 场景 | 结果 |
|---|---|
| 100 万 input，单价 ¥0.9 | 9000 |
| 100 万 output，单价 ¥4.5 | 45000 |
| 100 万 cached，单价 ¥0.05 | 500 |
| ¥0.000938 | 10 |
| ¥0.570597 | 5706 |
| 失败请求 | 0 |
| nano-banana 成功 | 1400 |

## 检查

- DMIT typecheck：通过
- DMIT build：通过
- 新单元测试：通过
- `tok-model-recovery-01-unit`：通过
- Web typecheck：没有前端目录改动，未跑
