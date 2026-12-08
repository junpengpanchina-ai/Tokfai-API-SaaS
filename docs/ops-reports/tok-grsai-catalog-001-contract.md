# TOK-GRSAI-CATALOG-001 — GRSAI 目录收入待售货架

## AI Coding Contract

### 业务目标

把 GRSAI `/v1/models` 返回的模型安全收入 Tokfai Admin 待售目录，让运营能够看到上游新增、已存在、资料变化、本地独有和非法 ID，并可一次选择最多 100 个新增模型导入。

本任务只建立“进货目录入口”，不代表模型已经可售。

### 本次允许改动

- GRSAI 模型预览的元数据解析与分类。
- Admin 上游预览的数量汇总、全选新模型、清空选择和批量导入体验。
- 批量导入时保留 `display_name` 和明确的 `model_type`。
- 未知或缺失类型归为 `other`，不得默认为可售 Chat。
- 导入后的模型继续保持 `enabled=false`、`visible=false`、定价关闭且价格为 0。
- 补充内存单测、DMIT/Web 类型检查和构建验证。

### 明确不做

- 不修改 Supabase schema，不新增 migration，避免与正在进行的 Chat/Video 计费分支冲突。
- 不同步或猜测 GRSAI 进货价，不计算毛利，不自动生成售价。
- 不自动 publish、disable、archive 任何模型。
- 不把 `local_only` 当作上游下架并自动处理。
- 不修改 Chat/Image/Video 调用和扣费链路。
- 不提交密钥，不部署生产，不触发支付或真实上游生成请求。

### 文件锁

- `apps/dmit-api/src/catalog/modelCatalogRecovery.ts`
- `apps/dmit-api/src/routes/adminModelRecovery.ts`
- `apps/web/lib/admin/client.ts`
- `apps/web/components/admin/admin-models-manage-panel.tsx`
- `scripts/tok-model-recovery-01-unit.mts`
- 本合同文件

若其他分支同时修改上述文件，合并前必须逐块审查，不能整文件覆盖。

### 验收标准

1. 上游显式返回 `chat/image/video` 时正确保留；缺失或未知类型为 `other`。
2. 预览项保留可用的 `display_name`、`owned_by` 和 `model_type`，但不暴露密钥。
3. Admin 显示五类差异数量，并能全选最多 100 个 `upstream_only` 模型。
4. 导入请求携带名称和类型；成功导入后仍不可见、不可调用、不可计费。
5. `changed` 与 `local_only` 只提示，不自动修改。
6. 原模型恢复单测通过；DMIT typecheck/build 与 Web typecheck/build 通过。

### 回滚

本任务无数据库迁移。回滚代码提交即可恢复旧预览与手工逐项导入行为，已导入模型仍为关闭状态，可在 Admin 审核或归档。
