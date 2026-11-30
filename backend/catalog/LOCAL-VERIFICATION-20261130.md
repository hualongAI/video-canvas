# 图片目录本地验证

日期：2026-11-30，Asia/Shanghai。

## 范围与数字

- 生产只读清单：分组 25 有 21 个模型，分组 120 有 20 个模型，共 41 次成员出现。
- 分组 25 完整包含分组 120，另有 `gpt-image-2-az`，因此唯一模型是 21 个。
- 审核文件绑定 21 个唯一上游 ID 的 SHA-256：`1980d29d759174312062a596faddc9bec35da5f2cf67037fd616f432b9cc7626`。

## 本地环境

- PostgreSQL：`127.0.0.1:18551`，用户 `postgres`，独立库 `wb_images`。
- Redis：`127.0.0.1:18552`。
- 后端临时监听：`127.0.0.1:18091`，插件 runner 使用 `inprocess`，worker 关闭，Agent 关闭。
- 通过临时新用户的 `super_admin` JWT、现有管理 API 和 `scripts/image-catalog.mjs` 导入；没有连接生产。
- 未发送真实生成请求，未使用真实渠道 Key；本地渠道 Key 是占位值。

## 结果

1. 目录同步与显式启用命令返回 `mode=enabled`、`billing=local_review_asserted`、`result_count=21`。
2. `registry_visible` 为 `21 / 21`，`enabled_count=21`，全部模型保存时 `issues=[]`。
3. 管理 API 中的 21 个 `upstream` 与分组 25 精确清单比较：缺失、额外、重复均为 0。
4. `/api/v1/models?kind=image` 返回 21 个 key。
5. 专用 PG 的 21 条启用配置均为 `external_billing=true`、`billing=per_call`、`unit=0`。
6. GPT Image 2.6 dry-run 验证实际请求字段：`size=1536x1024`、`quality=xhigh`、`n=2`、`output_format=webp`、`background=transparent`、`output_compression=80`、`complexity=high`，并有独立 `mask` multipart 文件。
7. 非法参数在收费请求前返回 400：宽度不是 16 的倍数、长短边超过 3:1、JPEG + transparent。
8. 本地临时后端已停止；未发布、未切流、未写生产配置。

## 最终启用安全复核

- integration 的 `/auth/config` producer 已确认返回 `hualong_billing_enabled`。
- 同步器先只读预读全部 21 个目标，再执行全部 `--enable` 定价预检。
- 已有非 pending 但未标记 `external_billing:true` 的定价（包括 `unit=0` 与 `unit=7`）会在任何保存或启停写入前拒绝，不修改原计价。
- 预检通过后先保存全部草稿；任一保存失败或返回校验问题时，`enabled=true` 写请求为 0。
- 启用阶段或最终 registry 核验失败时，逆序尝试恢复本次启用的模型；原本已启用的模型保持启用。
- 管理 API 没有跨模型原子事务，回退属于补偿操作；若补偿请求失败，CLI 会明确列出失败目标，不宣称已完全恢复。
- 前文 21/21 是最终顺序修复前的本地导入结果；新顺序本次由 Node 行为测试验证，integration 最终版本仍需重跑真实本地 registry 目录测试。

本回执证明目录、启用路径与本地 registry 可见性，不证明任何华龙 alias 的真实收费生成成功。
