/**
 * 生成方式：视频 t2v 文生 / i2v 图生 / omni 全能参考 / flf 首尾帧 / edit 视频编辑 / extend 视频延展 /
 * upscale 视频超分，图片 t2i 文生图 / i2i 图生图
 */
export type GenerationOp =
  | "t2v"
  | "i2v"
  | "omni"
  | "flf"
  | "edit"
  | "extend"
  | "upscale"
  | "t2i"
  | "i2i";

/** 参考素材的种类 */
export type RefKind = "image" | "video" | "audio";

/** 一种参考素材的配置 */
export interface RefSpec {
  /** 是否接收这种素材 */
  on: boolean;
  /** 最多几个 */
  max: number;
  /** 单个最大多少 MB */
  max_mb: number;
}

/** 生成参数的取值类型 */
export type ParamType = "enum" | "number" | "boolean" | "string" | "image";

/** enum 的可选值（字符串或数字）或 number 的离散整数值 */
export type ParamOption = string | number;

/** 条件值是标量表示相等，是数组表示 one-of */
export type ParamConditionValue = ParamOption | boolean | Array<ParamOption | boolean>;

/** 当前参数只能取 allowed 中的一个值 */
export interface ParamAllowedWhen {
  /** 全部命中时生效；op 可引用当前生成方式 */
  when: Record<string, ParamConditionValue>;
  allowed: Array<ParamOption | boolean>;
  /** 不满足时展示的明确原因 */
  message: string;
}

/** capabilities.params 里的一个生成参数 */
export interface ParamField {
  type: ParamType;
  /** 参数面板里的控件标题 */
  label: string;
  /** true 出现在画布参数面板；false 不出现，按 default 发送 */
  open: boolean;
  /** 控件下方的能力说明 */
  hint?: string;
  /** 收进高级参数区域 */
  advanced?: boolean;
  /** enum 的可选值；number 的离散整数值 */
  options?: ParamOption[];
  /** 默认值；类型需与参数类型一致（string 为文本） */
  default?: ParamOption | boolean;
  /** number：滑块范围与步长（整数） */
  min?: number;
  max?: number;
  step?: number;
  /** 展示用的单位，如「秒」 */
  unit?: string;
  /** 可作为规格价格的条件维度（第三期使用） */
  spec?: boolean;
  /** 生成数量：一次提交拆成 N 个任务（第三期使用） */
  fanout?: boolean;
  /** 参数可见条件：参数名 -> 标量或 one-of 数组；op 是当前生成方式 */
  visible_when?: Record<string, ParamConditionValue>;
  /** number 必须是该值的整数倍 */
  multiple_of?: number;
  /** 与该 number 参数做像素总量、长短边比例校验 */
  pair_with?: string;
  min_product?: number;
  max_product?: number;
  max_aspect_ratio?: number;
  /** 条件组合约束 */
  allowed_when?: ParamAllowedWhen[];
}

/** 有序对象：键顺序就是画布参数面板的显示顺序（参数名假定为非整数） */
export type ParamSet = Record<string, ParamField>;

/** 模型能力：由运营在后台手填，画布渲染与下单校验的唯一来源 */
export interface Capabilities {
  /** 生成方式；文本、音频模型没有 */
  ops?: GenerationOp[];
  /** 参考素材（仅视频、图片） */
  refs: Record<RefKind, RefSpec>;
  prompt: { max_length: number };
  params?: ParamSet;
  /** 仅文本、agent */
  context?: { window: number; output: number };
  /** 固定系统提示，仅文本；不会下发给画布 */
  system?: string;
  /** 能不能看图，仅 agent；不能看图的模型拿不到「看图」工具 */
  vision?: boolean;
  /** 能不能理解视频画面和声音，仅 Gemini 格式的 agent */
  video?: boolean;
  /** 提示词格式，仅视频；缺省或空 = 通用 */
  prompt_format?: PromptFormat;
}

/** 视频提示词格式：空 = 通用，seedance = Seedance 格式，h3 = MiniMax H3 格式 */
export type PromptFormat = "" | "seedance" | "h3";

/** 计费方式：按次 / 按秒（× 时长参数 duration）/ 按 Token（仅文本） */
export type Billing = "per_call" | "per_second" | "token";

/** Token 单价（积分 / 百万 Token） */
export interface TokenPrice {
  in: number;
  out: number;
}

/** 一条规格价格：满足 when 的全部条件时覆盖默认价；条件最多的一条胜出 */
export interface PriceTier {
  /** 是否可供用户使用 */
  on: boolean;
  /** 条件：spec 参数名 -> 取值，或 op（生成方式）、ref_video（参考素材里有视频） */
  when: Record<string, string | number | boolean>;
  /** 价格，单位随计费方式（积分 / 次、积分 / 秒） */
  unit: number;
  /** 这条规格自己的积分成本，仅管理端可见；画布接口不下发 */
  cost?: PriceCost;
}

/** 积分成本，仅管理端可见 */
export interface PriceCost {
  on: boolean;
  unit?: number;
  per_second?: number;
  token?: TokenPrice;
}

/** 模型定价：价格一律是整数积分 */
export interface Pricing {
  /** 售价待确认，仅管理端未启用草稿使用 */
  pending?: boolean;
  /** 实际费用由华龙等外部平台结算；只允许 per_call，内部价格必须为 0 */
  external_billing?: boolean;
  billing: Billing;
  /** 按次：积分 / 次 */
  unit?: number;
  /** 按秒：积分 / 秒 */
  per_second?: number;
  /** 按 Token：输入价与输出价 */
  token?: TokenPrice;
  tiers?: PriceTier[];
  /** 画布接口不下发 */
  cost?: PriceCost;
}

/** GET /models 返回的一项 */
export interface ModelInfo {
  /** 模型 key */
  key: string;
  /** 模型类型（image / video 等） */
  kind: string;
  /** 展示名称 */
  label: string;
  /** 模型简介提示 */
  hint?: string;
  /** 厂商 slug（如 kling），对应内置 logo；空串表示没有，回退首字头像 */
  vendor?: string;
  /** 展示标签，没有时为空数组 */
  tags?: string[];
  /** 定价（不含积分成本），画布据此本地计价 */
  pricing: Pricing;
  /** 模型能力：生成方式、参考素材、提示词上限与生成参数 */
  capabilities: Capabilities;
}
