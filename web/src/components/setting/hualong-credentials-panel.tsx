import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  Image as ImageIcon,
  KeyRound,
  LoaderCircle,
  Plus,
  Trash2,
  Type,
  Video,
} from "lucide-react";

import type {
  CredentialUsage,
  HualongCredential,
  HualongCredentialsView,
} from "@/api/credentials/type";
import { bindHualong } from "@/api/me";
import { saveComposerAuthDraft } from "@/utils/auth/composer-draft";
import { saveCurrentHualongReturnPath } from "@/utils/auth/hualong-return-path";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { credentialSupportsUsage, useHualongCredentialsStore } from "@/store/credentials";
import { useModelsStore } from "@/store/models";

const USAGES: {
  value: CredentialUsage;
  label: string;
  description: string;
  icon: typeof ImageIcon;
}[] = [
  {
    value: "image",
    label: "图片",
    description: "生成、编辑与参考图任务",
    icon: ImageIcon,
  },
  {
    value: "video",
    label: "视频",
    description: "文生视频与图生视频",
    icon: Video,
  },
  {
    value: "text",
    label: "文字",
    description: "对话、提示词、剧本与 Agent",
    icon: Type,
  },
];

const USAGE_LABELS: Record<CredentialUsage, string> = {
  image: "图片",
  video: "视频",
  text: "文字",
};

type HualongCredentialsPanelProps = {
  /** 直接传入凭据视图；不传时订阅全站 store */
  view?: HualongCredentialsView | null;
  /** 授权页打开方式；测试可替换 */
  onAuthorize?: (url: string) => void;
  /** 设置默认 Key；测试可替换 */
  onSetDefault?: (usage: CredentialUsage, credentialId: string) => Promise<boolean>;
  /** 移除画布引用；测试可替换 */
  onRemove?: (credentialId: string) => Promise<boolean>;
};

/**
 * Key 与模型设置：三类用途各自保存默认值，一把 Key 可同时出现在多个用途。
 */
export function HualongCredentialsPanel({
  view: providedView,
  onAuthorize = (url) => window.location.assign(url),
  onSetDefault,
  onRemove,
}: HualongCredentialsPanelProps) {
  const storeView = useHualongCredentialsStore((state) => state.view);
  const status = useHualongCredentialsStore((state) => state.status);
  const fetchCredentials = useHualongCredentialsStore((state) => state.fetch);
  const storeSetDefault = useHualongCredentialsStore((state) => state.setDefault);
  const storeRemove = useHualongCredentialsStore((state) => state.remove);
  const invalidCredentials = useModelsStore((state) => state.invalidCredentials);
  const checkCredentialValidity = useModelsStore((state) => state.checkCredentialValidity);
  const connected = providedView === undefined;
  const view = connected ? storeView : providedView;
  const [busyUsage, setBusyUsage] = useState<CredentialUsage | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<HualongCredential | null>(null);

  useEffect(() => {
    if (connected) void fetchCredentials();
  }, [connected, fetchCredentials]);

  useEffect(() => {
    for (const item of USAGES) {
      const credentialId = view?.defaults[item.value];
      const credential = view?.credentials.find(
        (candidate) =>
          candidate.id === credentialId && credentialSupportsUsage(candidate, item.value),
      );
      if (credential) void checkCredentialValidity(item.value, credential.id);
    }
  }, [checkCredentialValidity, view]);

  const authorize = async (usage: CredentialUsage) => {
    if (busyUsage) return;
    if (!saveComposerAuthDraft()) {
      toast.warning("请等待参考素材上传完成，或移除上传失败的素材后再设置 Key");
      return;
    }
    saveCurrentHualongReturnPath();
    setBusyUsage(usage);
    try {
      const { authorize_url: url } = await bindHualong(usage);
      onAuthorize(url);
    } catch {
      /** 全局请求层已提示错误，这里只负责恢复按钮状态。 */
    } finally {
      setBusyUsage(null);
    }
  };

  const setDefault = async (usage: CredentialUsage, credentialId: string) => {
    if (busyUsage) return;
    setBusyUsage(usage);
    try {
      const valid = await checkCredentialValidity(usage, credentialId, {
        silent: false,
        force: true,
      });
      if (!valid) return;
      const saved = onSetDefault
        ? await onSetDefault(usage, credentialId)
        : await storeSetDefault(usage, credentialId);
      if (saved && !onSetDefault) await useModelsStore.getState().reloadUsage(usage);
    } catch {
      /** 全局请求层已提示错误，这里只负责恢复选择器状态。 */
    } finally {
      setBusyUsage(null);
    }
  };

  const remove = async (credential: HualongCredential) => {
    if (removing) return;
    const affectedUsages = USAGES.map((item) => item.value).filter(
      (usage) => view?.defaults[usage] === credential.id,
    );
    setRemoving(credential.id);
    try {
      const deleted = onRemove ? await onRemove(credential.id) : await storeRemove(credential.id);
      if (deleted && !onRemove) {
        await Promise.all(
          affectedUsages.map((usage) => useModelsStore.getState().reloadUsage(usage)),
        );
      }
      if (deleted) setConfirmRemove(null);
    } catch {
      /** 全局请求层已提示错误，这里保留确认框让用户重试。 */
    } finally {
      setRemoving(null);
    }
  };

  if (connected && !view && status === "loading") {
    return (
      <div className="text-muted-foreground flex min-h-44 items-center justify-center gap-2 text-sm">
        <LoaderCircle className="size-4 animate-spin" />
        正在读取 Key…
      </div>
    );
  }

  const credentials = view?.credentials ?? [];

  return (
    <div className="grid gap-5">
      <div className="grid gap-3">
        {USAGES.map((item) => (
          <UsageCredentialCard
            key={item.value}
            usage={item}
            credentialId={view?.defaults[item.value] ?? null}
            credentials={credentials.filter((credential) =>
              credentialSupportsUsage(credential, item.value),
            )}
            busy={busyUsage === item.value}
            disabled={busyUsage !== null}
            invalidCredentials={invalidCredentials}
            onAuthorize={() => void authorize(item.value)}
            onSelect={(credentialId) => void setDefault(item.value, credentialId)}
          />
        ))}
      </div>

      <section className="bg-muted/35 rounded-2xl p-4 ring-1 ring-foreground/8">
        <div className="flex items-center gap-2">
          <KeyRound className="text-muted-foreground size-4" />
          <h3 className="text-sm font-medium">已保存的 Key</h3>
        </div>
        {credentials.length === 0 ? (
          <p className="text-muted-foreground mt-3 text-sm">尚未保存 Key，可以稍后设置。</p>
        ) : (
          <div className="mt-3 grid gap-2">
            {credentials.map((credential) => (
              <SavedCredentialRow
                key={credential.id}
                credential={credential}
                invalid={Boolean(invalidCredentials[credential.id])}
                removing={removing === credential.id}
                onRemove={() => setConfirmRemove(credential)}
              />
            ))}
          </div>
        )}
      </section>

      <AlertDialog
        open={confirmRemove !== null}
        onOpenChange={(open) => !open && !removing && setConfirmRemove(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>从画布移除「{confirmRemove?.name}」？</AlertDialogTitle>
            <AlertDialogDescription>
              只移除画布中的引用，不会撤销它在华龙主站的 Key。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={removing !== null}>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={removing !== null}
              onClick={() => confirmRemove && void remove(confirmRemove)}
            >
              {removing ? <LoaderCircle className="animate-spin" /> : <Trash2 />}
              从画布移除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function UsageCredentialCard({
  usage,
  credentialId,
  credentials,
  busy,
  disabled,
  invalidCredentials,
  onAuthorize,
  onSelect,
}: {
  /** 当前用途及其文案 */
  usage: (typeof USAGES)[number];
  /** 当前默认凭据 id */
  credentialId: string | null;
  /** 可用于该用途的凭据 */
  credentials: HualongCredential[];
  /** 当前行是否正在请求 */
  busy: boolean;
  /** 其他行请求时锁定全部 Key 操作 */
  disabled: boolean;
  /** 已由主站确认失效的凭据 */
  invalidCredentials: Record<string, true>;
  /** 发起该用途的授权 */
  onAuthorize: () => void;
  /** 切换该用途默认值 */
  onSelect: (credentialId: string) => void;
}) {
  const current = credentials.find((credential) => credential.id === credentialId);
  const currentInvalid = current ? Boolean(invalidCredentials[current.id]) : false;
  const Icon = usage.icon;

  return (
    <section className="bg-muted/35 grid gap-3 rounded-2xl p-4 ring-1 ring-foreground/8">
      <div className="flex items-start gap-3">
        <span className="bg-background text-muted-foreground grid size-9 shrink-0 place-items-center rounded-full ring-1 ring-foreground/8">
          <Icon className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-medium">{usage.label}</h3>
          <p className="text-muted-foreground mt-0.5 text-xs">{usage.description}</p>
        </div>
        <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={onAuthorize}>
          {busy ? <LoaderCircle className="animate-spin" /> : <Plus />}
          {current ? "更换" : `添加${usage.label} Key`}
        </Button>
      </div>

      {credentials.length > 0 ? (
        <Select
          value={credentialId}
          disabled={disabled}
          onValueChange={(value) => {
            if (typeof value === "string" && value !== credentialId) onSelect(value);
          }}
        >
          <SelectTrigger className="w-full" aria-label={`选择${usage.label}默认 Key`}>
            <SelectValue placeholder="选择默认 Key">
              {current ? `${current.name} · ${current.maskedKey}` : undefined}
            </SelectValue>
          </SelectTrigger>
          <SelectContent align="start" alignItemWithTrigger={false}>
            {credentials.map((credential) => (
              <SelectItem
                key={credential.id}
                value={credential.id}
                disabled={Boolean(invalidCredentials[credential.id])}
              >
                {credential.name} · {credential.maskedKey}
                {invalidCredentials[credential.id] && (
                  <span className="text-destructive ml-auto">已失效</span>
                )}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : (
        <p className="text-muted-foreground text-sm">尚未设置</p>
      )}

      {current && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <span className="font-medium">{current.name}</span>
          <span className="text-muted-foreground font-mono">{current.maskedKey}</span>
          <span className="text-muted-foreground">{current.groupNames.join("、") || "未分组"}</span>
          {currentInvalid && (
            <span className="text-destructive font-medium">当前默认 Key 已失效</span>
          )}
        </div>
      )}
    </section>
  );
}

function SavedCredentialRow({
  credential,
  invalid,
  removing,
  onRemove,
}: {
  /** 一条已保存的凭据 */
  credential: HualongCredential;
  /** 主站是否已确认该凭据失效 */
  invalid: boolean;
  /** 是否正在移除 */
  removing: boolean;
  /** 打开移除确认 */
  onRemove: () => void;
}) {
  return (
    <div className="bg-background/70 flex min-h-14 items-center gap-3 rounded-xl px-3 py-2 ring-1 ring-foreground/8">
      <span className="bg-credit/10 text-credit grid size-8 shrink-0 place-items-center rounded-full">
        <KeyRound className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="truncate text-sm font-medium">{credential.name}</span>
          {invalid && (
            <span
              data-slot="saved-credential-invalid"
              className="text-destructive text-xs font-medium"
            >
              已失效
            </span>
          )}
          <span className="text-muted-foreground font-mono text-[11px]">
            {credential.maskedKey}
          </span>
        </div>
        <div className="text-muted-foreground mt-0.5 flex flex-wrap gap-x-3 text-xs">
          <span>{credential.groupNames.join("、") || "未分组"}</span>
          <span>{credential.usages.map((usage) => USAGE_LABELS[usage]).join("、")}</span>
        </div>
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={`从画布移除 ${credential.name}`}
        title="从画布移除"
        disabled={removing}
        onClick={onRemove}
      >
        {removing ? <LoaderCircle className="animate-spin" /> : <Trash2 />}
      </Button>
    </div>
  );
}
