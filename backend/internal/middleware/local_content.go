package middleware

import (
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"

	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/pkg/logger"
	"video-canvas/internal/pkg/response"
)

// LocalContentPrivacy 给本地运行时请求打私密内容标记；router 只把它挂在 /local-runtime 分组。
func LocalContentPrivacy() gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Request = c.Request.WithContext(logger.WithPrivateContent(c.Request.Context()))
		c.Next()
	}
}

// LocalContentOnly 拒绝旧客户端把新创作写入数据库或磁盘，保留历史只读迁移。
func LocalContentOnly() gin.HandlerFunc {
	return func(c *gin.Context) {
		if c.Request.Method == http.MethodGet || c.Request.Method == http.MethodHead {
			c.Next()
			return
		}
		path := strings.TrimPrefix(c.Request.URL.Path, "/api/v1/")
		for _, resource := range []string{
			"canvas", "assets", "asset-folders", "asset-library", "conversations",
			"generation-tasks", "dramas", "drama-sources", "drama-segments",
			"drama-prompts", "marketing-projects", "marketing-rounds",
			"marketing-step-runs", "marketing-scripts", "agent",
			"admin/assistant/sessions", "virtual-humans", "virtual-human-images",
		} {
			if path == resource || strings.HasPrefix(path, resource+"/") {
				response.Fail(c, errcode.ErrForbidden.WithMsg("创作内容已改为本机保存，请刷新页面使用新版客户端"))
				c.Abort()
				return
			}
		}
		c.Next()
	}
}
