import { useRef, useState } from "react";
import { Loader2, RefreshCw, RotateCcw } from "lucide-react";

import { applyCatalogSync, previewCatalogSync, rollbackCatalogSync } from "@/api/admin/ai";
import type {
  CatalogSyncApplyModel,
  CatalogSyncApplyResult,
  CatalogSyncPreview,
  CatalogSyncPreviewModel,
  CatalogSyncKind,
  CatalogSyncRollbackResult,
  ChannelOption,
} from "@/api/admin/ai/type.d";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/admin-ui/dialog";
import { Notice } from "@/components/admin-ui/notice";
import { Segmented, SegmentedItem } from "@/components/admin-ui/segmented";
import { Tag, type TagTone } from "@/components/admin-ui/tag";
import { DialogSession } from "@/components/dialog-session";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/utils/admin/errors";
import { ApiError } from "@/utils/requests/request";
import {
  catalogSyncActionLabel,
  catalogSyncChanges,
  catalogSyncHasChanges,
  catalogSyncIssue,
  catalogSyncStatusLabel,
} from "@/utils/admin/catalog-sync";

import { useAliveRef } from "../../use-admin";

/** 从主站同步视频或图片模型弹窗的属性 */
export type CatalogSyncDialogProps = {
  /** 是否打开；弹窗常驻挂载，由这个开关控制 */
  open: boolean;
  /** 当前渠道；同步只作用于这个渠道 */
  channel: ChannelOption;
  /** 打开时默认选中的模型类型 */
  initialKind?: CatalogSyncKind;
  /** 关闭弹窗 */
  onClose: () => void;
  /** 应用或回滚成功后调用，宿主据此刷新模型列表 */
  onSynced: () => void;
};

/** 弹窗当前正在执行的请求；null 表示空闲 */
type SyncBusy = "preview" | "apply" | "rollback" | null;

/** 弹窗内的就地错误，scope 决定提示语与后续操作 */
type SyncError = {
  /** 出错阶段 */
  scope: Exclude<SyncBusy, null>;
  /** 后端脱敏后的错误说明 */
  message: string;
};

const ACTION_TONE: Record<string, TagTone> = {
  create: "success",
  update: "info",
  unchanged: "neutral",
  skipped: "warning",
};

const STATUS_TONE: Record<string, TagTone> = {
  applied: "success",
  restored: "success",
  deleted: "info",
  skipped: "warning",
};

/** 服务端明确拒绝该确认令牌时才要求重新预览；网络中断或 5xx 保留同一令牌供幂等重试。 */
function catalogSyncTokenInvalid(cause: unknown): boolean {
  if (cause instanceof ApiError && (cause.status === 400 || cause.status === 404)) return true;
  const message = errorMessage(cause, "");
  return (
    /(token|令牌|预览)/i.test(message) &&
    /(不存在|过期|已使用|失效|状态不正确|重新预览)/.test(message)
  );
}

/**
 * 从 sub2api 同步视频或图片模型的确认弹窗：先手动预览差异，再由人工点击确认应用；
 * 确认 token 一次性，应用成功后可以回滚本次同步。弹窗常驻挂载，正文交给 DialogSession 管理生命周期。
 * @param props 弹窗属性
 */
export function CatalogSyncDialog({
  open,
  channel,
  initialKind = "video",
  onClose,
  onSynced,
}: CatalogSyncDialogProps) {
  const busyRef = useRef(false);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busyRef.current) onClose();
      }}
    >
      <DialogContent className="flex max-h-[min(88svh,820px)] flex-col sm:max-w-3xl">
        <DialogSession open={open}>
          <CatalogSyncBody
            channel={channel}
            initialKind={initialKind}
            onClose={onClose}
            onSynced={onSynced}
            onBusyChange={(busy) => {
              busyRef.current = busy;
            }}
          />
        </DialogSession>
      </DialogContent>
    </Dialog>
  );
}

/**
 * 弹窗正文：每次打开重新挂载，状态从「未预览」开始，不会自动请求 preview / apply。
 * @param props 当前渠道、关闭回调与同步成功回调
 */
function CatalogSyncBody({
  channel,
  initialKind,
  onClose,
  onSynced,
  onBusyChange,
}: {
  channel: ChannelOption;
  initialKind: CatalogSyncKind;
  onClose: () => void;
  onSynced: () => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const aliveRef = useAliveRef();
  const [preview, setPreview] = useState<CatalogSyncPreview | null>(null);
  const [applyResult, setApplyResult] = useState<CatalogSyncApplyResult | null>(null);
  const [rollbackResult, setRollbackResult] = useState<CatalogSyncRollbackResult | null>(null);
  const [kind, setKind] = useState<CatalogSyncKind>(initialKind);
  const [busy, setBusy] = useState<SyncBusy>(null);
  const [error, setError] = useState<SyncError | null>(null);
  const [staleToken, setStaleToken] = useState(false);

  const setBusyState = (next: SyncBusy) => {
    setBusy(next);
    onBusyChange(next !== null);
  };

  const switchKind = (next: CatalogSyncKind) => {
    if (busy || next === kind || preview || applyResult || rollbackResult) return;
    setKind(next);
    setError(null);
    setStaleToken(false);
  };

  const runPreview = async () => {
    if (busy) return;
    setBusyState("preview");
    setError(null);
    setStaleToken(false);
    setApplyResult(null);
    setRollbackResult(null);
    try {
      const result = await previewCatalogSync(channel.key, kind);
      if (!aliveRef.current) return;
      if (!result.token) {
        setPreview(null);
        setError({ scope: "preview", message: "后端没有返回确认令牌，请重新预览" });
        return;
      }
      setPreview(result);
    } catch (cause) {
      if (!aliveRef.current) return;
      setPreview(null);
      setError({ scope: "preview", message: errorMessage(cause, "预览同步差异失败") });
    } finally {
      if (aliveRef.current) setBusyState(null);
    }
  };

  const runApply = async () => {
    if (!preview?.token || busy || staleToken || !catalogSyncHasChanges(preview.summary)) return;
    setBusyState("apply");
    setError(null);
    try {
      const result = await applyCatalogSync(preview.token);
      if (!aliveRef.current) return;
      setApplyResult(result);
      onSynced();
    } catch (cause) {
      if (!aliveRef.current) return;
      setStaleToken(catalogSyncTokenInvalid(cause));
      setError({ scope: "apply", message: errorMessage(cause, "应用同步结果失败") });
    } finally {
      if (aliveRef.current) setBusyState(null);
    }
  };

  const runRollback = async () => {
    if (!preview?.token || !applyResult || busy) return;
    setBusyState("rollback");
    setError(null);
    try {
      const result = await rollbackCatalogSync(preview.token);
      if (!aliveRef.current) return;
      setRollbackResult(result);
      onSynced();
    } catch (cause) {
      if (!aliveRef.current) return;
      setError({ scope: "rollback", message: errorMessage(cause, "回滚本次同步失败") });
    } finally {
      if (aliveRef.current) setBusyState(null);
    }
  };

  const canApply =
    !!preview?.token &&
    !staleToken &&
    !applyResult &&
    !busy &&
    catalogSyncHasChanges(preview.summary);
  const errorTitle =
    error?.scope === "preview" ? "预览失败" : error?.scope === "apply" ? "应用失败" : "回滚失败";
  const activeKind: CatalogSyncKind = preview?.kind ?? kind;
  const kindLabel = activeKind === "image" ? "图片" : "视频";
  const kindName = activeKind === "image" ? "图片模型" : "视频模型";
  const canSwitchKind = !busy && !preview && !applyResult && !rollbackResult;

  return (
    <>
      <DialogHeader>
        <DialogTitle>从主站同步{kindName}</DialogTitle>
      </DialogHeader>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
        <div className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2">
          <span className="text-muted-foreground text-xs">同步类型</span>
          <Segmented aria-label="同步模型类型">
            <SegmentedItem
              slideId="catalog-sync-kind"
              active={kind === "video"}
              disabled={!canSwitchKind}
              onClick={() => switchKind("video")}
            >
              视频模型
            </SegmentedItem>
            <SegmentedItem
              slideId="catalog-sync-kind"
              active={kind === "image"}
              disabled={!canSwitchKind}
              onClick={() => switchKind("image")}
            >
              图片模型
            </SegmentedItem>
          </Segmented>
        </div>

        <div className="rounded-lg border px-3 py-2">
          <span className="text-muted-foreground text-xs">当前渠道</span>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">{channel.name}</span>
            <code className="bg-muted text-muted-foreground rounded px-1.5 py-0.5 text-xs">
              {channel.key}
            </code>
          </div>
        </div>

        <div className="rounded-lg border px-3 py-2">
          <p className="text-sm font-medium">新模型先以未启用创建</p>
          <p className="text-muted-foreground mt-0.5 text-xs">
            同步只创建/更新能力配置，新模型确认后可在模型列表里按需启用。
          </p>
        </div>

        {error && (
          <Notice tone="danger" title={errorTitle}>
            <p>{error.message}</p>
            {error.scope === "apply" &&
              (staleToken ? (
                <p className="mt-1 text-xs">确认令牌可能已过期或已使用，请重新预览后再确认。</p>
              ) : (
                <p className="mt-1 text-xs">
                  如果请求已提交但响应丢失，可直接重试；同一令牌不会重复应用。
                </p>
              ))}
            {error.scope === "rollback" && (
              <p className="mt-1 text-xs">
                如果回滚已提交但响应丢失，可直接重试；后端会返回同一回滚结果。
              </p>
            )}
          </Notice>
        )}

        {busy === "preview" && !preview && (
          <div className="text-muted-foreground flex items-center justify-center gap-2 py-8 text-sm">
            <Loader2 className="size-4 animate-spin" />
            正在预览差异…
          </div>
        )}

        {!preview && !applyResult && !rollbackResult && busy !== "preview" && (
          <Notice tone="info">
            点击“预览差异”拉取主站{kindLabel}目录并查看待确认变更；预览不会修改任何模型。
          </Notice>
        )}

        {preview && !applyResult && !rollbackResult && (
          <>
            <section aria-label="预览摘要" className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {[
                ["新增", preview.summary.create],
                ["更新", preview.summary.update],
                ["未变化", preview.summary.unchanged],
                ["跳过", preview.summary.skipped],
              ].map(([label, count]) => (
                <div key={label} className="rounded-lg border px-3 py-2">
                  <span className="text-muted-foreground text-xs">{label}</span>
                  <b className="block text-lg tabular-nums">{count}</b>
                </div>
              ))}
            </section>

            {staleToken && <Notice tone="warning">确认令牌已失效，请重新预览后再应用。</Notice>}

            {!catalogSyncHasChanges(preview.summary) && (
              <Notice tone="info">没有需要应用的变更。</Notice>
            )}

            <section aria-label="待同步模型" className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-medium">待同步模型</h3>
                <span className="text-muted-foreground text-xs tabular-nums">
                  {preview.models.length} 个
                </span>
              </div>
              {preview.models.length === 0 ? (
                <Notice tone="info">主站目录里没有{kindLabel}模型。</Notice>
              ) : (
                <ul className="space-y-2">
                  {preview.models.map((item, index) => (
                    <PreviewModelItem key={`${item.key}-${index}`} item={item} />
                  ))}
                </ul>
              )}
            </section>
          </>
        )}

        {applyResult && !rollbackResult && (
          <>
            <Notice tone="success" title="同步已应用">
              已应用 {applyResult.applied} 个（新增 {applyResult.created}，更新{" "}
              {applyResult.updated}），跳过 {applyResult.skipped} 个。模型列表已刷新。
            </Notice>
            {applyResult.models.length > 0 && (
              <ul aria-label="应用结果" className="space-y-2">
                {applyResult.models.map((item, index) => (
                  <RunResultItem key={`${item.key}-${index}`} item={item} />
                ))}
              </ul>
            )}
          </>
        )}

        {rollbackResult && (
          <>
            <Notice tone="success" title="本次同步已回滚">
              已恢复 {rollbackResult.restored} 个，删除 {rollbackResult.deleted} 个，跳过{" "}
              {rollbackResult.skipped} 个。模型列表已刷新。
            </Notice>
            {rollbackResult.models.length > 0 && (
              <ul aria-label="回滚结果" className="space-y-2">
                {rollbackResult.models.map((item, index) => (
                  <RunResultItem key={`${item.key}-${index}`} item={item} />
                ))}
              </ul>
            )}
          </>
        )}
      </div>

      <DialogFooter>
        {rollbackResult ? (
          <Button onClick={onClose}>关闭</Button>
        ) : applyResult ? (
          <>
            <Button variant="outline" disabled={busy !== null} onClick={onClose}>
              关闭
            </Button>
            <Button
              variant="destructive"
              disabled={busy !== null || !preview?.token}
              onClick={() => void runRollback()}
            >
              {busy === "rollback" ? <Loader2 className="animate-spin" /> : <RotateCcw />}
              {busy === "rollback" ? "正在回滚…" : "回滚本次同步"}
            </Button>
          </>
        ) : preview ? (
          <>
            <Button variant="outline" disabled={busy !== null} onClick={onClose}>
              关闭
            </Button>
            {staleToken ? (
              <Button disabled={busy !== null} onClick={() => void runPreview()}>
                {busy === "preview" && <Loader2 className="animate-spin" />}
                重新预览
              </Button>
            ) : (
              <>
                <Button
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() => void runPreview()}
                >
                  {busy === "preview" ? <Loader2 className="animate-spin" /> : <RefreshCw />}
                  重新预览
                </Button>
                <Button
                  disabled={!canApply}
                  title={!catalogSyncHasChanges(preview.summary) ? "没有需要应用的变更" : undefined}
                  onClick={() => void runApply()}
                >
                  {busy === "apply" && <Loader2 className="animate-spin" />}
                  {busy === "apply" ? "正在应用…" : "确认应用"}
                </Button>
              </>
            )}
          </>
        ) : (
          <>
            <Button variant="outline" disabled={busy !== null} onClick={onClose}>
              关闭
            </Button>
            <Button disabled={busy !== null} onClick={() => void runPreview()}>
              {busy === "preview" ? <Loader2 className="animate-spin" /> : <RefreshCw />}
              {busy === "preview"
                ? "正在预览…"
                : error?.scope === "preview"
                  ? "重新预览"
                  : "预览差异"}
            </Button>
          </>
        )}
      </DialogFooter>
    </>
  );
}

/** 预览列表中的一条模型变更 */
function PreviewModelItem({ item }: { item: CatalogSyncPreviewModel }) {
  const changes = catalogSyncChanges(item.before, item.after);
  const issue = catalogSyncIssue(item);
  return (
    <li className="rounded-lg border px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <Tag tone={ACTION_TONE[item.action] ?? "neutral"}>
          {catalogSyncActionLabel(item.action)}
        </Tag>
        <code className="text-xs font-medium break-all">{item.key}</code>
        {item.display_name && <span className="text-sm">{item.display_name}</span>}
        <span className="text-muted-foreground ml-auto font-mono text-xs break-all">
          {item.upstream_model}
        </span>
      </div>
      {changes.length > 0 && (
        <ul className="mt-2 space-y-1 text-xs">
          {changes.map((change) => (
            <li key={change.field} className="text-muted-foreground">
              <span className="text-foreground">{change.label}</span>：
              {change.before ? `${change.before} → ${change.after}` : change.after}
            </li>
          ))}
        </ul>
      )}
      {item.action === "update" && changes.length === 0 && (
        <p className="text-muted-foreground mt-2 text-xs">模型能力配置有更新</p>
      )}
      {issue && <p className="text-destructive mt-2 text-xs">{issue}</p>}
    </li>
  );
}

/** 应用或回滚结果中的一条模型状态 */
function RunResultItem({ item }: { item: CatalogSyncApplyModel }) {
  const issue = catalogSyncIssue(item);
  return (
    <li className="rounded-lg border px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <Tag tone={STATUS_TONE[item.status] ?? "neutral"}>
          {catalogSyncStatusLabel(item.status)}
        </Tag>
        <code className="text-xs font-medium break-all">{item.key}</code>
        <span className="text-muted-foreground text-xs">{catalogSyncActionLabel(item.action)}</span>
        <span className="text-muted-foreground ml-auto font-mono text-xs break-all">
          {item.upstream_model}
        </span>
      </div>
      {issue && <p className="text-destructive mt-2 text-xs">{issue}</p>}
    </li>
  );
}
