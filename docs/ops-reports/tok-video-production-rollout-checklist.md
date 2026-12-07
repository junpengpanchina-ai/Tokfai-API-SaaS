# 视频生产发布清单

本清单只规定顺序。当前分支还没有执行其中任何一步。

1. 备份生产数据库 schema，以及 `profiles`、`credit_ledger`、`usage_logs`、`recharge_plans`、`models`、`model_cost_versions`。
2. push 独立视频分支 `cursor/tok-video-e2e-01`。
3. 开 PR 并完成审查。
4. 先部署代码。`TOKFAI_VIDEO_GENERATION_ENABLED` 保持 `false`。
5. 按顺序执行 `0043`、`0044`、`0045`。不要跳过，不要倒序。
6. 配置 `VIDEO_GRSAI_API_BASE` 和 `VIDEO_GRSAI_API_KEY`。不要复用聊天用的 `GRSAI_API_KEY`。
7. 配置 `TOKFAI_VIDEO_TEST_USER_IDS`，只放灰度账号的 Supabase `user_id`。测试 API key 必须属于其中之一。
8. 配置 `TOKFAI_VIDEO_GENERATION_ENABLED=true`。
9. `minimax-h3` 保持 `visible=false`。
10. Admin 录入真实采购成本，单位是每秒人民币，并与规格的 `sale_unit` 相同。
11. Admin 按利润门禁查看最低安全积分和建议积分。目标毛利率默认 0.20，可在 0 到 0.80 之间调整。售价不得使用成本人民币乘 10000。
12. 只启用一个已过利润门禁的 MiniMax H3 最低规格。500、700、1500 草稿不能启用。
13. 运行 `node scripts/tok-video-dmit-smoke.mjs --probe`。
14. 灰度账号只创建一条最低成本真实任务。必须带费用上限。
15. 核对结果地址、余额、`usage_logs`、`credit_ledger` 与 API 返回一致。
16. 用一条明确失败或单独核对退款路径，确认失败不会留下实扣。违规结果停在人工复核，不自动退。
17. smoke 成功并确认账本一致后，才把模型 `visible=true`，并记下 `video_rollout_gate.last_smoke_passed_at` 与 `billing_consistency_clear=true`。
18. 观察 24 小时的成功率、处理中积压、退款和保守毛利。
19. 任一异常立刻把 `TOKFAI_VIDEO_GENERATION_ENABLED` 设回 `false`。

公开目录还要求：规格通过利润门禁、模型启用且可见、上游已配置、最近一次真实 smoke 成功、没有未处理的计费一致性错误。灰度阶段可以让模型保持不可见，但只有测试用户名单里的账号能创建任务，并且照常预扣、结算和退款。
