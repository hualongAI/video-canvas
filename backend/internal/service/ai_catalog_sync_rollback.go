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

// RollbackCatalogSync 回滚一次已应用的批次；批次状态、指纹复核和模型恢复在同一事务内提交或整体回滚。
func (s *AIConfigService) RollbackCatalogSync(ctx context.Context, actorID uint64, token string) (*CatalogSyncRollbackResult, error) {
	// 1. 读取批次；已回滚的批次直接重放回滚结果，避免响应丢失后重复执行
	if s.syncStore == nil || s.syncTx == nil {
		return nil, errcode.ErrInternal.WithMsg("目录同步批次仓储尚未启用")
	}
	token = strings.TrimSpace(token)
	if token == "" {
		return nil, errcode.ErrInvalidParams.WithMsg("token 不能为空")
	}
	batch, payload, err := s.loadCatalogSyncBatch(ctx, token)
	if err != nil {
		return nil, err
	}
	switch batch.Status {
	case model.CatalogSyncStatusRolledBack:
		return catalogSyncRollbackResultOf(payload), nil
	case model.CatalogSyncStatusApplied:
	default:
		return nil, errcode.ErrInvalidParams.WithMsg("只有已应用的目录同步批次可以回滚")
	}
	// 2. 事务外复核已启用模型回滚后是否仍可启用；失败只跳过该模型
	preIssues := s.catalogSyncPrecheckRollback(ctx, payload)
	// 3. 单事务：锁批次 → 逐模型锁行复核指纹后恢复/删除 → 批次切到 rolled_back
	result, audits, channel, mutated, err := s.rollbackCatalogSyncInTx(ctx, actorID, token, preIssues)
	if err != nil {
		return nil, catalogSyncTransactionError(err)
	}
	if !mutated {
		return result, nil
	}
	// 4. 事务提交后写审计并刷新 Registry
	s.recordCatalogSyncAudits(ctx, actorID, token, channel, audits)
	if result.Deleted > 0 || result.Restored > 0 {
		s.notifyChanged(ctx, "rollback catalog sync "+channel)
	}
	return result, nil
}

// rollbackCatalogSyncInTx 在单事务内完成批次状态复核、模型恢复/删除和批次切到 rolled_back。
func (s *AIConfigService) rollbackCatalogSyncInTx(
	ctx context.Context,
	actorID uint64,
	token string,
	preIssues map[int]string,
) (*CatalogSyncRollbackResult, []catalogSyncAudit, string, bool, error) {
	var result *CatalogSyncRollbackResult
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
		case model.CatalogSyncStatusRolledBack:
			result = catalogSyncRollbackResultOf(payload)
			return nil
		case model.CatalogSyncStatusApplied:
		default:
			return errcode.ErrInvalidParams.WithMsg("只有已应用的目录同步批次可以回滚")
		}
		result, audits, err = s.rollbackCatalogSyncModelsTx(ctx, tx, actorID, payload, preIssues)
		if err != nil {
			return err
		}
		if err := s.saveCatalogSyncRolledBackTx(ctx, tx, locked, payload, actorID, s.now()); err != nil {
			return err
		}
		mutated = true
		return nil
	})
	return result, audits, channel, mutated && err == nil, err
}

// catalogSyncRollbackResultOf 从已持久化的批次还原回滚结果，供并发或响应丢失后的幂等重放。
func catalogSyncRollbackResultOf(payload *catalogSyncPayload) *CatalogSyncRollbackResult {
	result := &CatalogSyncRollbackResult{Models: make([]CatalogSyncApplyModel, 0, len(payload.Models))}
	for _, item := range payload.Models {
		if !item.Applied {
			continue
		}
		status := item.RollbackStatus
		issue := item.RollbackIssue
		if status == "" {
			status = "skipped"
			if issue == "" {
				issue = "回滚结果未能读取，请重新预览确认"
			}
		}
		result.Models = append(result.Models, CatalogSyncApplyModel{
			Action: item.Action, Key: item.Key, UpstreamModel: item.UpstreamModel,
			Status: status, Issue: issue,
		})
		switch status {
		case "deleted":
			result.Deleted++
		case "restored":
			result.Restored++
		default:
			result.Skipped++
		}
	}
	return result
}

// rollbackCatalogSyncModelsTx 在事务内逐个回滚已应用的模型：业务校验失败跳过，数据库错误向上返回以回滚整批。
func (s *AIConfigService) rollbackCatalogSyncModelsTx(
	ctx context.Context,
	tx repository.AICatalogSyncTx,
	actorID uint64,
	payload *catalogSyncPayload,
	preIssues map[int]string,
) (*CatalogSyncRollbackResult, []catalogSyncAudit, error) {
	result := &CatalogSyncRollbackResult{Models: make([]CatalogSyncApplyModel, 0, len(payload.Models))}
	audits := make([]catalogSyncAudit, 0)
	for i := range payload.Models {
		item := &payload.Models[i]
		if !item.Applied {
			continue
		}
		outcome, err := s.rollbackCatalogSyncModelTx(ctx, tx, actorID, payload.Kind, item, preIssues[i])
		if err != nil {
			return nil, nil, err
		}
		result.Models = append(result.Models, outcome)
		item.RollbackStatus = outcome.Status
		item.RollbackIssue = outcome.Issue
		switch outcome.Status {
		case "deleted":
			result.Deleted++
		case "restored":
			result.Restored++
		default:
			result.Skipped++
			continue
		}
		audits = append(audits, catalogSyncAudit{
			action: model.AuditModelCatalogRollback, key: item.Key,
			upstreamModel: item.UpstreamModel, modelAction: item.Action,
		})
	}
	return result, audits, nil
}

// catalogSyncPrecheckRollback 在事务外复核已启用模型回滚后的启用条件，失败只跳过该模型。
func (s *AIConfigService) catalogSyncPrecheckRollback(ctx context.Context, payload *catalogSyncPayload) map[int]string {
	issues := map[int]string{}
	for i := range payload.Models {
		item := &payload.Models[i]
		if !item.Applied || item.Action != "update" || len(item.BeforeBody) == 0 ||
			item.After == nil || !item.After.Enabled {
			continue
		}
		if _, err := s.checkEnableable(ctx, item.Key, item.BeforeBody); err != nil {
			issues[i] = "已启用模型回滚后无法通过启用检查：" + catalogSyncBusinessMessage(err)
		}
	}
	return issues
}

// rollbackCatalogSyncModelTx 在事务内回滚单个模型：锁住模型行后复核应用后指纹，避免覆盖后续人工修改。
func (s *AIConfigService) rollbackCatalogSyncModelTx(
	ctx context.Context,
	tx repository.AICatalogSyncTx,
	actorID uint64,
	kind string,
	item *catalogSyncStoredModel,
	preIssue string,
) (CatalogSyncApplyModel, error) {
	out := CatalogSyncApplyModel{Action: item.Action, Key: item.Key, UpstreamModel: item.UpstreamModel, Status: "skipped"}
	if preIssue != "" {
		out.Issue = preIssue
		return out, nil
	}
	ptr, rev, err := tx.LockModel(ctx, item.Key)
	if errors.Is(err, repository.ErrNotFound) || (err == nil && rev == nil) {
		out.Issue = "模型已不存在或无法读取"
		return out, nil
	}
	if err != nil {
		return out, err
	}
	if item.Action == "create" && ptr.Enabled {
		out.Issue = "模型已被人工启用，拒绝自动删除"
		return out, nil
	}
	if catalogSyncFingerprint(rev.BodyJSON, ptr.Enabled, ptr.Sort) != item.AfterFingerprint {
		out.Issue = "模型在同步后已被修改，拒绝覆盖"
		return out, nil
	}
	if item.Action == "create" {
		if err := tx.DeleteModel(ctx, item.Key); err != nil {
			switch {
			case errors.Is(err, repository.ErrInUse):
				out.Issue = "模型已被人工启用，拒绝自动删除"
				return out, nil
			case errors.Is(err, repository.ErrNotFound):
				out.Issue = "模型已不存在或无法读取"
				return out, nil
			default:
				return out, err
			}
		}
		out.Status = "deleted"
	} else {
		if len(item.BeforeBody) == 0 {
			out.Issue = "缺少同步前备份"
			return out, nil
		}
		if _, err := tx.SaveModel(ctx, repository.SaveModelInput{
			CreateOnly: false,
			Pointer:    repository.ConfigPointer{Target: model.ConfigTargetModel, Key: item.Key, Kind: kind},
			Body:       item.BeforeBody, CreatedBy: actorID, Note: "回滚 sub2api " + catalogSyncKindLabel(kind) + "目录同步",
			InitialEnabled: false,
		}); err != nil {
			return out, err
		}
		out.Status = "restored"
	}
	return out, nil
}

// saveCatalogSyncRolledBackTx 在事务内把批次切到 rolled_back 并保存回滚结果 payload。
func (s *AIConfigService) saveCatalogSyncRolledBackTx(
	ctx context.Context,
	tx repository.AICatalogSyncTx,
	batch *model.AICatalogSyncBatch,
	payload *catalogSyncPayload,
	actorID uint64,
	now time.Time,
) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("编码目录同步回滚结果失败：%w", err)
	}
	batch.Status = model.CatalogSyncStatusRolledBack
	batch.PayloadJSON = model.JSONText(raw)
	batch.RolledBackBy = actorID
	batch.RolledBackAt = &now
	return tx.UpdateBatch(ctx, batch)
}
