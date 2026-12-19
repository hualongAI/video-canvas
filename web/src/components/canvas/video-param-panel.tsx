import { Fragment, useRef, useState } from "react";
import { Link2, Loader2, Upload, X } from "lucide-react";

import { uploadAsset } from "@/api/asset";
import type { Capabilities, GenerationOp, ParamOption, RefKind } from "@/api/model/type";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { RatioIcon } from "@/components/ratio-icon";
import { cn } from "@/lib/utils";
import type { ParamAsset } from "@/types";
import { MediaPreview, VideoPoster } from "./media-preview";
import { OfficialVoicePicker } from "./official-voice-picker";
import {
  effectiveValue,
  manualRefs,
  openParams,
  paramConditionMatches,
  paramConditionValue,
  paramVisible,
  refKindsOf,
  refLabelForOp,
  refSpecForOp,
  refUploadError,
  REF_KEYS,
  toAssetNumber,
  type Bindings,
  type ParamEntry,
  type RefKey,
} from "@/utils/tasks/capabilities";

/** 画布里已经有的、可以直接拿来当参考素材的素材 */
export type AssetChoice = {
  assetId: string;
  url: string;
  label: string;
  mediaType: RefKind;
};

type VideoParamPanelProps = {
  caps: Capabilities;
  op?: GenerationOp;
  params: Record<string, unknown>;
  paramAssets?: Record<string, ParamAsset>;
  /** 每个输入口由哪些上游连线提供 */
  bindings: Bindings;
  /** 输入名 -> 标红原因 */
  errors: Record<string, string>;
  /** 点过生成之后才标红，避免刚打开面板就一片红 */
  showErrors: boolean;
  disabled?: boolean;
  onChange: (name: string, value: unknown) => void;
  onAddRef: (key: RefKey, assetId: string | number, asset: ParamAsset) => void;
  onRemoveRef: (key: RefKey, assetId: string | number) => void;
  listAssets: (type: RefKind) => AssetChoice[];
  /** 只画参考素材、只画生成参数，还是都画（缺省都画） */
  section?: "all" | "refs" | "params";
};

const ACCEPT: Record<RefKind, string> = { image: "image/*", video: "video/*", audio: "audio/*" };

const RATIO_RE = /^(\d+):(\d+)$/;
const isRatioParam = (field: ParamEntry) =>
  field.type === "enum" &&
  (field.options ?? []).every(
    (option) => RATIO_RE.test(String(option)) || /^auto$/i.test(String(option)),
  );

/** 比例：带比例图形的网格按钮 */
function RatioGrid({
  field,
  options,
  value,
  disabled,
  onChange,
}: {
  field: ParamEntry;
  options: ParamOption[];
  value: unknown;
  disabled?: boolean;
  onChange: (value: unknown) => void;
}) {
  return (
    <div role="radiogroup" aria-label={field.label} className="grid grid-cols-4 gap-1">
      {options.map((option) => {
        const active = String(option) === String(value);
        return (
          <button
            key={String(option)}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={disabled}
            className={cn(
              "flex flex-col items-center gap-0.5 rounded-lg border px-1 py-1.5 text-[11px] transition-colors disabled:cursor-not-allowed disabled:opacity-50",
              active
                ? "border-foreground/60 bg-accent text-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
            onClick={() => onChange(option)}
          >
            <RatioIcon ratio={String(option)} />
            {String(option)}
          </button>
        );
      })}
    </div>
  );
}

/** 等宽分段按钮，一眼看全；选项很多时退回下拉 */
function SegmentedControl({
  label,
  options,
  value,
  disabled,
  invalid,
  onChange,
}: {
  label: string;
  options: Array<{ value: string | number | boolean; text: string }>;
  value: unknown;
  disabled?: boolean;
  invalid?: boolean;
  onChange: (value: unknown) => void;
}) {
  if (options.length > 6) {
    return (
      <select
        aria-label={label}
        aria-invalid={invalid}
        disabled={disabled}
        value={value === undefined ? "" : String(value)}
        className="border-input bg-transparent focus-visible:border-ring focus-visible:ring-ring/50 aria-invalid:border-destructive h-8 w-full rounded-lg border px-2.5 text-xs outline-none transition-colors focus-visible:ring-1 disabled:opacity-50 dark:bg-input/30"
        onChange={(event) => {
          const option = options.find((item) => String(item.value) === event.target.value);
          onChange(option ? option.value : undefined);
        }}
      >
        {value === undefined && <option value="">请选择</option>}
        {options.map((option) => (
          <option key={String(option.value)} value={String(option.value)}>
            {option.text}
          </option>
        ))}
      </select>
    );
  }
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className={cn(
        "bg-muted flex gap-0.5 rounded-lg p-0.5",
        invalid && "ring-destructive/40 ring-1",
      )}
    >
      {options.map((option) => {
        const active = String(option.value) === String(value);
        return (
          <button
            key={String(option.value)}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={disabled}
            className={cn(
              "min-w-0 flex-1 truncate rounded-md px-2 py-1 text-xs transition-colors disabled:opacity-50",
              active
                ? "bg-background text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground",
            )}
            onClick={() => onChange(option.value)}
          >
            {option.text}
          </button>
        );
      })}
    </div>
  );
}

/** 数字参数（如时长）：滑块 + 数字输入框 + 单位，滑块下标注最短 / 最长 */
function NumberControl({
  field,
  allowed,
  value,
  disabled,
  invalid,
  onChange,
}: {
  field: ParamEntry;
  allowed: Set<string> | null;
  value: unknown;
  disabled?: boolean;
  invalid?: boolean;
  onChange: (value: unknown) => void;
}) {
  const options = (field.options ?? []).filter(
    (option) => allowed === null || allowed.has(String(option)),
  );
  if (options.length > 0) {
    return (
      <SegmentedControl
        label={field.label}
        options={options.map((option) => ({
          value: Number(option),
          text: `${option}${field.unit ?? ""}`,
        }))}
        value={value}
        disabled={disabled}
        invalid={invalid}
        onChange={onChange}
      />
    );
  }
  const min = field.min ?? 0;
  const max = field.max ?? min;
  const n = typeof value === "number" ? value : Number(value);
  const current = Number.isFinite(n) ? n : min;
  const unit = field.unit ?? "";
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <input
          type="range"
          aria-label={field.label}
          min={min}
          max={max}
          step={field.step ?? 1}
          value={Math.min(Math.max(current, min), max)}
          disabled={disabled}
          className="nodrag accent-foreground h-1.5 min-w-0 flex-1 cursor-pointer disabled:opacity-50"
          onChange={(event) => onChange(Number(event.target.value))}
        />
        <Input
          type="number"
          inputMode="numeric"
          min={min}
          max={max}
          step={field.step ?? 1}
          disabled={disabled}
          aria-invalid={invalid}
          aria-label={`${field.label}（数值）`}
          className="h-7 w-16 px-2 text-xs tabular-nums"
          value={value === undefined || value === null ? "" : String(value)}
          onChange={(event) => {
            const raw = event.target.value;
            onChange(raw === "" ? undefined : Number(raw));
          }}
        />
        {unit && <span className="text-muted-foreground text-xs">{unit}</span>}
      </div>
      <div className="text-muted-foreground flex justify-between text-[10px]">
        <span>
          最短 {min}
          {unit}
        </span>
        <span>
          最长 {max}
          {unit}
        </span>
      </div>
    </div>
  );
}

/** 文本参数：单行输入框 */
function StringControl({
  field,
  value,
  disabled,
  invalid,
  onChange,
}: {
  field: ParamEntry;
  value: unknown;
  disabled?: boolean;
  invalid?: boolean;
  onChange: (value: unknown) => void;
}) {
  return (
    <Input
      type="text"
      aria-label={field.label}
      aria-invalid={invalid}
      disabled={disabled}
      className="h-8 w-full text-xs"
      placeholder="请输入"
      value={typeof value === "string" ? value : ""}
      onChange={(event) => onChange(event.target.value === "" ? undefined : event.target.value)}
    />
  );
}

function allowedValues(
  caps: Capabilities | undefined,
  field: ParamEntry,
  params: Record<string, unknown>,
  op?: GenerationOp,
): Set<string> | null {
  let allowed: Set<string> | null = null;
  for (const rule of field.allowed_when ?? []) {
    const active = Object.entries(rule.when).every(([name, expected]) =>
      paramConditionMatches(
        expected,
        caps ? paramConditionValue(caps, params, name, op) : params[name],
      ),
    );
    if (!active) continue;
    const values = new Set<string>(rule.allowed.map(String));
    if (allowed === null) {
      allowed = values;
    } else {
      const current: Set<string> = allowed;
      allowed = new Set<string>([...current].filter((value: string) => values.has(value)));
    }
  }
  return allowed;
}

function imageParamValue(params: Record<string, unknown>, name: string): string | null {
  const value = params[name];
  return typeof value === "number" || typeof value === "string" ? String(value) : null;
}

/** 单个图片素材参数（如编辑遮罩）：上传后只把素材 ID 写入 params。 */
function ImageParamControl({
  field,
  value,
  disabled,
  invalid,
  onChange,
}: {
  field: ParamEntry;
  value: unknown;
  disabled?: boolean;
  invalid?: boolean;
  onChange: (value: unknown) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [fileName, setFileName] = useState("");
  const [uploadError, setUploadError] = useState("");
  const selected = imageParamValue({ [field.name]: value }, field.name);

  const upload = async (file: File) => {
    setUploading(true);
    setUploadError("");
    try {
      const uploaded = await uploadAsset(file);
      setFileName(uploaded.fileName ?? file.name);
      onChange(uploaded.id);
    } catch {
      setUploadError("上传失败，请重试");
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1.5">
        <Button
          variant="outline"
          size="xs"
          disabled={disabled || uploading}
          onClick={() => inputRef.current?.click()}
        >
          {uploading ? <Loader2 className="animate-spin" /> : <Upload />}
          {selected ? "更换" : "上传"}
        </Button>
        {selected && (
          <>
            <span className="text-muted-foreground min-w-0 flex-1 truncate text-xs">
              {fileName || `图片素材 #${selected}`}
            </span>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={`移除${field.label}`}
              disabled={disabled || uploading}
              onClick={() => {
                setFileName("");
                onChange(undefined);
              }}
            >
              <X />
            </Button>
          </>
        )}
      </div>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        className="sr-only"
        aria-hidden
        tabIndex={-1}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void upload(file);
        }}
      />
      {(uploadError || invalid) && (
        <p className="text-destructive text-xs">{uploadError || "请选择有效的图片"}</p>
      )}
    </div>
  );
}

function PixelSummary({
  caps,
  params,
  op,
}: {
  caps: Capabilities;
  params: Record<string, unknown>;
  op?: GenerationOp;
}) {
  const sizeField = caps.params?.size;
  const size = String(params.size ?? sizeField?.default ?? "");
  const preset = /^(\d+)x(\d+)$/i.exec(size);
  const widthField = caps.params?.width;
  const heightField = caps.params?.height;
  let width: number;
  let height: number;
  if (preset) {
    width = Number(preset[1]);
    height = Number(preset[2]);
  } else if (
    size === "custom" &&
    widthField?.type === "number" &&
    heightField?.type === "number" &&
    widthField.pair_with === "height" &&
    paramVisible(caps, { ...widthField, name: "width" }, params, op)
  ) {
    width = Number(params.width ?? widthField.default);
    height = Number(params.height ?? heightField.default);
  } else {
    if (/^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/.test(size)) {
      return (
        <div className="bg-muted/50 rounded-lg border px-2.5 py-2 text-[11px] leading-4 tabular-nums">
          <span className="text-muted-foreground">输出比例 </span>
          <strong className="font-medium">{size}</strong>
          <span className="text-muted-foreground"> · 最终像素由模型按该比例选择</span>
        </div>
      );
    }
    if (size === "auto") {
      return (
        <div className="bg-muted/50 rounded-lg border px-2.5 py-2 text-[11px] leading-4">
          <span className="text-muted-foreground">输出像素由模型自动选择</span>
        </div>
      );
    }
    return null;
  }
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0)
    return null;
  const pixels = width * height;
  const divisor = (a: number, b: number): number => (b === 0 ? a : divisor(b, a % b));
  const gcd = divisor(width, height);
  const ratio = `${width / gcd}:${height / gcd}`;
  return (
    <div className="bg-muted/50 rounded-lg border px-2.5 py-2 text-[11px] leading-4 tabular-nums">
      <span className="text-muted-foreground">输出像素 </span>
      <strong className="font-medium">
        {width.toLocaleString()} × {height.toLocaleString()}
      </strong>
      <span className="text-muted-foreground">
        {" "}
        · {pixels.toLocaleString()} 像素 · {ratio}
      </span>
    </div>
  );
}

/** 一个生成参数的标题和控件；开拍设置的资产图片参数也用它，和画布节点的参数面板长得一样 */
export function ParamRow({
  caps,
  field,
  params,
  op,
  error,
  disabled,
  onChange,
}: {
  caps?: Capabilities;
  field: ParamEntry;
  params: Record<string, unknown>;
  op?: GenerationOp;
  error?: string;
  disabled?: boolean;
  onChange: (name: string, value: unknown) => void;
}) {
  const value = effectiveValue(field, params, field.name);
  const invalid = !!error;
  const set = (next: unknown) => onChange(field.name, next);
  const allowed = allowedValues(caps, field, params, op);
  let control;
  if (field.type === "number") {
    control = (
      <NumberControl
        field={field}
        allowed={allowed}
        value={value}
        disabled={disabled}
        invalid={invalid}
        onChange={set}
      />
    );
  } else if (field.type === "image") {
    control = (
      <ImageParamControl
        field={field}
        value={value}
        disabled={disabled}
        invalid={invalid}
        onChange={set}
      />
    );
  } else if (field.type === "boolean") {
    control = (
      <SegmentedControl
        label={field.label}
        options={[
          { value: true, text: "开启" },
          { value: false, text: "关闭" },
        ]}
        value={value === true}
        disabled={disabled}
        onChange={set}
      />
    );
  } else if (field.type === "string") {
    control = (
      <StringControl
        field={field}
        value={value}
        disabled={disabled}
        invalid={invalid}
        onChange={set}
      />
    );
  } else if (isRatioParam(field)) {
    const options = (field.options ?? []).filter(
      (option) => allowed === null || allowed.has(String(option)),
    );
    control = (
      <RatioGrid field={field} options={options} value={value} disabled={disabled} onChange={set} />
    );
  } else {
    const options = (field.options ?? []).filter(
      (option) => allowed === null || allowed.has(String(option)),
    );
    control = (
      <SegmentedControl
        label={field.label}
        options={options.map((option) => ({
          value: option,
          text: `${option}${field.unit ?? ""}`,
        }))}
        value={value}
        disabled={disabled}
        invalid={invalid}
        onChange={set}
      />
    );
  }
  return (
    <div className="flex flex-col gap-1">
      <span className="text-muted-foreground text-xs">{field.label}</span>
      {control}
      {field.hint && <p className="text-muted-foreground text-[10.5px] leading-4">{field.hint}</p>}
      {error && <p className="text-destructive text-xs">{error}</p>}
    </div>
  );
}

/** 一种参考素材：已连接 / 上限、来源、手动添加的素材，以及上传 / 选画布素材 */
function RefCard({
  refKey,
  kind,
  label,
  max,
  maxMb,
  links,
  manual,
  assets,
  error,
  disabled,
  onAdd,
  onRemove,
  listAssets,
}: {
  refKey: RefKey;
  kind: RefKind;
  label: string;
  max: number;
  maxMb: number;
  links: Bindings["images"];
  manual: string[];
  assets?: Record<string, ParamAsset>;
  error?: string;
  disabled?: boolean;
  onAdd: VideoParamPanelProps["onAddRef"];
  onRemove: VideoParamPanelProps["onRemoveRef"];
  listAssets: VideoParamPanelProps["listAssets"];
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [choices, setChoices] = useState<AssetChoice[]>([]);
  const linkedIds = links.map((link) => toAssetNumber(link.assetId)).filter((id) => id !== null);
  const used = new Set([...linkedIds.map(String), ...manual]).size;
  const full = used >= max;

  const upload = async (file: File) => {
    // 与首页输入卡片共用同一套校验（数量、大小、文案）
    const reason = refUploadError({ on: true, max, max_mb: maxMb }, kind, file, used);
    if (reason) {
      setUploadError(reason);
      return;
    }
    setUploading(true);
    setUploadError(null);
    try {
      const uploaded = await uploadAsset(file);
      onAdd(refKey, uploaded.id, {
        url: uploaded.url,
        fileName: uploaded.fileName ?? file.name,
        mediaType: kind,
      });
    } catch {
      setUploadError("上传失败，请重试");
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between text-xs">
        <span className="text-muted-foreground">{label}</span>
        <span className={cn("tabular-nums", full ? "text-foreground" : "text-muted-foreground")}>
          {used} / {max}
        </span>
      </div>
      {links.map((link) => (
        <span
          key={link.edgeId}
          className="bg-muted text-muted-foreground inline-flex max-w-full items-center gap-1 self-start rounded-md px-1.5 py-0.5 text-xs"
          title={`来自：${link.sourceLabel}`}
        >
          <Link2 className="size-3 shrink-0" />
          <span className="truncate">来自：{link.sourceLabel}</span>
        </span>
      ))}
      {manual.map((assetId) => {
        const asset = assets?.[assetId];
        return (
          <div
            key={assetId}
            className="bg-muted/50 flex items-center gap-2 rounded-lg border p-1.5"
          >
            {asset?.url && kind === "image" && (
              <span className="size-9 shrink-0 overflow-hidden rounded">
                <MediaPreview src={asset.url} mode="thumb" fit="cover" />
              </span>
            )}
            {asset?.url && kind === "video" && (
              <span className="size-9 shrink-0 overflow-hidden rounded">
                <VideoPoster src={asset.url} iconClassName="size-4" />
              </span>
            )}
            <span className="min-w-0 flex-1 truncate text-xs">
              {asset?.fileName ?? `素材 #${assetId}`}
            </span>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="移除素材"
              disabled={disabled}
              onClick={() => onRemove(refKey, assetId)}
            >
              <X />
            </Button>
          </div>
        );
      })}
      <div className="flex gap-1.5">
        <Button
          variant="outline"
          size="xs"
          disabled={disabled || uploading || full}
          onClick={() => inputRef.current?.click()}
        >
          {uploading ? <Loader2 className="animate-spin" /> : <Upload />}
          上传
        </Button>
        {kind === "audio" && (
          <OfficialVoicePicker
            disabled={disabled || full}
            onPick={(asset) =>
              onAdd(refKey, asset.id, {
                url: asset.url,
                fileName: asset.fileName ?? "音色",
                mediaType: "audio",
              })
            }
          />
        )}
        <DropdownMenu
          modal={false}
          onOpenChange={(open) => {
            if (open) setChoices(listAssets(kind));
          }}
        >
          <DropdownMenuTrigger
            disabled={disabled || full}
            className="border-border bg-background hover:bg-muted inline-flex h-7 items-center gap-1.5 rounded-[min(var(--radius-md),10px)] border px-2 text-xs font-medium disabled:opacity-50"
          >
            <Link2 className="size-3.5" />
            画布素材
          </DropdownMenuTrigger>
          <DropdownMenuContent className="w-56" align="start" sideOffset={6}>
            <DropdownMenuGroup>
              <DropdownMenuLabel>选择画布里已有的素材</DropdownMenuLabel>
              {choices.length === 0 && (
                <p className="text-muted-foreground px-1.5 py-2 text-xs">
                  画布里还没有可用的{label}
                </p>
              )}
              {choices.map((choice) => (
                <DropdownMenuItem
                  key={choice.assetId}
                  onClick={() =>
                    onAdd(refKey, choice.assetId, {
                      url: choice.url,
                      fileName: choice.label,
                      mediaType: choice.mediaType,
                    })
                  }
                >
                  <span className="truncate">{choice.label}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        {maxMb > 0 && (
          <span className="text-muted-foreground self-center text-[10px]">单个 ≤ {maxMb} MB</span>
        )}
      </div>
      <input
        ref={inputRef}
        type="file"
        accept={ACCEPT[kind]}
        className="sr-only"
        aria-hidden
        tabIndex={-1}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void upload(file);
        }}
      />
      {(error || uploadError) && <p className="text-destructive text-xs">{uploadError ?? error}</p>}
    </div>
  );
}

/**
 * 按模型能力（capabilities）渲染的参数面板：先是当前生成方式能引用的参考素材（每种一张卡，
 * 显示已连接 / 上限），再是开放给用户的生成参数（按 capabilities.params 的书写顺序）。
 * 提示词由输入框负责，生成方式由底栏的下拉负责，这里不重复画。
 */
export function VideoParamPanel({
  caps,
  op,
  params,
  paramAssets,
  bindings,
  errors,
  showErrors,
  disabled,
  onChange,
  onAddRef,
  onRemoveRef,
  listAssets,
  section = "all",
}: VideoParamPanelProps) {
  const kinds = section === "params" ? [] : refKindsOf(caps, op);
  const fields =
    section === "refs"
      ? []
      : openParams(caps).filter((field) => paramVisible(caps, field, params, op));
  const commonFields = fields.filter((field) => !field.advanced);
  const advancedFields = fields.filter((field) => field.advanced);
  const textOnly = section !== "params" && !!op && kinds.length === 0;
  if (kinds.length === 0 && fields.length === 0 && !textOnly) return null;

  return (
    <div
      className={cn(
        "nowheel flex flex-col gap-2.5 overflow-y-auto px-1 py-0.5",
        section === "refs" ? "max-h-56" : "max-h-72",
      )}
    >
      {textOnly && (
        <p className="text-muted-foreground text-xs">当前方式只用文字，不使用参考素材</p>
      )}
      {REF_KEYS.filter((ref) => kinds.includes(ref.kind)).map((ref) => {
        const spec = refSpecForOp(caps, ref.kind, op);
        return (
          <RefCard
            key={ref.key}
            refKey={ref.key}
            kind={ref.kind}
            label={refLabelForOp(caps, ref.kind, op)}
            max={spec?.on ? spec.max : 0}
            maxMb={spec?.max_mb ?? 0}
            links={bindings[ref.key]}
            manual={manualRefs(params, ref.key).map(String)}
            assets={paramAssets}
            error={showErrors ? errors[ref.key] : undefined}
            disabled={disabled}
            onAdd={onAddRef}
            onRemove={onRemoveRef}
            listAssets={listAssets}
          />
        );
      })}
      <PixelSummary caps={caps} params={params} op={op} />
      {commonFields.map((field) => (
        <Fragment key={field.name}>
          <ParamRow
            caps={caps}
            field={field}
            params={params}
            op={op}
            error={showErrors ? errors[field.name] : undefined}
            disabled={disabled}
            onChange={onChange}
          />
        </Fragment>
      ))}
      {advancedFields.length > 0 && (
        <details className="rounded-lg border px-2.5 py-2">
          <summary className="text-muted-foreground cursor-pointer text-xs font-medium">
            高级参数
          </summary>
          <div className="mt-2.5 flex flex-col gap-2.5">
            {advancedFields.map((field) => (
              <ParamRow
                key={field.name}
                caps={caps}
                field={field}
                params={params}
                op={op}
                error={showErrors ? errors[field.name] : undefined}
                disabled={disabled}
                onChange={onChange}
              />
            ))}
          </div>
        </details>
      )}
    </div>
  );
}
