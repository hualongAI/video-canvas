package response

import (
	"context"
	"errors"
	"net/http"
	"runtime/debug"
	"time"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"

	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/pkg/logger"
	"video-canvas/internal/pkg/utils"
)

// RuntimeHeartbeatInterval 是长计算请求向代理链发送 JSON 空白心跳的间隔。
const RuntimeHeartbeatInterval = 15 * time.Second

// RuntimeWaitResult 是等待一次长计算的结果以及是否已经发送过心跳。
type RuntimeWaitResult[T any] struct {
	// Value 是 work 成功完成后的结果。
	Value T
	// Err 是 work 或心跳写入失败的原因。
	Err error
	// HeartbeatStarted 表示响应头已经提交，后续错误只能放在 HTTP 200 的 JSON envelope 中。
	HeartbeatStarted bool
}

type runtimeWaitDone[T any] struct {
	// value 是 work 成功完成后的结果。
	value T
	// err 是 work 返回的错误。
	err error
}

type heartbeatErrorBody struct {
	// Body 是普通响应 envelope，保证前端仍按同一套 code/msg 解析。
	Body
	// HTTPStatus 是原本应返回的 HTTP 状态；响应已 Flush 时仍固定为 200。
	HTTPStatus int `json:"http_status"`
}

// AwaitRuntimeResult 等待 work 完成，期间按固定间隔发送 JSON 合法空白并 Flush。
// work 只接收派生 context；调用方应在启动 work 前捕获用户和业务参数，不能传入 gin.Context。
func AwaitRuntimeResult[T any](
	ctx context.Context,
	writer gin.ResponseWriter,
	work func(context.Context) (T, error),
) RuntimeWaitResult[T] {
	return awaitRuntimeResult(ctx, writer, RuntimeHeartbeatInterval, work)
}

// awaitRuntimeResult 用可注入间隔实现等待，便于行为测试覆盖 Flush 和取消。
func awaitRuntimeResult[T any](
	ctx context.Context,
	writer gin.ResponseWriter,
	interval time.Duration,
	work func(context.Context) (T, error),
) RuntimeWaitResult[T] {
	if interval <= 0 {
		interval = RuntimeHeartbeatInterval
	}
	workCtx, cancel := context.WithCancel(ctx)
	done := make(chan runtimeWaitDone[T], 1)
	go func() {
		defer func() {
			if recover() != nil {
				// panic payload 可能含用户正文；只记录固定事件和堆栈，不把它或 err.Error 写日志。
				logger.Ctx(workCtx).Error("runtime work panic",
					zap.String("event", "runtime.work.panic"),
					zap.ByteString("stack", debug.Stack()),
				)
				done <- runtimeWaitDone[T]{err: errcode.ErrInternal}
			}
		}()
		value, err := work(workCtx)
		done <- runtimeWaitDone[T]{value: value, err: err}
	}()

	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	heartbeatStarted := false
	for {
		select {
		case result := <-done:
			cancel()
			return RuntimeWaitResult[T]{
				Value: result.value, Err: result.err, HeartbeatStarted: heartbeatStarted,
			}
		case <-ctx.Done():
			cancel()
			<-done
			return RuntimeWaitResult[T]{Err: ctx.Err(), HeartbeatStarted: heartbeatStarted}
		case <-ticker.C:
			if !heartbeatStarted {
				writer.Header().Set("Content-Type", "application/json; charset=utf-8")
				writer.Header().Set("Cache-Control", "private, no-store")
				writer.Header().Set("X-Accel-Buffering", "no")
				writer.WriteHeader(http.StatusOK)
			}
			if _, err := writer.Write([]byte(" \n")); err != nil {
				cancel()
				<-done
				return RuntimeWaitResult[T]{Err: err, HeartbeatStarted: true}
			}
			writer.Flush()
			heartbeatStarted = true
		}
	}
}

// FailAfterRuntimeHeartbeat 在响应已经 Flush 后写业务错误 JSON；HTTP 状态保持 200，
// 原状态放在 http_status 中供请求拦截器恢复 ApiError 语义。
func FailAfterRuntimeHeartbeat(c *gin.Context, err error) {
	businessError := normalizeRuntimeError(c, err)
	c.Abort()
	c.JSON(http.StatusOK, heartbeatErrorBody{
		Body: Body{
			Code: businessError.Code, Msg: businessError.Msg,
			RequestID: utils.GetRequestID(c),
		},
		HTTPStatus: businessError.HTTPStatus(),
	})
}

// normalizeRuntimeError 复用普通响应层的错误收敛规则。
func normalizeRuntimeError(c *gin.Context, err error) *errcode.Error {
	var businessError *errcode.Error
	if errors.As(err, &businessError) {
		return businessError
	}
	fields := []zap.Field{zap.String("path", c.Request.URL.Path)}
	if logger.PrivateContent(c.Request.Context()) {
		fields = append(fields, zap.String("error_type", "private_content_error"))
	} else {
		fields = append(fields, zap.Error(err))
	}
	logger.Ctx(c.Request.Context()).Error("internal error", fields...)
	return errcode.ErrInternal
}
