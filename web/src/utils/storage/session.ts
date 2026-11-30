import { removeToken } from "./token";
import { getCurrentUserId } from "./user-id";

/**
 * 清掉浏览器里这个账号的登录数据：令牌、过期时间、角色。
 * 界面偏好（主题、侧边栏、列表密度）不是登录数据，保留。
 */
export function clearSession() {
  removeToken();
}

/**
 * 退出登录前将打开的画布写入本机。作品和未保存草稿均按账号保留，只释放当前页面的文件地址。
 */
async function cleanupCanvasData() {
  try {
    const [{ flushAllExit }, { releaseLocalFileUrls }] = await Promise.all([
      import("@/utils/canvas/exit-flush"),
      import("@/utils/local-content/store"),
    ]);
    if (getCurrentUserId()) await flushAllExit();
    releaseLocalFileUrls();
  } catch {
    // 清理是尽力而为，不能挡住退出登录
  }
}

/**
 * 退出登录：先保存本机画布，再清登录数据后整页跳到登录页；作品保留在所属账号命名空间。
 * 用整页跳转而不是路由跳转：内存里的 store（积分、任务、管理端角色、WebSocket）都随页面销毁，
 * 下一个登录的人不会看到上一个账号的残留。
 */
export async function logout() {
  await cleanupCanvasData();
  clearSession();
  try {
    const [{ useHualongCredentialsStore }, { useModelsStore }] = await Promise.all([
      import("@/store/credentials"),
      import("@/store/models"),
    ]);
    useHualongCredentialsStore.getState().clear();
    useModelsStore.getState().clear();
  } finally {
    window.location.replace("/login");
  }
}
