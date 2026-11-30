/** 华龙创作凭据的用途 */
export type CredentialUsage = "image" | "video" | "text";

/** 后端返回的一条华龙凭据引用 */
export interface BackendHualongCredentialDto {
  /** 凭据 id；字符串避免传给浏览器后精度丢失 */
  id: string;
  /** Key 名称 */
  name: string;
  /** 主站遮罩后的 Key，不包含明文 */
  masked_key: string;
  /** Key 绑定的全部分组数字 id */
  group_ids: number[];
  /** Key 绑定的全部分组名称 */
  group_names: string[];
  /** 这把 Key 可服务的用途 */
  usages: CredentialUsage[];
  /** 这把 Key 当前作为默认值的用途 */
  default_for: CredentialUsage[];
}

/** 后端按用途保存的默认凭据引用 */
export interface BackendHualongCredentialDefaultsDto {
  /** 图片用途默认凭据；null 表示未配置 */
  image: string | null;
  /** 视频用途默认凭据；null 表示未配置 */
  video: string | null;
  /** 文字用途默认凭据；null 表示未配置 */
  text: string | null;
}

/** GET /me/hualong/credentials 的原始响应 */
export interface BackendHualongCredentialsDto {
  /** 当前用户已保存的凭据引用 */
  credentials: BackendHualongCredentialDto[];
  /** 三类创作用途的默认凭据 */
  defaults: BackendHualongCredentialDefaultsDto;
}

/** 画布使用的一条华龙凭据引用 */
export interface HualongCredential {
  /** 凭据 id */
  id: string;
  /** Key 名称 */
  name: string;
  /** 主站遮罩后的 Key */
  maskedKey: string;
  /** Key 的全部分组 id；字符串避免精度丢失 */
  groupIds: string[];
  /** Key 的全部分组名称 */
  groupNames: string[];
  /** 这把 Key 可服务的用途 */
  usages: CredentialUsage[];
  /** 这把 Key 当前作为默认值的用途 */
  defaultFor: CredentialUsage[];
}

/** 画布按用途保存的默认凭据引用 */
export interface HualongCredentialDefaults {
  /** 图片用途默认凭据；null 表示未配置 */
  image: string | null;
  /** 视频用途默认凭据；null 表示未配置 */
  video: string | null;
  /** 文字用途默认凭据；null 表示未配置 */
  text: string | null;
}

/** 画布使用的凭据集合与默认值 */
export interface HualongCredentialsView {
  /** 当前用户已保存的凭据引用 */
  credentials: HualongCredential[];
  /** 三类创作用途的默认凭据 */
  defaults: HualongCredentialDefaults;
}
