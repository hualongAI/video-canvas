package response

import (
	"context"
	"time"

	"github.com/gin-gonic/gin"
)

// AwaitRuntimeResultForTest 暴露可注入心跳间隔的等待逻辑给外部测试包。
func AwaitRuntimeResultForTest[T any](
	ctx context.Context,
	writer gin.ResponseWriter,
	interval time.Duration,
	work func(context.Context) (T, error),
) RuntimeWaitResult[T] {
	return awaitRuntimeResult(ctx, writer, interval, work)
}
