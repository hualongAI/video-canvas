package handler

import (
	"context"
	"strings"

	"github.com/gin-gonic/gin"

	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/pkg/response"
)

// HualongCredentialManager 是本人多 Key 管理 handler 依赖的 service 边界。
type HualongCredentialManager interface {
	// List 返回当前用户凭据与用途默认值。
	List(ctx context.Context, userID uint64) (*model.HualongCredentialsView, error)
	// SetDefault 修改一个用途的默认凭据。
	SetDefault(ctx context.Context, userID uint64, usage, credentialID string) (*model.HualongCredentialsView, error)
	// Delete 删除一把凭据的画布引用。
	Delete(ctx context.Context, userID uint64, credentialID string) (*model.HualongCredentialsView, error)
}

// SetHualongCredentials 注入本人多 Key 管理服务。
func (h *UserHandler) SetHualongCredentials(credentials HualongCredentialManager) {
	h.credentials = credentials
}

// ListHualongCredentials 返回本人已保存 Key 的脱敏元数据和三个用途默认值。
func (h *UserHandler) ListHualongCredentials(c *gin.Context) {
	if h.credentials == nil {
		response.Fail(c, errcode.ErrHualongCredentialMissing)
		return
	}
	c.Header("Cache-Control", "no-store")
	view, err := h.credentials.List(c.Request.Context(), currentUserID(c))
	if err != nil {
		response.Fail(c, err)
		return
	}
	response.OK(c, view)
}

// SetHualongCredentialDefault 修改一个用途的默认 Key，并返回最新完整凭据视图。
func (h *UserHandler) SetHualongCredentialDefault(c *gin.Context) {
	if h.credentials == nil {
		response.Fail(c, errcode.ErrHualongCredentialMissing)
		return
	}
	var req model.HualongCredentialDefaultReq
	if !BindJSON(c, &req) {
		return
	}
	c.Header("Cache-Control", "no-store")
	view, err := h.credentials.SetDefault(c.Request.Context(), currentUserID(c), req.Usage, req.CredentialID)
	if err != nil {
		response.Fail(c, err)
		return
	}
	response.OK(c, view)
}

// DeleteHualongCredential 从画布移除一把本人 Key 的引用，并解除相关默认值。
func (h *UserHandler) DeleteHualongCredential(c *gin.Context) {
	if h.credentials == nil {
		response.Fail(c, errcode.ErrHualongCredentialMissing)
		return
	}
	id := strings.TrimSpace(c.Param("id"))
	if id == "" {
		response.Fail(c, errcode.ErrInvalidParams)
		return
	}
	c.Header("Cache-Control", "no-store")
	view, err := h.credentials.Delete(c.Request.Context(), currentUserID(c), id)
	if err != nil {
		response.Fail(c, err)
		return
	}
	response.OK(c, view)
}
