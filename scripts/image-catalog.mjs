#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

const DEFAULT_CATALOG = new URL("../backend/catalog/images-hualong-20261130.json", import.meta.url);

function paramNumber({ label, min, max, step = 1, defaultValue, unit, hint, advanced }) {
  return {
    type: "number",
    label,
    open: true,
    ...(hint ? { hint } : {}),
    ...(advanced ? { advanced: true } : {}),
    min,
    max,
    step,
    default: defaultValue,
    ...(unit ? { unit } : {}),
  };
}

function paramEnum({ label, options, defaultValue, hint, advanced, visibleWhen, allowedWhen }) {
  return {
    type: "enum",
    label,
    open: true,
    ...(hint ? { hint } : {}),
    ...(advanced ? { advanced: true } : {}),
    options,
    default: defaultValue,
    ...(visibleWhen ? { visible_when: visibleWhen } : {}),
    ...(allowedWhen ? { allowed_when: allowedWhen } : {}),
  };
}

export function capabilitiesFor(profile) {
  const params = {
    size: paramEnum({
      label: "尺寸",
      options: profile.sizes,
      defaultValue: profile.sizes.includes("1024x1024") ? "1024x1024" : profile.sizes[0],
      hint: profile.custom_size
        ? "模型配置允许自定义宽高；常用尺寸来自协议资料与目录配置"
        : "尺寸来自该模型的协议资料与华龙目录配置，不代表 alias 已收费实测",
    }),
  };
  if (profile.custom_size) {
    Object.assign(params, {
      width: {
        ...paramNumber({
          label: "宽度",
          min: 16,
          max: 3840,
          step: 16,
          defaultValue: 1024,
          hint: "16 的倍数，单边 ≤ 3840；长短边比例 ≤ 3:1",
          advanced: true,
        }),
        multiple_of: 16,
        pair_with: "height",
        min_product: 655360,
        max_product: 8294400,
        max_aspect_ratio: 3,
        visible_when: { size: "custom" },
      },
      height: {
        ...paramNumber({
          label: "高度",
          min: 16,
          max: 3840,
          step: 16,
          defaultValue: 1024,
          hint: "总像素须在 655,360 – 8,294,400 之间",
          advanced: true,
        }),
        multiple_of: 16,
        visible_when: { size: "custom" },
      },
    });
  }
  params.quality = paramEnum({
    label: "质量",
    options: profile.qualities,
    defaultValue: profile.qualities.includes("auto") ? "auto" : profile.qualities[0],
    hint: "质量档位按该模型的协议资料与目录配置显示",
  });
  params.n = paramNumber({
    label: "数量",
    min: 1,
    max: profile.n_max,
    defaultValue: 1,
    unit: "张",
    hint: "直接作为上游 n 发送；画布不会拆任务后再次乘 n",
  });
  if (profile.output_formats.length > 0) {
    const outputFormat = paramEnum({
      label: "输出格式",
      options: profile.output_formats,
      defaultValue: profile.output_formats[0],
      advanced: true,
    });
    if (profile.background) {
      outputFormat.allowed_when = [
        {
          when: { background: "transparent" },
          allowed: ["png", "webp"],
          message: "透明背景只支持 PNG / WebP",
        },
      ];
    }
    params.output_format = outputFormat;
    if (profile.background) {
      params.background = paramEnum({
        label: "背景",
        options: ["auto", "opaque", "transparent"],
        defaultValue: "auto",
        advanced: true,
        allowedWhen: [
          {
            when: { output_format: "jpeg" },
            allowed: ["auto", "opaque"],
            message: "JPEG 不支持透明背景",
          },
        ],
      });
      params.output_compression = paramNumber({
        label: "压缩质量",
        min: 0,
        max: 100,
        defaultValue: 90,
        unit: "%",
        advanced: true,
        hint: "只对 JPEG / WebP 生效",
      });
      params.output_compression.visible_when = { output_format: ["jpeg", "webp"] };
    }
  }
  if (profile.complexities.length > 0) {
    params.complexity = paramEnum({
      label: "复杂度",
      options: profile.complexities,
      defaultValue: "high",
      hint: "控制规划深度，与渲染质量 quality 是两个独立参数",
      advanced: true,
    });
  }
  if (profile.input_fidelities.length > 0) {
    params.input_fidelity = paramEnum({
      label: "输入保真度",
      options: profile.input_fidelities,
      defaultValue: profile.input_fidelities[0],
      advanced: true,
      visibleWhen: { op: "i2i" },
      hint: "仅在该 alias 完成编辑实测后配置",
    });
  }
  if (profile.mask) {
    params.mask = {
      type: "image",
      label: "编辑遮罩",
      open: true,
      advanced: true,
      visible_when: { op: "i2i" },
      hint: "只在编辑请求中作为 mask 文件发送",
    };
  }
  return {
    ops: ["t2i", "i2i"],
    refs: {
      image: { on: true, max: profile.refs_max, max_mb: 50 },
      audio: { on: false, max: 0, max_mb: 0 },
      video: { on: false, max: 0, max_mb: 0 },
    },
    prompt: { max_length: 32000 },
    params,
  };
}

export function expandedModels(catalog) {
  return catalog.models.map((model) => {
    const profile = catalog.profiles[model.profile];
    if (!profile)
      throw new Error(`${model.upstream_model} 引用了不存在的 profile ${model.profile}`);
    if (!profile.status || !Array.isArray(profile.evidence) || profile.evidence.length === 0) {
      throw new Error(`${model.profile} 缺少 status/evidence`);
    }
    return {
      ...model,
      vendor: profile.vendor,
      capabilities: capabilitiesFor(profile),
    };
  });
}

export function modelBody(
  catalog,
  model,
  channelKey,
  pluginVersion,
  existingBody = null,
  enableExternalBilling = false,
) {
  const body =
    existingBody && typeof existingBody === "object" ? structuredClone(existingBody) : {};
  const existingPricing = body.pricing && typeof body.pricing === "object" ? body.pricing : null;
  const pricing =
    enableExternalBilling && (!existingPricing || existingPricing.pending)
      ? { external_billing: true, billing: "per_call", unit: 0 }
      : existingPricing || { pending: true, billing: "per_call", unit: 0 };
  return {
    ...body,
    key: model.key,
    kind: "image",
    label: body.label || model.upstream_model,
    hint: body.hint || `华龙 OpenAI Images 兼容模型 ${model.upstream_model}`,
    vendor: body.vendor || model.vendor,
    tags: body.tags || [],
    deadline: body.deadline || "10m",
    enabled: body.enabled ?? false,
    sort: body.sort ?? 1000,
    channels: [
      {
        ...(Array.isArray(body.channels) && body.channels[0] ? body.channels[0] : {}),
        channel: channelKey,
        upstream_model: model.upstream_model,
        protocol: {
          plugin: catalog.protocol.plugin,
          version: pluginVersion,
          settings: { pathPrefix: catalog.protocol.path_prefix },
        },
      },
    ],
    capabilities: model.capabilities,
    pricing,
  };
}

function parseArgs(argv) {
  const out = {
    apply: false,
    enable: false,
    catalog: DEFAULT_CATALOG,
    baseUrl: process.env.VIDEO_CANVAS_ADMIN_BASE_URL || "https://video.hualong-ai.com/api/v1",
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--apply") out.apply = true;
    else if (arg === "--enable") out.enable = true;
    else if (arg === "--channel") out.channel = argv[++index];
    else if (arg === "--catalog") out.catalog = pathToFileURL(argv[++index]);
    else if (arg === "--review") out.review = pathToFileURL(argv[++index]);
    else if (arg === "--base-url") out.baseUrl = argv[++index];
    else throw new Error(`未知参数：${arg}`);
  }
  if (!out.channel) throw new Error("必须传 --channel <已存在的渠道 key>");
  if (out.enable && !out.apply) throw new Error("--enable 必须同时传 --apply");
  if (out.enable && !out.review) throw new Error("--enable 必须传 --review <审核文件>");
  return out;
}

export function catalogSHA256(catalog) {
  return createHash("sha256")
    .update(JSON.stringify(expandedModels(catalog).map((model) => model.upstream_model)))
    .digest("hex");
}

export function validateEnableReview(catalog, review, channel) {
  const errors = [];
  if (review?.catalog_version !== catalog.version) errors.push("catalog_version 不一致");
  if (review?.catalog_sha256 !== catalogSHA256(catalog)) errors.push("catalog_sha256 不一致");
  if (review?.channel !== channel) errors.push("channel 不一致");
  if (review?.approve_enable !== true) errors.push("approve_enable 必须为 true");
  if (review?.hualong_external_billing_verified !== true)
    errors.push("hualong_external_billing_verified 必须为 true");
  if (review?.pricing_mode !== "zero_internal_credits")
    errors.push("pricing_mode 必须是 zero_internal_credits");
  if (!review?.reviewed_by?.trim()) errors.push("reviewed_by 不能为空");
  if (!Number.isFinite(Date.parse(review?.reviewed_at || "")))
    errors.push("reviewed_at 不是有效时间");
  return errors;
}

function isLoopbackBase(baseUrl) {
  const host = new URL(baseUrl).hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

async function billingEvidence(fetchImpl, baseUrl, token, review) {
  if (isLoopbackBase(baseUrl)) return "local_review_asserted";
  const config = await apiWith(fetchImpl, baseUrl, token, "/auth/config");
  if (config?.hualong_billing_enabled !== true) {
    throw new Error("当前画布没有报告 hualong_billing_enabled=true，拒绝启用目录");
  }
  if (review.hualong_external_billing_verified !== true) {
    throw new Error("审核文件没有确认华龙外部计费");
  }
  return "runtime_confirmed";
}

export async function syncCatalog({
  catalog,
  channel,
  apply,
  enable = false,
  review = null,
  baseUrl,
  token,
  fetchImpl = fetch,
}) {
  const client = (path, init) => apiWith(fetchImpl, baseUrl, token, path, init);
  if (enable) {
    const errors = validateEnableReview(catalog, review, channel);
    if (errors.length > 0) throw new Error(`启用审核未通过：${errors.join("；")}`);
  }
  const billing = enable ? await billingEvidence(fetchImpl, baseUrl, token, review) : "draft_only";
  const plugin = await client(`/admin/ai/plugins/${encodeURIComponent(catalog.protocol.plugin)}`);
  const version = plugin?.latest_version || plugin?.versions?.[0]?.version;
  if (!version) throw new Error(`插件 ${catalog.protocol.plugin} 没有可固定版本`);
  const models = expandedModels(catalog);
  const optionList = (await client("/admin/ai/models/options")) || [];
  const upstreamKeys = new Map(
    optionList
      .filter((item) => item.channel === channel && item.upstream)
      .map((item) => [item.upstream, item.key]),
  );
  const results = [];
  for (const model of models) {
    const targetKey = upstreamKeys.get(model.upstream_model) || model.key;
    const target = { ...model, key: targetKey };
    let existing = null;
    try {
      existing = (await client(`/admin/ai/models/${encodeURIComponent(targetKey)}`))?.body ?? null;
    } catch (error) {
      if (error.status !== 404) throw error;
    }
    const body = modelBody(catalog, target, channel, version, existing, enable);
    let saved = null;
    if (apply) {
      saved = await client(
        existing ? `/admin/ai/models/${encodeURIComponent(targetKey)}` : "/admin/ai/models",
        {
          method: existing ? "PUT" : "POST",
          body: JSON.stringify({ body, note: `sync image catalog ${catalog.version}` }),
        },
      );
      if (enable) {
        if (Array.isArray(saved?.issues) && saved.issues.length > 0) {
          throw new Error(
            `${targetKey} 保存后有校验问题，拒绝启用：${JSON.stringify(saved.issues)}`,
          );
        }
        await client(`/admin/ai/models/${encodeURIComponent(targetKey)}/enabled`, {
          method: "PUT",
          body: JSON.stringify({ enabled: true }),
        });
      }
    }
    results.push({
      key: targetKey,
      upstream_model: model.upstream_model,
      action: existing ? "update" : "create",
      legacy_key: model.legacy_key,
      issues: saved?.issues || [],
      enabled: enable && apply,
    });
  }
  const registry = (await client("/models?kind=image")) || [];
  const registryKeys = new Set(registry.map((item) => item.key));
  const visibleCount = results.filter((item) => registryKeys.has(item.key)).length;
  if (enable && apply && visibleCount !== results.length) {
    throw new Error(`registry 只看到 ${visibleCount}/${results.length} 个目录模型，启用未完成`);
  }
  return {
    version: catalog.version,
    plugin_version: version,
    billing,
    mode: enable ? "enabled" : "draft",
    apply,
    results,
    registry_visible: { count: visibleCount, total: results.length },
  };
}

async function apiWith(fetchImpl, baseUrl, token, path, init = {}) {
  const response = await fetchImpl(`${baseUrl}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    // 空响应只保留 HTTP 状态。
  }
  if (!response.ok) {
    const error = new Error(payload?.msg || `HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return payload?.data;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const token = process.env.VIDEO_CANVAS_ADMIN_TOKEN;
  if (!token) throw new Error("缺少 VIDEO_CANVAS_ADMIN_TOKEN");
  const catalog = JSON.parse(await readFile(args.catalog, "utf8"));
  const review = args.review ? JSON.parse(await readFile(args.review, "utf8")) : null;
  const result = await syncCatalog({
    catalog,
    channel: args.channel,
    apply: args.apply,
    enable: args.enable,
    review,
    baseUrl: args.baseUrl.replace(/\/$/, ""),
    token,
  });
  console.log(JSON.stringify(result, null, 2));
  if (!args.apply) {
    console.log("dry-run：未写管理接口；确认差异后加 --apply");
  } else if (!args.enable) {
    console.log("草稿同步完成：新模型保持 enabled=false + pricing.pending=true");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
