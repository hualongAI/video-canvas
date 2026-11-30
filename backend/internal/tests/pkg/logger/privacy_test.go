package logger_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"video-canvas/internal/pkg/logger"
)

// TestPrivateContentSuppressesPayload 验证私密上下文不写 payload，普通上下文仍正常记录。
func TestPrivateContentSuppressesPayload(t *testing.T) {
	_, readPayload := setup(t, true)
	logger.Payload(context.Background(), logger.PayloadRecord{
		CallID: "ordinary",
		Kind:   "http",
		Request: &logger.PayloadRequest{
			Body: `{"text":"普通请求"}`,
		},
	})
	logger.Payload(logger.WithPrivateContent(context.Background()), logger.PayloadRecord{
		CallID: "private",
		Kind:   "http",
		Request: &logger.PayloadRequest{
			Body: `{"text":"private-content-secret"}`,
		},
	})

	payload := readPayload()
	if len(payload) != 1 || payload[0]["call_id"] != "ordinary" {
		t.Fatalf("只应记录普通请求，实际：%v", payload)
	}
	raw, _ := json.Marshal(payload)
	if bytes.Contains(raw, []byte("private-content-secret")) {
		t.Fatal("私密正文不能写入 payload.log")
	}
}

// TestPrivateContentHeaderRoundTrip 验证内部跨进程请求头能传播并还原隐私标记。
func TestPrivateContentHeaderRoundTrip(t *testing.T) {
	ctx := logger.WithRequest(logger.WithPrivateContent(context.Background()), "req-private")
	header := http.Header{}
	logger.InjectHeaders(ctx, header)
	if got := header.Get(logger.HeaderPrivateContent); got != "1" {
		t.Fatalf("隐私标记头 = %q，想要 1", got)
	}

	restored := logger.FromHeaders(context.Background(), header)
	if !logger.PrivateContent(restored) {
		t.Fatal("接收方应还原隐私标记")
	}

	normalHeader := http.Header{}
	logger.InjectHeaders(context.Background(), normalHeader)
	if got := normalHeader.Get(logger.HeaderPrivateContent); got != "" {
		t.Fatalf("普通请求不应携带隐私标记：%q", got)
	}
	if logger.PrivateContent(logger.FromHeaders(context.Background(), normalHeader)) {
		t.Fatal("普通请求头不能误标为私密")
	}
}
