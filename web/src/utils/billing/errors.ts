import { useBillingStore } from "@/store/billing";

/** 华龙密钥或余额类错误的常见后端文案 */
const HUALONG_ERROR_PATTERN = /(华龙|密钥.*失效|余额不足|额度不足)/;

/**
 * 判断是否需要在华龙计费模式下优先展示后端原文。
 * @param message 后端错误原文
 * @param status HTTP 状态；402 也按余额错误处理
 * @returns 是否属于华龙计费错误
 */
export const isHualongBillingError = (message: string, status = 0) =>
  status === 402 || HUALONG_ERROR_PATTERN.test(message);

/**
 * 是否是华龙余额不足。
 * @param message 后端错误原文
 * @returns 余额不足时为 true
 */
export const isHualongLowBalanceError = (message: string) => /余额不足|额度不足/.test(message);

/**
 * 是否是华龙账号未绑定或密钥失效。
 * @param message 后端错误原文
 * @returns 需要重新用华龙账号登录时为 true
 */
export const isHualongAuthError = (message: string) =>
  /尚未绑定华龙账号|华龙密钥已失效|重新用华龙账号登录/.test(message);

/**
 * 华龙计费模式下保留后端密钥/余额错误原文，其他模式继续使用本地文案。
 * @param message 后端错误原文
 * @param fallback 本地兜底文案
 * @param status HTTP 状态
 * @returns 最终展示文案
 */
export const preferHualongErrorMessage = (message: string, fallback: string, status = 0) =>
  useBillingStore.getState().hualongBillingEnabled && isHualongBillingError(message, status)
    ? message || fallback
    : fallback;
