package logger

import "context"

// HeaderPrivateContent 标记内部跨进程调用携带用户创作内容，接收方必须关闭全文日志采集。
const HeaderPrivateContent = "X-Private-Content"

const privateContentHeaderValue = "1"

// WithPrivateContent 标记当前请求链路包含本地运行时创作内容；标记会随 ctx 传给下游并跨内部进程传播。
func WithPrivateContent(ctx context.Context) context.Context {
	return with(ctx, func(s *state) {
		s.privateContent = true
	})
}

// PrivateContent 返回当前链路是否包含本地运行时创作内容。
func PrivateContent(ctx context.Context) bool {
	return from(ctx).privateContent
}
