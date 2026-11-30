# 华龙图片模型目录

`images-hualong-20261130.json` 是视频画布的 OpenAI Images 模型导入工件。它记录生产分组 25 / 120 的只读清单：25 组 21 个、120 组 20 个，共 41 次成员出现；25 组完整包含 120 组，所以去重后是 21 个唯一上游 ID。每个模型都有显式能力 profile。

目录遵守以下边界：

- `upstream_model` 是华龙精确 ID，大小写、小数点和内部空格都不清洗；模型 key 只用于画布内部标识。
- 六个已使用中的内部 key 保持不变：`gpt-image-2`、`gpt-image-2.5`、`gpt-image-2.5-flare`、`gpt-image-2.5-sunburst`、`gpt-image-2.6-flare`、`gpt-image-2.6-sunburst`。
- 参数只在 profile 显式声明时开放。透明度、JPEG/WebP 压缩、2.6 `complexity`、自定义像素和 `mask` 都有单独的能力条件。
- `input_fidelity`、SVG/GIF、seed、negative prompt 本轮未对任何华龙 alias 开启。插件已经有显式转发 `input_fidelity` 的路径，验证模型后可把值加入对应 profile。
- `n` 是图片模型的实际上游参数，不设置 `fanout`；画布不能用任务拆分和上游 `n` 双重放大。
- 新模型默认未启用并带 `pricing.pending=true`。目录不编造售价；启用前必须按实际价卡配置定价。

在仓库根目录执行：

```bash
export VIDEO_CANVAS_ADMIN_TOKEN='<管理员 JWT>'
node scripts/image-catalog.mjs --channel <现有渠道key>
```

命令默认 dry-run，只读查询插件版本、现有模型和目录差异。确认输出后加 `--apply`，它通过现有 `/admin/ai/plugins`、`/admin/ai/models/options`、`/admin/ai/models` 管理接口幂等同步，不连接数据库。已有同渠道同 `upstream_model` 的模型沿用原内部 key；新模型才使用目录 key。

只审核目录、暂不上架：

```bash
node scripts/image-catalog.mjs --channel <渠道key> --apply
```

这仍会留下 `enabled=false` 和 `pricing.pending=true`，只适合作为待审核草稿。要完成本轮全目录可见，复制 `images-hualong-20261130.review.example.json`，填入实际渠道、审核人和时间，确认画布当前由华龙外部计费后把两个确认位改成 `true`，再明确执行：

```bash
node scripts/image-catalog.mjs \
  --channel <渠道key> \
  --apply \
  --enable \
  --review <已填写的review.json>
```

`--enable` 会校验 catalog 版本、21 个唯一精确 ID 的 SHA-256、渠道、审核人和外部计费标志；非 localhost 环境还会实时要求 `/auth/config` 返回 `hualong_billing_enabled=true`。新建或仍为 pending 的模型使用 `external_billing:true + per_call + unit=0` 的内部报价，真实费用由华龙外部计费承担。

已有非 pending 定价必须已经是 `external_billing:true + per_call + unit=0`，且不能带内部 tiers/cost。任何非 pending、未标记外部计费或价格形态不符的已有模型都会在 21 个目标全部预读后、首次保存前明确拒绝；CLI 不会把原 `unit` 改成 0 后继续启用，也不会擅自替换已有计价。

启用顺序固定为：只读预读全部目标并完成定价/审核预检 → 保存全部草稿并检查校验问题 → 逐个启用原本未启用的模型 → 通过管理员模型列表、每个精确 targetKey 的详情和 `/validate` 核验 21/21。最终核验不调用用户侧 `/models`，因此不依赖执行发布的管理员是否配置了 image 默认 Key，也不把其个人 Key 的子集误当全站目录。每项必须 enabled、channel/upstream/plugin/version 正确，健康状态为 online 且校验无 issues。保存阶段任一失败时不会发出 `enabled=true`；启用阶段或最终管理员核验失败时，CLI 会逆序尝试把本次启用的模型恢复到原 `enabled=false`，原本已启用的模型不会被回滚操作关闭。

管理 API 没有跨 21 个模型的原子事务，这里的回退是申请间补偿：已保存的草稿可能保留；如果某个回退请求也失败，CLI 会以非零状态明确列出回退失败的目标和原因，不能把这种情况当成已原子恢复。

可用 `--base-url` 或 `VIDEO_CANVAS_ADMIN_BASE_URL` 指向本地测试实例。loopback 地址允许用审核文件完成本地集成，不必伪造生产认证接口。管理员 JWT 只放环境变量，不会写进工件或输出。同步完成后仍需逐模型确认渠道 Key、价卡和真实请求；目录和管理员可见不等于收费生成验收。

Node 回归已覆盖管理员全站目录核验及用户默认 Key 缺失/子集不回退的场景。最终独立 PG/Redis 结果和限制见 `LOCAL-VERIFICATION-20261130.md`；未做真实收费生成，也未部署生产。
