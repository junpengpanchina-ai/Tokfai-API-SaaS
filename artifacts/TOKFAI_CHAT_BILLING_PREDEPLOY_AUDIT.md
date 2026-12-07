# TOKFAI-CHAT-BILLING-PREDEPLOY-AUDIT-01

审计时间：2026-12-06。只读。未改生产数据库，未部署，未发起付费调用，未 commit / push。

当前分支：`cursor/tok-model-recovery-01`  
HEAD：`5124bb5441c982b17010dc7e4c7884473aa15f42`  
`origin/main`：`d3b915e3c1ba30dc79d2535403581397bb763fbb`

## 1. 真实代码差异

```
git status --short
（空）

git diff --stat
（空）

git diff
（空）
```

工作区干净。`git stash list` 为空。

- 实际修改的代码文件：无
- 实际新增的测试文件：无
- artifacts 报告：本文件，不是生产代码
- 无关修改：没有。预期中的 Chat 计费单位修复也不在未提交差异里

当前计费实现仍是已提交代码：

- `apps/dmit-api/src/catalog/modelPricing.ts`：`asComputeCredits` 只在 `0 < value < 1` 时乘 10000
- `apps/dmit-api/src/lib/executeChatCompletion.ts`：`roundCreditAmount` 为 `Math.ceil(amount * 1_000_000) / 1_000_000`，保留小数积分
- `calculateCreditsCharged` 只把 prompt tokens 和 completion tokens 传给 `priceCreditsFor`
- 没有 cached 单价字段，也没有 cached 结算分支

## 2. 生产 model_pricing

本机没有 `apps/dmit-api/.env`，环境变量里也没有 `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY`。未打印密钥，未登录服务器，未写数据库。

`GET /v1/catalog/model-pricing` 需要 Supabase JWT，未带 token，返回 401。因此没有读到生产表的原始列。

只读的公开列表 `GET https://api.tokfai.com/v1/models` 返回 200，12 个 id：

- gemini-3-pro
- gemini-3-flash
- gemini-2.5-flash
- gemini-2.5-pro
- gpt-5.5
- gpt-5.6-sol
- gpt-5.6-terra
- deepseek-chat
- deepseek-v3
- gpt-5
- gpt-5.1
- gpt-5.2

其中没有 `gpt-6.2-sol`，也没有 video id。公开列表不返回 input / output / cached 价格。

公开示例要求 `gpt-6.2-sol` 为 input ¥0.9 / 1M、output ¥4.5 / 1M、cached ¥0.05 / 1M。生产原始值无法核对，不能确认这些列是「人民币/百万 tokens」。

按任务要求：生产值未能确认等于该示例，停止部署。

## 3. 确定性验算

未调用上游。用当前代码规则套到公开示例价格上（markup = 1）：

| 场景 | 当前代码结果 | 要求 | 结果 |
|---|---|---|---|
| 1,000,000 input、0 output | 9,000 | 9,000 | 一致。因为 0.9 < 1，被乘 10000 |
| 0 input、1,000,000 output | 4.5 | 45,000 | 不一致。4.5 不小于 1，不乘 10000 |
| 1,000,000 cached | 无结算 | 500 | 不一致。查询和扣费都不读 cached 价 |
| 人民币 0.000938 | 0.000938 | 10 | 不一致。`0.000938 * 10000` 向上取整才是 10 |
| 人民币 0.570597 | 0.570597 | 5,706 | 不一致。`0.570597 * 10000` 向上取整才是 5,706 |
| 失败请求 | 不调用 `record_usage_and_debit` | 0 | 余额不扣。多处失败响应写 `credits_charged: 0`。`failedUsageLog` 默认把 `credits_charged` 写成 `null`，不是整数 0 |

成功路径上，同一个 `creditsCharged` 会进入：

- API JSON 的 `credits_charged`
- `record_usage_and_debit` 的 `p_credits_charged`
- `usage_logs.credits_charged`
- `profiles.credits_balance` 的减数
- `credit_ledger.amount`（存成负数）

四处用的是同一次算出的数，但这个数不是上面要求的整数积分。output、cached 和两个人民币金额都过不了。

## 4. Image

Image 仍走固定每次生成积分，不走 Chat 的 token 公式。

- 种子数据 `nano-banana.image_credits_per_generation = 1400`
- `asComputeCredits(1400)` 仍是 1400，因为 1400 不小于 1，不会乘 10000
- `apps/dmit-api/src/images/worker.ts` 在结果 URL 校验通过之后才调用 `priceCreditsForImage` 和 `recordImageUsageAndDebit`
- 失败、超时、没有结果 URL 的分支把 `credits_charged` 设为 0，并在扣费前返回

本次工作区没有 Image 代码差异。1400 这条固定积分路径不受一个不存在的 Chat 补丁影响。

限制：生产 `nano-banana` 原始列同样没读到。若库里存的是小于 1 的小数，现有 `asComputeCredits` 会把它乘 10000。种子值和当前公式下的 1400 不会。

## 5. Video

直接看当前树，不引用旧报告。

- 生产 `GET /v1/models` 现在不返回 Video 模型
- `listCatalogModels` / `listAvailableModelIdsFromDb` 没有按 `model_type = video` 拒绝。非 image 且 enabled+visible 的行会进入 Chat 列表。种子 `veo` 是 `enabled=false`，所以当前不会出现
- 客户静态目录 `DASHBOARD_CATALOG_MODELS` 不含 `VIDEO_MODELS`。实时目录把非 image 画成 chat / available。管理端静态目录 `ALL_CATALOG_MODELS` 仍包含 `veo3.1-fast`、`sora-2`、`veo`，状态为 coming_soon
- `buildApp()` 没有 Video 路由。`apps/dmit-api/src` 没有 Video 结算函数
- Video 功能在未合并分支 `cursor/tok-video-01a-minimax-h3-fad4`，不在当前 HEAD

Video仍可能被展示或调用，本次未完成下架保护。

## 6. 上线判断

建议部署：NO

阻塞项：

1. 声称已完成的 Chat 计费单位修复不在工作区，没有可部署的代码差异。
2. 生产 `model_pricing` 原始单位未读到，`gpt-6.2-sol` 不在线上 `/v1/models`，不能确认 ¥0.9 / ¥4.5 / ¥0.05。
3. 按当前公式，output 百万 tokens 得到 4.5 而不是 45,000；cached 无结算；0.000938 和 0.570597 不会变成 10 和 5,706。
4. Video 没有代码级下架保护。本任务未改 Video。
