import service from "@/utils/requests/service";

/** 登录请求参数 */
export interface LoginRequest {
  /** 登录账号 */
  username: string;
  /** 登录密码 */
  password: string;
}

/** 登录响应 */
export interface LoginResponse {
  /** 登录令牌（JWT） */
  token: string;
  /** 令牌过期时间戳 */
  expire_at: number;
  /** 账号角色：user / admin / super_admin */
  role: string;
}

/** 登录页注册相关的公开配置 */
export interface AuthConfig {
  /** 是否开放注册；为 false 时登录页不显示注册入口 */
  register_enabled: boolean;
  /** 注册是否需要邮箱验证码；false 表示全新环境的首个账号，免验证 */
  email_verify_required: boolean;
  /** 华龙账号（卫星授权）登录是否可用 */
  hualong_auth_enabled: boolean;
  /** 是否允许画布本地密码登录与注册；缺省按 true 兼容旧后端 */
  local_login_enabled?: boolean;
  /** 是否切换为华龙账户计费；true 时画布积分不再作为余额展示 */
  hualong_billing_enabled: boolean;
  /** 华龙主站地址；用于余额不足时跳转充值 */
  hualong_site_url: string;
}

/** 注册请求参数 */
export interface RegisterRequest {
  /** 用户名 */
  username: string;
  /** 邮箱 */
  email: string;
  /** 密码 */
  password: string;
  /** 邮箱验证码；email_verify_required 为 false 时可省略 */
  code?: string;
}

/** 注册响应：与登录一致，注册即登录 */
export type RegisterResponse = LoginResponse;

/**
 * 登录配置适配：旧后端没有 local_login_enabled 时按本地登录可用处理
 * @param raw 后端原始登录配置
 * @returns 补齐缺省值后的登录配置
 */
export const mapAuthConfig = (raw: AuthConfig): AuthConfig => ({
  ...raw,
  local_login_enabled: raw.local_login_enabled !== false,
});

/**
 * 是否只允许华龙账号登录
 * @param config 登录配置；尚未加载时为 null
 */
export const isHualongOnlyLogin = (config: AuthConfig | null) =>
  config?.hualong_auth_enabled === true && config.local_login_enabled === false;

/**
 * 用户登录
 * @param data 登录账号和密码
 * @returns 登录令牌及过期时间
 */
export const login = (data: LoginRequest) => service.post<LoginResponse>("/auth/login", data);

/**
 * 注册页配置：决定是否显示注册入口、是否需要验证码
 * @returns 注册开关与是否需要邮箱验证码
 */
export const getAuthConfig = async () =>
  mapAuthConfig(await service.get<AuthConfig>("/auth/config"));

/**
 * 华龙账号登录：取网关授权页地址（浏览器整页跳转）
 * @returns 华龙授权页地址
 */
export const hualongStart = () => service.get<{ authorize_url: string }>("/auth/hualong/start");

/**
 * 华龙账号登录回调：授权码换画布会话（登录即完成）
 * @param data 华龙授权回调带回的一次性 code 与 state
 * @returns 新画布会话令牌
 */
export const hualongCallback = (data: { code: string; state: string }) =>
  service.post<LoginResponse>("/auth/hualong/callback", data);

/**
 * 发送注册验证码（同邮箱 60 秒内限一次）
 * @param data 接收验证码的邮箱
 */
export const sendRegisterCode = (data: { email: string }) =>
  service.post<null>("/auth/register/code", data);

/**
 * 注册新账号；成功后直接返回登录令牌
 * @param data 用户名、邮箱、密码与验证码
 * @returns 登录令牌、过期时间与角色
 */
export const register = (data: RegisterRequest) =>
  service.post<RegisterResponse>("/auth/register", data);
