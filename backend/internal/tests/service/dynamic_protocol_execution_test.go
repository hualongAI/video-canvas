package service_test

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"video-canvas/internal/config"
	"video-canvas/internal/provider"
	"video-canvas/internal/provider/modelcfg"
	"video-canvas/internal/provider/plugin"
	"video-canvas/internal/provider/pluginrunner"
	"video-canvas/internal/service"
	"video-canvas/internal/service/aiconfigfake"
	"video-canvas/plugins"
)

// Exercise discovery -> frozen credential -> real built-in JS -> HTTP wire,
// with no pre-registered models and no real provider or paid requests.
func TestDynamicGatewayProtocolsExecuteUnregisteredLongModel(t *testing.T) {
	for _, kind := range []string{modelcfg.KindImage, modelcfg.KindVideo, modelcfg.KindText} {
		t.Run(kind, func(t *testing.T) {
			ctx := context.Background()
			upstream := "New " + kind + " 模型 " + strings.Repeat("x", 140)
			var submits atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				if r.Header.Get("Authorization") != "Bearer sk-dynamic-owner-a" {
					t.Error("request did not use the frozen user's key")
				}
				if r.URL.Path == "/v1/models" {
					_ = json.NewEncoder(w).Encode(map[string]any{
						"data": []map[string]string{{"id": upstream}},
					})
					return
				}
				submits.Add(1)
				var body map[string]any
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
				}
				if body["model"] != upstream {
					t.Error("real model name was truncated or replaced by an alias")
				}
				expectedPath := map[string]string{
					"image": "/v1/images/generations", "video": "/v1/videos",
					"text": "/v1/chat/completions",
				}[kind]
				if r.URL.Path != expectedPath || r.Method != http.MethodPost {
					t.Errorf("wrong protocol: %s %s", r.Method, r.URL.Path)
				}
				switch kind {
				case modelcfg.KindImage:
					_, _ = w.Write([]byte(`{"data":[{"url":"https://cdn.example/result.png"}]}`))
				case modelcfg.KindVideo:
					_, _ = w.Write([]byte(`{"request_id":"video-request","status":"pending"}`))
				case modelcfg.KindText:
					_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"hello"}}],"usage":{"prompt_tokens":2,"completion_tokens":1}}`))
				}
			}))
			defer server.Close()

			repo := aiconfigfake.NewMemRepo()
			cfg := service.NewAIConfigService(repo, repo, repo, "test-only-master")
			runner := plugin.NewInProcessRunnerClient(pluginrunner.NewServer(pluginrunner.Options{}).Handler())
			executor := plugin.New(plugin.Options{
				Runner: runner, Codes: e2eCodes{repo}, Secrets: cfg, UseCallerKey: true,
				IPAllowed: func(net.IP) bool { return true },
			})
			pluginService := service.NewAIPluginService(repo, cfg, repo, plugin.NewPrechecker(runner), cfg)
			sources, err := plugins.Builtin()
			if err != nil {
				t.Fatal(err)
			}
			if _, err := pluginService.RegisterBuiltin(ctx, sources); err != nil {
				t.Fatal(err)
			}
			channels := service.NewAIChannelService(repo, cfg, cfg, executor, repo, cfg)
			if _, err := channels.Create(ctx, service.ChannelCreateInput{
				Key: "hualong-gateway", Name: "test", BaseURL: server.URL, Enabled: true, ActorID: 1,
			}); err != nil {
				t.Fatal(err)
			}
			gateway := service.NewUserGatewayService(&config.Gateway{
				BaseURL: server.URL, UserKeyEnabled: true,
			}, cfg, cfg)
			if err := gateway.StoreUserKey(ctx, 7, "sk-dynamic-owner-a"); err != nil {
				t.Fatal(err)
			}
			list, err := gateway.ListModelsForUser(ctx, 7, kind, cfg)
			if err != nil || len(list) != 1 || list[0].Label != upstream || len(list[0].Key) > 128 {
				t.Fatalf("discovery failed: list=%+v err=%v", list, err)
			}
			snap, err := gateway.ResolveModelSnapshot(ctx, 7, list[0].Key, "", cfg)
			if err != nil {
				t.Fatal(err)
			}
			// A later account setting change must not change this task's billing key.
			if err := gateway.StoreUserKey(ctx, 7, "sk-dynamic-owner-b"); err != nil {
				t.Fatal(err)
			}
			if err := gateway.ValidateUserModel(ctx, 7, snap); err != nil {
				t.Fatal(err)
			}
			result, err := executor.Submit(ctx, snap, provider.SubmitInput{
				Task:  provider.TaskRef{UserID: 7, UserSecretName: snap.UserSecretName},
				Input: map[string]any{"prompt": "hello"},
			})
			if err != nil || result == nil || submits.Load() != 1 {
				t.Fatalf("protocol execution failed: result=%+v err=%v requests=%d", result, err, submits.Load())
			}
		})
	}
}
