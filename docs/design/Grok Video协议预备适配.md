# Grok Video 协议预备适配

日期：2026-11-30。范围：视频插件与 HTTP 行为测试。本阶段不启用视频目录、不配置价格、不调用收费生成，也不发布。

## 当前华龙方言

插件 `new-api-video` 2.1.0 对接现有华龙网关：

- 提交：`POST /v1/videos`
- 状态：`GET /v1/videos/generations/{providerTaskId}`
- 取片：`GET /v1/videos/generations/{providerTaskId}/content`
- 提交字段只使用 `model`、`prompt`、`duration`、`resolution`、`aspect_ratio`、`images`
- `duration` 使用数字秒；`resolution`、`aspect_ratio` 使用顶层字段；图片使用网关已接收的顶层 `images`，不放入 `metadata`

这些字段来自华龙主站 `backend/internal/service/grok_media.go` 的实际解析、归一化和视频转发路径，以及当前生产在用的画布插件方言。xAI 官方文档只用于说明候选能力，不能单独作为华龙已开放能力的依据。

## 能力对账

| 输入 | 主站当前行为 | 本轮处理 |
| --- | --- | --- |
| `duration` / `resolution` / `aspect_ratio` | 视频解析、计费快照和转发路径均使用 | 开放 |
| `images` | 网关解析图片 URL，归一化 OpenAI `image_url` 形状并转发 | 开放，仅表达通用图片素材 |
| `image` | 网关图片解析和归一化路径识别 | 不暴露；画布当前素材契约没有独立首帧角色 |
| `reference_images` | 网关可解析并归一化 | 不暴露；当前画布没有独立参考图角色，不能把它宣称为首帧或普通参考 |
| `last_frame` | 服务端没有专门解析、归一化或计费测试；请求体可能被通用逻辑透传 | 明确拒绝 |
| `keyframes` | 服务端没有专门解析、时间点校验或计费测试 | 明确拒绝 |
| `reference_audios` / `generate_audio` | 服务端没有视频音频字段解析和计费测试 | 明确拒绝 |
| `videos` / `audios` | 网关视频提交路径没有参考视频、音频语义 | 明确拒绝 |
| 其它未知生成参数 | 可能随 JSON 透传给上游，无法证明华龙开放 | 明确拒绝 |

`last_frame` 等字段即使能被通用 JSON 透传，也不能据此判定能力已开放：主站没有角色归一化、输入约束、计费元数据和端到端验证。插件因此在发出收费提交前直接失败，避免界面展示了参数、请求却被忽略或以后端偶然行为作为契约。

## 生成方式约束

- `t2v` 不允许携带 `images`
- `i2v` 必须至少携带一个 `images`
- `omni` 可以使用当前开放的通用 `images`
- `op` 缺省时由宿主能力校验决定，不在插件里猜测默认生成方式

当前 `images` 数组不映射为首帧、尾帧或关键帧。以后开放这些角色时，需要主站先提供字段解析、模型能力开关、计费快照与失败语义，再在画布 schema 中增加独立素材槽位。

## 密钥与重试

在途任务的状态查询和取片使用创建任务时冻结的 `TaskRef.UserSecretName`。用户之后轮换当前 Key 不会改变原任务鉴权来源。插件查询只使用已保存的 `providerTaskId`，不会重新发送 `POST /v1/videos`。

状态查询看到完成态后，插件先把私有 state 标为待取片，下一轮再请求 `content`。取片失败时宿主可复用同一任务 id 重试；只有重新创建生成任务才会产生新的收费提交。

## 给主代理的模型 Schema 建议

视频模型实际开放前至少满足：

1. `ops` 只选择该模型已验证的 `t2v` / `i2v` / `omni`
2. `duration` 按华龙实际模型范围配置数字范围与默认值
3. `aspect_ratio`、`resolution` 使用该模型可接受枚举，不共用所有 Grok 模型的固定全集
4. `refs.image` 只在模型允许图片输入时开启；当前只承诺通用 `images`，不展示首帧、尾帧、关键帧、参考图角色
5. `refs.audio`、`refs.video` 保持关闭
6. 不配置 `generate_audio`、`last_frame`、`keyframes`、`reference_audios` 等参数，直到主站逐项完成协议与计费验证
7. 价格、目录启用和真实生成验证由后续视频上架阶段单独完成
