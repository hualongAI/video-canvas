import { LocalContentError } from "./errors";
import type {
  LocalContentHandler,
  LocalContentRequest,
  LocalContentResponse,
} from "./routes-types";

/** 所有用户创作资源，匹配完整路径段，避免拦截管理及身份接口。 */
const CONTENT_PATH =
  /^\/(?:canvas|assets|asset-folders|asset-library|conversations|generation-tasks|dramas|drama-sources|drama-segments|drama-prompts|marketing|marketing-projects|marketing-rounds|marketing-step-runs|marketing-scripts|storyboards|virtual-humans|virtual-human-images|agent)(?:\/|$)/;
const ADMIN_ASSISTANT_SESSIONS = /^\/admin\/assistant\/sessions(?:\/|$)/;
const OFFICIAL_VOICE_PATH = /^\/assets\/official(?:\/|$)/;
const UNSUPPORTED_LOCAL_PATHS = [
  /^\/canvas\/shared(?:\/|$)/,
  /^\/dramas\/shared(?:\/|$)/,
  /\/(?:shares|deliveries)(?:\/|$)/,
  /\/reader(?:\/|$)/,
];

/** 共享模型配置不包含用户创作内容，继续从服务器读取。 */
const SHARED_PATHS = new Set(["/agent/models", "/agent/skills", "/marketing/options"]);

/**
 * 判断请求是否必须由本机内容存储处理。
 * @param url 相对业务地址，可带查询串
 * @param method HTTP 方法；官方音色目录只放行只读请求
 * @returns 用户创作请求返回 true
 */
export function isLocalContentPath(url: string, method?: LocalContentRequest["method"]): boolean {
  const path = url.split("?")[0]!.replace(/\/+$/, "") || "/";
  if (method === "get" && OFFICIAL_VOICE_PATH.test(path)) return false;
  return (
    (CONTENT_PATH.test(path) || ADMIN_ASSISTANT_SESSIONS.test(path)) && !SHARED_PATHS.has(path)
  );
}

/**
 * 组合本地处理器，未实现的创作操作直接失败，不能穿透到旧云端写接口。
 * @param handlers 按嵌套资源优先排列的业务处理器
 * @returns 与请求层相容的本地路由
 */
export function createLocalContentRouter(handlers: readonly LocalContentHandler[]) {
  return async (request: LocalContentRequest): Promise<LocalContentResponse | undefined> => {
    request.signal?.throwIfAborted();
    if (!isLocalContentPath(request.url, request.method)) return undefined;
    const path = request.url.split("?")[0]!.replace(/\/+$/, "") || "/";
    if (UNSUPPORTED_LOCAL_PATHS.some((pattern) => pattern.test(path))) {
      throw new LocalContentError(
        "本地存储模式不支持共享、交付或外部阅读，内容不会上传",
        501,
        59028,
      );
    }
    for (const handler of handlers) {
      const response = await handler(request);
      if (response !== undefined) return response;
    }
    throw new LocalContentError("此操作尚不能在本机完成，未向服务器保存内容", 501, 59002);
  };
}
