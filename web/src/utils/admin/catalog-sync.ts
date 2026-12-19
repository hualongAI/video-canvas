import type {
  CatalogSyncAction,
  CatalogSyncApplyModel,
  CatalogSyncModelSummary,
  CatalogSyncPreviewModel,
  CatalogSyncRunStatus,
  CatalogSyncSummary,
} from "@/api/admin/ai/type";
import type { GenerationOp } from "@/api/model/type";
import { OP_LABEL } from "@/utils/tasks/capabilities";

/** 同步预览动作的中文名 */
export const CATALOG_SYNC_ACTION_LABEL: Record<CatalogSyncAction, string> = {
  create: "新增",
  update: "更新",
  unchanged: "未变化",
  skipped: "跳过",
};

/** 同步应用 / 回滚状态的中文名 */
export const CATALOG_SYNC_STATUS_LABEL: Record<CatalogSyncRunStatus, string> = {
  applied: "已应用",
  skipped: "已跳过",
  restored: "已恢复",
  deleted: "已删除",
};

/** 同步模型变更项的字段标识 */
export type CatalogSyncChangeField =
  /** 展示名称 */
  | "label"
  /** 是否启用 */
  | "enabled"
  /** 排序值 */
  | "sort"
  /** 协议插件 */
  | "plugin"
  /** 协议插件版本 */
  | "plugin_version"
  /** 上游模型名 */
  | "upstream_model"
  /** 生成方式 */
  | "ops"
  /** 生成参数名 */
  | "params";

/** 预览列表里的一条变更项 */
export type CatalogSyncChange = {
  /** 字段标识，用作列表 key */
  field: CatalogSyncChangeField;
  /** 变更项名称 */
  label: string;
  /** 变更前展示值；新建模型为空串 */
  before: string;
  /** 变更后展示值 */
  after: string;
};

/**
 * 把后端动作值翻成中文；未知值原样显示，兼容后端新增动作。
 * @param action 后端动作值
 * @returns 中文标签
 */
export function catalogSyncActionLabel(action: string): string {
  return CATALOG_SYNC_ACTION_LABEL[action as CatalogSyncAction] ?? action;
}

/**
 * 把后端执行状态翻成中文；未知值原样显示。
 * @param status 后端执行状态
 * @returns 中文标签
 */
export function catalogSyncStatusLabel(status: string): string {
  return CATALOG_SYNC_STATUS_LABEL[status as CatalogSyncRunStatus] ?? status;
}

/**
 * 生成方式列表的可读文案，已知方式翻译成中文，未知方式保留原值。
 * @param ops 生成方式列表
 * @returns 用顿号连接的文案；空列表为「无」
 */
export function catalogSyncOpsText(ops: readonly string[] | undefined): string {
  if (!ops || ops.length === 0) return "无";
  return ops.map((op) => OP_LABEL[op as GenerationOp] ?? op).join("、");
}

/**
 * 生成参数名列表的可读文案。
 * @param names 参数名列表
 * @returns 用顿号连接的文案；空列表为「无」
 */
export function catalogSyncParamText(names: readonly string[] | undefined): string {
  return names && names.length > 0 ? names.join("、") : "无";
}

const summaryText = (value: string | undefined) => value?.trim() || "无";
const enabledText = (value: boolean) => (value ? "已启用" : "未启用");

/**
 * 计算预览里的变更项：新建模型展示目标摘要，更新模型只列实际变化的字段。
 * @param before 更新前摘要；新建模型为空
 * @param after 目标摘要
 * @returns 变更项列表
 */
export function catalogSyncChanges(
  before: CatalogSyncModelSummary | undefined,
  after: CatalogSyncModelSummary | undefined,
): CatalogSyncChange[] {
  if (!after) return [];
  if (!before) {
    const out: CatalogSyncChange[] = [
      { field: "label", label: "展示名", before: "", after: summaryText(after.label) },
      { field: "enabled", label: "启用状态", before: "", after: enabledText(after.enabled) },
    ];
    if (after.plugin)
      out.push({ field: "plugin", label: "协议", before: "", after: summaryText(after.plugin) });
    if (after.plugin_version)
      out.push({
        field: "plugin_version",
        label: "协议版本",
        before: "",
        after: summaryText(after.plugin_version),
      });
    out.push(
      { field: "ops", label: "生成方式", before: "", after: catalogSyncOpsText(after.ops) },
      {
        field: "params",
        label: "参数",
        before: "",
        after: catalogSyncParamText(after.param_names),
      },
    );
    return out;
  }
  const out: CatalogSyncChange[] = [];
  const push = (field: CatalogSyncChangeField, label: string, from: string, to: string) => {
    if (from !== to) out.push({ field, label, before: from, after: to });
  };
  push("label", "展示名", summaryText(before.label), summaryText(after.label));
  push("enabled", "启用状态", enabledText(before.enabled), enabledText(after.enabled));
  push("sort", "排序", String(before.sort), String(after.sort));
  push("plugin", "协议", summaryText(before.plugin), summaryText(after.plugin));
  push(
    "plugin_version",
    "协议版本",
    summaryText(before.plugin_version),
    summaryText(after.plugin_version),
  );
  push(
    "upstream_model",
    "上游模型",
    summaryText(before.upstream_model),
    summaryText(after.upstream_model),
  );
  push("ops", "生成方式", catalogSyncOpsText(before.ops), catalogSyncOpsText(after.ops));
  push(
    "params",
    "参数",
    catalogSyncParamText(before.param_names),
    catalogSyncParamText(after.param_names),
  );
  return out;
}

/**
 * 预览是否有需要应用的变更。
 * @param summary 预览计数
 * @returns 新增或更新数大于 0 时为 true
 */
export function catalogSyncHasChanges(summary: CatalogSyncSummary): boolean {
  return summary.create + summary.update > 0;
}

/**
 * 取一条预览或执行结果的脱敏问题说明。
 * @param item 预览或执行结果条目
 * @returns 后端给出的原因；没有为空串
 */
export function catalogSyncIssue(
  item: Pick<CatalogSyncPreviewModel | CatalogSyncApplyModel, "issue">,
): string {
  return item.issue?.trim() ?? "";
}
