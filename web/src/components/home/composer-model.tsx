import { useState } from "react";
import { motion } from "motion/react";
import { ChevronDown } from "lucide-react";

import type { ModelInfo } from "@/api/model/type";
import { VendorAvatar } from "@/components/admin-ui/vendor-avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { TAP } from "@/lib/motion";
import { cn } from "@/lib/utils";
import { useBillingStore } from "@/store/billing";
import { priceLabel } from "@/utils/pricing/quote";

/** 模型按钮：输入台顶行里和模式分段并排，和分段控件同高（40px），字比工具条大一档 */
const BAR_BUTTON =
  "text-foreground hover:bg-muted focus-visible:ring-ring/50 inline-flex h-10 max-w-60 items-center gap-2 rounded-xl px-2.5 text-[15px] font-medium outline-none focus-visible:ring-3 disabled:opacity-60";

/**
 * 输入卡片里的模型选择：按钮直接显示当前模型名（没有「自动」，用户必须清楚自己在用哪个模型），
 * 菜单列出该种类全部已发布的模型：名称、简介和起价。
 * @param models 该种类的模型清单
 * @param status 清单加载状态：没回来时按钮禁用并写明原因
 * @param value 当前选中的模型
 * @param unavailableLabel 已保存的模型失效时给用户的明确提示
 * @param onChange 选择模型
 * @param side 菜单弹出方向
 * @param onOpen 用户打开菜单时刷新当前用途模型
 */
export function ModelMenu({
  models,
  status,
  value,
  unavailableLabel,
  onChange,
  side = "bottom",
  onOpen,
}: {
  models: ModelInfo[];
  status: "idle" | "loading" | "ready" | "error";
  value: ModelInfo | undefined;
  unavailableLabel?: string;
  onChange: (key: string) => void;
  side?: "top" | "bottom";
  onOpen?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const hualongBillingEnabled = useBillingStore((state) => state.hualongBillingEnabled);
  const visiblePrice = (model: ModelInfo) =>
    hualongBillingEnabled ? "" : priceLabel(model.pricing);

  const label = value
    ? value.label
    : status === "ready"
      ? (unavailableLabel ?? "暂无可用模型")
      : status === "error"
        ? "模型加载失败"
        : "加载模型…";
  const invalid = !value && status === "ready" && !!unavailableLabel && models.length > 0;
  return (
    <DropdownMenu
      modal={false}
      open={open}
      onOpenChange={(open) => {
        setOpen(open);
        if (open) onOpen?.();
      }}
    >
      <DropdownMenuTrigger
        render={<motion.button type="button" whileTap={TAP} />}
        disabled={!value && (status === "idle" || status === "loading") && !open}
        aria-label={`选择模型，${value ? `当前 ${value.label}` : label}`}
        className={cn(BAR_BUTTON, "group/model", invalid && "text-destructive")}
      >
        {value && (
          <VendorAvatar
            vendor={value.vendor}
            name={value.label}
            seed={value.key}
            className="size-6 rounded-md text-[11px]"
          />
        )}
        <span className="truncate max-md:hidden">{label}</span>
        <ChevronDown className="text-muted-foreground size-4 shrink-0 transition-transform duration-120 group-data-popup-open/model:rotate-180" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side={side}
        sideOffset={6}
        className="max-h-[min(20rem,var(--available-height))] w-80 overflow-y-auto"
      >
        {status === "idle" || status === "loading" ? (
          <div className="text-muted-foreground px-2.5 py-3 text-sm">正在刷新可用模型…</div>
        ) : status === "error" ? (
          <div className="text-destructive px-2.5 py-3 text-sm">
            模型清单暂时不可用。请检查生成栏的 Key 状态，或稍后重试。
          </div>
        ) : models.length === 0 ? (
          <div className="text-muted-foreground px-2.5 py-3 text-sm">
            {unavailableLabel ?? "暂无可用模型"}
          </div>
        ) : (
          <DropdownMenuRadioGroup value={value?.key ?? ""} onValueChange={onChange}>
            {models.map((model) => (
              <DropdownMenuRadioItem
                key={model.key}
                value={model.key}
                className="items-start gap-2.5 rounded-[10px] py-2 pr-8 pl-2.5"
              >
                <VendorAvatar
                  vendor={model.vendor}
                  name={model.label}
                  seed={model.key}
                  className="mt-0.5 size-6 rounded-md text-[11px]"
                />
                <span className="grid min-w-0 gap-0.5">
                  <span className="truncate text-[13.5px] font-medium">{model.label}</span>
                  <span className="text-muted-foreground text-xs leading-snug">
                    {[model.hint, visiblePrice(model)].filter(Boolean).join(" · ")}
                  </span>
                </span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
