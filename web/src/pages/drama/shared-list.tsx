import { LocalModeUnsupported, SHARING_UNAVAILABLE } from "@/components/local-mode/unsupported";

/**
 * 共享列表的本地模式兜底：直接打开旧地址时也不读取云端共享数据。
 * @param _props 旧调用方参数；当前版本不使用
 */
export function SharedDramaList(_props: { keyword: string; canvas?: boolean }) {
  return (
    <div className="col-span-full">
      <LocalModeUnsupported title="共享与交付未开放" message={SHARING_UNAVAILABLE} />
    </div>
  );
}
