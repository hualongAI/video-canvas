import { motion } from "motion/react";
import { ChevronDown } from "lucide-react";

import type { Capabilities, GenerationOp, ModelInfo } from "@/api/model/type";
import { OpTabs } from "@/components/canvas/op-tabs";
import { ParamRow } from "@/components/canvas/video-param-panel";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { TAP } from "@/lib/motion";
import type { ComposerRef } from "@/utils/conversation/submission";
import {
  currentOp,
  effectiveValue,
  isAutoOp,
  openParams,
  OP_LABEL,
  opDisabledHint,
  paramVisible,
  type ParamEntry,
} from "@/utils/tasks/capabilities";

/** 底栏快捷参数的四种语义，顺序即 chip 的排列顺序 */
type ChipRole = "ratio" | "duration" | "resolution" | "count";

/** 比例类的取值：16:9、4:3，或「自动」 */
const RATIO_VALUE = /^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/;
/** 分辨率 / 尺寸类的取值：1080P、4K、1024x1024、auto */
const SIZE_VALUE = /^(\d{3,4}p|\d+k|\d+x\d+|auto)$/i;

const optionsOf = (field: ParamEntry) => (field.options ?? []).map(String);

/**
 * 底栏 chip 的归类规则。capabilities 里没有「这是比例 / 时长 / 分辨率 / 数量」的语义标记，
 * 只能按参数名与取值形态认：比例看取值是不是全是 `16:9` 这种（与画布参数面板画比例网格的判断一致），
 * 时长看名字或单位「秒」，分辨率看名字与 `1080P` / `1024x1024` 这类取值，
 * 数量认 fanout 标记（后台勾了「一次提交拆成 N 个任务」的那个参数）或常见的 n / count。
 * 认不出来的参数不丢，进「更多参数」。
 */
const ROLE_MATCH: Record<ChipRole, (field: ParamEntry) => boolean> = {
  ratio: (field) =>
    field.type === "enum" &&
    optionsOf(field).length > 0 &&
    // 只有 auto 一个选项的枚举（如 quality=[auto]）不是比例选择器，别占比例位；
    // 比例列表里混一个 custom（Gemini 3.x 的 size：比例 + 自定义宽高）仍然是比例选择器
    optionsOf(field).some((option) => RATIO_VALUE.test(option)) &&
    optionsOf(field).every(
      (option) => RATIO_VALUE.test(option) || /^(auto|custom)$/i.test(option),
    ),
  duration: (field) =>
    /^(duration|length|seconds?)$/i.test(field.name) ||
    (field.type === "number" && /^(秒|s|sec)$/i.test(field.unit ?? "")),
  resolution: (field) =>
    /^(resolution|quality|size)$/i.test(field.name) ||
    (field.type === "enum" &&
      optionsOf(field).length > 0 &&
      optionsOf(field).every((option) => SIZE_VALUE.test(option))),
  count: (field) => Boolean(field.fanout) || /^(count|n|num|quantity)$/i.test(field.name),
};

/** chip 的归类顺序：比例 → 时长 → 分辨率 → 数量 */
const ROLE_ORDER: ChipRole[] = ["ratio", "duration", "resolution", "count"];

/**
 * 某个角色优先认的参数名。分辨率角色优先取就叫 `resolution` 的字段：
 * 图片模型同时有像素尺寸 `size` 和 `resolution` 时，`size` 也命中分辨率的宽泛规则，
 * 若不优先，1K/2K/4K 会被挤进「更多参数」，底栏只剩 `size`。
 */
const ROLE_PREFERRED_NAME: Partial<Record<ChipRole, RegExp>> = {
  resolution: /^resolution$/i,
};

/** 参数区的分组结果：底栏放哪几个 chip、其余进「更多参数」、生成方式要不要让用户选 */
export type ComposerParamPlan = {
  /** 当前模型开放且此刻可见的参数，按 capabilities.params 的书写顺序 */
  visible: ParamEntry[];
  /** 放进底栏 chip 的参数（最多四个，按书写顺序） */
  chips: ParamEntry[];
  /** 进「更多参数」展开区的参数 */
  more: ParamEntry[];
  /** 模型支持的生成方式 */
  ops: GenerationOp[];
  /** 当前生成方式 */
  op: GenerationOp | undefined;
  /** 生成方式要不要让用户选：模型同时支持文生图与图生图时不选，由有没有参考图决定 */
  showOps: boolean;
  /** 有没有「更多参数」可展开 */
  hasMore: boolean;
};

/**
 * 把当前模型的参数分成「底栏 chip」和「更多参数」两拨，全是能力驱动：
 * 只认 capabilities.params 里 open 为真、此刻 visible_when 命中的字段，写死的只有上面那套归类规则。
 * 高级参数（advanced）一律进「更多参数」，不占底栏。
 * @param model 当前模型；没有可用模型时为空
 * @param params 已设置的参数取值，没设的取模型默认值
 * @param refs 输入卡片里的参考素材：图生图的自动判定要用有没有图片
 */
export function composerParamPlan(
  model: ModelInfo | undefined,
  params: Record<string, unknown>,
  refs: ComposerRef[],
): ComposerParamPlan {
  const caps = model?.capabilities;
  const ops = caps?.ops ?? [];
  const op = currentOp(
    caps,
    params,
    refs.some((ref) => ref.kind === "image"),
  );
  const visible = caps
    ? openParams(caps).filter((field) => paramVisible(caps, field, params, op))
    : [];

  const picked = new Set<string>();
  for (const role of ROLE_ORDER) {
    const open = (item: ParamEntry) => !item.advanced && !picked.has(item.name);
    const preferred = ROLE_PREFERRED_NAME[role];
    const field =
      (preferred && visible.find((item) => open(item) && preferred.test(item.name))) ||
      visible.find((item) => open(item) && ROLE_MATCH[role](item));
    if (field) picked.add(field.name);
  }

  const showOps = ops.length > 1 && !isAutoOp(caps);
  const more = visible.filter((field) => !picked.has(field.name));
  return {
    visible,
    chips: visible.filter((field) => picked.has(field.name)),
    more,
    ops,
    op,
    showOps,
    hasMore: showOps || more.length > 0,
  };
}

/**
 * chip 上显示的值：布尔写开 / 关，其余带单位（比例没有单位，时长写「5秒」，数量写「2个」）。
 * @param field 参数定义
 * @param value 当前取值（已取过默认值）
 */
export function paramChipValue(field: ParamEntry, value: unknown): string {
  if (field.type === "boolean") return value === true ? "开" : "关";
  if (value === undefined || value === null || value === "") return "未设";
  const text = String(value);
  const unit = field.unit ?? "";
  return unit && !text.endsWith(unit) ? `${text}${unit}` : text;
}

/** 参数胶囊：带描边的 42px 胶囊，标签灰、值加重，右边一个小箭头表示可以展开（设计稿 docs/design/工作台首页） */
const CHIP_BUTTON =
  "border-border bg-card text-foreground hover:bg-muted focus-visible:ring-ring/50 inline-flex h-[42px] max-w-44 items-center gap-1.5 rounded-xl border px-3.5 text-[15px] outline-none focus-visible:ring-3";

/**
 * 底栏的快捷参数 chip：显示当前值，点开是这一个参数的完整控件（与画布参数面板同一个 ParamRow，
 * 所以比例画网格、数量画分段、时长画滑块，allowed_when 之类的条件限制也一样生效）。
 * 只画传进来的这些字段，参数清单为空时整块不占位。
 * @param caps 当前模型能力，控件要用
 * @param chips 要画成 chip 的参数
 * @param params 参数取值
 * @param onChange 改一个参数
 * @param side 弹出方向：首页向下，对话页底部的输入卡向上
 */
export function ParamChips({
  caps,
  chips,
  params,
  op,
  onChange,
  side = "bottom",
}: {
  caps: Capabilities | undefined;
  chips: ParamEntry[];
  params: Record<string, unknown>;
  op?: GenerationOp;
  onChange: (name: string, value: unknown) => void;
  side?: "top" | "bottom";
}) {
  if (chips.length === 0) return null;
  return (
    <>
      {chips.map((field) => {
        const value = paramChipValue(field, effectiveValue(field, params, field.name));
        return (
          <Popover key={field.name}>
            <PopoverTrigger
              render={<motion.button type="button" whileTap={TAP} />}
              aria-label={`${field.label}：${value}`}
              title={`${field.label}：${value}`}
              className={CHIP_BUTTON}
            >
              <span className="text-muted-foreground shrink-0">{field.label}</span>
              <span className="truncate font-medium tabular-nums">{value}</span>
              <ChevronDown className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
            </PopoverTrigger>
            <PopoverContent side={side} align="start" sideOffset={6}>
              <ParamRow caps={caps} field={field} params={params} op={op} onChange={onChange} />
            </PopoverContent>
          </Popover>
        );
      })}
    </>
  );
}

/**
 * 「更多参数」展开区的内容：生成方式（文生 / 图生 / 全能参考，和画布节点同一个选择器与置灰规则）
 * 加上没进底栏的其余参数。每行仍是 ParamRow，字段顺序就是 capabilities.params 的书写顺序。
 * 什么都没有时返回 null，调用方据此不画展开按钮。
 * @param caps 当前模型能力
 * @param plan composerParamPlan 的分组结果
 * @param params 参数取值
 * @param hasRefs 有没有参考素材：生成方式的置灰规则要用
 * @param onChange 改一个参数
 */
export function MoreParams({
  caps,
  plan,
  params,
  hasRefs,
  onChange,
}: {
  caps: Capabilities | undefined;
  plan: ComposerParamPlan;
  params: Record<string, unknown>;
  hasRefs: boolean;
  onChange: (name: string, value: unknown) => void;
}) {
  if (!plan.hasMore) return null;
  return (
    <div className="grid gap-3">
      {plan.showOps && (
        <div className="grid gap-1.5">
          <span className="text-muted-foreground text-xs">生成方式</span>
          <OpTabs
            id="composer"
            value={plan.op}
            options={plan.ops.map((item) => ({
              value: item,
              label: OP_LABEL[item],
              disabledHint: opDisabledHint(caps, item, hasRefs),
            }))}
            onValueChange={(next: GenerationOp) => onChange("op", next)}
          />
        </div>
      )}
      {plan.more.map((field) => (
        <ParamRow
          key={field.name}
          caps={caps}
          field={field}
          params={params}
          op={plan.op}
          onChange={onChange}
        />
      ))}
    </div>
  );
}
