# 华龙定制说明（hualong-only 分支）

本分支基于上游 [zaylora/video-canvas](https://github.com/zaylora/video-canvas)（MIT License，见 `LICENSE`，Copyright (c) 2026 Smooth）改造，
用途：**华龙算力私有部署，只允许接入华龙自己的 API 网关**。合并上游更新时以本文件为清单逐项核对。

## 改动一：出网域名白名单（硬锁，三处收口点）

新增包 `backend/internal/hualong/allowlist.go`——全系统唯一允许的出网域名清单：

- `api.hualong-ai.com`（主 API，新域）
- `api.hualong.online`（主 API，老域）

改域名只改这一个文件。三个接入点（`nil` 白名单 = 不限，仅测试用；生产由 `internal/initialize` 注入）：

| 收口点 | 文件 | 作用 |
| --- | --- | --- |
| 插件执行器 | `provider/plugin/executor.go`（`Options.AllowedHosts` → `client()` 传 netguard） | 所有生图/视频/音频渠道请求（提交、轮询、取片下载）只发白名单域名 |
| 文本模型代理 | `llmgateway/gateway.go`（`Options.AllowedHosts` → `validateTarget`） | Agent/短剧/画布 Agent 的文本模型请求只发白名单域名 |
| 渠道保存校验 | `service/ai_channel_validate.go`（`RestrictHosts` + `checkBaseURL`） | 管理后台新建/更新渠道时 base_url 域名必须在白名单内 |

生产装配注入点：`internal/initialize/app.go`（executor、textGateway、aiChannelSvc.RestrictHosts）与 `internal/initialize/agent.go`（agent 用 llmgateway）。

回归测试（防合并上游时丢锁）：
- `backend/internal/tests/provider/plugin/executor_allowed_hosts_test.go`
- `backend/internal/tests/llmgateway/allowed_hosts_test.go`
- `backend/internal/tests/service/ai_channel_allowed_hosts_test.go`
- `builtin_all_test.go` 的内置插件数量下限 18 → 4

## 改动二：内置插件 22 → 4（删厂商直连）

`backend/plugins/` 只保留 OpenAI 兼容协议（地址由渠道 base_url 决定，指向华龙网关）：

| 插件 | 协议端点 | 用途 |
| --- | --- | --- |
| `openai` | `/v1/responses`（渠道设置可切 `chat_completions`） | 文本模型 |
| `openai-image` | `/v1/images/generations` / edits | 文生图 / 改图 |
| `openai-chat-image` | `/v1/chat/completions`（对话出图，nano-banana 类） | 参考图生图 |
| `new-api-video` | `/v1/videos`（OpenAI 视频协议，异步轮询 + mp4 取片） | 文生视频 / 图生视频 |

已删除（含对应测试）：anthropic、google、vertex-ai、xai、doubao-image/video/audio、alibaba-image/video、hailuo、incho、jimeng、kling、sora、sunoapi-lyrics/music、vidu。
启动时 `pruneBuiltinPlugins` 会自动清理库中已不随发版的旧内置插件登记。

> 注意：`sora.js` 删除后，视频统一走 `new-api-video`（它就是 OpenAI `/v1/videos` 协议的网关适配版）。

## 不受白名单影响的出网路径（明确放行面）

- Agent 联网搜索（`provider/webaccess`）——搜索是工具能力，不是模型接入；
- 支付回调（支付宝/微信/易支付/虎皮椒）、SMTP 发信、GHCR 镜像拉取（升级器）。

## ⚠️ 部署红线

1. **禁用后台「在线升级」**：升级器拉的是上游官方镜像，会覆盖本分叉（白名单与插件裁剪全部丢失、厂商插件回归）。
   只能用本分叉自建镜像发版。
2. 渠道 base_url 只填 `https://api.hualong-ai.com`（或老域 `https://api.hualong.online`），key 填华龙网关的 API Key。
3. 模型上游名（upstreamModel）= 华龙网关侧的模型 ID；网关侧上什么模型，画布就配什么模型。
