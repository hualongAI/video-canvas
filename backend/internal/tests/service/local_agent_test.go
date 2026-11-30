package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"video-canvas/internal/llmgateway"
	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/pkg/logger"
	"video-canvas/internal/provider"
	"video-canvas/internal/provider/modelcfg"
	"video-canvas/internal/service"
	"video-canvas/internal/stepkit"
	"video-canvas/internal/storyboard"
)

type localAgentIdentityFake struct {
	secretName    string
	valid         bool
	secrets       *localAgentSecretsFake
	credentialUse string
	credentialRef string
	snapshotCalls int
	validateCalls int
	validateErr   error
}

func (f *localAgentIdentityFake) SnapshotCredential(_ context.Context, _ uint64, usage, credentialRef string) (string, error) {
	f.snapshotCalls++
	f.credentialUse, f.credentialRef = usage, credentialRef
	return f.secretName, nil
}

func (f *localAgentIdentityFake) ResolveCredentialSecret(ctx context.Context, _ uint64, secretName string) (string, error) {
	if f.secrets == nil {
		return "sk-user", nil
	}
	return f.secrets.Get(ctx, secretName)
}

func (f *localAgentIdentityFake) ValidateUserModel(context.Context, uint64, *provider.Snapshot) error {
	f.validateCalls++
	if f.validateErr != nil {
		return f.validateErr
	}
	if f.valid {
		return nil
	}
	return provider.ErrModelUnavailable
}

type localAgentRegistryFake struct {
	snapshot      *provider.Snapshot
	snapshotErr   error
	snapshotCalls int
}

func (f *localAgentRegistryFake) ListModels(context.Context, string) ([]provider.ModelInfo, error) {
	return []provider.ModelInfo{{Key: f.snapshot.Model.Key, Kind: modelcfg.KindAgent}}, nil
}

func (f *localAgentRegistryFake) Snapshot(context.Context, string) (*provider.Snapshot, error) {
	f.snapshotCalls++
	copied := *f.snapshot
	return &copied, f.snapshotErr
}

type localAgentDynamicIdentityFake struct {
	*localAgentIdentityFake
	snapshot          *provider.Snapshot
	models            []provider.ModelInfo
	listCalls         int
	resolveCalls      int
	listKind          string
	listCredentialRef string
}

func (f *localAgentDynamicIdentityFake) ListModelsForUser(_ context.Context, _ uint64, kind string, _ provider.Registry, credentialID ...string) ([]provider.ModelInfo, error) {
	f.listCalls++
	f.listKind = kind
	if len(credentialID) > 0 {
		f.listCredentialRef = credentialID[0]
	}
	return append([]provider.ModelInfo(nil), f.models...), nil
}

func (f *localAgentDynamicIdentityFake) ResolveModelSnapshot(ctx context.Context, userID uint64, modelKey, credentialRef string, registry provider.Registry) (*provider.Snapshot, error) {
	f.resolveCalls++
	if _, err := registry.Snapshot(ctx, modelKey); err != nil && !errors.Is(err, provider.ErrModelUnavailable) {
		return nil, err
	}
	copied := *f.snapshot
	copied.UserID = userID
	secretName, err := f.SnapshotCredential(ctx, userID, model.HualongUsageText, credentialRef)
	if err != nil {
		return nil, err
	}
	copied.UserSecretName = secretName
	return &copied, nil
}

type localAgentSecretsFake struct {
	mu   sync.Mutex
	name string
	err  error
}

func (f *localAgentSecretsFake) Get(_ context.Context, name string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.name = name
	if f.err != nil {
		return "", f.err
	}
	return "sk-user", nil
}

type localAgentStreamerFake struct {
	mu       sync.Mutex
	replies  []string
	targets  []llmgateway.Target
	requests []llmgateway.Request
	run      func(context.Context, llmgateway.Target, llmgateway.Request, func(llmgateway.Event)) (*llmgateway.Result, error)
	started  chan struct{}
	once     sync.Once
}

type localAgentWebFake struct {
	searchQuery string
	fetchURL    string
	private     bool
}

func (f *localAgentWebFake) Search(ctx context.Context, query string, _ int) (*provider.WebSearchResponse, error) {
	f.searchQuery = query
	f.private = logger.PrivateContent(ctx)
	return &provider.WebSearchResponse{
		Provider: "test",
		Results:  []provider.WebSearchResult{{Title: "华龙", URL: "https://example.com", Snippet: "结果"}},
	}, nil
}

func (f *localAgentWebFake) Fetch(ctx context.Context, rawURL string, _ int) (*provider.WebPage, error) {
	f.fetchURL = rawURL
	f.private = f.private || logger.PrivateContent(ctx)
	return &provider.WebPage{URL: rawURL, Title: "示例", Text: "网页正文"}, nil
}

func (f *localAgentStreamerFake) Stream(ctx context.Context, target llmgateway.Target, req llmgateway.Request, emit func(llmgateway.Event)) (*llmgateway.Result, error) {
	f.mu.Lock()
	f.targets = append(f.targets, target)
	f.requests = append(f.requests, req)
	run := f.run
	text := ""
	if len(f.replies) > 0 {
		text = f.replies[0]
		f.replies = f.replies[1:]
	}
	f.mu.Unlock()
	if f.started != nil {
		f.once.Do(func() { close(f.started) })
	}
	if run != nil {
		return run(ctx, target, req, emit)
	}
	return &llmgateway.Result{Text: text, Usage: llmgateway.Usage{InputTokens: 8, OutputTokens: 4}}, nil
}

func (f *localAgentStreamerFake) calls() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.targets)
}

func (f *localAgentStreamerFake) lastRequest() llmgateway.Request {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.requests) == 0 {
		return llmgateway.Request{}
	}
	return f.requests[len(f.requests)-1]
}

func (f *localAgentStreamerFake) promptTexts() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]string, 0, len(f.requests))
	for _, request := range f.requests {
		for _, message := range request.Messages {
			out = append(out, message.Text)
			for _, part := range message.Parts {
				out = append(out, part.Text)
			}
		}
	}
	return out
}

func newLocalAgentEnv(t *testing.T, replies ...string) (*service.LocalAgentService, *localRuntimeRepoFake, *localAgentIdentityFake, *localAgentSecretsFake, *localAgentStreamerFake) {
	t.Helper()
	snap := &provider.Snapshot{
		Model: provider.ModelSnapshot{
			Key: "agent-1", Kind: modelcfg.KindAgent, UpstreamModel: "upstream-agent",
			Capabilities: modelcfg.Capabilities{Vision: true},
		},
		Channel: provider.ChannelSnapshot{Key: "channel-1", BaseURL: "https://gateway.example"},
	}
	secrets := &localAgentSecretsFake{}
	identity := &localAgentIdentityFake{
		secretName: provider.UserGatewayVersionedSecretName(7, "sk-user"),
		valid:      true, secrets: secrets,
	}
	streamer := &localAgentStreamerFake{replies: append([]string(nil), replies...)}
	repo := newLocalRuntimeRepoFake()
	svc, err := service.NewLocalAgentService(service.LocalAgentDeps{
		Models: &localAgentRegistryFake{snapshot: snap}, Identity: identity,
		Streamer: streamer, Repo: repo,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(svc.Close)
	return svc, repo, identity, secrets, streamer
}

func newLocalAgentServiceForTest(t *testing.T, repo *localRuntimeRepoFake, streamer *localAgentStreamerFake, mutate func(*service.LocalAgentDeps)) (*service.LocalAgentService, *localAgentSecretsFake) {
	t.Helper()
	snap := &provider.Snapshot{
		Model: provider.ModelSnapshot{
			Key: "agent-1", Kind: modelcfg.KindAgent, UpstreamModel: "upstream-agent",
			Capabilities: modelcfg.Capabilities{Vision: true},
		},
		Channel: provider.ChannelSnapshot{Key: "channel-1", BaseURL: "https://gateway.example"},
	}
	identity := &localAgentIdentityFake{
		secretName: provider.UserGatewayVersionedSecretName(7, "sk-user"),
		valid:      true,
	}
	secrets := &localAgentSecretsFake{}
	identity.secrets = secrets
	svc := newLocalAgentServiceWithModelsForTest(t, repo, streamer, &localAgentRegistryFake{snapshot: snap}, identity, mutate)
	return svc, secrets
}

func newLocalAgentServiceWithModelsForTest(t *testing.T, repo *localRuntimeRepoFake, streamer *localAgentStreamerFake, models provider.Registry, identity service.LocalRuntimeIdentity, mutate func(*service.LocalAgentDeps)) *service.LocalAgentService {
	t.Helper()
	deps := service.LocalAgentDeps{
		Models: models, Identity: identity,
		Streamer: streamer, Repo: repo,
		CleanupInterval: 5 * time.Millisecond,
	}
	if mutate != nil {
		mutate(&deps)
	}
	svc, err := service.NewLocalAgentService(deps)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(svc.Close)
	return svc
}

func localAgentChatReq(message string) *model.LocalAgentExecuteReq {
	return &model.LocalAgentExecuteReq{
		Action: "agent.chat",
		Input:  map[string]any{"message": message},
	}
}

func TestLocalAgentChatUsesUserKeyAndIdempotency(t *testing.T) {
	svc, repo, identity, secrets, streamer := newLocalAgentEnv(t, "这是本机历史里的真实回复")
	identity.secretName = "hcred:v2:user:7:text"
	req := &model.LocalAgentExecuteReq{
		Action:        "agent.chat",
		CredentialRef: "cred-text",
		Input: map[string]any{
			"messages": []any{
				map[string]any{"role": "user", "content": "上一轮"},
				map[string]any{"role": "assistant", "content": "上一轮回复"},
				map[string]any{"role": "user", "content": "继续"},
			},
		},
	}
	first, err := svc.Execute(context.Background(), 7, "same-key", req)
	if err != nil {
		t.Fatal(err)
	}
	second, err := svc.Execute(context.Background(), 7, "same-key", req)
	if err != nil {
		t.Fatal(err)
	}
	if first.ID != second.ID || streamer.calls() != 1 {
		t.Fatalf("同幂等键应复用结果：first=%s second=%s calls=%d", first.ID, second.ID, streamer.calls())
	}
	if secrets.name != "hcred:v2:user:7:text" {
		t.Fatalf("必须读取冻结的用户 Key：%q", secrets.name)
	}
	if identity.credentialUse != model.HualongUsageText || identity.credentialRef != "cred-text" {
		t.Fatalf("应按文字用途冻结 credential_ref：usage=%q ref=%q", identity.credentialUse, identity.credentialRef)
	}
	result := first.Result.(map[string]any)
	if result["text"] != "这是本机历史里的真实回复" {
		t.Fatalf("未返回真实模型文本：%+v", result)
	}
	raw, _ := json.Marshal(repo.snapshot())
	if strings.Contains(string(raw), "上一轮") || strings.Contains(string(raw), "真实回复") {
		t.Fatalf("最小回执不能保存隐私上下文或输出：%s", raw)
	}
}

func TestLocalAgentDynamicIdentityAutoSelectsFirstAndPreservesFullUpstreamModel(t *testing.T) {
	upstream := "provider/full-agent-upstream-" + strings.Repeat("y", 260)
	shortKey := "agent-short-hash"
	base := &localAgentIdentityFake{
		valid:      true,
		secretName: provider.UserGatewayVersionedSecretName(7, "sk-user"),
	}
	dynamic := &localAgentDynamicIdentityFake{
		localAgentIdentityFake: base,
		models: []provider.ModelInfo{{
			Key: shortKey, Kind: modelcfg.KindAgent, Label: upstream,
		}},
		snapshot: &provider.Snapshot{
			Model: provider.ModelSnapshot{
				Key: shortKey, Kind: modelcfg.KindAgent, UpstreamModel: upstream,
				Capabilities: modelcfg.Capabilities{Vision: true},
			},
			Channel: provider.ChannelSnapshot{Key: "channel-1", BaseURL: "https://gateway.example"},
		},
	}
	registry := &localAgentRegistryFake{
		snapshot:    dynamic.snapshot,
		snapshotErr: provider.ErrModelUnavailable,
	}
	repo := newLocalRuntimeRepoFake()
	streamer := &localAgentStreamerFake{replies: []string{"动态模型回复"}}
	svc := newLocalAgentServiceWithModelsForTest(t, repo, streamer, registry, dynamic, nil)

	req := localAgentChatReq("使用动态模型")
	req.CredentialRef = "cred-text-dynamic"
	response, err := svc.Execute(context.Background(), 7, "dynamic-agent", req)
	if err != nil {
		t.Fatalf("动态 Agent 执行失败：%v", err)
	}
	if response.Model != shortKey {
		t.Fatalf("响应应保留短模型引用：%q", response.Model)
	}
	if streamer.calls() != 1 {
		t.Fatalf("动态 Agent 应调用 streamer 一次：%d", streamer.calls())
	}
	streamer.mu.Lock()
	targets := append([]llmgateway.Target(nil), streamer.targets...)
	streamer.mu.Unlock()
	if len(targets) != 1 || targets[0].UpstreamModel != upstream || len(targets[0].UpstreamModel) <= 128 {
		t.Fatalf("streamer 未收到完整上游模型名：%+v", targets)
	}
	if dynamic.listCalls != 1 || dynamic.listKind != modelcfg.KindAgent || dynamic.listCredentialRef != "cred-text-dynamic" {
		t.Fatalf("空模型请求未使用用户模型目录：calls=%d kind=%q ref=%q",
			dynamic.listCalls, dynamic.listKind, dynamic.listCredentialRef)
	}
	if dynamic.resolveCalls != 1 || base.snapshotCalls != 1 || base.validateCalls != 1 {
		t.Fatalf("解析、冻结、校验次数错误：resolve=%d freeze=%d validate=%d",
			dynamic.resolveCalls, base.snapshotCalls, base.validateCalls)
	}
	if registry.snapshotCalls != 1 {
		t.Fatalf("动态解析内部应只尝试一次 Registry 快照：%d", registry.snapshotCalls)
	}
}

func TestLocalAgentDynamicIdentityPermissionFailureSkipsStreamer(t *testing.T) {
	const shortKey = "denied-agent-hash"
	base := &localAgentIdentityFake{
		valid:       true,
		validateErr: provider.ErrModelUnavailable,
		secretName:  provider.UserGatewayVersionedSecretName(7, "sk-user"),
	}
	dynamic := &localAgentDynamicIdentityFake{
		localAgentIdentityFake: base,
		snapshot: &provider.Snapshot{
			Model: provider.ModelSnapshot{
				Key: shortKey, Kind: modelcfg.KindAgent, UpstreamModel: "provider/denied-agent",
			},
			Channel: provider.ChannelSnapshot{Key: "channel-1", BaseURL: "https://gateway.example"},
		},
	}
	registry := &localAgentRegistryFake{
		snapshot:    dynamic.snapshot,
		snapshotErr: provider.ErrModelUnavailable,
	}
	streamer := &localAgentStreamerFake{}
	svc := newLocalAgentServiceWithModelsForTest(t, newLocalRuntimeRepoFake(), streamer, registry, dynamic, nil)
	req := localAgentChatReq("无权执行")
	req.ModelKey = shortKey

	_, err := svc.Execute(context.Background(), 7, "dynamic-agent-denied", req)
	if localAgentBusinessCode(err) != errcode.ErrAgentModelNA.Code {
		t.Fatalf("无权限动态 Agent 必须拒绝：%v", err)
	}
	if streamer.calls() != 0 {
		t.Fatalf("无权限模型不得调用 streamer：%d", streamer.calls())
	}
	if base.snapshotCalls != 1 || base.validateCalls != 1 {
		t.Fatalf("失败前应只冻结和校验一次：freeze=%d validate=%d", base.snapshotCalls, base.validateCalls)
	}
}

func TestLocalAgentToolsAndToolHistoryProtocol(t *testing.T) {
	svc, _, _, _, streamer := newLocalAgentEnv(t, "工具已执行")
	req := &model.LocalAgentExecuteReq{
		Action: "agent.chat",
		Input: map[string]any{
			"messages": []any{
				map[string]any{"role": "user", "content": "读取画布"},
				map[string]any{
					"role":    "assistant",
					"content": "",
					"tool_calls": []any{map[string]any{
						"id": "call-1", "type": "function",
						"function": map[string]any{"name": "canvas_get_state", "arguments": `{"nodeIds":["n1"]}`},
					}},
				},
				map[string]any{"role": "tool", "tool_call_id": "call-1", "content": `{"nodes":[{"id":"n1"}]}`},
			},
			"images": []any{"data:image/png;base64,aGVsbG8="},
			"tools": []any{map[string]any{
				"name": "canvas_get_state", "description": "读取本地画布",
				"parameters": map[string]any{
					"type": "object", "properties": map[string]any{"nodeIds": map[string]any{"type": "array"}},
				},
			}},
		},
	}
	if _, err := svc.Execute(context.Background(), 7, "tools-key", req); err != nil {
		t.Fatalf("Tools 协议请求失败：%v", err)
	}
	sent := streamer.lastRequest()
	if len(sent.Tools) != 1 || sent.Tools[0].Name != "canvas_get_state" || len(sent.Tools[0].Parameters) == 0 {
		t.Fatalf("工具声明未转发：%+v", sent.Tools)
	}
	if len(sent.Messages) != 4 || len(sent.Messages[1].ToolCalls) != 1 ||
		sent.Messages[1].ToolCalls[0].ID != "call-1" || sent.Messages[2].ToolCallID != "call-1" {
		t.Fatalf("assistant/tool 历史未按协议还原：%+v", sent.Messages)
	}
	user := sent.Messages[len(sent.Messages)-1]
	if user.Role != llmgateway.RoleUser || len(user.Parts) != 2 || user.Parts[1].ImageURL == "" {
		t.Fatalf("工具图片应附在工具结果之后：%+v", user)
	}
}

func TestLocalAgentRejectsActionBeforeWritingReceipt(t *testing.T) {
	repo := newLocalRuntimeRepoFake()
	streamer := &localAgentStreamerFake{}
	svc, _ := newLocalAgentServiceForTest(t, repo, streamer, nil)
	_, err := svc.Execute(context.Background(), 7, "canary-key", &model.LocalAgentExecuteReq{
		Action: "SECRET_CANARY", Input: map[string]any{"message": "must-not-persist"},
	})
	if localAgentBusinessCode(err) != errcode.ErrInvalidParams.Code {
		t.Fatalf("未知 action 必须在 SQL 前拒绝：%v", err)
	}
	if len(repo.snapshot()) != 0 || streamer.calls() != 0 {
		t.Fatalf("未知 action 不能创建回执或调用模型：rows=%+v calls=%d", repo.snapshot(), streamer.calls())
	}
}

func TestLocalAgentReadonlyToolWhitelist(t *testing.T) {
	repo := newLocalRuntimeRepoFake()
	streamer := &localAgentStreamerFake{}
	svc, _ := newLocalAgentServiceForTest(t, repo, streamer, nil)
	web := &localAgentWebFake{}
	svc.SetReadonlyTools(service.LocalAgentReadonlyTools{
		Web: web,
		SkillSearch: func(context.Context, string) (any, error) {
			return []map[string]any{{"name": "demo", "title": "演示"}}, nil
		},
		SkillRead: func(_ context.Context, name, file string) (any, error) {
			return map[string]any{"name": name, "file": file, "body": "技能正文"}, nil
		},
	})
	toolReq := func(name string, args map[string]any) *model.LocalAgentExecuteReq {
		return &model.LocalAgentExecuteReq{
			Action: "agent.tool",
			Input:  map[string]any{"name": name, "args": args, "session_id": "s1", "canvas_id": "c1", "mode": "all"},
		}
	}
	resp, err := svc.Execute(context.Background(), 7, "tool-skill-search", toolReq("skill_search", map[string]any{"query": "演示"}))
	if err != nil || resp.Status != "succeeded" {
		t.Fatalf("skill_search 失败：resp=%+v err=%v", resp, err)
	}
	resp, err = svc.Execute(context.Background(), 7, "tool-skill-read", toolReq("skill_read", map[string]any{"name": "demo", "file": "guide.md"}))
	if err != nil || resp.Result.(map[string]any)["data"] == nil {
		t.Fatalf("skill_read 失败：resp=%+v err=%v", resp, err)
	}
	privateContext := logger.WithPrivateContent(context.Background())
	resp, err = svc.Execute(privateContext, 7, "tool-web-search", toolReq("web_search", map[string]any{"query": "华龙 API"}))
	if err != nil || web.searchQuery != "华龙 API" {
		t.Fatalf("web_search 失败：resp=%+v err=%v query=%q", resp, err, web.searchQuery)
	}
	if !web.private {
		t.Fatal("只读联网工具丢失 private-content 标记")
	}
	resp, err = svc.Execute(privateContext, 7, "tool-web-fetch", toolReq("web_fetch", map[string]any{"url": "https://example.com"}))
	if err != nil || web.fetchURL != "https://example.com" {
		t.Fatalf("web_fetch 失败：resp=%+v err=%v url=%q", resp, err, web.fetchURL)
	}
	_, err = svc.Execute(context.Background(), 7, "tool-not-allowed", toolReq("shell_exec", map[string]any{}))
	if localAgentBusinessCode(err) != errcode.ErrInvalidParams.Code {
		t.Fatalf("非白名单工具应明确拒绝：%v", err)
	}
	if streamer.calls() != 0 {
		t.Fatalf("只读工具动作不能调用对话模型：%d", streamer.calls())
	}
	raw, _ := json.Marshal(repo.snapshot())
	for _, canary := range []string{"华龙 API", "https://example.com", "技能正文"} {
		if strings.Contains(string(raw), canary) {
			t.Fatalf("只读工具回执泄露请求或结果：%s", raw)
		}
	}
}

func TestLocalAgentStoryboardReturnsValidatedShots(t *testing.T) {
	output, err := json.Marshal(map[string]any{
		"shots": []map[string]any{{
			"scene": "雨夜街道，主角撑伞回头", "shot": "中景", "camera": "跟",
			"action": "主角停下并回头", "dialogue": "OS：她来了。", "duration": 3.5,
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	svc, _, _, _, _ := newLocalAgentEnv(t, string(output))
	resp, err := svc.Execute(context.Background(), 7, "storyboard-key", &model.LocalAgentExecuteReq{
		Action: "storyboard.split",
		Input:  map[string]any{"script": "雨夜，主角撑伞停下，回头看见远处的人。"},
	})
	if err != nil {
		t.Fatal(err)
	}
	result := resp.Result.(map[string]any)
	shots, ok := result["shots"].([]storyboard.Shot)
	if !ok || len(shots) != 1 {
		t.Fatalf("未返回结构化镜头：%#v", result)
	}
}

func TestLocalAgentMarketingFactsRunsStructuredStep(t *testing.T) {
	output := `{"name":"测试面霜","category":"护肤","anchors":["白色瓶身"],"selling_points":[{"text":"清爽","proof":"质地展示","source":"description"}],"prohibited":["不编造功效"],"audience":"通勤人群","cta":"立即体验"}`
	svc, _, _, _, _ := newLocalAgentEnv(t, output)
	resp, err := svc.Execute(context.Background(), 7, "facts-key", &model.LocalAgentExecuteReq{
		Action: "marketing.facts",
		Input: map[string]any{
			"settings": map[string]any{"platform": "douyin", "language": "zh", "duration": 15, "description": "清爽"},
			"images":   []any{"data:image/png;base64,aGVsbG8="},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	result := resp.Result.(map[string]any)
	if result["step"] != "facts" || result["output"] == nil {
		t.Fatalf("未返回事实卡结构化结果：%+v", result)
	}
}

func TestLocalAgentDramaPromptBodyReachesModelRequest(t *testing.T) {
	svc, _, _, _, streamer := newLocalAgentEnv(t, "not-json", "not-json", "not-json", "not-json")
	run := func(key, body string) {
		_, _ = svc.Execute(context.Background(), 7, key, &model.LocalAgentExecuteReq{
			Action: "drama.job",
			Input: map[string]any{
				"step":        "analyze",
				"prompt_body": body,
				"episodes":    []any{map[string]any{"no": 1, "source": "雨夜"}},
			},
		})
	}
	run("drama-body-a", "CUSTOM_DRAMA_BODY_A")
	run("drama-body-b", "CUSTOM_DRAMA_BODY_B")
	texts := streamer.promptTexts()
	if !containsText(texts, "CUSTOM_DRAMA_BODY_A") || !containsText(texts, "CUSTOM_DRAMA_BODY_B") {
		t.Fatalf("短剧自定义正文未进入模型请求：%v", texts)
	}
	if !containsDifferent(texts, "CUSTOM_DRAMA_BODY_A", "CUSTOM_DRAMA_BODY_B") {
		t.Fatal("两个不同短剧正文没有形成不同请求")
	}
}

func TestLocalAgentDramaSkillPromptResolvesPinnedVersion(t *testing.T) {
	svc, _, _, _, streamer := newLocalAgentEnv(t, "not-json", "not-json")
	resolvedVersion := 0
	svc.SetReadonlyTools(service.LocalAgentReadonlyTools{
		SkillMethod: func(_ context.Context, name string, version, _ int) (*stepkit.SkillText, error) {
			if name != "drama-method" {
				t.Fatalf("name=%q", name)
			}
			resolvedVersion = version
			return &stepkit.SkillText{Name: name, Version: version, Body: "DRAMA_PINNED_SKILL_BODY"}, nil
		},
	})
	_, _ = svc.Execute(context.Background(), 7, "drama-skill-pinned", &model.LocalAgentExecuteReq{
		Action: "drama.job",
		Input: map[string]any{
			"step":        "analyze",
			"prompt_body": "DRAMA_ACTIVE_VERSION_WRONG_BODY",
			"prompt_binding": map[string]any{
				"step": "adapt", "source": "skill", "skill_name": "drama-method", "version": float64(4),
			},
			"episodes": []any{map[string]any{"no": 1}},
		},
	})
	if resolvedVersion != 4 || !containsText(streamer.promptTexts(), "DRAMA_PINNED_SKILL_BODY") {
		t.Fatalf("短剧技能正文未按钉死版本解析：version=%d texts=%v", resolvedVersion, streamer.promptTexts())
	}
	if containsText(streamer.promptTexts(), "DRAMA_ACTIVE_VERSION_WRONG_BODY") {
		t.Fatal("短剧版本不一致的前端正文不能进入模型请求")
	}
}

func TestLocalAgentMarketingMethodBodyAndEffectiveBinding(t *testing.T) {
	svc, _, _, _, streamer := newLocalAgentEnv(t, "not-json", "not-json", "not-json", "not-json")
	resolvedStep := ""
	svc.SetEffectiveMethodResolver(func(_ context.Context, stepKey string) (stepkit.Method, error) {
		resolvedStep = stepKey
		return stepkit.Method{Source: stepkit.SourceSkill, Body: "EFFECTIVE_SERVER_METHOD"}, nil
	})
	baseInput := func() map[string]any {
		return map[string]any{
			"settings": map[string]any{"platform": "douyin", "language": "zh", "duration": float64(15)},
			"images":   []any{"data:image/png;base64,aGVsbG8="},
		}
	}
	inputA := baseInput()
	inputA["method_body"] = "MARKETING_METHOD_BODY_A"
	_, _ = svc.Execute(context.Background(), 7, "method-a", &model.LocalAgentExecuteReq{Action: "marketing.facts", Input: inputA})
	if !containsText(streamer.promptTexts(), "MARKETING_METHOD_BODY_A") {
		t.Fatalf("method_body 未进入模型请求：%v", streamer.promptTexts())
	}
	inputB := baseInput()
	inputB["method_body"] = "MARKETING_METHOD_BODY_B"
	_, _ = svc.Execute(context.Background(), 7, "method-b", &model.LocalAgentExecuteReq{Action: "marketing.facts", Input: inputB})
	if !containsDifferent(streamer.promptTexts(), "MARKETING_METHOD_BODY_A", "MARKETING_METHOD_BODY_B") {
		t.Fatal("两个不同营销技能正文没有形成不同模型请求")
	}

	input := baseInput()
	input["method_binding"] = map[string]any{
		"step_key": "marketing.facts", "source": "unknown", "resolve_effective": true,
	}
	_, _ = svc.Execute(context.Background(), 7, "method-effective", &model.LocalAgentExecuteReq{Action: "marketing.facts", Input: input})
	if resolvedStep != "marketing.facts" || !containsText(streamer.promptTexts(), "EFFECTIVE_SERVER_METHOD") {
		t.Fatalf("effective binding 未由服务端解析：step=%q texts=%v", resolvedStep, streamer.promptTexts())
	}
}

func TestLocalAgentMarketingPinnedSkillVersion(t *testing.T) {
	svc, _, _, _, streamer := newLocalAgentEnv(t, "not-json", "not-json")
	requestedVersion := 0
	svc.SetReadonlyTools(service.LocalAgentReadonlyTools{
		SkillMethod: func(_ context.Context, name string, version, _ int) (*stepkit.SkillText, error) {
			if name != "demo-skill" {
				t.Fatalf("skill name=%q", name)
			}
			requestedVersion = version
			return &stepkit.SkillText{Name: name, Title: "演示", Version: version, Body: "PINNED_SKILL_BODY"}, nil
		},
	})
	input := map[string]any{
		"settings":    map[string]any{"platform": "douyin", "language": "zh", "duration": float64(15)},
		"images":      []any{"data:image/png;base64,aGVsbG8="},
		"method_body": "ACTIVE_VERSION_WRONG_BODY",
		"method_binding": map[string]any{
			"step_key": "marketing.facts", "source": "skill", "resolve_body": true,
			"skill_name": "demo-skill", "version": float64(7),
		},
	}
	_, _ = svc.Execute(context.Background(), 7, "method-pinned", &model.LocalAgentExecuteReq{Action: "marketing.facts", Input: input})
	if requestedVersion != 7 || !containsText(streamer.promptTexts(), "PINNED_SKILL_BODY") {
		t.Fatalf("未按钉死版本读取技能：version=%d texts=%v", requestedVersion, streamer.promptTexts())
	}
	if containsText(streamer.promptTexts(), "ACTIVE_VERSION_WRONG_BODY") {
		t.Fatal("版本不一致的前端正文不能进入模型请求")
	}
}

func containsText(values []string, needle string) bool {
	for _, value := range values {
		if strings.Contains(value, needle) {
			return true
		}
	}
	return false
}

func containsDifferent(values []string, left, right string) bool {
	hasLeft, hasRight := false, false
	for _, value := range values {
		hasLeft = hasLeft || strings.Contains(value, left)
		hasRight = hasRight || strings.Contains(value, right)
	}
	return hasLeft && hasRight
}

func TestLocalAgentIdempotencyReceiptSurvivesRestart(t *testing.T) {
	repo := newLocalRuntimeRepoFake()
	streamer := &localAgentStreamerFake{replies: []string{"first-result"}}
	first, _ := newLocalAgentServiceForTest(t, repo, streamer, nil)
	response, err := first.Execute(context.Background(), 7, "restart-key", localAgentChatReq("hello"))
	if err != nil || response == nil {
		t.Fatalf("首次执行失败：resp=%+v err=%v", response, err)
	}
	first.Close()

	if rows := repo.snapshot(); len(rows) != 1 {
		t.Fatalf("首次执行后应有最小回执：%+v", rows)
	}
	second, _ := newLocalAgentServiceForTest(t, repo, streamer, nil)
	_, err = second.Execute(context.Background(), 7, "restart-key", localAgentChatReq("hello"))
	if localAgentBusinessCode(err) != errcode.ErrAgentUnavailable.Code {
		t.Fatalf("重启后同一键必须返回明确恢复错误：%v", err)
	}
	if streamer.calls() != 1 {
		t.Fatalf("重启后不能再次调用模型：calls=%d", streamer.calls())
	}
	rows := repo.snapshot()
	if len(rows) != 1 || rows[0].Status != model.LocalRuntimeTaskUnknown {
		t.Fatalf("应保留 unknown 最小回执：%+v", rows)
	}
}

func TestLocalAgentExpiredCacheNeverRecharges(t *testing.T) {
	repo := newLocalRuntimeRepoFake()
	streamer := &localAgentStreamerFake{replies: []string{"cached-result"}}
	svc, _ := newLocalAgentServiceForTest(t, repo, streamer, func(deps *service.LocalAgentDeps) {
		deps.CacheTTL = 10 * time.Millisecond
		deps.CleanupInterval = 5 * time.Millisecond
	})
	req := localAgentChatReq("expire")
	if _, err := svc.Execute(context.Background(), 7, "expire-key", req); err != nil {
		t.Fatalf("首次执行失败：%v", err)
	}
	deadline := time.Now().Add(time.Second)
	var err error
	for time.Now().Before(deadline) {
		_, err = svc.Execute(context.Background(), 7, "expire-key", req)
		if localAgentBusinessCode(err) == errcode.ErrAgentUnavailable.Code {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if localAgentBusinessCode(err) != errcode.ErrAgentUnavailable.Code {
		t.Fatalf("TTL 后应返回恢复错误：%v", err)
	}
	if streamer.calls() != 1 {
		t.Fatalf("TTL 过期不能重新计费：calls=%d", streamer.calls())
	}
}

func TestLocalAgentPerUserConcurrencyLimit(t *testing.T) {
	repo := newLocalRuntimeRepoFake()
	started := make(chan struct{})
	streamer := &localAgentStreamerFake{started: started}
	streamer.run = func(ctx context.Context, _ llmgateway.Target, _ llmgateway.Request, _ func(llmgateway.Event)) (*llmgateway.Result, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	svc, _ := newLocalAgentServiceForTest(t, repo, streamer, func(deps *service.LocalAgentDeps) {
		deps.MaxConcurrentPerUser = 1
		deps.MaxConcurrent = 1
	})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, err := svc.Execute(ctx, 7, "concurrent-1", localAgentChatReq("one"))
		done <- err
	}()
	<-started
	_, err := svc.Execute(context.Background(), 7, "concurrent-2", localAgentChatReq("two"))
	if localAgentBusinessCode(err) != errcode.ErrTooManyReqs.Code {
		t.Fatalf("单用户并发超限应拒绝：%v", err)
	}
	_, err = svc.Execute(context.Background(), 8, "concurrent-other", localAgentChatReq("other"))
	if localAgentBusinessCode(err) != errcode.ErrTooManyReqs.Code {
		t.Fatalf("全局并发超限应拒绝其他用户：%v", err)
	}
	cancel()
	<-done
	if streamer.calls() != 1 {
		t.Fatalf("超限请求不能调用模型：calls=%d", streamer.calls())
	}
}

func TestLocalAgentRequestAndOutputMemoryLimits(t *testing.T) {
	repo := newLocalRuntimeRepoFake()
	streamer := &localAgentStreamerFake{}
	svc, _ := newLocalAgentServiceForTest(t, repo, streamer, func(deps *service.LocalAgentDeps) {
		deps.MaxRequestBytes = 128
	})
	_, err := svc.Execute(context.Background(), 7, "request-large", localAgentChatReq(strings.Repeat("x", 256)))
	if localAgentBusinessCode(err) != errcode.ErrInvalidParams.Code || streamer.calls() != 0 {
		t.Fatalf("请求体超限必须在模型调用前拒绝：err=%v calls=%d", err, streamer.calls())
	}
	if len(repo.snapshot()) != 0 {
		t.Fatal("请求体超限不应创建回执")
	}

	streamer.run = func(_ context.Context, _ llmgateway.Target, _ llmgateway.Request, emit func(llmgateway.Event)) (*llmgateway.Result, error) {
		emit(llmgateway.Event{Type: llmgateway.EventText, Text: strings.Repeat("y", 512)})
		return &llmgateway.Result{Text: "small"}, nil
	}
	streamer.started = nil
	outputSvc, _ := newLocalAgentServiceForTest(t, newLocalRuntimeRepoFake(), streamer, func(deps *service.LocalAgentDeps) {
		deps.MaxResultBytes = 128
	})
	_, err = outputSvc.Execute(context.Background(), 7, "output-large", localAgentChatReq("draw"))
	if localAgentBusinessCode(err) != errcode.ErrAgentUnavailable.Code {
		t.Fatalf("流式输出超限应明确失败：%v", err)
	}
	_, err = outputSvc.Execute(context.Background(), 7, "output-large", localAgentChatReq("draw"))
	if localAgentBusinessCode(err) != errcode.ErrAgentUnavailable.Code {
		t.Fatalf("输出超限后同键应返回恢复错误：%v", err)
	}
	if streamer.calls() != 1 {
		t.Fatalf("输出超限只调用一次模型：calls=%d", streamer.calls())
	}
}

func TestLocalAgentGlobalCacheMemoryBudget(t *testing.T) {
	repo := newLocalRuntimeRepoFake()
	streamer := &localAgentStreamerFake{}
	svc, _ := newLocalAgentServiceForTest(t, repo, streamer, func(deps *service.LocalAgentDeps) {
		deps.MaxResultBytes = 400
		deps.MaxMemoryBytes = 450
	})
	estimate := func(key string) (*model.LocalAgentExecuteResp, error) {
		return svc.Execute(context.Background(), 7, key, &model.LocalAgentExecuteReq{
			Action: "drama.estimate",
			Input:  map[string]any{"episodes": []any{float64(1)}},
		})
	}
	if _, err := estimate("budget-1"); err != nil {
		t.Fatalf("首个结果应能进入预算：%v", err)
	}
	_, err := estimate("budget-2")
	if localAgentBusinessCode(err) != errcode.ErrTooManyReqs.Code {
		t.Fatalf("第二个结果应被全局缓存预算拒绝：%v", err)
	}
	if streamer.calls() != 0 {
		t.Fatalf("估算动作不应调用模型：%d", streamer.calls())
	}
}

func TestLocalAgentUserKeyMissingDoesNotFallback(t *testing.T) {
	repo := newLocalRuntimeRepoFake()
	streamer := &localAgentStreamerFake{}
	svc, secrets := newLocalAgentServiceForTest(t, repo, streamer, nil)
	secrets.err = errors.New("secret unavailable")
	_, err := svc.Execute(context.Background(), 7, "no-key", localAgentChatReq("hello"))
	if localAgentBusinessCode(err) != errcode.ErrAgentModelNA.Code {
		t.Fatalf("缺少用户 Key 必须明确失败：%v", err)
	}
	if streamer.calls() != 0 {
		t.Fatal("用户 Key 不可用时禁止回落渠道 Key 或调用上游")
	}
}

func TestLocalAgentTimeoutIsUnknownAndNeverRetried(t *testing.T) {
	repo := newLocalRuntimeRepoFake()
	streamer := &localAgentStreamerFake{}
	streamer.run = func(ctx context.Context, _ llmgateway.Target, _ llmgateway.Request, _ func(llmgateway.Event)) (*llmgateway.Result, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	svc, _ := newLocalAgentServiceForTest(t, repo, streamer, func(deps *service.LocalAgentDeps) {
		deps.CallTimeout = 15 * time.Millisecond
	})
	req := localAgentChatReq("timeout")
	_, err := svc.Execute(context.Background(), 7, "timeout-key", req)
	if localAgentBusinessCode(err) != errcode.ErrAgentUnavailable.Code {
		t.Fatalf("超时应返回明确恢复错误：%v", err)
	}
	rows := repo.snapshot()
	if len(rows) != 1 || rows[0].Status != model.LocalRuntimeTaskUnknown {
		t.Fatalf("超时结果必须是 unknown，不能假成功：%+v", rows)
	}
	_, err = svc.Execute(context.Background(), 7, "timeout-key", req)
	if localAgentBusinessCode(err) != errcode.ErrAgentUnavailable.Code || streamer.calls() != 1 {
		t.Fatalf("超时后同一键不能重试计费：err=%v calls=%d", err, streamer.calls())
	}
}

func localAgentBusinessCode(err error) int {
	var business *errcode.Error
	if errors.As(err, &business) {
		return business.Code
	}
	return 0
}
