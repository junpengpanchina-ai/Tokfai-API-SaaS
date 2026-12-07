# 0045 视频计费安全审计

审计对象：`supabase/migrations/0045_video_generation_billing.sql`。

这次没有连接生产数据库，没有执行 migration，没有发起付费视频。

## 结论

0045 可以进入发布清单中的 migration 步骤。客户端不能直接调用预扣、结算、退款。启用低于利润底线的规格会在数据库触发器里失败。违规是否退上游费用、以及成功结果里是否一定有 `usage.duration`，官方结果协议没有写死，这两项不自动结清。

## 权限

| 项 | 结果 |
| --- | --- |
| `reserve_video_credits`、`settle_video_credits`、`refund_video_credits`、`video_variant_profit_block` 都是 `SECURITY DEFINER` | 通过 |
| 函数 `search_path` 固定为 `pg_catalog, public` | 通过 |
| `revoke` public、anon、authenticated 的 execute | 通过 |
| `grant execute` 只给 `service_role` | 通过 |
| `video_model_variants`、`video_generation_jobs`、`video_profit_policy`、`video_rollout_gate` 开启 RLS，且没有 anon/authenticated policy | 通过 |
| 客户端因此不能改预扣、实扣、退款字段 | 通过 |

`service_role` 绕过 RLS。这是 DMIT 写账本的既有方式，不是客户通道。Admin 身份和 service role 都不会跳过预扣。

## 金额与状态

- 预扣拒绝空用户、空任务、空幂等键、非正积分、非正时长。
- 同一用户加同一幂等键先锁行再返回，不第二次预扣。
- 结算拒绝空任务、非正实扣，以及高于预扣的实扣。已结算或已退款的任务直接返回原记录。
- 退款只接受 `failed`、`blocked`、`timed_out`。已终态任务不第二次退款。退款金额小于 0 会失败，等于 0 不写账本。
- `profiles` 余额和 `credit_ledger` 写在同一个函数里，失败会整笔回滚。
- 成功但没有结果地址时，结算函数拒绝 `missing_result_url`。应用层把这种任务留在 `manual_review`。

## 数据暴露

- 任务表保存 `prompt_hash`，不保存客户原文。
- 客户接口的错误只返回内部错误码和固定句子，不返回上游原文。
- 结果地址只在 `succeeded` 时返回，内容是视频地址，不是 GRSAI 或 Supabase 密钥。
- 人工退款、人工结算、目标毛利率修改都写 `admin_audit_logs`。

## 利润触发器

`video_variant_enforce_profit` 在规格被设为启用时计算有效人民币套餐的最高积分汇率、上游成本和目标毛利率。500、700、1500 的草稿行保持 `enabled=false`。migration 末尾会把仍处于这三个积分的启用行改回停用。

触发器看不到进程环境变量，所以路由开关和上游密钥是否存在由 DMIT 再拦一次。两边都不过，规格不能对客户生效。

## 上游协议复核

来源仍是 GRSAI 官方文档，不是 Titan 或 MiniMax 官网的另一套接口。

- https://qmy27nhsd9.apifox.cn/514679297e0
- https://qmy27nhsd9.apifox.cn/452409577e0

已确认：

- `duration` 是整数，范围 1 到 15 秒，不是固定档。1 秒在文档范围内。1080p 最长 10 秒。
- `aspectRatio` 只有 `portrait` 和 `landscape`。
- 分辨率是 `480p`、`768p`、`1080p`。
- 查询状态有 `running`、`succeeded`、`failed`、`violation`。

未确认，因此不猜：

- 文档只写任务超过 2 小时自动失败并退上游积分。没有写 `violation` 不收上游费用。违规结果进入 `manual_review`，保留预扣，不自动退款。
- 结果协议的必填字段是 `id` 和 `status`。`usage.duration` 不在必填结构里。缺少时长时按已经预扣的请求秒数结算，不编造一个更短的秒数，也不把缺字段当成成功后退差额。
