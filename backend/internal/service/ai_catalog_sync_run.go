package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/repository"
)

// ApplyCatalogSync 在人工确认后应用预览批次；批次状态、指纹复核和模型写入在同一事务内提交或整体回滚。
func (s *AIConfigService) ApplyCatalogSync(ctx context.Context, actorID uint64, token string, confirm bool) (*CatalogSyncApplyResult, error) {
	// 1. 必须人工确认；先拦截空仓储与空 token
	if !confirm {
		return nil, errcode.ErrInvalidParams.WithMsg("confirm 必须为 true 才能应用目录同步")
	}
	if s.syncStore == nil || s.syncTx == nil {
		return nil, errcode.ErrInternal.WithMsg("目录同步批次仓储尚未启用")
	}
	token = strings.TrimSpace(token)
	if token == "" {
		return nil, errcode.ErrInvalidParams.WithMsg("token 不能为空")
	}
	// 2. 先读批次并检查状态；已应用的批次直接重放结果，修复响应丢失后无法恢复回滚入口的问题
	batch, payload, err := s.loadCatalogSyncBatch(ctx, token)
	if err != nil {
		return nil, err
	}
	switch batch.Status {
	case model.CatalogSyncStatusApplied:
		return catalogSyncApplyResultOf(payload), nil
	case model.CatalogSyncStatusPreview:
		if !batch.ExpiresAt.After(s.now()) {
			return nil, errcode.ErrInvalidParams.WithMsg("目录同步 token 已过期，请重新预览")
		}
	case model.CatalogSyncStatusRolledBack:
		return nil, errcode.ErrInvalidParams.WithMsg("目录同步批次已回滚，不能再次应用，请重新预览")
	default:
		return nil, errcode.ErrInvalidParams.WithMsg("目录同步 token 已使用或状态不正确")
	}
	// 3. 已启用模型的启用前置检查依赖渠道 / 插件 / 凭证读取，放在事务外先完成；失败的单模型只跳过不阻断同批其他模型
	preIssues := s.catalogSyncPrecheckApply(ctx, payload)
	// 4. 单事务：锁批次与渠道 → 锁模型并复核指纹 → 写模型 → 写批次最终状态；任何 DB 失败整体回滚
	result, audits, channel, mutated, err := s.applyCatalogSyncInTx(ctx, actorID, token, preIssues)
	if err != nil {
		return nil, catalogSyncTransactionError(err)
	}
	if !mutated {
		return result, nil
	}
	// 5. 事务提交后写审计并刷新 Registry；审计失败不影响已提交的应用结果
	s.recordCatalogSyncAudits(ctx, actorID, token, channel, audits)
	if result.Applied > 0 {
		s.notifyChanged(ctx, "apply catalog sync "+channel)
	}
	return result, nil
}

// applyCatalogSyncInTx 在单事务内完成批次状态复核、渠道锁定、模型写入和批次最终状态更新。
func (s *AIConfigService) applyCatalogSyncInTx(
	ctx context.Context,
	actorID uint64,
	token string,
	preIssues map[int]string,
) (*CatalogSyncApplyResult, []catalogSyncAudit, string, bool, error) {
	var result *CatalogSyncApplyResult
	var audits []catalogSyncAudit
	var channel string
	mutated := false
	err := s.syncTx.WithCatalogSyncTx(ctx, func(tx repository.AICatalogSyncTx) error {
		locked, err := tx.LockBatch(ctx, token)
		if err != nil {
			return err
		}
		payload, err := decodeCatalogSyncBatchPayload(locked)
		if err != nil {
			return err
		}
		channel = payload.Channel
		switch locked.Status {
		case model.CatalogSyncStatusApplied:
			result = catalogSyncApplyResultOf(payload)
			return nil
		case model.CatalogSyncStatusPreview:
			if err := checkCatalogSyncPreviewLocked(locked, s.now()); err != nil {
				return err
			}
		default:
			return errcode.ErrInvalidParams.WithMsg("目录同步 token 已使用或状态不正确")
		}
		if err := lockCatalogSyncChannel(ctx, tx, payload.Channel); err != nil {
			return err
		}
		result, audits, err = s.applyCatalogSyncModelsTx(ctx, tx, actorID, payload, preIssues)
		if err != nil {
			return err
		}
		if err := s.saveCatalogSyncAppliedTx(ctx, tx, locked, payload, actorID, s.now()); err != nil {
			return err
		}
		mutated = true
		return nil
	})
	return result, audits, channel, mutated && err == nil, err
}

// catalogSyncApplyResultOf 从已持久化的批次还原应用结果，供并发或响应丢失后的幂等重放。
func catalogSyncApplyResultOf(payload *catalogSyncPayload) *CatalogSyncApplyResult {
	result := &CatalogSyncApplyResult{
		CatalogRevision: payload.CatalogRevision,
		Models:          make([]CatalogSyncApplyModel, 0, len(payload.Models)),
	}
	for _, item := range payload.Models {
		out := CatalogSyncApplyModel{Action: item.Action, Key: item.Key, UpstreamModel: item.UpstreamModel}
		switch item.Action {
		case "skipped":
			out.Status, out.Issue = "skipped", item.Issue
			result.Skipped++
		case "create", "update":
			if item.Applied {
				out.Status = "applied"
				result.Applied++
				if item.Action == "create" {
					result.Created++
				} else {
					result.Updated++
				}
			} else {
				out.Status, out.Issue = "skipped", item.ApplyIssue
				result.Skipped++
			}
		default:
			continue
		}
		result.Models = append(result.Models, out)
	}
	return result
}

// checkCatalogSyncPreviewLocked 在持有批次行锁时复核状态与过期时间，避免并发请求复用 token。
func checkCatalogSyncPreviewLocked(batch *model.AICatalogSyncBatch, now time.Time) error {
	if batch.Status != model.CatalogSyncStatusPreview {
		return errcode.ErrInvalidParams.WithMsg("目录同步 token 已使用或状态不正确")
	}
	if !batch.ExpiresAt.After(now) {
		return errcode.ErrInvalidParams.WithMsg("目录同步 token 已过期，请重新预览")
	}
	return nil
}

// lockCatalogSyncChannel 在事务内锁定渠道；渠道已被删除时转成渠道不存在业务错误。
func lockCatalogSyncChannel(ctx context.Context, tx repository.AICatalogSyncTx, channel string) error {
	if _, err := tx.LockChannel(ctx, channel); err != nil {
		if errors.Is(err, repository.ErrNotFound) {
			return errcode.ErrChannelNotFound.WithMsg(fmt.Sprintf("渠道 %q 不存在，请重新预览", channel))
		}
		return err
	}
	return nil
}

// applyCatalogSyncModelsTx 在事务内逐个应用模型：业务校验失败跳过并记录 issue，数据库错误向上返回以回滚整批。
func (s *AIConfigService) applyCatalogSyncModelsTx(
	ctx context.Context,
	tx repository.AICatalogSyncTx,
	actorID uint64,
	payload *catalogSyncPayload,
	preIssues map[int]string,
) (*CatalogSyncApplyResult, []catalogSyncAudit, error) {
	result := &CatalogSyncApplyResult{
		CatalogRevision: payload.CatalogRevision,
		Models:          make([]CatalogSyncApplyModel, 0, len(payload.Models)),
	}
	audits := make([]catalogSyncAudit, 0)
	for i := range payload.Models {
		item := &payload.Models[i]
		if item.Action == "skipped" {
			result.Models = append(result.Models, CatalogSyncApplyModel{
				Action: item.Action, Key: item.Key, UpstreamModel: item.UpstreamModel,
				Status: "skipped", Issue: item.Issue,
			})
			result.Skipped++
			continue
		}
		if item.Action != "create" && item.Action != "update" {
			continue
		}
		outcome, err := s.applyCatalogSyncModelTx(ctx, tx, actorID, payload.Kind, payload.Channel, item, preIssues[i])
		if err != nil {
			return nil, nil, err
		}
		result.Models = append(result.Models, outcome)
		if outcome.Status != "applied" {
			item.Applied = false
			item.ApplyIssue = outcome.Issue
			result.Skipped++
			continue
		}
		result.Applied++
		if item.Action == "create" {
			result.Created++
		} else {
			result.Updated++
		}
		item.Applied = true
		item.ApplyIssue = ""
		audits = append(audits, catalogSyncAudit{
			action: model.AuditModelCatalogSync, key: item.Key,
			upstreamModel: item.UpstreamModel, modelAction: item.Action,
		})
	}
	return result, audits, nil
}

// recordCatalogSyncAudits 在事务提交后为成功应用或回滚的模型补写审计日志。
func (s *AIConfigService) recordCatalogSyncAudits(
	ctx context.Context,
	actorID uint64,
	token, channel string,
	audits []catalogSyncAudit,
) {
	for _, audit := range audits {
		aiAudit(ctx, s.audit, actorID, audit.action, "model", audit.key, map[string]any{
			"channel": channel, "upstream_model": audit.upstreamModel,
			"action": audit.modelAction, "batch": token,
		})
	}
}

// catalogSyncPrecheckApply 在事务外复核已启用模型的更新是否仍可通过启用检查，失败原因只跳过该模型。
func (s *AIConfigService) catalogSyncPrecheckApply(ctx context.Context, payload *catalogSyncPayload) map[int]string {
	issues := map[int]string{}
	for i := range payload.Models {
		item := &payload.Models[i]
		if item.Action != "update" || item.Before == nil || !item.Before.Enabled {
			continue
		}
		if _, err := s.checkEnableable(ctx, item.Key, item.AfterBody); err != nil {
			issues[i] = "已启用模型更新后无法通过启用检查：" + catalogSyncBusinessMessage(err)
		}
	}
	return issues
}

// applyCatalogSyncModelTx 在事务内应用单个模型：锁住模型行后复核指纹再写入，防止预览后人工修改被覆盖。
func (s *AIConfigService) applyCatalogSyncModelTx(
	ctx context.Context,
	tx repository.AICatalogSyncTx,
	actorID uint64,
	kind string,
	channel string,
	item *catalogSyncStoredModel,
	preIssue string,
) (CatalogSyncApplyModel, error) {
	out := CatalogSyncApplyModel{Action: item.Action, Key: item.Key, UpstreamModel: item.UpstreamModel, Status: "skipped"}
	if preIssue != "" {
		out.Issue = preIssue
		return out, nil
	}
	if len(item.AfterBody) == 0 {
		out.Issue = "缺少待应用的模型配置"
		return out, nil
	}
	if item.Action == "create" {
		return s.applyCatalogSyncCreateModelTx(ctx, tx, actorID, kind, channel, item, out)
	}
	ptr, rev, err := tx.LockModel(ctx, item.Key)
	return s.applyCatalogSyncUpdateModelTx(ctx, tx, actorID, kind, item, ptr, rev, err, out)
}

// applyCatalogSyncCreateModelTx 创建新模型；并发占用、同名上游或重复 key 都转成单模型跳过。
func (s *AIConfigService) applyCatalogSyncCreateModelTx(
	ctx context.Context,
	tx repository.AICatalogSyncTx,
	actorID uint64,
	kind, channel string,
	item *catalogSyncStoredModel,
	out CatalogSyncApplyModel,
) (CatalogSyncApplyModel, error) {
	_, _, err := tx.LockModel(ctx, item.Key)
	if err == nil {
		out.Issue = "模型 key 在预览后已被占用"
		return out, nil
	}
	if !errors.Is(err, repository.ErrNotFound) {
		return out, err
	}
	taken, err := tx.UpstreamTaken(ctx, kind, channel, item.UpstreamModel, item.Key)
	if err != nil {
		return out, err
	}
	if taken {
		out.Issue = "渠道下已存在同名上游模型"
		return out, nil
	}
	if _, err := tx.SaveModel(ctx, repository.SaveModelInput{
		CreateOnly: true,
		Pointer:    repository.ConfigPointer{Target: model.ConfigTargetModel, Key: item.Key, Kind: kind},
		Body:       item.AfterBody, CreatedBy: actorID, Note: "从 sub2api " + catalogSyncKindLabel(kind) + "目录同步",
		InitialEnabled: false, InitialSort: catalogSyncCreateSort(item),
	}); err != nil {
		if errors.Is(err, repository.ErrDuplicate) {
			out.Issue = "模型 key 在预览后已被占用"
			return out, nil
		}
		return out, err
	}
	out.Status = "applied"
	return out, nil
}

// applyCatalogSyncUpdateModelTx 更新已有模型前复核类型和预览指纹，避免覆盖人工改动。
func (s *AIConfigService) applyCatalogSyncUpdateModelTx(
	ctx context.Context,
	tx repository.AICatalogSyncTx,
	actorID uint64,
	kind string,
	item *catalogSyncStoredModel,
	ptr *model.AIModel,
	rev *model.AIConfigRevision,
	lockErr error,
	out CatalogSyncApplyModel,
) (CatalogSyncApplyModel, error) {
	if errors.Is(lockErr, repository.ErrNotFound) || (lockErr == nil && rev == nil) {
		out.Issue = "模型在预览后已被删除"
		return out, nil
	}
	if lockErr != nil {
		return out, lockErr
	}
	if strings.TrimSpace(ptr.Kind) != kind {
		out.Issue = "同名上游模型不是" + catalogSyncKindLabel(kind) + "类型，拒绝覆盖"
		return out, nil
	}
	if catalogSyncFingerprint(rev.BodyJSON, ptr.Enabled, ptr.Sort) != item.BeforeFingerprint {
		out.Issue = "模型在预览后已被修改，请重新预览"
		return out, nil
	}
	if _, err := tx.SaveModel(ctx, repository.SaveModelInput{
		CreateOnly: false,
		Pointer:    repository.ConfigPointer{Target: model.ConfigTargetModel, Key: item.Key, Kind: kind},
		Body:       item.AfterBody, CreatedBy: actorID, Note: "从 sub2api " + catalogSyncKindLabel(kind) + "目录同步",
		InitialEnabled: false,
	}); err != nil {
		return out, err
	}
	out.Status = "applied"
	return out, nil
}

// catalogSyncCreateSort 读取新建模型草稿里的 sort，缺失时退回默认排序值。
func catalogSyncCreateSort(item *catalogSyncStoredModel) int {
	if item.After != nil && item.After.Sort > 0 {
		return item.After.Sort
	}
	if meta, err := aiParseMeta(item.AfterBody); err == nil {
		return meta.Sort
	}
	return 100
}

// saveCatalogSyncAppliedTx 在事务内把批次切到 applied 并保存含 applied 标记的结果 payload。
func (s *AIConfigService) saveCatalogSyncAppliedTx(
	ctx context.Context,
	tx repository.AICatalogSyncTx,
	batch *model.AICatalogSyncBatch,
	payload *catalogSyncPayload,
	actorID uint64,
	now time.Time,
) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("编码目录同步结果失败：%w", err)
	}
	batch.Status = model.CatalogSyncStatusApplied
	batch.PayloadJSON = model.JSONText(raw)
	batch.AppliedBy = actorID
	batch.AppliedAt = &now
	return tx.UpdateBatch(ctx, batch)
}
