import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  catalogSHA256,
  expandedModels,
  modelBody,
  syncCatalog,
  validateEnableReview,
} from "../image-catalog.mjs";

const catalog = JSON.parse(
  await readFile(
    new URL("../../backend/catalog/images-hualong-20261130.json", import.meta.url),
    "utf8",
  ),
);

const makeEnableReview = (channel = "image-channel") => ({
  catalog_version: catalog.version,
  catalog_sha256: catalogSHA256(catalog),
  channel,
  approve_enable: true,
  hualong_external_billing_verified: true,
  pricing_mode: "zero_internal_credits",
  reviewed_by: "local-reviewer",
  reviewed_at: "2026-11-30T12:00:00+08:00",
});

const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify({ code: status === 200 ? 0 : 500, data }), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const errorResponse = (msg, code = 500, status = 500) =>
  new Response(JSON.stringify({ code, msg }), {
    status,
    headers: { "Content-Type": "application/json" },
  });

// createCatalogSyncBackend 模拟管理员全站目录。用户侧 /models 故意返回缺少默认 Key
// 或只有部分模型，用来证明发布核验不依赖当前管理员自己的用户模型范围。
function createCatalogSyncBackend(
  models,
  {
    channel = "image-channel",
    userRegistryMode = "missing",
    brokenKeys = [],
    validationBadKeys = [],
    rollbackFailKeys = [],
  } = {},
) {
  const items = new Map();
  const calls = [];
  const writes = [];
  const broken = new Set(brokenKeys);
  const validationBad = new Set(validationBadKeys);
  const rollbackFail = new Set(rollbackFailKeys);

  const itemOf = (key) => {
    const item = items.get(key);
    if (!item) return null;
    return {
      key,
      kind: "image",
      enabled: item.enabled,
      channel,
      upstream: item.body.channels[0].upstream_model,
      plugin: item.body.channels[0].protocol.plugin,
      plugin_version: item.body.channels[0].protocol.version,
      health: {
        status: broken.has(key) ? "broken" : item.enabled ? "online" : "offline",
        reason: broken.has(key) ? "渠道不可用" : "",
      },
      ready: !broken.has(key),
      available: !broken.has(key),
    };
  };

  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    const method = init.method || "GET";
    calls.push({ method, path, search: parsed.search });
    if (path.endsWith("/admin/ai/plugins/openai-image")) {
      return jsonResponse({ versions: [{ version: "1.4.0" }] });
    }
    if (path.endsWith("/auth/config")) {
      return jsonResponse({ hualong_billing_enabled: true });
    }
    if (path === "/api/v1/models") {
      if (userRegistryMode === "missing") {
        return errorResponse("当前用户没有图片默认 Key", 53016, 409);
      }
      return jsonResponse(models.slice(0, 20).map((model) => ({ key: model.key, kind: "image" })));
    }
    if (path.endsWith("/admin/ai/models/options")) {
      return jsonResponse([...items.keys()].map(itemOf).filter(Boolean));
    }
    if (path.endsWith("/admin/ai/models") && method === "GET") {
      const list = [...items.keys()].map(itemOf).filter(Boolean);
      return jsonResponse({ list, total: list.length, page: 1, page_size: 100 });
    }
    if (path.endsWith("/admin/ai/models") && method === "POST") {
      const request = JSON.parse(init.body);
      const key = request.body.key;
      writes.push({ method, path, body: request });
      items.set(key, { enabled: false, body: structuredClone(request.body) });
      return jsonResponse({ key, issues: [] });
    }

    const validate = path.match(/\/admin\/ai\/models\/([^/]+)\/validate$/);
    if (validate && method === "POST") {
      const key = decodeURIComponent(validate[1]);
      if (!items.has(key)) return errorResponse("not found", 40011, 404);
      if (validationBad.has(key)) {
        return jsonResponse({ valid: false, issues: [{ path: "channels", message: "坏配置" }] });
      }
      return jsonResponse({ valid: true, issues: [] });
    }

    const enabled = path.match(/\/admin\/ai\/models\/([^/]+)\/enabled$/);
    if (enabled && method === "PUT") {
      const key = decodeURIComponent(enabled[1]);
      const body = JSON.parse(init.body);
      writes.push({ method, path, body });
      if (!items.has(key)) return errorResponse("not found", 40011, 404);
      if (body.enabled === false && rollbackFail.has(key)) {
        return errorResponse("rollback failed", 500, 500);
      }
      items.get(key).enabled = body.enabled === true;
      return jsonResponse(undefined);
    }

    const detail = path.match(/\/admin\/ai\/models\/([^/]+)$/);
    if (detail && method === "GET") {
      const key = decodeURIComponent(detail[1]);
      const item = items.get(key);
      if (!item) return errorResponse("not found", 40011, 404);
      return jsonResponse({ key, kind: "image", enabled: item.enabled, body: item.body });
    }
    if (detail && method === "PUT") {
      const key = decodeURIComponent(detail[1]);
      const request = JSON.parse(init.body);
      writes.push({ method, path, body: request });
      const item = items.get(key);
      if (!item) return errorResponse("not found", 40011, 404);
      item.body = structuredClone(request.body);
      return jsonResponse({ key, issues: [] });
    }
    return errorResponse(`unexpected ${method} ${path}`, 500, 500);
  };

  return { fetchImpl, calls, writes, items };
}

test("两个生产分组的精确 ID 清单完整且只有组 25 多出 gpt-image-2-az", () => {
  const group25 = catalog.source.groups.find((group) => group.id === 25).models;
  const group120 = catalog.source.groups.find((group) => group.id === 120).models;
  assert.equal(group25.length, 21);
  assert.equal(group120.length, 20);
  assert.deepEqual(new Set(group25), new Set([...group120, "gpt-image-2-az"]));
  assert.deepEqual(
    new Set(expandedModels(catalog).map((model) => model.upstream_model)),
    new Set(group25),
  );
});

test("包含空格的模型 ID 在导入配置中逐字保留，六个旧内部 key 不变", () => {
  const models = expandedModels(catalog);
  for (const id of ["Seedream 5.0", "Midjourney v8.2", "Gemini 2.5 Flash Image"]) {
    assert.ok(models.some((model) => model.upstream_model === id));
  }
  const legacy = Object.fromEntries(
    models.filter((model) => model.legacy_key).map((model) => [model.key, model.upstream_model]),
  );
  assert.deepEqual(legacy, {
    "gpt-image-2.5-flare": "gpt-image-2-5-flare-official",
    "gpt-image-2.5-sunburst": "gpt-image-2-5-sunburst-official",
    "gpt-image-2": "gpt-image-2-official",
    "gpt-image-2.6-flare": "gpt-image-2.6-flare-official",
    "gpt-image-2.6-sunburst": "gpt-image-2.6-sunburst-official",
    "gpt-image-2.5": "gpt-image-2.5-free",
  });
});

test("GPT Image 2 自定义像素、2.6 complexity 和 n 不拆任务分别落到能力 schema", () => {
  const models = expandedModels(catalog);
  const gpt2 = models.find((model) => model.key === "gpt-image-2");
  assert.equal(gpt2.capabilities.params.width.multiple_of, 16);
  assert.equal(gpt2.capabilities.params.width.min_product, 655360);
  assert.equal(gpt2.capabilities.params.width.max_product, 8294400);
  assert.equal(gpt2.capabilities.params.width.max_aspect_ratio, 3);
  const fluent = models.find((model) => model.key === "gpt-image-2.6-flare");
  assert.deepEqual(fluent.capabilities.params.complexity.options, ["low", "medium", "high"]);
  assert.equal(fluent.capabilities.params.n.type, "number");
  assert.equal(fluent.capabilities.params.n.fanout, undefined);
});

test("未核实 alias 不开放 input_fidelity；透明背景与 JPEG 组合在后端/UI 共享约束", () => {
  for (const model of expandedModels(catalog)) {
    assert.equal(model.capabilities.params.input_fidelity, undefined);
    assert.ok(catalog.profiles[model.profile].status);
    assert.ok(catalog.profiles[model.profile].evidence.length > 0);
    assert.doesNotMatch(model.capabilities.params.size.hint, /已验证/);
  }
  const gpt25 = expandedModels(catalog).find((model) => model.key === "gpt-image-2.5-flare");
  assert.deepEqual(gpt25.capabilities.params.background.allowed_when, [
    {
      when: { output_format: "jpeg" },
      allowed: ["auto", "opaque"],
      message: "JPEG 不支持透明背景",
    },
  ]);
  const body = modelBody(catalog, gpt25, "existing-channel", "1.4.0");
  assert.equal(body.channels[0].upstream_model, "gpt-image-2-5-flare-official");
  assert.equal(body.pricing.pending, true);
  const enabled = modelBody(catalog, gpt25, "existing-channel", "1.4.0", null, true);
  assert.deepEqual(enabled.pricing, { external_billing: true, billing: "per_call", unit: 0 });
});

test("同步器默认只读，并按渠道上游 ID 找已存在模型，保留其内部 key", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || "GET" });
    const path = new URL(url).pathname;
    let data;
    if (path.endsWith("/admin/ai/plugins/openai-image")) {
      data = { key: "openai-image", versions: [{ version: "1.4.0" }] };
    } else if (path.endsWith("/admin/ai/models/options")) {
      data = [
        { key: "legacy-gpt2-key", channel: "image-channel", upstream: "gpt-image-2-official" },
      ];
    } else if (path.endsWith("/api/v1/models")) {
      data = [];
    } else if (path.endsWith("/admin/ai/models/legacy-gpt2-key")) {
      data = {
        body: {
          key: "legacy-gpt2-key",
          kind: "image",
          label: "Legacy GPT",
          pricing: { billing: "per_call", unit: 7 },
        },
      };
    } else {
      return new Response(JSON.stringify({ code: 40011, msg: "not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ code: 0, data }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const result = await syncCatalog({
    catalog,
    channel: "image-channel",
    apply: false,
    baseUrl: "https://canvas.example/api/v1",
    token: "test-token",
    fetchImpl,
  });
  const existing = result.results.find((item) => item.upstream_model === "gpt-image-2-official");
  assert.deepEqual(existing, {
    key: "legacy-gpt2-key",
    upstream_model: "gpt-image-2-official",
    action: "update",
    legacy_key: true,
    issues: [],
    enabled: false,
    ready: false,
  });
  assert.ok(calls.every((call) => call.method === "GET"));
});

test("启用审核必须是精确目录、精确渠道和外部计费确认", () => {
  const review = {
    catalog_version: catalog.version,
    catalog_sha256: catalogSHA256(catalog),
    channel: "image-channel",
    approve_enable: true,
    hualong_external_billing_verified: true,
    pricing_mode: "zero_internal_credits",
    reviewed_by: "local-reviewer",
    reviewed_at: "2026-11-30T12:00:00+08:00",
  };
  assert.deepEqual(validateEnableReview(catalog, review, "image-channel"), []);
  assert.ok(
    validateEnableReview(catalog, { ...review, approve_enable: false }, "image-channel").length,
  );
  assert.ok(validateEnableReview(catalog, review, "other-channel").length);
  assert.ok(
    validateEnableReview(catalog, { ...review, catalog_sha256: "bad" }, "image-channel").length,
  );
});

test("管理员默认 Key 缺失或只覆盖子集时不阻断全站 21 模型发布核验", async () => {
  const models = expandedModels(catalog);
  for (const userRegistryMode of ["missing", "subset"]) {
    const backend = createCatalogSyncBackend(models, { userRegistryMode });
    const result = await syncCatalog({
      catalog,
      channel: "image-channel",
      apply: true,
      enable: true,
      review: makeEnableReview(),
      baseUrl: "https://canvas.example/api/v1",
      token: "test-token",
      fetchImpl: backend.fetchImpl,
    });
    assert.equal(result.billing, "runtime_confirmed");
    assert.deepEqual(result.admin_verified, { count: 21, total: 21 });
    assert.ok(result.results.every((item) => item.enabled === true && item.ready === true));
    assert.equal(backend.writes.filter((call) => call.path.endsWith("/enabled")).length, 21);
    assert.ok(
      backend.writes
        .filter((call) => call.path.endsWith("/admin/ai/models"))
        .every(
          (call) =>
            call.body.body.pricing.unit === 0 &&
            call.body.body.pricing.external_billing === true &&
            !call.body.body.pricing.pending,
        ),
    );
    assert.equal(
      backend.calls.some((call) => call.path === "/api/v1/models"),
      false,
      `${userRegistryMode}：不得把当前管理员的用户模型目录当作全站 registry`,
    );
    assert.equal(
      backend.calls.filter((call) => /\/validate$/.test(call.path)).length,
      models.length,
      "必须逐个 targetKey 校验已保存配置",
    );
    assert.equal(
      backend.calls.filter(
        (call) => call.path === "/api/v1/admin/ai/models" && call.search.includes("kind=image"),
      ).length,
      1,
      "必须读取不带用户 Key 过滤的管理员全站模型列表",
    );
  }
});

test("--enable 遇到已有非 pending 非 external_billing 定价时预检拒绝且零写请求", async () => {
  const models = expandedModels(catalog);
  const existingKey = models[0].key;
  const calls = [];
  for (const unit of [7, 0]) {
    const fetchImpl = async (url, init = {}) => {
      const path = new URL(url).pathname;
      const method = init.method || "GET";
      calls.push({ method, path });
      if (path.endsWith("/admin/ai/plugins/openai-image")) {
        return jsonResponse({ versions: [{ version: "1.4.0" }] });
      }
      if (path.endsWith("/admin/ai/models/options")) {
        return jsonResponse([
          {
            key: existingKey,
            channel: "image-channel",
            upstream: models[0].upstream_model,
          },
        ]);
      }
      if (path.endsWith("/auth/config")) {
        return jsonResponse({ hualong_billing_enabled: true });
      }
      if (path.endsWith(`/admin/ai/models/${existingKey}`)) {
        return jsonResponse({
          key: existingKey,
          enabled: false,
          body: {
            key: existingKey,
            kind: "image",
            pricing: { billing: "per_call", unit },
          },
        });
      }
      if (path.includes("/admin/ai/models/")) {
        return jsonResponse({ msg: "not found" }, 404);
      }
      return jsonResponse({ unexpected: path }, 500);
    };

    await assert.rejects(
      syncCatalog({
        catalog,
        channel: "image-channel",
        apply: true,
        enable: true,
        review: makeEnableReview(),
        baseUrl: "https://canvas.example/api/v1",
        token: "test-token",
        fetchImpl,
      }),
      (error) => error.message.includes("external_billing:true"),
    );
    assert.equal(
      calls.filter((call) => call.path.includes(`/admin/ai/models/${existingKey}`)).length >= 1,
      true,
    );
    assert.equal(
      calls.filter((call) => call.method !== "GET").length,
      0,
      `unit=${unit} 预检失败时不得发生任何写请求`,
    );
    assert.equal(
      calls.filter(
        (call) =>
          call.method === "GET" &&
          call.path.includes("/admin/ai/models/") &&
          !call.path.endsWith("/options"),
      ).length,
      models.length,
      "应先预读全部 21 个目标配置，再执行启用预检",
    );
    calls.length = 0;
  }
});

test("保存任一草稿失败时不得提前启用任何模型", async () => {
  const models = expandedModels(catalog);
  const writes = [];
  let postCount = 0;
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const method = init.method || "GET";
    if (method !== "GET") writes.push({ method, path, body: JSON.parse(init.body) });
    if (path.endsWith("/admin/ai/plugins/openai-image")) {
      return jsonResponse({ versions: [{ version: "1.4.0" }] });
    }
    if (path.endsWith("/admin/ai/models/options")) return jsonResponse([]);
    if (path.endsWith("/auth/config")) {
      return jsonResponse({ hualong_billing_enabled: true });
    }
    if (path.includes("/admin/ai/models/") && method === "GET") {
      return jsonResponse({ msg: "not found" }, 404);
    }
    if (path.endsWith("/admin/ai/models") && method === "POST") {
      postCount += 1;
      if (postCount === 2) {
        return new Response(JSON.stringify({ code: 1, msg: "save failed" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
      return jsonResponse({ key: JSON.parse(init.body).body.key, issues: [] });
    }
    if (path.endsWith("/enabled")) return jsonResponse(undefined);
    return jsonResponse({ unexpected: `${method} ${path}` }, 500);
  };

  await assert.rejects(
    syncCatalog({
      catalog,
      channel: "image-channel",
      apply: true,
      enable: true,
      review: makeEnableReview(),
      baseUrl: "https://canvas.example/api/v1",
      token: "test-token",
      fetchImpl,
    }),
    /save failed/,
  );
  assert.equal(
    writes.filter((call) => call.path.endsWith("/enabled")).length,
    0,
    "保存阶段失败时不能出现 enabled 写请求",
  );
  assert.equal(postCount, 2);
  assert.equal(models.length, 21);
});

test("启用中途失败会逆序回退本次已启用模型，原本已启用的模型不受影响", async () => {
  const models = expandedModels(catalog);
  const writes = [];
  const originallyEnabledKey = models[0].key;
  let enableCount = 0;
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const method = init.method || "GET";
    if (method !== "GET") writes.push({ method, path, body: JSON.parse(init.body) });
    if (path.endsWith("/admin/ai/plugins/openai-image")) {
      return jsonResponse({ versions: [{ version: "1.4.0" }] });
    }
    if (path.endsWith("/admin/ai/models/options")) {
      return jsonResponse([
        {
          key: originallyEnabledKey,
          channel: "image-channel",
          upstream: models[0].upstream_model,
        },
      ]);
    }
    if (path.endsWith("/auth/config")) {
      return jsonResponse({ hualong_billing_enabled: true });
    }
    if (path.endsWith(`/admin/ai/models/${originallyEnabledKey}`) && method === "GET") {
      return jsonResponse({
        key: originallyEnabledKey,
        enabled: true,
        body: {
          key: originallyEnabledKey,
          kind: "image",
          pricing: { external_billing: true, billing: "per_call", unit: 0 },
        },
      });
    }
    if (path.includes("/admin/ai/models/") && method === "GET") {
      return jsonResponse({ msg: "not found" }, 404);
    }
    if (path.endsWith("/admin/ai/models") && method === "POST") {
      return jsonResponse({ key: JSON.parse(init.body).body.key, issues: [] });
    }
    if (path.endsWith(`/admin/ai/models/${originallyEnabledKey}`) && method === "PUT") {
      return jsonResponse({ key: originallyEnabledKey, issues: [] });
    }
    if (path.endsWith("/enabled")) {
      enableCount += 1;
      if (enableCount === 2) {
        return new Response(JSON.stringify({ code: 1, msg: "enable failed" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
      return jsonResponse(undefined);
    }
    return jsonResponse({ unexpected: `${method} ${path}` }, 500);
  };

  await assert.rejects(
    syncCatalog({
      catalog,
      channel: "image-channel",
      apply: true,
      enable: true,
      review: makeEnableReview(),
      baseUrl: "https://canvas.example/api/v1",
      token: "test-token",
      fetchImpl,
    }),
    /已回退本次启用的 1 个模型/,
  );
  const enabledWrites = writes.filter((call) => call.path.endsWith("/enabled"));
  assert.deepEqual(
    enabledWrites.map((call) => call.body.enabled),
    [true, true, false],
  );
  assert.equal(
    enabledWrites.some(
      (call) =>
        call.path.includes(originallyEnabledKey) &&
        JSON.stringify(call.body) === '{"enabled":false}',
    ),
    false,
    "原本已启用的模型不能被回滚操作关闭",
  );
});

test("启用回退本身失败时明确上报，不宣称跨请求原子事务", async () => {
  const models = expandedModels(catalog);
  const writes = [];
  let enableCount = 0;
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const method = init.method || "GET";
    if (method !== "GET") writes.push({ method, path, body: JSON.parse(init.body) });
    if (path.endsWith("/admin/ai/plugins/openai-image")) {
      return jsonResponse({ versions: [{ version: "1.4.0" }] });
    }
    if (path.endsWith("/admin/ai/models/options")) return jsonResponse([]);
    if (path.endsWith("/auth/config")) {
      return jsonResponse({ hualong_billing_enabled: true });
    }
    if (path.includes("/admin/ai/models/") && method === "GET") {
      return jsonResponse({ msg: "not found" }, 404);
    }
    if (path.endsWith("/admin/ai/models") && method === "POST") {
      return jsonResponse({ key: JSON.parse(init.body).body.key, issues: [] });
    }
    if (path.endsWith("/enabled")) {
      enableCount += 1;
      if (enableCount === 2) {
        return new Response(JSON.stringify({ code: 1, msg: "enable failed" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (enableCount === 3) {
        return new Response(JSON.stringify({ code: 1, msg: "rollback failed" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
      return jsonResponse(undefined);
    }
    return jsonResponse({ unexpected: `${method} ${path}` }, 500);
  };

  await assert.rejects(
    syncCatalog({
      catalog,
      channel: "image-channel",
      apply: true,
      enable: true,
      review: makeEnableReview(),
      baseUrl: "https://canvas.example/api/v1",
      token: "test-token",
      fetchImpl,
    }),
    (error) =>
      error.message.includes("enable failed") &&
      error.message.includes("回退失败") &&
      error.rollbackErrors?.length === 1 &&
      error.rollbackErrors[0].includes(models[0].key),
  );
  assert.deepEqual(
    writes.filter((call) => call.path.endsWith("/enabled")).map((call) => call.body.enabled),
    [true, true, false],
  );
});

test("最终管理员核验发现坏配置时回退，并明确报告回退失败", async () => {
  const models = expandedModels(catalog);
  const brokenHealthKey = models[9].key;
  const badKey = models[10].key;
  const rollbackFailKey = models[0].key;
  const backend = createCatalogSyncBackend(models, {
    brokenKeys: [brokenHealthKey],
    validationBadKeys: [badKey],
    rollbackFailKeys: [rollbackFailKey],
  });

  await assert.rejects(
    syncCatalog({
      catalog,
      channel: "image-channel",
      apply: true,
      enable: true,
      review: makeEnableReview(),
      baseUrl: "https://canvas.example/api/v1",
      token: "test-token",
      fetchImpl: backend.fetchImpl,
    }),
    (error) =>
      error.message.includes("管理员目录最终核验失败") &&
      error.message.includes(brokenHealthKey) &&
      error.message.includes(badKey) &&
      error.message.includes("回退失败") &&
      error.rollbackErrors?.length === 1 &&
      error.rollbackErrors[0].includes(rollbackFailKey),
  );
  const enabledWrites = backend.writes.filter((call) => call.path.endsWith("/enabled"));
  assert.equal(enabledWrites.filter((call) => call.body.enabled === true).length, models.length);
  assert.equal(enabledWrites.filter((call) => call.body.enabled === false).length, models.length);
});
