/**
 * 华龙统一视频插件（内置，契约 v1，3.0.0）。
 *
 * 对接华龙网关（sub2api，渠道 base_url 填 https://api.hualong-ai.com，不带路径）的统一视频接口：
 *   - 提交：POST /v1/videos，JSON 请求体；
 *     固定字段：model、prompt、op、duration；
 *     素材：images / videos / audios，以 {__fileRef: "input:<字段>.<下标>", as} 交给宿主替换为素材地址或内联数据；
 *     as 取渠道协议设置 channelSettings.as（url / dataUrl / base64，默认 url），与宿主 request.go 支持值一致；
 *     其它能力参数全部按顶层字段原样透传，由 sub2api 按模型能力与适配器校验；
 *   - 轮询：GET /v1/videos/generations/{id}，响应透传上游（兼容 done / succeeded / completed / success 等完成态）；
 *   - 取片：完成后 GET /v1/videos/generations/{id}/content，响应是 mp4 二进制，由宿主直接落库（asset 产物）。
 *     钩子是纯函数、一次只能发一个请求，所以拆成两轮询：第一轮看到完成时返回 running 并在 state 里记 ready，
 *     下一轮 buildQueryRequest 看到 ready 就改取 /content（responseType=binary）。
 *
 * 与 2.3.0 的差异：
 *   - 不再维护 dialect，也不按 xAI / JWS / JWS-full 改写首帧、尾帧、mode、video_urls、audio_urls 等字段；
 *     op 原样传给 sub2api，由 sub2api 的模型目录与适配器决定实际上游协议；
 *   - 不再维护固定参数白名单：宿主按模型能力校验并传进来的参数全部原样透传，未知或不支持的参数由 sub2api 拒绝；
 *   - 兼容旧模型把时长写在 seconds：只由 buildSubmitRequest 统一写一个数字 duration，优先 duration，非法时回退合法 seconds；
 *   - 标准字段（model / prompt / op / duration）由 buildSubmitRequest 统一构造，透传时跳过 input 里的同名键，避免覆盖或重复。
 *
 * 任务 id 的提取顺序与网关一致（extractGrokMediaVideoRequestID）：
 *   request_id / id / data.request_id / data.id / video.request_id / video.id / task_id / data.task_id / video.task_id。
 *
 * 鉴权：bearer，渠道 Key 填华龙网关的 API Key，宿主注入 Authorization: Bearer。
 *
 * 用户输入（宿主按模型 capabilities 校验后传入）：
 *   prompt（必填）、op（t2v / i2v / omni / flf / edit / extend / upscale 或规范 mode）、
 *   duration（秒，也接受 seconds，以数字发送）、resolution、aspect_ratio、
 *   images / videos / audios（文件引用数组，顺序有意义）、
 *   以及 generate_audio / seed / watermark / variant / scale / billing_unit 等其它参数。
 *
 * 写法说明：goja 只保证 ES5.1 + 部分 ES6，所以这里用 var / function，不用可选链与空值合并。
 */
module.exports = {
  meta: {
    apiVersion: 1,
    key: "new-api-video",
    name: "华龙视频 · 统一接口",
    version: "3.0.0",
    vendor: "new-api",
    description: "华龙网关统一视频协议：按模型能力透传参数与素材，覆盖生成、编辑、扩展、超分等模式（异步，完成后下载 mp4）",
    auth: { type: "bearer" },
    channelSettings: {
      as: {
        type: "enum",
        label: "素材传输格式",
        description: "素材引用交给 sub2api 的格式：url = 存储地址（默认），dataUrl = data URL，base64 = 纯 base64；宿主按此把 __fileRef 替换为对应内容。",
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
    var body = { model: ctx.model.upstreamModel };
    if (isProvided(input.prompt)) {
      body.prompt = String(input.prompt);
    }
    if (isProvided(input.op)) {
      // op 原样交给 sub2api；插件不按 op 改写字面字段，避免与模型真实能力脱节。
      body.op = input.op;
    }
    copyPassThrough(body, input);
    applyDuration(body, input);
    var mediaAs = (ctx.channel && ctx.channel.settings && ctx.channel.settings.as) || "url";
    applyMediaRefs(body, input, "images", mediaAs);
    applyMediaRefs(body, input, "videos", mediaAs);
    applyMediaRefs(body, input, "audios", mediaAs);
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
    var res = {
      status: raw === "in_progress" || raw === "processing" || raw === "running" || raw === "generating" || raw === "pending" ? "running" : "queued",
    };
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

// copyPassThrough 透传除标准字段与三组素材外的所有已提供参数；false / 0 仍是明确输入。
// model / duration / seconds 由 buildSubmitRequest 统一构造，不能让 input 覆盖 model 或同时发出两种时长字段。
function copyPassThrough(body, input) {
  for (var key in input) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) {
      continue;
    }
    if (
      key === "model" ||
      key === "prompt" ||
      key === "op" ||
      key === "duration" ||
      key === "seconds" ||
      key === "images" ||
      key === "videos" ||
      key === "audios"
    ) {
      continue;
    }
    if (!isProvided(input[key])) {
      continue;
    }
    body[key] = input[key];
  }
}

// applyDuration 把 duration / seconds 规整为数字秒，只发送一个 duration：
// 优先合法的 duration，非法时回退合法的 seconds；两者都非法时不发送字段。
function applyDuration(body, input) {
  var duration;
  if (isProvided(input.duration)) {
    duration = toNumber(input.duration);
  }
  if (duration === undefined && isProvided(input.seconds)) {
    duration = toNumber(input.seconds);
  }
  if (duration !== undefined) {
    body.duration = duration;
  }
}

// applyMediaRefs 把素材引用数组写成宿主可替换的文件引用，顺序与原数组一致。
function applyMediaRefs(body, input, key, as) {
  var raw = input[key];
  if (!isProvided(raw)) {
    return;
  }
  var items = isArray(raw) ? raw : [raw];
  var out = [];
  for (var i = 0; i < items.length; i++) {
    if (!isProvided(items[i])) {
      continue;
    }
    out.push({ __fileRef: items[i], as: as });
  }
  if (out.length > 0) {
    body[key] = out;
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

// 任务 id：提取顺序与网关的 extractGrokMediaVideoRequestID 一致，兼容 xAI / Seedance / JWS 透传响应。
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

// 把数字或数字字符串转成数字；转不出来返回 undefined（不覆盖原值）。
function toNumber(v) {
  if (typeof v === "number") {
    return isFinite(v) ? v : undefined;
  }
  if (typeof v === "string" && v.trim() !== "") {
    var n = Number(v.trim());
    return isFinite(n) ? n : undefined;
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

function isArray(v) {
  return Object.prototype.toString.call(v) === "[object Array]";
}
