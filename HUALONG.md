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

## 改动四：品牌替换（2026-11-17）

- Logo：主站同款品牌图 `web/public/logo-hualong.jpg`（192 优化版）；`Logo` 组件改 img 渲染（签名兼容）
- favicon 全套重做（svg 内嵌图 + 32/16 png + apple-touch 180，源=deliverables/site-logo-original-1254）
- 名称 连镜→华龙 49 处（web 16 文件 + Agent 提示词 system/admin.md + 测试）；Agent 人设「小镜」保留
- 注意：CF 按扩展名缓存了旧 favicon.svg，需面板按 URL 清一次缓存

## 改动二：内置插件 22 → 4（删厂商直连）

`backend/plugins/` 只保留 OpenAI 兼容协议（地址由渠道 base_url 决定，指向华龙网关）：

| 插件 | 协议端点 | 用途 |
| --- | --- | --- |
| `openai` | `/v1/responses`（渠道设置可切 `chat_completions`） | 文本模型 |
| `openai-image` | `/v1/images/generations` / edits | 文生图 / 改图 |
| `openai-chat-image` | `/v1/chat/completions`（对话出图，nano-banana 类） | 参考图生图 |
| `new-api-video` | `/v1/videos` + `/v1/videos/generations/{id}[/content]` | 文生视频 / 图生视频 |

## 改动三：new-api-video 插件改写为华龙网关方言（v2.0.0）

上游 1.1.0 说的是通用 NewAPI 网关方言，与华龙网关（sub2api）实际路由有出入，已对齐（2026-11-16，基于对
`repo/backend/internal/server/routes/gateway.go` 与 `service/grok_media.go` 的只读核对）：

| 项 | 上游 NewAPI 方言 | 本分支（华龙网关） |
| --- | --- | --- |
| 时长字段 | `seconds` | `duration`（数字秒） |
| 分辨率 / 画幅 | `metadata.ratio` / `metadata.resolution` | 顶层 `resolution` / `aspect_ratio` |
| 参考素材 | `metadata.content`（图/视频/音频） | 顶层 `images`（OpenAI image_url 形状；网关视频接口不收视频/音频参考） |
| 状态查询 | `GET /v1/videos/{id}` | `GET /v1/videos/generations/{id}` |
| 取片 | `GET /v1/videos/{id}/content` | `GET /v1/videos/generations/{id}/content` |
| 完成态 | `completed` / `succeeded` | 兼容 `done`（xAI 方言）+ `completed` / `succeeded` / `success` |
| 任务 id | `id` / `task_id` | 对齐网关提取链：`request_id`→`id`→`data.request_id`→`data.id`→`video.request_id`→`video.id`→`task_id`→… |

> 网关侧 `/v1/videos` 目前只对 **Grok 平台 / Composite 路由到 Grok** 的分组开放（grok-imagine-video 系），
> 其它平台返回 404「Videos API is not supported for this platform」。上视频模型时分组平台要对。

已删除（含对应测试）：anthropic、google、vertex-ai、xai、doubao-image/video/audio、alibaba-image/video、hailuo、incho、jimeng、kling、sora、sunoapi-lyrics/music、vidu。
启动时 `pruneBuiltinPlugins` 会自动清理库中已不随发版的旧内置插件登记。

> 注意：`sora.js` 删除后，视频统一走 `new-api-video`（它就是 OpenAI `/v1/videos` 协议的网关适配版）。

## 不受白名单影响的出网路径（明确放行面）

- Agent 联网搜索（`provider/webaccess`）——搜索是工具能力，不是模型接入；
- 支付回调（支付宝/微信/易支付/虎皮椒）、SMTP 发信、GHCR 镜像拉取（升级器）。

## 部署事实（2026-11-17 上线）

- 线上：https://video.hualong-ai.com（生产机 compose 项目 `video-canvas`，web 仅回环 18040，edge 块+CF 橙云）
- 镜像：`video-canvas-local:20261117-8c0ebbb5-{backend,web,agent}`；内置插件 5 个（含 seedance-ark 1.0.0）
- 出网白名单：api.hualong-ai.com / api.hualong.online / *.volces.com（Seedance 取片 CDN）；
  渠道地址白名单只含两 API 域（`ChannelHosts()`）
- 构建路径与回滚全套：`ops/video-canvas-deploy-20261117/README.md`
- 升级流程：分叉仓库改代码 → 后端 50 包测试 → 三镜像 `--provenance=false` 构建 → save|load → 服务器改 `.env` 的 IMAGE_TAG → `docker compose up -d`

## ⚠️ 部署红线

1. **禁用后台「在线升级」**：升级器拉的是上游官方镜像，会覆盖本分叉（白名单与插件裁剪全部丢失、厂商插件回归）。
   只能用本分叉自建镜像发版。
2. 渠道 base_url 只填 `https://api.hualong-ai.com`（或老域 `https://api.hualong.online`），key 填华龙网关的 API Key。
3. 模型上游名（upstreamModel）= 华龙网关侧的模型 ID；网关侧上什么模型，画布就配什么模型。
