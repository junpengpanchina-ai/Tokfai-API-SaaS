# TOK-UPSTREAM-MARGIN-DASHBOARD-01

AI Coding Contract。本文件锁定第一期「进货—售价—毛利—Admin 看板」。

## 业务边界

Tokfai 转售 GRSAI 模型。`/v1/models` 只说明上游有哪些货，不提供进货价。进货成本只来自 Admin 录入的采购批次和模型成本版本。没有成本的模型显示「成本待补录」，本期不自动下架、不自动调价、不自动发布。

金额以人民币核算。看板是单位经济，不把充值金额当成收入，也不伪造实际营收。充值积分换算和 Chat/Image 扣费函数保持原样。

Chat 的 input、output、cached 售价直接使用 `model_pricing` 里的人民币/100万 tokens，不按数值大小猜单位，也不再除以 10000。Image 的 `image_credits_per_generation` 是固定积分/次，看板人民币 = 积分 / 10000。Video 只有同时具备明确售价和 `per_second` 或 `per_request` 时才计算，并且只能和相同单位的成本比较。缺售价显示待补录。`other` 与 `unknown` 显示类型待确认，不进入 Chat 毛利。

`other`、空值、`unknown` 以及其他非 chat/image/video 类型不得当成 Chat。视频按秒和按次不能混算。

## 文件锁

- `docs/ops-reports/tok-upstream-margin-dashboard-01-contract.md`
- `supabase/migrations/0044_upstream_margin_dashboard.sql`
- `apps/dmit-api/src/margin/upstreamMargin.ts`
- `apps/dmit-api/src/routes/adminMargin.ts`
- `apps/dmit-api/src/routes/admin.ts`（只追加受保护路由）
- `apps/web/app/admin/margin/page.tsx`
- `apps/web/components/admin/admin-margin-panel.tsx`
- `apps/web/components/admin/admin-pricing-panel.tsx`（只加入口链接）
- `apps/web/lib/admin/client.ts`（只加看板类型和请求）
- `apps/web/lib/admin-nav.ts`
- `apps/web/lib/i18n/messages.ts`（只加导航文案）
- `scripts/tok-upstream-margin-dashboard-01-unit.mts`

不修改 `modelPricing.ts`、`executeChatCompletion.ts`、`images.ts`、扣费 RPC，也不占用 `0043_chat_cached_rmb_per_million.sql`。

## 数据

`upstream_purchase_batches`：provider 固定 `grsai`，实付人民币、上游余额、手续费、汇率损耗、购买时间、备注、凭证编号。凭证编号不是凭证正文。

总进货成本 = 实付人民币 + 手续费 + 汇率损耗。

单位余额成本 = 总进货成本 / 获得的上游余额。

加权平均单位成本 = 各批总进货成本之和 / 各批上游余额之和。

`model_cost_versions`：按模型保存有效期成本。Chat 为 input/output/cached 人民币/100万 tokens。Image 为人民币/次。Video 必须标明人民币/秒或人民币/次。来源为 manual、invoice 或 provider_statement。写入人取当前 Admin，不信任请求体里的 created_by。

## 毛利

同一计费单位下：预计毛利 = Tokfai 售价 − 上游成本。毛利率 = 预计毛利 / Tokfai 售价。售价为 0 时不计算毛利率。成本缺失、售价缺失、负毛利、单位不一致分别标记。

## 验收

1. 采购总成本和加权平均成本与公式一致。
2. Chat 的 input、output、cached 可分别算毛利；看板在没有 cached 售价列时标售价待补。
3. Image 按次计算。Video 按秒与按次混算被拒绝。
4. 售价为 0、成本缺失、负毛利都有明确状态。
5. unknown/other 不产生 Chat 毛利。
6. 写操作只在 DMIT，并写 `admin_audit_logs`。非 Admin 不能调用受保护路由。
7. Web 不持有 service_role 或 GRSAI key。
8. 单测、DMIT typecheck/build、Web typecheck/build、`git diff --check` 通过。

## 禁止

不猜测 GRSAI 进货价。不自动采购、调价、发布或下架。不调用真实 GRSAI 生成。不执行生产 migration。不部署。不 push，不建 PR，不 merge。不读取或输出密钥。不改动原 Chat 计费工作区。

## 回滚

本分支未执行 migration 时，回滚本地提交即可。若将来应用了 0044，只删除 `upstream_purchase_batches` 和 `model_cost_versions`。不要删除 `model_pricing`，也不要回滚扣费函数。已录入的成本不会改变现有调用和扣费。
