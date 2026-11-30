import { getCurrentUserId } from "@/utils/storage/user-id";
import { LocalContentError } from "./errors";
import { createLocalContentRouter, isLocalContentPath } from "./router-core";
import type { LocalContentHandler, LocalContentRequest } from "./routes-types";

/** 只缓存处理器，不缓存账号或任何用户内容。 */
let routerPromise: Promise<LocalContentHandler> | undefined;

/** 按嵌套资源优先组合处理器，防止画布 CRUD 吞掉 Agent 或导入导出路径。 */
function router() {
  routerPromise ??= Promise.all([
    import("./agent-routes"),
    import("./creative-routes"),
    import("./transfer"),
    import("./canvas-routes"),
    import("./conversation-routes"),
    import("./asset-routes"),
    import("./task-routes"),
  ]).then(([agent, creative, transfer, canvas, conversation, asset, task]) =>
    createLocalContentRouter([
      agent.handleAgentRequest,
      creative.handleCreativeRequest,
      transfer.handleTransferRequest,
      canvas.handleCanvasRequest,
      conversation.createConversationHandler({ taskHandler: task.handleTaskRequest }),
      asset.handleAssetRequest,
      task.handleTaskRequest,
    ]),
  );
  routerPromise.catch(() => {
    routerPromise = undefined;
  });
  return routerPromise;
}

/**
 * 将创作请求交给本机，开始和完成时均核对账号，切换账号时不向新页面交付旧内容。
 * @param request 与原业务请求相同的路径和正文
 * @returns 本机原始 DTO；账户和共享配置请求返回 undefined
 */
export async function routeLocalContent(request: LocalContentRequest) {
  if (!isLocalContentPath(request.url, request.method)) return undefined;
  const userId = getCurrentUserId();
  if (!userId) throw new LocalContentError("请先登录后读取本机作品", 401, 59003);
  const handle = await router();
  if (getCurrentUserId() !== userId) {
    throw new LocalContentError("登录账号已变化，请重新打开作品", 401, 59003);
  }
  const query = request.url.includes("?")
    ? Object.fromEntries(new URLSearchParams(request.url.split("?").slice(1).join("?")))
    : {};
  const result = await handle({
    ...request,
    url: request.url.split("?")[0]!,
    params: { ...query, ...request.params },
  });
  if (getCurrentUserId() !== userId) {
    throw new LocalContentError("登录账号已变化，请重新打开作品", 401, 59003);
  }
  if (!result || request.url.split("?")[0]!.endsWith("/export")) return result;
  const { getLocalContentStore, resolveLocalReferences } = await import("./store");
  return {
    data: await resolveLocalReferences(result.data, getLocalContentStore(userId)),
  };
}
