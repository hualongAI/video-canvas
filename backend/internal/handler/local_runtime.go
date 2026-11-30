package handler

import (
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"

	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/pkg/response"
	"video-canvas/internal/service"
)

const (
	localRuntimeMultipartOverhead = 1 << 20
	localRuntimeRequestTimeout    = 10 * time.Minute
)

// LocalRuntimeAPI 是 handler 依赖的本地运行时服务窄接口，便于单测替换。
type LocalRuntimeAPI interface {
	MaxAssetBytes() int64
	MaxTaskBodyBytes() int64
	UploadAsset(context.Context, uint64, service.LocalRuntimeAssetInput) (*model.AssetView, error)
	OpenAsset(context.Context, uint64, uint64) (*service.LocalRuntimeMedia, error)
	OpenSignedAsset(context.Context, string, uint64) (*service.LocalRuntimeMedia, error)
	SubmitTask(context.Context, uint64, string, *model.LocalRuntimeSubmitReq) (*model.LocalRuntimeTaskView, error)
	GetTask(context.Context, uint64, uint64) (*model.LocalRuntimeTaskView, error)
	ListTasks(context.Context, uint64, *model.LocalRuntimeTaskListReq) ([]model.LocalRuntimeTaskView, error)
	CancelTask(context.Context, uint64, uint64) (*model.LocalRuntimeTaskView, error)
}

// LocalRuntimeHandler 提供本地内容运行的素材入口和最小任务接口。
type LocalRuntimeHandler struct {
	svc LocalRuntimeAPI
}

// NewLocalRuntimeHandler 创建本地运行时 HTTP handler。
func NewLocalRuntimeHandler(svc LocalRuntimeAPI) *LocalRuntimeHandler {
	return &LocalRuntimeHandler{svc: svc}
}

// UploadAsset 流式读取 multipart 文件到 service；不调用 ParseMultipartForm，因此不会创建磁盘临时文件。
func (h *LocalRuntimeHandler) UploadAsset(c *gin.Context) {
	// 1. 放宽大文件上传时限，并在读取前设置含 multipart 开销的硬上限。
	extendLocalRuntimeDeadline(c, localRuntimeRequestTimeout)
	maxUpload := h.svc.MaxAssetBytes()
	maxBody := maxUpload + localRuntimeMultipartOverhead
	if c.Request.ContentLength > maxBody {
		response.Fail(c, localRuntimeUploadTooLarge(maxUpload))
		return
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, maxBody)

	// 2. MultipartReader 逐段读取；只接受字段 file，内容直接交给内存 service。
	reader, err := c.Request.MultipartReader()
	if err != nil {
		response.Fail(c, errcode.ErrInvalidParams.WithMsg("请使用 multipart/form-data 上传文件"))
		return
	}
	for {
		part, nextErr := reader.NextPart()
		if errors.Is(nextErr, io.EOF) {
			response.Fail(c, errcode.ErrInvalidParams.WithMsg("请选择要上传的文件（字段名 file）"))
			return
		}
		if nextErr != nil {
			response.Fail(c, localRuntimeUploadError(nextErr, maxUpload))
			return
		}
		if part.FormName() != assetFormField || part.FileName() == "" {
			continue
		}
		view, uploadErr := h.svc.UploadAsset(c.Request.Context(), currentUserID(c), service.LocalRuntimeAssetInput{
			FileName: part.FileName(), Size: -1, Body: part,
		})
		if uploadErr != nil {
			response.Fail(c, uploadErr)
			return
		}
		response.OK(c, view)
		return
	}
}

// GetAsset 返回受限内存中的媒体；有 token 时按短期签名校验，否则要求当前登录用户。
func (h *LocalRuntimeHandler) GetAsset(c *gin.Context) {
	id, ok := pathID(c)
	if !ok {
		return
	}
	var (
		media *service.LocalRuntimeMedia
		err   error
	)
	if token := c.Query("token"); token != "" {
		media, err = h.svc.OpenSignedAsset(c.Request.Context(), token, id)
	} else {
		media, err = h.svc.OpenAsset(c.Request.Context(), currentUserID(c), id)
	}
	if err != nil {
		response.Fail(c, err)
		return
	}
	name := media.Meta.FileName
	if name == "" {
		name = "content"
	}
	c.Header("Content-Disposition", mime.FormatMediaType("inline", map[string]string{"filename": name}))
	c.Header("Cache-Control", "private, no-store")
	c.Data(http.StatusOK, media.Meta.MimeType, media.Body)
}

// SubmitTask 创建本地运行时任务；Idempotency-Key 请求头优先于请求体同名字段。
func (h *LocalRuntimeHandler) SubmitTask(c *gin.Context) {
	maxBody := h.svc.MaxTaskBodyBytes()
	if c.Request.ContentLength > maxBody {
		response.Fail(c, errcode.ErrTaskInput.WithMsg("任务请求超过大小限制"))
		return
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, maxBody)
	var req model.LocalRuntimeSubmitReq
	if !bindLocalRuntimeJSON(c, &req) {
		return
	}
	key := c.GetHeader("Idempotency-Key")
	if key == "" {
		key = req.IdempotencyKey
	}
	extendLocalRuntimeDeadline(c, localRuntimeRequestTimeout)
	userID := currentUserID(c)
	result := response.AwaitRuntimeResult(c.Request.Context(), c.Writer, func(ctx context.Context) (*model.LocalRuntimeTaskView, error) {
		return h.svc.SubmitTask(ctx, userID, key, &req)
	})
	if result.Err != nil {
		if result.HeartbeatStarted {
			response.FailAfterRuntimeHeartbeat(c, result.Err)
		} else {
			response.Fail(c, result.Err)
		}
		return
	}
	if result.HeartbeatStarted {
		response.OK(c, result.Value)
	} else {
		response.Accepted(c, result.Value)
	}
}

func bindLocalRuntimeJSON(c *gin.Context, req any) bool {
	err := c.ShouldBindJSON(req)
	if err == nil {
		return true
	}
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		response.Fail(c, errcode.ErrTaskInput.WithMsg("任务请求超过大小限制"))
		return false
	}
	response.Fail(c, errcode.ErrInvalidParams.WithMsg(bindErrMsg(err)))
	return false
}

// GetTask 查询单个任务；生成完成但尚未领取时，本次调用会触发受控下载。
func (h *LocalRuntimeHandler) GetTask(c *gin.Context) {
	id, ok := pathID(c)
	if !ok {
		return
	}
	extendLocalRuntimeDeadline(c, localRuntimeRequestTimeout)
	view, err := h.svc.GetTask(c.Request.Context(), currentUserID(c), id)
	if err != nil {
		response.Fail(c, err)
		return
	}
	response.OK(c, view)
}

// ListTasks 返回当前用户最近的任务回执。
func (h *LocalRuntimeHandler) ListTasks(c *gin.Context) {
	var req model.LocalRuntimeTaskListReq
	if !BindQuery(c, &req) {
		return
	}
	views, err := h.svc.ListTasks(c.Request.Context(), currentUserID(c), &req)
	if err != nil {
		response.Fail(c, err)
		return
	}
	response.OK(c, views)
}

// CancelTask 取消尚未结束的本地运行时任务。
func (h *LocalRuntimeHandler) CancelTask(c *gin.Context) {
	id, ok := pathID(c)
	if !ok {
		return
	}
	view, err := h.svc.CancelTask(c.Request.Context(), currentUserID(c), id)
	if err != nil {
		response.Fail(c, err)
		return
	}
	response.OK(c, view)
}

func extendLocalRuntimeDeadline(c *gin.Context, limit time.Duration) {
	rc := http.NewResponseController(c.Writer)
	deadline := time.Now().Add(limit)
	_ = rc.SetReadDeadline(deadline)
	_ = rc.SetWriteDeadline(deadline)
}

func localRuntimeUploadError(err error, maxUpload int64) error {
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		return localRuntimeUploadTooLarge(maxUpload)
	}
	return errcode.ErrInvalidParams.WithMsg("上传内容格式错误，请重试")
}

func localRuntimeUploadTooLarge(maxUpload int64) error {
	return errcode.ErrAssetTooLarge.WithMsg(fmt.Sprintf(
		"本地运行时单次上传不能超过 %d MiB", maxUpload>>20,
	))
}
