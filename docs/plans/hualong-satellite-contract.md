# 华龙主站 ⇄ 视频画布：卫星授权契约 v1（2026-11-28）

主站 = sub2api（`api.hualong-ai.com`，worktree `canvas-sso-gateway`）；画布 = video-canvas（`video.hualong-ai.com`，worktree `canvas-sso-video`）。
画布客户端实现见 `backend/internal/service/user_gateway.go`；主站按本文实现。响应沿用主站信封 `{code:int, message:string, data:object}`，`code=0` 成功；**错误响应请同时带 `msg` 字段（= message）**，画布客户端兼容读取 `message || msg`。

| # | 方法 | 路径 | 鉴权 | 请求 | 成功 data |
|---|---|---|---|---|---|
| 1 | GET | `/satellite/authorize?client_id&redirect_uri&state` | 主站前端登录态 | — | 302 到 `redirect_uri?code&state`；未登录跳 `/login?redirect=<原始 fullPath>` |
| 2 | POST | `/api/v1/satellite/authorize` | 用户 JWT | `{client_id, redirect_uri, state}` | `{redirect_url}` |
| 3 | POST | `/api/v1/satellite/token` | client_id + client_secret | `{client_id, client_secret, code}` | `{access_token, expires_in:300, user:{id,email,username,role}}` |
| 4 | POST | `/api/v1/satellite/provision-key` | `Authorization: Bearer <access_token>` | `{}` | `{key}` |
| 5 | GET | `/api/v1/satellite/balance-by-key` | `Authorization: Bearer <用户 API Key>`（API Key 鉴权中间件） | — | `{balance: number, currency:"USD"}` |

## 规则

- 客户端登记：主站 `settings` 键 `satellite_apps`，JSON：`{"clients":[{"client_id":"video-canvas","client_secret":"…","redirect_uris":["https://video.hualong-ai.com/login/hualong"],"name":"视频画布"}]}`。键缺失/为空 = 功能关闭（所有卫星接口返回 404 或 400 `invalid_client`）。本地可用环境变量 `SATELLITE_APPS_JSON` 覆盖。重定向地址必须与登记值**完全相等**（不做前缀/通配）。`state` 长度 ≤ 512。
- 授权码：32 字节随机（base64url/hex），Redis `satellite:code:<code>` = `user_id`，TTL 300s，`GETDEL` 原子一次性消费。验证 client_id/secret 失败或 code 无效一律 `invalid_grant`/`invalid_client`，不区分「不存在」和「已用」。
- 角色同步：`user.role` 为主站角色（`user` / `admin`）。画布据此决定本地角色：主站管理员 → 画布 `super_admin`，其余 → `user`，每次登录同步。
- 卫星令牌：不透明随机串，Redis `satellite:token:<token>` = `user_id`，TTL 300s，只能用于 #4；#4 成功后立即删除（一次性）。
- 代开 Key：调用 `APIKeyService.Create(ctx, userID, CreateAPIKeyRequest{Name:"视频画布"})`，**幂等**：先按用户 + 名称找状态 active 的 Key 并原样返回其 `Key`；没有才新建。不指定分组（= 用户默认分组）、不扩大权限；用户停用、Key 数量上限等沿用 Create 的规则。不写日志输出 key。
- 余额：取 `apiKey.UserID` 对应用户的 `balance`（与面板「余额」同口径），Key/用户停用由中间件拒绝。
- 限流：#3 公开接口按 IP 30/min（fail-close），#5 走 API Key 中间件自身限流；#2 在 JWT 用户路由下受面板限流。
- 所有新接口写单元测试（service + handler），错误分支覆盖：未登记 client、回调不匹配、code 重放/过期、token 无效/重用、用户停用。

## 画布侧对应关系

- #1/#2：`UserGatewayService.AuthorizeURL`；浏览器 state 由画布 `__Host-hualong_state` Cookie 绑定。
- #3/#4：`UserGatewayService.Exchange`。
- #5：`UserGatewayService.Balance`。
