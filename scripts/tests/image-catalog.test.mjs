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

test("显式启用模式写入零内部积分并核验 21 个唯一 key 在 registry 可见", async () => {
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
  const models = expandedModels(catalog);
  const writes = [];
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    const method = init.method || "GET";
    let data;
    if (path.endsWith("/admin/ai/plugins/openai-image")) {
      data = { versions: [{ version: "1.4.0" }] };
    } else if (path.endsWith("/admin/ai/models/options")) {
      data = [];
    } else if (path.endsWith("/auth/config")) {
      data = { hualong_billing_enabled: true };
    } else if (path.endsWith("/api/v1/models")) {
      data = models.map((model) => ({ key: model.key, kind: "image" }));
    } else if (path.endsWith("/enabled")) {
      writes.push({ method, path, body: JSON.parse(init.body) });
      data = undefined;
    } else if (path.endsWith("/admin/ai/models") && method === "POST") {
      writes.push({ method, path, body: JSON.parse(init.body) });
      data = { issues: [] };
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
    apply: true,
    enable: true,
    review,
    baseUrl: "https://canvas.example/api/v1",
    token: "test-token",
    fetchImpl,
  });
  assert.equal(result.billing, "runtime_confirmed");
  assert.deepEqual(result.registry_visible, { count: 21, total: 21 });
  assert.equal(writes.filter((call) => call.path.endsWith("/enabled")).length, 21);
  assert.ok(
    writes
      .filter((call) => call.path.endsWith("/admin/ai/models"))
      .every(
        (call) =>
          call.body.body.pricing.unit === 0 &&
          call.body.body.pricing.external_billing === true &&
          !call.body.body.pricing.pending,
      ),
  );
});
