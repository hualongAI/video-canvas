package pluginrunner_test

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"video-canvas/internal/config"
	"video-canvas/internal/pkg/logger"
	"video-canvas/internal/provider/pluginproto"
	"video-canvas/internal/provider/pluginrunner"
)

func runnerLog(t *testing.T) func() []map[string]any {
	t.Helper()
	path := filepath.Join(t.TempDir(), "runner.log")
	if err := logger.Init(config.Log{Level: "debug", Format: "json", Filename: path, MaxSize: 10, Service: "plugin-runner"}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(logger.Close)
	return func() []map[string]any {
		logger.Close()
		f, err := os.Open(path)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		var out []map[string]any
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			var m map[string]any
			_ = json.Unmarshal(sc.Bytes(), &m)
			out = append(out, m)
		}
		return out
	}
}

// 宿主调 runner 时把关联字段放进请求头，runner 记钩子失败时带上它们：同一个编号能在两个进程的日志里 grep 到。
func TestRunnerLogsHookFailureWithCorrelation(t *testing.T) {
	read := runnerLog(t)
	c := newClient(pluginrunner.Options{})
	ctx := logger.WithRequest(context.Background(), "req-9")
	ctx, _ = logger.BeginRun(ctx, logger.RunRef{Kind: "gen", ID: "a81b"})
	ctx, callID := logger.WithCall(ctx, "gen.submit")
	resp, err := c.Call(ctx, sha("nope"), "buildSubmitRequest", []json.RawMessage{json.RawMessage(`{}`)}, 0)
	if err != nil || resp.Error == nil || resp.Error.Code != pluginproto.CodeUnknownPlugin {
		t.Fatalf("应返回 unknown_plugin：%v %+v", err, resp)
	}
	var failed map[string]any
	for _, m := range read() {
		if m["msg"] == "钩子执行失败" {
			failed = m
		}
	}
	if failed == nil {
		t.Fatal("钩子失败应打一行 Warn")
	}
	want := map[string]any{"level": "warn", "service": "plugin-runner", "request_id": "req-9", "run_kind": "gen", "run_id": "a81b",
		"call_id": callID, "hook": "buildSubmitRequest", "code": pluginproto.CodeUnknownPlugin, "message": "runner 未装载该插件"}
	for k, v := range want {
		if failed[k] != v {
			t.Errorf("%s = %v，想要 %v（整行：%v）", k, failed[k], v, failed)
		}
	}
}

// TestRunnerPrivateContentHidesErrorMessage 验证隐私标记经请求头进入 runner 后，钩子错误原文不落 app.log。
func TestRunnerPrivateContentHidesErrorMessage(t *testing.T) {
	read := runnerLog(t)
	const privateMessage = "private-user-content-secret"
	code := `module.exports = {meta: {}, buildSubmitRequest: function(){ throw new Error("` + privateMessage + `"); }}`
	c := newClient(pluginrunner.Options{})
	loaded, err := c.Load(context.Background(), sha(code), code)
	if err != nil || !loaded.OK {
		t.Fatalf("装载失败：%v %+v", err, loaded)
	}
	ctx := logger.WithPrivateContent(context.Background())
	resp, err := c.Call(ctx, sha(code), "buildSubmitRequest", []json.RawMessage{json.RawMessage(`{}`)}, 0)
	if err != nil || resp.Error == nil {
		t.Fatalf("应返回钩子错误：%v %+v", err, resp)
	}

	raw, _ := json.Marshal(read())
	if strings.Contains(string(raw), privateMessage) {
		t.Fatalf("私密错误原文进入了 runner 日志：%s", raw)
	}
	for _, line := range read() {
		if line["msg"] == "钩子执行失败" {
			if _, exists := line["message"]; exists {
				t.Fatalf("私密请求的失败日志不应带 message：%v", line)
			}
			return
		}
	}
	t.Fatal("没找到钩子失败日志")
}
