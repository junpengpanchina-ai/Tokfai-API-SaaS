# TOK-VIDEO 上游协议确认

只读核对。没有发起付费生成，没有读取或打印密钥。

## 已确认：minimax-h3

来源：

- https://qmy27nhsd9.apifox.cn/514679297e0
- https://qmy27nhsd9.apifox.cn/452409577e0
- https://grsai.com/zh/announcements （2026-09-15 上线说明）

节点：

- 全球 `https://grsaiapi.com`
- 国内 `https://grsai.dakka.com.cn`

创建：`POST {base}/v1/api/generate`

必填：`model=minimax-h3`、`prompt`、`aspectRatio`（`portrait` 或 `landscape`）、`resolution`（`480p` / `768p` / `1080p`）、`duration`、`replyType`。

可选：`images` 最多 9 张，`audios` 最多 3 个，`firstFrame`，`lastFrame`，`seed`，`promptSkill`。首帧与参考图、参考音频互斥。使用首尾帧时两帧都要有。

本链路固定 `replyType=async`。异步接受返回 `{ id, status: "running" }`。

查询：`GET {base}/v1/api/result?id={taskId}`

状态：

- `running`：处理中，带 `progress` 0–100
- `succeeded`：成功，`results[].url` 为视频地址
- `failed`：失败，`error` 为文本
- `violation`：违规

成功体还可带 `usage.duration`、`usage.resolution`、`usage.credits`、`usage.input_image_count`。

上游说明：生成大约 1–15 分钟；任务超过 2 小时自动失败并退回上游积分；结果查询在终态后 2 小时内有效。

时长：1–15 秒；1080p 最长 10 秒。

公开进货价（公告，不是 Tokfai 售价，也不自动写入成本）：

- 480p：¥0.05 / 秒
- 768p：¥0.07 / 秒
- 1080p：¥0.15 / 秒

所以上游对这个模型按秒收费。Tokfai 规格的 `sale_unit` 必须是 `per_second`，不能当成按次。

## 未接入：sora-2

https://grsai.com/documents/sora-2 写的是另一套协议：

- `POST /v1/video/sora-video`
- 结果是 `POST /v1/draw/result`

页面没有给出与 minimax-h3 相同的完整请求体和状态表。本任务不把 sora-2 接到 `/v1/api/generate`，也不对客户开放。

## `/v1/models`

当前 Tokfai 公开目录只列可售 Chat。仓库种子 `veo` 是关闭的视频占位，没有创建或查询协议。不根据名称猜测接口。

## 结论

minimax-h3 的创建和查询端点已确认，可以进入实现。真实付费生成仍须单独打开 smoke 上限后只跑一次。
