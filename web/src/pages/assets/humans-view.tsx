import {
  HUMAN_LIBRARY_UNAVAILABLE,
  LocalModeUnsupported,
} from "@/components/local-mode/unsupported";

/**
 * 真人库在本地存储版本中只显示能力说明，不读取或写入方舟备案数据。
 */
export function HumansView() {
  return <LocalModeUnsupported title="真人库备案未开放" message={HUMAN_LIBRARY_UNAVAILABLE} />;
}
