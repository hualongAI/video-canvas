package handler

import (
	"context"

	"github.com/gin-gonic/gin"

	"video-canvas/internal/pkg/response"
	"video-canvas/internal/provider"
)

// AIModelUserCatalog 按当前登录用户的真实华龙 Key 过滤模型目录。
// 这是可选依赖，未注入时 AIModelHandler 保持原有公开目录行为。
type AIModelUserCatalog interface {
	// ListModelsForUser 返回当前用户实际可用的模型；可选 credentialID 必须属于当前用户且支持该用途。
	ListModelsForUser(ctx context.Context, userID uint64, kind string, registry provider.Registry, credentialID ...string) ([]provider.ModelInfo, error)
}

// AIModelHandler 面向画布的模型清单接口。
type AIModelHandler struct {
	registry   provider.Registry
	userModels AIModelUserCatalog
}

// NewAIModelHandler 创建模型目录处理器；userModels 是可选依赖，兼容只传 registry 的现有接线与测试。
func NewAIModelHandler(registry provider.Registry, userModels ...AIModelUserCatalog) *AIModelHandler {
	h := &AIModelHandler{registry: registry}
	if len(userModels) > 0 {
		h.userModels = userModels[0]
	}
	return h
}

// listModelsQuery 是 GET /models 的查询参数。
type listModelsQuery struct {
	Kind         string `form:"kind" binding:"omitempty,oneof=video image audio text agent" label:"种类"`
	CredentialID string `form:"credential_id" binding:"omitempty,max=128" label:"华龙Key"`
}

// List 返回当前用户可用的已发布且上架模型清单（可按 kind 过滤）。
// 只返回 provider.ModelInfo 的公开字段（key / kind / label / hint / vendor / tags / capabilities / pricing），
// 不含 params / mapping / provider / 凭证等内部配置——这是它的类型保证，不依赖手工过滤。
func (h *AIModelHandler) List(c *gin.Context) {
	var q listModelsQuery
	if !BindQuery(c, &q) {
		return
	}
	var (
		models []provider.ModelInfo
		err    error
	)
	if h.userModels != nil {
		models, err = h.userModels.ListModelsForUser(c.Request.Context(), currentUserID(c), q.Kind, h.registry, q.CredentialID)
	} else {
		models, err = h.registry.ListModels(c.Request.Context(), q.Kind)
	}
	if err != nil {
		response.Fail(c, err)
		return
	}
	response.OK(c, models)
}
