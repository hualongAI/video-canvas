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

// 启用外部计费目录时，已有非 pending 定价必须已经是明确的外部计费零报价。
// 此函数只做预检，绝不把用户现有 unit 价改写成 0 后继续启用。
function validateExistingEnablePricing(key, existingBody) {
  if (!existingBody) return;
  const pricing =
    existingBody.pricing && typeof existingBody.pricing === "object" ? existingBody.pricing : null;
  if (pricing?.pending === true) return;
  if (!pricing) {
    throw new Error(`${key} 已有配置缺少 pricing，--enable 明确拒绝，未修改已有配置或启停状态`);
  }
  if (pricing.external_billing !== true) {
    throw new Error(
      `${key} 已有非 pending 定价未标记 external_billing:true（当前 billing=${pricing.billing ?? "missing"}，unit=${pricing.unit ?? "missing"}），--enable 明确拒绝，未修改已有计价或启停状态`,
    );
  }
  if (pricing.billing !== "per_call" || pricing.unit !== 0) {
    throw new Error(
      `${key} 的 external_billing 定价必须是 per_call + unit=0（当前 billing=${pricing.billing ?? "missing"}，unit=${pricing.unit ?? "missing"}），--enable 明确拒绝`,
    );
  }
  if ((Array.isArray(pricing.tiers) && pricing.tiers.length > 0) || pricing.cost?.on === true) {
    throw new Error(`${key} 的 external_billing 配置不得带内部 tiers/cost，--enable 明确拒绝`);
  }
}

function errorWithRollback(error, rollbackErrors, rolledBackCount) {
  const suffix =
    rollbackErrors.length > 0
      ? `；回退失败：${rollbackErrors.join("；")}`
      : rolledBackCount > 0
        ? `；已回退本次启用的 ${rolledBackCount} 个模型`
        : "；本次没有成功启用的模型需要回退";
  const wrapped = new Error(`${error.message}${suffix}`, { cause: error });
  wrapped.rollbackErrors = rollbackErrors;
  return wrapped;
}

async function loadAllAdminImageModels(client) {
  const pageSize = 100;
  const byKey = new Map();
  let page = 1;
  let total = 0;
  do {
    const result = await client(`/admin/ai/models?kind=image&page=${page}&page_size=${pageSize}`);
    if (!result || !Array.isArray(result.list) || !Number.isSafeInteger(result.total)) {
      throw new Error("管理员模型列表响应缺少 list/total");
    }
    total = result.total;
    for (const item of result.list) {
      if (typeof item?.key !== "string" || item.key === "") {
        throw new Error("管理员模型列表包含缺少 key 的行");
      }
      if (byKey.has(item.key)) throw new Error(`管理员模型列表重复返回 ${item.key}`);
      byKey.set(item.key, item);
    }
    if (result.list.length === 0 && byKey.size < total) {
      throw new Error(`管理员模型列表停在 ${byKey.size}/${total}`);
    }
    page += 1;
    if (page > 1000) throw new Error("管理员模型列表分页异常");
  } while (byKey.size < total);
  return byKey;
}

function verifyAdminListItem(item, plan, channel, pluginVersion) {
  const failures = [];
  const fail = (message) => failures.push(message);
  if (item.kind !== "image") fail(`kind=${item.kind ?? "missing"}`);
  if (item.enabled !== true) fail(`enabled=${item.enabled ?? "missing"}`);
  if (item.channel !== channel) fail(`channel=${item.channel ?? "missing"}`);
  if (item.upstream !== plan.model.upstream_model) {
    fail(`upstream=${item.upstream ?? "missing"}`);
  }
  if (item.plugin !== plan.protocolPlugin) {
    fail(`plugin=${item.plugin ?? "missing"}`);
  }
  if (item.plugin_version !== pluginVersion) {
    fail(`plugin_version=${item.plugin_version ?? "missing"}`);
  }
  const readyStatus = item.health?.status ?? item.status;
  if (readyStatus && readyStatus !== "online" && readyStatus !== "ready") {
    fail(`status=${readyStatus}`);
  }
  if (item.health?.reason) fail(`health_reason=${item.health.reason}`);
  if (item.available === false) fail("available=false");
  if (item.ready === false) fail("ready=false");
  return failures;
}

function verifyAdminDetail(detail, plan, channel, pluginVersion) {
  const failures = [];
  const fail = (message) => failures.push(message);
  if (!detail || typeof detail !== "object") return ["详情为空"];
  if (detail.key !== plan.targetKey) fail(`detail.key=${detail.key ?? "missing"}`);
  if (detail.kind !== "image") fail(`detail.kind=${detail.kind ?? "missing"}`);
  if (detail.enabled !== true) fail(`detail.enabled=${detail.enabled ?? "missing"}`);
  const body = detail.body;
  if (!body || typeof body !== "object") return [...failures, "详情 body 为空"];
  if (body.key !== plan.targetKey) fail(`body.key=${body.key ?? "missing"}`);
  if (body.kind !== "image") fail(`body.kind=${body.kind ?? "missing"}`);
  if (!Array.isArray(body.channels) || body.channels.length !== 1) {
    return [...failures, "body.channels 必须恰好一个"];
  }
  const target = body.channels[0];
  if (target?.channel !== channel) fail(`body.channel=${target?.channel ?? "missing"}`);
  if (target?.upstream_model !== plan.model.upstream_model) {
    fail(`body.upstream_model=${target?.upstream_model ?? "missing"}`);
  }
  if (target?.protocol?.plugin !== plan.protocolPlugin) {
    fail(`body.protocol.plugin=${target?.protocol?.plugin ?? "missing"}`);
  }
  if (target?.protocol?.version !== pluginVersion) {
    fail(`body.protocol.version=${target?.protocol?.version ?? "missing"}`);
  }
  if (target?.protocol?.settings?.pathPrefix !== plan.protocolPathPrefix) {
    fail(
      `body.protocol.settings.pathPrefix=${target?.protocol?.settings?.pathPrefix ?? "missing"}`,
    );
  }
  return failures;
}

async function verifyAdminCatalogTargets(client, plans, channel, pluginVersion) {
  const listByKey = await loadAllAdminImageModels(client);
  const failures = [];
  for (const plan of plans) {
    const targetFailures = [];
    const item = listByKey.get(plan.targetKey);
    if (!item) {
      targetFailures.push("管理员模型列表缺少目标 key");
    } else {
      targetFailures.push(...verifyAdminListItem(item, plan, channel, pluginVersion));
    }
    try {
      const detail = await client(`/admin/ai/models/${encodeURIComponent(plan.targetKey)}`);
      targetFailures.push(...verifyAdminDetail(detail, plan, channel, pluginVersion));
    } catch (error) {
      targetFailures.push(`读取详情失败：${error.message}`);
    }
    try {
      const validation = await client(
        `/admin/ai/models/${encodeURIComponent(plan.targetKey)}/validate`,
        { method: "POST", body: "{}" },
      );
      if (validation?.valid !== true || !Array.isArray(validation?.issues)) {
        targetFailures.push("validate 没有返回 valid=true/issues[]");
      } else if (validation.issues.length > 0) {
        targetFailures.push(`validate issues=${JSON.stringify(validation.issues)}`);
      }
    } catch (error) {
      targetFailures.push(`校验接口失败：${error.message}`);
    }
    if (targetFailures.length > 0) {
      failures.push(`${plan.targetKey}：${targetFailures.join("；")}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(`管理员目录最终核验失败：${failures.join(" | ")}`);
  }
  return new Set(plans.map((plan) => plan.targetKey));
}

async function rollbackEnabledThisRun(client, enabledThisRun) {
  const rollbackErrors = [];
  for (const targetKey of [...enabledThisRun].reverse()) {
    try {
      await client(`/admin/ai/models/${encodeURIComponent(targetKey)}/enabled`, {
        method: "PUT",
        body: JSON.stringify({ enabled: false }),
      });
    } catch (rollbackError) {
      rollbackErrors.push(`${targetKey}：${rollbackError.message}`);
    }
  }
  return rollbackErrors;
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

  // 1. 先只读预读所有目标，并完成 --enable 的全部前置检查。
  //    这样任意已有计价不符合外部计费约定时，都还没发生保存或启停写请求。
  const plans = [];
  for (const model of models) {
    const targetKey = upstreamKeys.get(model.upstream_model) || model.key;
    const target = { ...model, key: targetKey };
    target.protocolPlugin = catalog.protocol.plugin;
    target.protocolPathPrefix = catalog.protocol.path_prefix;
    let existingDetail = null;
    try {
      existingDetail = await client(`/admin/ai/models/${encodeURIComponent(targetKey)}`);
    } catch (error) {
      if (error.status !== 404) throw error;
    }
    const existingBody = existingDetail?.body ?? null;
    plans.push({
      model,
      targetKey,
      protocolPlugin: target.protocolPlugin,
      protocolPathPrefix: target.protocolPathPrefix,
      existingDetail,
      originalEnabled: existingDetail?.enabled === true,
      body: modelBody(catalog, target, channel, version, existingBody, enable),
      saved: null,
    });
  }
  if (enable) {
    for (const plan of plans) {
      validateExistingEnablePricing(plan.targetKey, plan.existingDetail?.body ?? null);
    }
  }

  // 2. 保存全部草稿。启用模式也必须先完成所有保存，任何保存失败或校验问题
  //    都在第一个 enabled=true 写请求之前终止。
  if (apply) {
    for (const plan of plans) {
      plan.saved = await client(
        plan.existingDetail
          ? `/admin/ai/models/${encodeURIComponent(plan.targetKey)}`
          : "/admin/ai/models",
        {
          method: plan.existingDetail ? "PUT" : "POST",
          body: JSON.stringify({
            body: plan.body,
            note: `sync image catalog ${catalog.version}`,
          }),
        },
      );
      if (plan.saved?.key !== plan.targetKey) {
        throw new Error(
          `${plan.targetKey} 保存结果 key 不一致（返回 ${plan.saved?.key ?? "missing"}）`,
        );
      }
      if (enable && Array.isArray(plan.saved?.issues) && plan.saved.issues.length > 0) {
        throw new Error(
          `${plan.targetKey} 保存后有校验问题，拒绝启用：${JSON.stringify(plan.saved.issues)}`,
        );
      }
    }
  }

  // 3. 全部草稿保存成功后，才逐个启用原本未启用的模型。后续任一步失败或
  //    管理员全站目录核验失败，都逆序把本次启用的模型恢复为原来的 enabled=false。
  const enabledThisRun = [];
  if (enable && apply) {
    try {
      for (const plan of plans) {
        if (plan.originalEnabled) continue;
        await client(`/admin/ai/models/${encodeURIComponent(plan.targetKey)}/enabled`, {
          method: "PUT",
          body: JSON.stringify({ enabled: true }),
        });
        enabledThisRun.push(plan.targetKey);
      }
    } catch (error) {
      const rollbackErrors = await rollbackEnabledThisRun(client, enabledThisRun);
      throw errorWithRollback(error, rollbackErrors, enabledThisRun.length);
    }
  }

  let adminVerified = null;
  if (enable && apply) {
    try {
      adminVerified = await verifyAdminCatalogTargets(client, plans, channel, version);
    } catch (error) {
      const rollbackErrors = await rollbackEnabledThisRun(client, enabledThisRun);
      throw errorWithRollback(error, rollbackErrors, enabledThisRun.length);
    }
  }

  const results = plans.map((plan) => ({
    key: plan.targetKey,
    upstream_model: plan.model.upstream_model,
    action: plan.existingDetail ? "update" : "create",
    legacy_key: plan.model.legacy_key,
    issues: plan.saved?.issues || [],
    enabled: adminVerified?.has(plan.targetKey) === true,
    ready: adminVerified?.has(plan.targetKey) === true,
  }));
  return {
    version: catalog.version,
    plugin_version: version,
    billing,
    mode: enable ? "enabled" : "draft",
    apply,
    results,
    admin_verified: adminVerified
      ? { count: adminVerified.size, total: plans.length }
      : { count: 0, total: 0 },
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
