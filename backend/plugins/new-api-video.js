/**
 * 华龙视频插件（内置，契约 v1，基于上游 new-api-video 改造）。
 *
 * 对接华龙网关（sub2api，渠道 base_url 填 https://api.hualong-ai.com，不带路径）的视频接口：
 *   - 提交：POST /v1/videos，JSON 请求体（model、prompt、duration 数字秒，可选 resolution / aspect_ratio，图片素材放顶层 images）；
 *   - 轮询：GET /v1/videos/generations/{id}，响应透传上游（xAI 方言 status=done 表示完成，兼容 succeeded / completed / success）；
 *   - 取片：完成后 GET /v1/videos/generations/{id}/content，响应是 mp4 二进制，由宿主直接落库（asset 产物）。
 *     钩子是纯函数、一次只能发一个请求，所以拆成两轮询：第一轮看到完成时返回 running 并在 state 里记 ready，
 *     下一轮 buildQueryRequest 看到 ready 就改取 /content（responseType=binary）。
 *
 * 与上游 NewAPI 方言的差异（对照上游 1.1.0）：
 *   - 时长字段是 duration（不是 seconds）；resolution / aspect_ratio 是顶层键（不进 metadata）；
 *   - 图片素材放顶层 images（OpenAI image_url 形状），不再使用 metadata.content；
 *     视频 / 音频参考尚未开放，插件遇到这类输入会明确拒绝；
 *   - 状态与取片路径在 /v1/videos/generations/ 下；完成态多一个 done（xAI 方言）。
 *
 * 任务 id 的提取顺序与网关一致（extractGrokMediaVideoRequestID）：
 *   request_id / id / data.request_id / data.id / video.request_id / video.id / task_id / data.task_id / video.task_id。
 *
 * 鉴权：bearer，渠道 Key 填华龙网关的 API Key，宿主注入 Authorization: Bearer。
 *
 * 上游模型（upstreamModel 照填网关侧模型 ID，如 grok-imagine-video）：素材上限与时长范围由运营在模型能力里配置，
 * 插件只校验当前协议是否支持字段及生成方式，数值范围交给宿主（提交前）和上游（提交后）。
 *
 * 用户输入（宿主按模型 capabilities 校验后传入）：
 *   prompt（必填）、op（t2v / i2v / omni）、duration（秒，也接受 seconds，以数字发送）、
 *   resolution（如 720p）、aspect_ratio（如 16:9）、images：图片素材数组，每项是文件引用。
 *
 * 当前华龙网关只确认接收顶层 images，不把数组位置解释成首帧、尾帧或关键帧。
 * xAI 文档里的 first_frame / last_frame / keyframes / reference_images / reference_audios /
 * generate_audio 以及视频、音频素材尚未在华龙视频网关完成角色与计费验证，本插件明确拒绝，
 * 不把未知字段透传或在本地静默丢弃。
 *
 * 写法说明：goja 只保证 ES5.1 + 部分 ES6，所以这里用 var / function，不用可选链与空值合并。
 */
module.exports = {
  meta: {
    apiVersion: 1,
    key: "new-api-video",
    name: "华龙视频",
    version: "2.1.0",
    vendor: "new-api",
    description: "华龙网关的 Grok Video 兼容协议：文生视频、图生视频（异步，完成后下载 mp4）",
    auth: { type: "bearer" },
    channelSettings: {
      as: {
        type: "enum",
        label: "素材传输格式",
        description: "选择图片、视频和音频引用的传输格式，默认使用存储 URL。",
        options: ["url", "dataUrl", "base64"],
        required: true,
        default: "url",
      },
    },
    endpoints: {
      video: { mode: "async", method: "POST", path: "/v1/videos" },
    },
    poll: { firstDelay: 15, interval: 10, maxInterval: 30, jitter: 0.2 },
  },

  buildSubmitRequest: function (ctx) {
    var input = ctx.input || {};
    rejectUnsupportedInput(input);
    var body = { model: ctx.model.upstreamModel };
    if (input.prompt !== undefined && String(input.prompt) !== "") {
      body.prompt = String(input.prompt);
    }
    // 网关按 duration（数字秒）计量，类型不对会被网关拒绝
    var seconds = toNumber(pick(input.duration, input.seconds));
    if (seconds !== undefined) {
      body.duration = seconds;
    }
    if (typeof input.resolution === "string" && input.resolution !== "") {
      body.resolution = input.resolution;
    }
    if (typeof input.aspect_ratio === "string" && input.aspect_ratio !== "") {
      body.aspect_ratio = input.aspect_ratio;
    }
    var images = refImages(input);
    if (images.length > 0) {
      body.images = images;
    }
    return { method: "POST", path: "/v1/videos", json: body, timeout: 60 };
  },

  parseSubmitResponse: function (ctx, resp) {
    var body = resp.body || {};
    var id = taskIdOf(body);
    if (id === undefined) {
      var msg = errorMessageOf(body);
      if (msg) {
        return { immediate: failed(msg, body.error) };
      }
      throw new Error("上游没有返回视频任务 id");
    }
    return { providerTaskId: String(id) };
  },

  buildQueryRequest: function (ctx) {
    var id = encodeURIComponent(ctx.task.providerTaskId);
    var state = ctx.task.state;
    if (state && state.ready) {
      // 上一轮已看到完成：取 mp4 内容，宿主直接落库
      return { method: "GET", path: "/v1/videos/generations/" + id + "/content", responseType: "binary", timeout: 120 };
    }
    return { method: "GET", path: "/v1/videos/generations/" + id, timeout: 30 };
  },

  parseQueryResponse: function (ctx, resp) {
    if (resp.asset && resp.asset.id) {
      return { status: "succeeded", progress: 100, outputs: [{ type: "asset" }] };
    }
    var body = resp.body || {};
    var raw = String(body.status === undefined || body.status === null ? "" : body.status).toLowerCase();
    var progress = parseProgress(body.progress);

    if (raw === "failed" || raw === "error" || raw === "cancelled" || raw === "canceled" || raw === "expired" || raw === "rejected") {
      return failed(errorMessageOf(body) || "视频任务失败：" + raw, body.error);
    }
    // 完成态兼容 xAI 的 done 与常见网关方言
    if (raw === "done" || raw === "completed" || raw === "succeeded" || raw === "success") {
      // 视频已生成，下一轮去取内容
      return { status: "running", progress: 99, state: { ready: true } };
    }
    var res = { status: raw === "in_progress" || raw === "processing" || raw === "running" || raw === "generating" || raw === "pending" ? "running" : "queued" };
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
      // 限流与 5xx 交给宿主默认规则（重试）；其余 4xx 终止，但要把网关的错误码和原文带出来，
      // 否则宿主默认规则只会给一句“上游拒绝请求”，看不出是哪个参数被拒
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

var supportedInputKeys = {
  prompt: true,
  op: true,
  duration: true,
  seconds: true,
  resolution: true,
  aspect_ratio: true,
  images: true,
};

// 当前网关没有完成语义和计费验证的字段必须显式失败，避免画布展示可选但请求被悄悄丢弃。
function rejectUnsupportedInput(input) {
  for (var key in input) {
    if (!Object.prototype.hasOwnProperty.call(input, key) || !isProvided(input[key])) {
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(supportedInputKeys, key)) {
      continue;
    }
    throw new Error("华龙 Grok Video 当前未开放参数 " + key + "，请关闭该能力后再提交");
  }

  var op = typeof input.op === "string" ? input.op : "";
  var imageCount = isArray(input.images) ? input.images.length : 0;
  if (op === "t2v" && imageCount > 0) {
    throw new Error("当前华龙 Grok Video 文生视频不接受 images；请改用图生视频或全能参考");
  }
  if (op === "i2v" && imageCount === 0) {
    throw new Error("当前华龙 Grok Video 图生视频需要至少一个 images 素材");
  }
}

// 空字符串、null 和空数组表示用户没有选择该字段；false / 0 仍是明确输入。
function isProvided(value) {
  if (value === undefined || value === null || value === "") {
    return false;
  }
  if (isArray(value)) {
    return value.length > 0;
  }
  return true;
}

// 通用图片素材：用文件引用，宿主替换成签名 URL；网关接受 OpenAI image_url 形状。
function refImages(input) {
  var out = [];
  var images = isArray(input.images) ? input.images : [];
  for (var i = 0; i < images.length; i++) {
    out.push({ image_url: { url: { __fileRef: images[i], as: "url" } } });
  }
  return out;
}

// 任务 id：提取顺序与网关的 extractGrokMediaVideoRequestID 一致，兼容 xAI / Seedance 两族透传响应。
function taskIdOf(body) {
  if (!body || typeof body !== "object") {
    return undefined;
  }
  var paths = ["request_id", "id", "data.request_id", "data.id", "video.request_id", "video.id", "task_id", "data.task_id", "video.task_id"];
  for (var i = 0; i < paths.length; i++) {
    var v = deepGet(body, paths[i]);
    if (v !== undefined && v !== null && String(v) !== "") {
      return v;
    }
  }
  return undefined;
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

// 按错误码 / 文案判断分类：审核 → moderation；额度 / 余额 → provider_balance；其余 terminal。
function classifyFailure(message, errObj) {
  var code = errObj && typeof errObj === "object" && typeof errObj.code === "string" ? errObj.code : "";
  var s = (String(message || "") + " " + code).toLowerCase();
  if (/moderation|content[ _-]?policy|violat|safety|sensitive|违规|审核|敏感/.test(s)) {
    return "moderation";
  }
  if (/insufficient|billing|balance|quota|credit|余额|额度/.test(s)) {
    return "provider_balance";
  }
  return "terminal";
}

// 兼容 {error:{message}}、{error:"..."} 和网关的顶层 {code, message}。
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

// 错误码：兼容 {error:{code}} 与网关的顶层 {code:"..."}；只取字符串。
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
