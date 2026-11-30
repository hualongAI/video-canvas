import service from "@/utils/requests/service";
import type {
  BackendHualongCredentialsDto,
  CredentialUsage,
  HualongCredential,
  HualongCredentialsView,
} from "./type";

/**
 * 后端凭据引用适配成画布结构；数字分组 id 只在 API 层转成字符串。
 * @param raw 后端返回的一条凭据
 * @returns 画布使用的一条凭据
 */
export const mapHualongCredential = (
  raw: BackendHualongCredentialsDto["credentials"][number],
): HualongCredential => ({
  id: raw.id,
  name: raw.name,
  maskedKey: raw.masked_key,
  groupIds: (raw.group_ids ?? []).map(String),
  groupNames: raw.group_names ?? [],
  usages: raw.usages ?? [],
  defaultFor: raw.default_for ?? [],
});

/**
 * 凭据集合适配成画布结构，并给旧接口缺失的默认值补 null。
 * @param raw 后端原始响应
 * @returns 画布使用的凭据集合
 */
export const mapHualongCredentials = (
  raw: BackendHualongCredentialsDto,
): HualongCredentialsView => ({
  credentials: (raw.credentials ?? []).map(mapHualongCredential),
  defaults: {
    image: raw.defaults?.image ?? null,
    video: raw.defaults?.video ?? null,
    text: raw.defaults?.text ?? null,
  },
});

/**
 * 读取当前用户保存的华龙凭据引用及用途默认值。
 * @returns 凭据集合与默认值
 */
export const getHualongCredentials = async () =>
  mapHualongCredentials(await service.get<BackendHualongCredentialsDto>("/me/hualong/credentials"));

/**
 * 设置某一种创作用途的默认 Key。
 * @param usage 图片、视频或文字用途
 * @param credentialId 当前用户保存的凭据 id
 * @returns 更新后的完整凭据视图
 */
export const setHualongDefaultCredential = async (usage: CredentialUsage, credentialId: string) =>
  mapHualongCredentials(
    await service.put<BackendHualongCredentialsDto>("/me/hualong/credentials/defaults", {
      usage,
      credential_id: credentialId,
    }),
  );

/**
 * 从画布移除一条凭据引用；不会撤销用户在华龙主站的 Key。
 * @param credentialId 要移除的凭据 id
 * @returns 移除后的完整凭据视图
 */
export const deleteHualongCredential = async (credentialId: string) =>
  mapHualongCredentials(
    await service.delete<BackendHualongCredentialsDto>(
      `/me/hualong/credentials/${encodeURIComponent(credentialId)}`,
    ),
  );
