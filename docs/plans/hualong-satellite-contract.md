# 华龙主站与视频画布：卫星授权与 Key 选择契约 v2

更新日期：2026-11-30。本版本在 v1 的华龙 SSO、角色同步和华龙计费基础上，增加用户已有 Key 选择和自动创建分组选择。主站是 sub2api，画布是 video-canvas。

主站响应沿用 `{code, message, data}`；成功时 `code=0`。主站错误响应同时提供 `msg`，画布只将经过本地定义的错误文案展示给用户，不透传可能含凭据的上游正文。

## 用户流程

1. 用户点击华龙登录，画布创建浏览器绑定的安全 state Cookie，再跳转华龙授权页。
2. 华龙授权码回到画布。画布后端兑换身份和短期卫星 token，读取脱敏 Key 与分组选项，只在 Redis 保存待选授权。
3. 用户选择自己在华龙创建的已有 Key，或者选择一个分组自动创建画布专用 Key。
4. 用户确认后，画布后端请求主站开通或选择该 Key，将凭据加密保存，最后返回画布会话。未确认时不创建画布账号、不创建 Key。
5. 已登录用户从个人中心“更换 Key”重新授权。绑定目标来自服务端 state；原画布会话仍有效时保留，若授权期间过期则保存确认响应签发的新会话，再刷新用户信息和模型目录。

画布始终使用华龙登录，主站 `admin` 映射为画布 `super_admin`，其他主站角色映射为画布 `user`。用户选择 Key 不会获得额外管理权限。

## 主站接口

| 方法 | 路径 | 鉴权 | 请求 | 成功 data |
| --- | --- | --- | --- | --- |
| GET | `/satellite/authorize?client_id&redirect_uri&state` | 主站前端登录态 | — | 前端授权流程，最终跳转精确登记的回调地址 |
| POST | `/api/v1/satellite/authorize` | 主站用户 JWT | `{client_id,redirect_uri,state}` | `{redirect_url}` |
| POST | `/api/v1/satellite/token` | 客户端凭据 | `{client_id,client_secret,code}` | `{access_token,expires_in:300,user:{id,email,username,role}}` |
| GET | `/api/v1/satellite/key-options` | 卫星 Bearer token | — | `{api_keys:[{id,name,masked_key,group_ids,group_names}],groups:[{id,name}]}` |
| POST | `/api/v1/satellite/provision-key` | 卫星 Bearer token | `{api_key_id}` 或 `{group_id}` | `{key}`，仅服务端之间传递 |
| GET | `/api/v1/satellite/balance-by-key` | 用户 API Key | — | `{balance,currency:"USD"}` |
| GET | `/v1/models` | 用户 API Key | — | OpenAI 模型列表 `{data:[{id,...}]}` |

`api_key_id` 与 `group_id` 互斥且必须为正整数。画布 v2 必须显式提交其中一个。主站保留旧版空对象或空请求体的默认开通兼容行为。

`key-options` 不消费 token；`provision-key` 成功后才消费 token。参数、权限或内部处理失败时可在剩余有效期内重试。成功响应在网络中丢失时，同一 token 不能重新取回 Key，用户需重新授权；稳定绑定仍会避免把登录重试当成默认重复建 Key。授权码本身仍是一次性消费。

## 权限与自动创建配置

已有 Key 只能属于当前卫星 token 对应的主站用户，且必须处于可用状态。停用、删除、过期、额度耗尽或用户无权绑定的 Key 不得选择。多分组 Key 返回全部分组；选择已有 Key 不修改它的分组、模型白名单、配额、状态或名称。

其他卫星客户端当前占用的 Key 不展示；选项返回后若发生并发占用，主站确认接口返回 `409 / reason=key_unavailable`，不消费 token。画布仅映射该已知原因到本地 `53013` 提示，允许在剩余有效期内改选其他 Key 或自动创建；未知错误与网络结果不确定时继续固定原选择，避免重复创建。

自动创建的可选分组来自客户端 `key_groups`，并再次经过当前用户分组权限、分组状态及媒体能力校验。客户端登记仍在 `settings.satellite_apps`，也可使用仅供部署的 `SATELLITE_APPS_JSON` 覆盖。示例中的 ID 仅为说明，不能直接当作生产分组：

```json
{
  "clients": [
    {
      "client_id": "video-canvas",
      "client_secret": "<由服务器注入>",
      "redirect_uris": ["https://video.hualong-ai.com/login/hualong"],
      "name": "视频画布",
      "enabled": true,
      "purpose": "video",
      "key_groups": [
        {
          "group_id": 1001,
          "model_allowlist": {
            "enabled": true,
            "models": ["example-image-model"]
          }
        },
        {
          "group_id": 1002,
          "model_allowlist": {
            "enabled": true,
            "models": ["example-video-model"]
          }
        }
      ]
    }
  ]
}
```

省略 `key_groups` 时，将旧版 `group_id` 与 `model_allowlist` 归一为一个自动创建选项，兼容已有生产配置。新旧两种配置不能同时指定。新增自动分组选项需要主站配置；用户自建 Key 的权限不被这份自动创建模型名单重新裁剪。

自动创建分组要求 active、允许媒体生成，平台为 Grok、Composite 或 OpenAI；客户端模型白名单必须开启、非空、无通配符，并由分组允许。它沿用正常 Key 创建权限，不因管理员角色放宽订阅或专属组权限。

稳定绑定以用户、client_id、purpose 定位，不以可改名的 Key 名称定位。主站迁移 310 为绑定增加 `managed` 与 `managed_api_key_ids`，区分当前是否自动管理，并保存该用户、客户端和用途实际创建过的 Key 历史；旧绑定默认为画布自动管理并登记当前 Key。选择自建 Key 不会将它写入自动管理历史，切换不能覆盖或删除用户自建 Key。

自动创建选择与当前专用 Key 的分组和白名单完全一致时复用当前 Key；切换策略时选择对应的历史 Key 或创建新 Key，再原子切换绑定，保留旧 Key 的分组和白名单供在途任务继续使用。用户之后在主站手动停用、删除或改动旧 Key，仍会影响依赖它的任务；画布不以其他凭据接替收费调用。

再次选择历史策略时，先在可信历史里寻找仍可用、同分组同白名单、且未被其他客户端占用的 Key，找到则切回复用；没有才新建。不能仅凭“视频画布”名称认领用户 Key，也不因自动创建绕过正常数量和频率上限。旧策略 Key 为保护在途任务而保留，不做未经任务状态确认的自动删除。

## 画布接口

| 方法 | 路径 | 鉴权 | 请求 | 成功 data |
| --- | --- | --- | --- | --- |
| GET | `/api/v1/auth/hualong/start` | 无 | — | `{authorize_url}`，设置浏览器 state Cookie |
| POST | `/api/v1/me/hualong/bind` | 当前画布会话 | — | `{authorize_url}`，state 记录绑定目标；已绑定时用于更换 Key |
| POST | `/api/v1/auth/hualong/callback` | 浏览器 state Cookie | `{code,state}` | `{user,link_mode,key_options,expires_at}`，设置待选 Cookie |
| GET | `/api/v1/auth/hualong/selection` | 待选 Cookie | — | `{user,link_mode,key_options,expires_at}`，支持页面刷新 |
| POST | `/api/v1/auth/hualong/selection/complete` | 待选 Cookie | `{api_key_id}` 或 `{group_id}` | `{token,expire_at,role,link_mode}` |
| GET | `/api/v1/me/hualong/balance` | 画布会话 | — | 华龙余额 |

待选 Cookie 名为 `__Host-hualong_selection`，具有 `Secure`、`HttpOnly`、`SameSite=Strict`、`Path=/`。浏览器不持有卫星 token 或 API Key。Redis 是必要依赖，不做进程内降级；待选有效期最多五分钟，失败重试不能延长原有效期。确认通过原子领取避免并发开通；本地保存失败时短暂保留已取得的 Key，只重试本地保存，不重新调用生成或开通。

完成响应成功后，页面若刷新资料或模型失败，只重试本地刷新，不能重复 POST 确认。资料和模型刷新返回真实成功标志，不能因缓存层吞掉异常而误判为成功；强制刷新会开启新代际，旧账号或旧 Key 的在途请求结果必须失效。

## 模型目录、任务和计费

画布展示的模型是“当前 Key 的 `/v1/models`”与“画布已上架且已适配协议的模型”的交集，以模型快照里的 `upstream_model` 比较。主站存在模型不等于画布自动具备它的协议、参数和素材支持；后者仍需运营上架配置。

新生成任务冻结模型配置和用户 Key 的版本引用；Key 本身在服务端加密存储，任务快照只保存版本名。提交、排队、重试、轮询和取消均使用该版本，换 Key 不改变在途任务计费。版本凭据缺失时失败，不能改用用户当前 Key 或渠道 Key。旧版已有任务的无版本快照保留兼容路径。

开启用户 Key 模式后，模型调用仍直接由华龙扣款，画布不冻结或扣除本地积分。余额由华龙查询。

## 日志与部署顺序

卫星调用可能含 `client_secret`、授权码、token 和 Key；出站客户端不得采集其请求或响应正文，也不得在错误日志中回显这些值。错误只记录安全的状态和调用元数据。浏览器响应、URL、本地存储和交付文档均不得包含 Key 明文。

先发布支持 `key-options`、选择请求和迁移 310 的主站，再发布画布。旧版画布可继续向新版主站提交空选择；新版画布不能先于主站部署。生产 `client_secret` 保持服务器两端一致，配置备份和回滚锚由实际发布另行记录。

回滚画布前，要确认当前用户选择了自建 Key 的绑定不被旧版主站当作自动 Key 改写。主站回退需先停用新的选择入口或回退画布，并单独审查 `managed=false` 的绑定及 `key_groups` 配置；不要仅凭数据库迁移是加法就直接回退旧主站。
