import type { CredentialUsage } from "@/api/credentials/type";

/** 华龙主站返回的身份信息 */
export interface BackendHualongIdentityDto {
  /** 华龙用户数字 id */
  id: number;
  /** 登录邮箱 */
  email: string;
  /** 用户名 */
  username: string;
  /** 主站角色 */
  role: string;
}

/** 华龙主站返回的一条已有 Key */
export interface BackendHualongApiKeyDto {
  /** Key 数字 id */
  id: number;
  /** Key 名称 */
  name: string;
  /** 主站遮罩后的 Key，不包含明文 */
  masked_key: string;
  /** 所属分组数字 id；多分组 Key 优先使用 */
  group_ids?: number[] | null;
  /** 所属分组名称；多分组 Key 优先使用 */
  group_names?: string[] | null;
  /** 旧契约的单分组 id fallback */
  group_id?: number | null;
  /** 旧契约的单分组名称 fallback */
  group_name?: string;
}

/** 华龙主站允许自动创建 Key 的分组 */
export interface BackendHualongGroupDto {
  /** 分组数字 id */
  id: number;
  /** 分组名称 */
  name: string;
}

/** 用户可选择的 Key 与自动创建分组 */
export interface BackendHualongKeyOptionsDto {
  /** 用户已有 Key；后端可能返回 null */
  api_keys: BackendHualongApiKeyDto[] | null;
  /** 允许自动创建 Key 的分组；后端可能返回 null */
  groups: BackendHualongGroupDto[] | null;
}

/** 华龙回调和待选状态接口的原始响应 */
export interface BackendHualongSelectionDto {
  /** 当前华龙身份 */
  user: BackendHualongIdentityDto;
  /** true 表示本次是给现有画布账号重新绑定 */
  link_mode: boolean;
  /** 用户可选择的 Key 与分组 */
  key_options: BackendHualongKeyOptionsDto;
  /** 本次授权对应的创作用途 */
  usage: CredentialUsage;
  /** 本次选择的 UNIX 秒级过期时间 */
  expires_at: number;
}

/** 画布侧华龙身份 */
export interface HualongIdentity {
  /** 华龙用户 id，字符串避免传给 DOM 时精度丢失 */
  id: string;
  /** 登录邮箱 */
  email: string;
  /** 用户名 */
  username: string;
  /** 主站角色 */
  role: string;
}

/** 画布侧已有 Key */
export interface HualongApiKeyOption {
  /** Key id，字符串避免数字 id 精度丢失 */
  id: string;
  /** Key 名称 */
  name: string;
  /** 主站遮罩后的 Key */
  maskedKey: string;
  /** 所属分组 id；未分组时为空数组 */
  groupIds: string[];
  /** 所属分组名称；未分组时为空数组 */
  groupNames: string[];
}

/** 画布侧自动创建分组 */
export interface HualongGroupOption {
  /** 分组 id，字符串避免数字 id 精度丢失 */
  id: string;
  /** 分组名称 */
  name: string;
}

/** 画布侧用户可选择的 Key 与自动创建分组 */
export interface HualongKeyOptions {
  /** 用户已有 Key */
  apiKeys: HualongApiKeyOption[];
  /** 允许自动创建 Key 的分组 */
  groups: HualongGroupOption[];
}

/** 画布侧待选状态 */
export interface HualongSelection {
  /** 当前华龙身份 */
  user: HualongIdentity;
  /** true 表示本次是给现有画布账号重新绑定 */
  linkMode: boolean;
  /** 用户可选择的 Key 与分组 */
  keyOptions: HualongKeyOptions;
  /** 本次授权对应的创作用途 */
  usage: CredentialUsage;
  /** 本次选择的 UNIX 秒级过期时间 */
  expiresAt: number;
}

/** 完成选择接口的原始登录响应 */
export interface BackendHualongLoginDto {
  /** 画布 JWT */
  token: string;
  /** JWT 的 UNIX 秒级过期时间 */
  expire_at: number;
  /** 画布角色 */
  role: string;
  /** true 表示本次完成了现有账号绑定 */
  link_mode: boolean;
}

/** 完成选择后的画布会话 */
export interface HualongLoginSession {
  /** 画布 JWT */
  token: string;
  /** JWT 的 UNIX 秒级过期时间 */
  expireAt: number;
  /** 画布角色 */
  role: string;
  /** true 表示本次完成了现有账号绑定 */
  linkMode: boolean;
}

/** 完成华龙 Key 选择时二选一的请求 */
export type HualongKeyChoice = { apiKeyId: string } | { groupId: string };
