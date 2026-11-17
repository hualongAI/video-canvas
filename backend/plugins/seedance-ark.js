/**
 * 华龙 Seedance 插件（内置，契约 v1）：火山 Ark 原生方言（豆包 Seedance 视频模型）。
 *
 * 对接华龙网关（sub2api）的 Seedance 端点，渠道 base_url 填 https://api.hualong-ai.com，不带路径：
 *   - 提交：POST /api/v3/contents/generations/tasks，Ark 原生请求体（model + content 数组 + duration 等）；
 *     网关按账号 mapping 改写 model 后透传到火山 Ark，未知字段原样转发；
 *   - 轮询：GET /api/v3/contents/generations/tasks/{id}，状态 queued / running / succeeded / failed / cancelled；
 *     网关在状态轮询观察到成功时落账（按 usage.completion_tokens 计费）；
 *   - 取片：网关不代理视频内容，成功响应里是 content.video_url（火山 CDN 直链，*.volces.com 域，
 *     已在出网白名单内）。钩子一次只能发一个请求，所以拆两轮：看到 succeeded 记下 video_url 返回 running，
 *     下一轮 buildQueryRequest 直接 GET 该绝对地址（responseType=binary），宿主落库成 asset 产物。
 *
 * 鉴权：bearer，渠道 Key 填华龙网关的 API Key，宿主注入 Authorization: Bearer。
 *
 * 用户输入（宿主按模型 capabilities 校验后传入）：
 *   prompt（必填，进 content[0] 的 text）、duration（秒，也接受 seconds，数字）；
 *   resolution（如 720p）、aspect_ratio（如 16:9，发 Ark 的 ratio 键）、generate_audio（布尔）均顶层透传；
 *   images：参考图数组（1 张=首帧 first_frame，2 张=首帧+尾帧 last_frame，更多=不带 role 依次参考），
 *     每项是文件引用，宿主替换成签名 URL 后作为 image_url 项进 content。
 *
 * 上游模型（upstreamModel 照填网关侧模型 ID，如 doubao-seedance-1-6）：素材上限与时长范围由运营在模型能力里配置。
 *
 * 写法说明：goja 只保证 ES5.1 + 部分 ES6，所以这里用 var / function，不用可选链与空值合并。
 */
module.exports = {
  meta: {
    apiVersion: 1,
    key: "seedance-ark",
    name: "华龙视频 · Seedance",
    version: "1.0.0",
    vendor: "doubao",
    description: "华龙网关的火山 Ark 方言：Seedance 文生视频、图生视频（首尾帧，异步，完成后下载 mp4）",
    auth: { type: "bearer" },
    endpoints: {
      video: { mode: "async", method: "POST", path: "/api/v3/contents/generations/tasks" },
    },
    poll: { firstDelay: 15, interval: 10, maxInterval: 30, jitter: 0.2 },
  },

  buildSubmitRequest: function (ctx) {
    var input = ctx.input || {};
    var content = [];
    if (input.prompt !== undefined && String(input.prompt) !== "") {
      content.push({ type: "text", text: String(input.prompt) });
    }
    var images = isArray(input.images) ? input.images : [];
    for (var i = 0; i < images.length; i++) {
      var item = { type: "image_url", image_url: { url: { __fileRef: images[i], as: "url" } } };
      var role = imageRole(images.length, i);
      if (role) {
        item.role = role;
      }
      content.push(item);
    }
    var body = { model: ctx.model.upstreamModel, content: content };
    var seconds = toNumber(pick(input.duration, input.seconds));
    if (seconds !== undefined) {
      body.duration = seconds;
    }
    if (typeof input.resolution === "string" && input.resolution !== "") {
      body.resolution = input.resolution;
    }
    if (typeof input.aspect_ratio === "string" && input.aspect_ratio !== "") {
      body.ratio = input.aspect_ratio;
    }
    if (typeof input.generate_audio === "boolean") {
      body.generate_audio = input.generate_audio;
    }
    return { method: "POST", path: "/api/v3/contents/generations/tasks", json: body, timeout: 60 };
  },

  parseSubmitResponse: function (ctx, resp) {
    var body = resp.body || {};
    var id = pick(body.id, body.request_id, body.task_id);
    if (id === undefined || id === null || String(id) === "") {
      var msg = errorMessageOf(body);
      if (msg) {
        return { immediate: failed(msg, body.error) };
      }
      throw new Error("上游没有返回视频任务 id");
    }
    return { providerTaskId: String(id) };
  },

  buildQueryRequest: function (ctx) {
    var state = ctx.task.state;
    if (state && state.videoUrl) {
      // 上一轮已拿到成品直链：直接下载 mp4（绝对地址，火山 CDN 已在出网白名单内），宿主落库
      return { method: "GET", url: state.videoUrl, responseType: "binary", timeout: 120 };
    }
    var id = encodeURIComponent(ctx.task.providerTaskId);
    return { method: "GET", path: "/api/v3/contents/generations/tasks/" + id, timeout: 30 };
  },

  parseQueryResponse: function (ctx, resp) {
    if (resp.asset && resp.asset.id) {
      return { status: "succeeded", progress: 100, outputs: [{ type: "asset" }] };
    }
    var body = resp.body || {};
    var raw = String(body.status === undefined || body.status === null ? "" : body.status).toLowerCase();
    var progress = parseProgress(body.progress);

    if (raw === "failed" || raw === "cancelled" || raw === "canceled" || raw === "expired") {
      return failed(errorMessageOf(body) || "视频任务失败：" + raw, body.error);
    }
    if (raw === "succeeded" || raw === "done" || raw === "completed") {
      var videoUrl = deepGet(body, "content.video_url");
      if (typeof videoUrl === "string" && videoUrl !== "") {
        // 已生成：下一轮直接下载直链
        return { status: "running", progress: 99, state: { videoUrl: videoUrl } };
      }
      return failed("任务已成功但没有返回视频地址", body.error);
    }
    var res = { status: raw === "running" || raw === "in_progress" || raw === "processing" || raw === "generating" ? "running" : "queued" };
    if (progress !== undefined) {
      res.progress = Math.min(progress, 99);
    }
    return res;
  },

  classifyError: function (ctx, resp) {
    var body = resp.body;
    var msg = errorMessageOf(body) || (resp.text || "").slice(0, 300);
    if (!msg) {
      return null;
    }
    var code = errorCodeOf(body);
    var cls = classifyFailure(msg, body && body.error);
    if (cls === "terminal") {
      // 限流与 5xx 交给宿主默认规则（重试）；其余 4xx 终止，但把网关的错误码和原文带出来
      if (resp.status === 429 || resp.status >= 500) {
        return null;
      }
      var err = { class: "terminal", message: msg };
      if (code) {
        err.code = code;
      }
      return err;
    }
    return { class: cls, message: msg };
  },
};

// 图片角色：两张=首帧+尾帧，一张或多于两张=不带 role 依次作参考（Ark 对单图默认按首帧理解）。
function imageRole(total, index) {
  if (total === 2) {
    return index === 0 ? "first_frame" : "last_frame";
  }
  return "";
}

function deepGet(obj, path) {
  var parts = path.split(".");
  var cur = obj;
  for (var i = 0; i < parts.length; i++) {
    if (cur === undefined || cur === null || typeof cur !== "object") {
      return undefined;
    }
    cur = cur[parts[i]];
  }
  return cur;
}

function failed(message, errObj) {
  return { status: "failed", error: { class: classifyFailure(message, errObj), message: message } };
}

// 按错误码 / 文案判断分类：审核 → moderation；限流 → retryable（Throttling.RateQuota 里的 quota 不是欠费）；
// 额度 / 余额 → provider_balance；其余 terminal。
function classifyFailure(message, errObj) {
  var code = errObj && typeof errObj === "object" && typeof errObj.code === "string" ? errObj.code : "";
  var s = (String(message || "") + " " + code).toLowerCase();
  if (/moderation|content[ _-]?policy|violat|safety|sensitive|违规|审核|敏感/.test(s)) {
    return "moderation";
  }
  if (/throttl|rate.?limit|too many request|请求过于频繁|限流/.test(s)) {
    return "retryable";
  }
  if (/insufficient|billing|balance|quota|credit|余额|额度|arrear/.test(s)) {
    return "provider_balance";
  }
  return "terminal";
}

// 兼容 {error:{message}}、{error:"..."} 和 Ark 的 {code, message}。
function errorMessageOf(body) {
  if (!body || typeof body !== "object") {
    return "";
  }
  var e = body.error;
  if (e && typeof e === "object" && typeof e.message === "string" && e.message) {
    return e.message;
  }
  if (typeof e === "string" && e) {
    return e;
  }
  return typeof body.message === "string" ? body.message : "";
}

// 错误码：兼容 {error:{code}} 与 Ark 的顶层 {code:"..."}；只取字符串。
function errorCodeOf(body) {
  if (!body || typeof body !== "object") {
    return "";
  }
  var e = body.error;
  if (e && typeof e === "object" && typeof e.code === "string" && e.code) {
    return e.code;
  }
  return typeof body.code === "string" ? body.code : "";
}

// 把数字或数字字符串转成数字；转不出来返回 undefined（不发这个字段）。
function toNumber(v) {
  if (typeof v === "number") {
    return isNaN(v) ? undefined : v;
  }
  if (typeof v === "string" && v !== "") {
    var n = Number(v);
    return isNaN(n) ? undefined : n;
  }
  return undefined;
}

function parseProgress(v) {
  if (typeof v === "number") {
    return Math.max(0, v);
  }
  if (typeof v === "string") {
    var n = parseFloat(v);
    return isNaN(n) ? undefined : Math.max(0, n);
  }
  return undefined;
}

function pick() {
  for (var i = 0; i < arguments.length; i++) {
    if (arguments[i] !== undefined && arguments[i] !== null && arguments[i] !== "") {
      return arguments[i];
    }
  }
  return undefined;
}

function isArray(v) {
  return Object.prototype.toString.call(v) === "[object Array]";
}
