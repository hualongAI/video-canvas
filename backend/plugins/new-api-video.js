/**
 * 华龙视频插件（内置，契约 v1，基于上游 new-api-video 改造）。
 *
 * 对接华龙网关（sub2api，渠道 base_url 填 https://api.hualong-ai.com，不带路径）的视频接口：
 *   - 提交：POST /v1/videos，JSON 请求体（model、prompt、duration 数字秒，可选 resolution / aspect_ratio，图片素材放顶层 images[].url）；
 *   - 轮询：GET /v1/videos/generations/{id}，响应透传上游（xAI 方言 status=done 表示完成，兼容 succeeded / completed / success）；
 *   - 取片：完成后 GET /v1/videos/generations/{id}/content，响应是 mp4 二进制，由宿主直接落库（asset 产物）。
 *     钩子是纯函数、一次只能发一个请求，所以拆成两轮询：第一轮看到完成时返回 running 并在 state 里记 ready，
 *     下一轮 buildQueryRequest 看到 ready 就改取 /content（responseType=binary）。
 *
 * 与上游 NewAPI 方言的差异（对照上游 1.1.0）：
 *   - 时长字段是 duration（不是 seconds）；resolution / aspect_ratio 是顶层键（不进 metadata）；
 *   - 图片素材放顶层 images（扁平的 {url: "签名地址"}），不再使用 metadata.content；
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
 *   prompt（必填）、op（t2v / i2v / omni / flf）、duration（秒，也接受 seconds，以数字发送）、
 *   resolution（如 720p）、aspect_ratio（如 16:9）、images：图片素材数组，每项是文件引用（顺序有意义）。
 *
 * 图片字段按协议设置「接口方言」（dialect）写，因为同一条网关路由后面可能是两种上游：
 *   - jws（默认，Muse / Seedance 经 JWS 标准接口）：图片一律放顶层 images[].url，数组位置不解释成首尾帧；
 *     没有首尾帧字段，能力里勾了 flf 会在提交前明确拒绝；
 *   - jws-full（Seedance 系经 JWS 完整接口，网关在 /v1/videos 里按字段分流）：图片仍放顶层 images[].url；
 *     视频 / 音频放顶层 video_urls / audio_urls，按生成方式显式写 mode——flf → first-last-frame，
 *     omni 有视频 → reference-video、只有音频 → reference-audio、只有图 → 不写 mode（走标准形状）；
 *     t2v / i2v 不带视频音频时不写 mode，请求形状与 jws 完全一致；
 *   - xai（grok-imagine-video 系列，xAI 原生 /v1/videos/generations）：图生的第 1 张是 image（钉住首帧），
 *     其余是 reference_images；首尾帧 flf 恰好两张，image 是首帧、last_frame 是尾帧；全能参考全部放 reference_images。
 *
 * 未开放的字段（first_frame / keyframes / reference_audios / generate_audio）明确拒绝，不把未知字段透传或在本地
 * 静默丢弃；视频 / 音频素材只在 jws-full 方言下接受，其它方言遇到会明确拒绝。
 * 任务号在 jws-full 下形如 video:<uuid>，查询 / 取片路径不变（网关按前缀分流）。
 *
 * 写法说明：goja 只保证 ES5.1 + 部分 ES6，所以这里用 var / function，不用可选链与空值合并。
 */
module.exports = {
  meta: {
    apiVersion: 1,
    key: "new-api-video",
    name: "华龙视频",
    version: "2.3.0",
    vendor: "new-api",
    description: "华龙网关视频协议：文生视频、图生视频、全能参考、首尾帧、参考视频 / 音频（按接口方言写素材字段；异步，完成后下载 mp4）",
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
      dialect: {
        type: "enum",
        label: "接口方言",
        description:
          "素材字段按哪种上游写：jws = Muse / Seedance 标准接口（images 数组，无首尾帧）；jws-full = Seedance 系完整接口（首尾帧、参考视频 video_urls、参考音频 audio_urls，由网关在 /v1/videos 内分流）；xai = grok-imagine-video 系列（image / last_frame / reference_images）。",
        options: ["jws", "jws-full", "xai"],
        required: true,
        default: "jws",
      },
    },
    endpoints: {
      video: { mode: "async", method: "POST", path: "/v1/videos" },
    },
    poll: { firstDelay: 15, interval: 10, maxInterval: 30, jitter: 0.2 },
  },

  buildSubmitRequest: function (ctx) {
    var input = ctx.input || {};
    var dialect = inputDialect(ctx);
    rejectUnsupportedInput(input, dialect);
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
    applyImages(body, input, dialect);
    applyJWSFullRefs(body, input, dialect);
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
  // videos / audios 只在 jws-full 方言下真正放行（见 rejectUnsupportedInput）
  videos: true,
  audios: true,
};

// 接口方言来自协议设置；旧配置没写按 jws，保持已登记模型的原有请求形状。
function inputDialect(ctx) {
  var settings = (ctx.channel && ctx.channel.settings) || {};
  if (settings.dialect === "xai") {
    return "xai";
  }
  return settings.dialect === "jws-full" ? "jws-full" : "jws";
}

// 当前网关没有完成语义和计费验证的字段必须显式失败，避免画布展示可选但请求被悄悄丢弃。
function rejectUnsupportedInput(input, dialect) {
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
  var videoCount = isArray(input.videos) ? input.videos.length : 0;
  var audioCount = isArray(input.audios) ? input.audios.length : 0;
  var videoAudioOpen = dialect === "jws-full";
  if (!videoAudioOpen && (videoCount > 0 || audioCount > 0)) {
    throw new Error(
      "当前渠道（" + (dialect === "xai" ? "xAI 方言" : "JWS 标准接口") + "）未开放参考视频 / 音频，请去掉 videos / audios 素材或把渠道接口方言改为 jws-full"
    );
  }
  if (op === "t2v" && imageCount > 0) {
    throw new Error("当前华龙视频文生视频不接受 images；请改用图生视频或全能参考");
  }
  if (op === "t2v" && (videoCount > 0 || audioCount > 0)) {
    throw new Error("当前华龙视频文生视频不接受 videos / audios 素材；请改用全能参考");
  }
  if (op === "i2v" && imageCount === 0) {
    throw new Error("当前华龙视频图生视频需要至少一个 images 素材");
  }
  if (op === "i2v" && (videoCount > 0 || audioCount > 0)) {
    throw new Error("当前华龙视频图生视频只接受图片；参考视频 / 音频请改用全能参考");
  }
  if (op === "flf" && (videoCount > 0 || audioCount > 0)) {
    throw new Error("首尾帧只接受两张参考图片，不接受参考视频 / 音频");
  }
  if (op === "flf" && dialect === "jws") {
    throw new Error("当前渠道（JWS 标准接口）未开放首尾帧，请在模型能力里去掉首尾帧方式");
  }
  if (op === "flf" && imageCount !== 2) {
    throw new Error("首尾帧需要恰好 2 张参考图片（第 1 张首帧、第 2 张尾帧）");
  }
  if (op === "omni" && dialect === "xai" && imageCount === 0) {
    throw new Error("当前渠道的全能参考需要至少一个参考图片");
  }
  if (op === "omni" && dialect === "jws-full" && audioCount > 0 && videoCount === 0 && imageCount === 0) {
    throw new Error("参考音频需要同时带一张参考图片（或一段参考视频）");
  }
}

// 按接口方言把图片写进请求体：jws 全部放 images；xai 图生第 1 张是 image、其余是 reference_images，
// 首尾帧 image 是首帧、last_frame 是尾帧，全能参考全部是 reference_images。
function applyImages(body, input, dialect) {
  var images = refImages(input);
  if (images.length === 0) {
    return;
  }
  if (dialect !== "xai") {
    body.images = images;
    return;
  }
  var op = typeof input.op === "string" ? input.op : "";
  if (op === "flf") {
    body.image = images[0];
    body.last_frame = images[1];
    return;
  }
  if (op === "omni") {
    body.reference_images = images;
    return;
  }
  body.image = images[0];
  if (images.length > 1) {
    body.reference_images = images.slice(1);
  }
}

// jws-full 方言：视频 / 音频放顶层 video_urls / audio_urls，并按生成方式显式写 mode。
// t2v / i2v / 只有图片的 omni 不写 mode——请求形状与 jws 方言一致，网关照旧走标准接口。
function applyJWSFullRefs(body, input, dialect) {
  if (dialect !== "jws-full") {
    return;
  }
  var op = typeof input.op === "string" ? input.op : "";
  var videos = refFiles(input.videos);
  var audios = refFiles(input.audios);
  var mode = "";
  if (op === "flf") {
    mode = "first-last-frame";
  } else if (op === "omni" && videos.length > 0) {
    mode = "reference-video";
  } else if (op === "omni" && audios.length > 0) {
    mode = "reference-audio";
  }
  if (mode) {
    body.mode = mode;
  }
  if (videos.length > 0) {
    body.video_urls = videos;
  }
  if (audios.length > 0) {
    body.audio_urls = audios;
  }
  if (!mode && (videos.length > 0 || audios.length > 0 || op === "flf")) {
    throw new Error("当前生成方式不支持参考视频 / 音频，请改用全能参考或首尾帧");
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

// 通用素材引用：宿主把文件引用替换为签名 URL；网关与上游接收 {url: 字符串}（图片）或字符串（视频 / 音频）。
function refImages(input) {
  var refs = refFiles(input.images);
  var out = [];
  for (var i = 0; i < refs.length; i++) {
    out.push({ url: refs[i] });
  }
  return out;
}

function refFiles(list) {
  var out = [];
  var items = isArray(list) ? list : [];
  for (var i = 0; i < items.length; i++) {
    out.push({ __fileRef: items[i], as: "url" });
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
