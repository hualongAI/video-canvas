package handler

import (
	"context"
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"

	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/pkg/response"
)

// LocalAgentAPI 是本地 Agent 计算处理器依赖的窄接口。
type LocalAgentAPI interface {
	// MaxRequestBodyBytes 返回无历史落库 Agent 请求的 JSON 请求体上限。
	MaxRequestBodyBytes() int64
	// Execute 执行一次无历史落库的 Agent 或衍生创作计算。
	Execute(context.Context, uint64, string, *model.LocalAgentExecuteReq) (*model.LocalAgentExecuteResp, error)
}

// LocalAgentHandler 提供独立于媒体任务接口的文字模型计算入口。
type LocalAgentHandler struct {
	svc LocalAgentAPI
}

// NewLocalAgentHandler 创建本地 Agent 计算 handler。
func NewLocalAgentHandler(svc LocalAgentAPI) *LocalAgentHandler {
	return &LocalAgentHandler{svc: svc}
}

// Execute 执行当前用户的一次本地 Agent 或衍生创作计算。
func (h *LocalAgentHandler) Execute(c *gin.Context) {
	maxBody := h.svc.MaxRequestBodyBytes()
	if c.Request.ContentLength > maxBody {
		response.Fail(c, errcode.ErrInvalidParams.WithMsg("本地 Agent 请求超过大小限制"))
		return
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, maxBody)
	var req model.LocalAgentExecuteReq
	if !bindLocalAgentJSON(c, &req) {
		return
	}
	extendLocalRuntimeDeadline(c, localRuntimeRequestTimeout)
	userID := currentUserID(c)
	idempotencyKey := c.GetHeader("Idempotency-Key")
	result := response.AwaitRuntimeResult(c.Request.Context(), c.Writer, func(ctx context.Context) (*model.LocalAgentExecuteResp, error) {
		return h.svc.Execute(ctx, userID, idempotencyKey, &req)
	})
	if result.Err != nil {
		if result.HeartbeatStarted {
			response.FailAfterRuntimeHeartbeat(c, result.Err)
		} else {
			response.Fail(c, result.Err)
		}
		return
	}
	response.OK(c, result.Value)
}

func bindLocalAgentJSON(c *gin.Context, req any) bool {
	err := c.ShouldBindJSON(req)
	if err == nil {
		return true
	}
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		response.Fail(c, errcode.ErrInvalidParams.WithMsg("本地 Agent 请求超过大小限制"))
		return false
	}
	response.Fail(c, errcode.ErrInvalidParams.WithMsg(bindErrMsg(err)))
	return false
}
