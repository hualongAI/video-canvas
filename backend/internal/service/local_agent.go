package service

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"video-canvas/internal/llmgateway"
	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/provider"
	"video-canvas/internal/provider/modelcfg"
)

const (
	localAgentDefaultCacheTTL          = 10 * time.Minute
	localAgentDefaultCacheMax          = 1024
	localAgentDefaultMaxRequestBytes   = 16 << 20
	localAgentDefaultMaxResultBytes    = 1 << 20
	localAgentDefaultMaxMemoryBytes    = 128 << 20
	localAgentDefaultMaxConcurrent     = 16
	localAgentDefaultMaxConcurrentUser = 2
	localAgentDefaultCallTimeout       = 5 * time.Minute
	localAgentDefaultCleanupInterval   = 30 * time.Second
	localAgentMaxKeyLen                = 128
)

// LocalAgentModelStreamer 向 Agent 模型渠道发送一次对话请求。
// 生产实现是 *llmgateway.Gateway；渠道地址仍由它统一执行 SSRF 防护。
type LocalAgentModelStreamer interface {
	// Stream 返回完整文本、工具调用和 Token 用量。
	Stream(ctx context.Context, target llmgateway.Target, req llmgateway.Request, emit func(llmgateway.Event)) (*llmgateway.Result, error)
}

type localAgentUserModelLister interface {
	ListModelsForUser(ctx context.Context, userID uint64, kind string, registry provider.Registry, credentialID ...string) ([]provider.ModelInfo, error)
}

// LocalAgentDeps 是本地 Agent 计算服务的显式依赖。
// Identity 与 LocalRuntimeService 共用，强制只使用请求用户的华龙 Key，不回落渠道 Key。
type LocalAgentDeps struct {
	Models    provider.Registry
	Identity  LocalRuntimeIdentity
	Streamer  LocalAgentModelStreamer
	Now       func() time.Time
	CacheTTL  time.Duration
	CacheSize int

	Repo                 LocalRuntimeTaskRepo
	MaxRequestBytes      int64
	MaxResultBytes       int64
	MaxMemoryBytes       int64
	MaxConcurrent        int
	MaxConcurrentPerUser int
	CallTimeout          time.Duration
	CleanupInterval      time.Duration
}

// LocalAgentService 执行 Agent 对话、短剧、营销和分镜的文字模型请求。
// 请求正文、对话历史与输出只存在于本次请求和短 TTL 幂等缓存中，不写数据库或磁盘。
type LocalAgentService struct {
	models   provider.Registry
	identity LocalRuntimeIdentity
	caller   *localAgentCaller
	now      func() time.Time
	ttl      time.Duration
	maxCache int

	repo                 LocalRuntimeTaskRepo
	maxRequestBytes      int64
	maxResultBytes       int64
	maxMemoryBytes       int64
	maxConcurrent        int
	maxConcurrentPerUser int
	callTimeout          time.Duration
	cleanupInterval      time.Duration

	mu           sync.Mutex
	cache        map[string]*localAgentCacheEntry
	cacheBytes   int64
	active       int
	activeByUser map[uint64]int

	cleanupCancel context.CancelFunc
	cleanupDone   chan struct{}
	closeOnce     sync.Once
	activeWG      sync.WaitGroup
	closed        bool

	toolsMu sync.RWMutex
	tools   LocalAgentReadonlyTools
}

type localAgentCacheEntry struct {
	userID    uint64
	receiptID uint64
	done      chan struct{}
	response  *model.LocalAgentExecuteResp
	err       error
	expiresAt time.Time
	bytes     int64
	cancel    context.CancelFunc

	receiptVersionValue int64
	receiptGeneration   string
}

type localAgentCall struct {
	snapshot *provider.Snapshot
	usage    llmgateway.Usage
	missing  bool
	prompts  int
}

// NewLocalAgentService 创建无落盘计算服务。
func NewLocalAgentService(deps LocalAgentDeps) (*LocalAgentService, error) {
	if deps.Models == nil || deps.Identity == nil || deps.Streamer == nil || deps.Repo == nil {
		return nil, errors.New("本地 Agent 计算服务依赖未完整装配")
	}
	now := deps.Now
	if now == nil {
		now = time.Now
	}
	ttl := deps.CacheTTL
	if ttl <= 0 {
		ttl = localAgentDefaultCacheTTL
	}
	maxCache := deps.CacheSize
	if maxCache <= 0 {
		maxCache = localAgentDefaultCacheMax
	}
	svc := &LocalAgentService{
		models: deps.Models, identity: deps.Identity, now: now, ttl: ttl, maxCache: maxCache,
		repo: deps.Repo, maxRequestBytes: localAgentPositive(deps.MaxRequestBytes, localAgentDefaultMaxRequestBytes),
		maxResultBytes:       localAgentPositive(deps.MaxResultBytes, localAgentDefaultMaxResultBytes),
		maxMemoryBytes:       localAgentPositive(deps.MaxMemoryBytes, localAgentDefaultMaxMemoryBytes),
		maxConcurrent:        localAgentPositiveInt(deps.MaxConcurrent, localAgentDefaultMaxConcurrent),
		maxConcurrentPerUser: localAgentPositiveInt(deps.MaxConcurrentPerUser, localAgentDefaultMaxConcurrentUser),
		callTimeout:          localAgentPositiveDuration(deps.CallTimeout, localAgentDefaultCallTimeout),
		cleanupInterval:      localAgentPositiveDuration(deps.CleanupInterval, localAgentDefaultCleanupInterval),
		caller: &localAgentCaller{
			identity: deps.Identity, streamer: deps.Streamer,
			maxOutputBytes: localAgentPositive(deps.MaxResultBytes, localAgentDefaultMaxResultBytes),
		},
		cache: make(map[string]*localAgentCacheEntry), activeByUser: map[uint64]int{},
	}
	svc.startCleanupLoop()
	return svc, nil
}

// Execute 执行一次白名单动作。
// 同一用户幂等键先查持久化回执；进程内并发只执行一次，TTL 过期或重启后只返回恢复错误，不会再次调用模型。
func (s *LocalAgentService) Execute(ctx context.Context, userID uint64, idempotencyKey string, req *model.LocalAgentExecuteReq) (*model.LocalAgentExecuteResp, error) {
	// 1. 用户、动作和幂等键都在调用模型前校验。
	if userID == 0 {
		return nil, errcode.ErrUnauthorized
	}
	if req == nil || strings.TrimSpace(req.Action) == "" || req.Input == nil {
		return nil, errcode.ErrInvalidParams
	}
	if !localAgentActionAllowed(req.Action) {
		return nil, errcode.ErrInvalidParams.WithMsg("不支持的本地计算动作")
	}
	key := strings.TrimSpace(idempotencyKey)
	if len(key) > localAgentMaxKeyLen {
		return nil, errcode.ErrInvalidParams.WithMsg("幂等键不能超过 128 个字符")
	}
	if key == "" {
		key = newLocalAgentID()
	}
	requestBytes, err := localAgentRequestBytes(req)
	if err != nil {
		return nil, errcode.ErrInvalidParams.WithMsg("请求无法编码")
	}
	if requestBytes > s.maxRequestBytes {
		return nil, errcode.ErrInvalidParams.WithMsg("本地 Agent 请求超过大小限制")
	}
	cacheKey := fmt.Sprintf("%d:%s", userID, key)
	credentialRef, err := normalizeLocalCredentialRef(req.CredentialRef)
	if err != nil {
		return nil, err
	}

	// 2. 先清理过期结果，再按总内存、全局并发和单用户并发三重预算准入。
	s.expireCache(s.now())
	reservationBytes := max(requestBytes, s.maxResultBytes+int64(len(cacheKey)))
	entry, owner, err := s.reserveEntry(cacheKey, userID, reservationBytes)
	if err != nil {
		return nil, err
	}
	if !owner {
		return waitLocalAgentEntry(ctx, entry)
	}

	// 3. 只有本进程赢家会创建最小回执并执行一次；其它实例命中唯一键时直接返回未知恢复错误。
	return s.executeOwner(ctx, userID, key, cacheKey, credentialRef, entry, req)
}

func (s *LocalAgentService) executeOwned(ctx context.Context, userID uint64, responseID string, credentialRef string, req *model.LocalAgentExecuteReq) (*model.LocalAgentExecuteResp, error) {
	action := strings.TrimSpace(req.Action)
	if action == "drama.estimate" || action == "marketing.quote" {
		result, err := localAgentEstimate(action, req.Input)
		if err != nil {
			return nil, err
		}
		return s.response(responseID, action, "", result, llmgateway.Usage{}, false, 0), nil
	}
	if action == "agent.tool" {
		result, err := s.runReadonlyTool(ctx, req.Input)
		if err != nil {
			return nil, err
		}
		return s.response(responseID, action, "", result, llmgateway.Usage{}, false, 0), nil
	}

	// 1. 只接受 Agent 类型模型，并冻结请求用户当前的华龙 Key 版本。
	snap, err := s.resolveModel(ctx, userID, req.ModelKey, credentialRef)
	if err != nil {
		return nil, err
	}
	call := &localAgentCall{snapshot: snap}

	// 2. 浏览器逻辑和领域结构都由既有领域包生成，服务器只执行一次请求和必要的一次纠正重试。
	result, runErr := s.runAction(ctx, action, req.Input, call)
	if runErr != nil {
		return nil, runErr
	}
	credits := localAgentCredits(snap, call)
	return s.response(responseID, action, snap.Model.Key, result, call.usage, call.missing, credits), nil
}

func (s *LocalAgentService) response(key, action, modelKey string, result any, usage llmgateway.Usage, estimated bool, credits int) *model.LocalAgentExecuteResp {
	return &model.LocalAgentExecuteResp{
		ID: key, Status: "succeeded", Action: action, Model: modelKey, Result: result,
		Usage: model.LocalAgentUsage{
			InputTokens: usage.InputTokens, OutputTokens: usage.OutputTokens, CachedTokens: usage.CachedTokens, Estimated: estimated,
		},
		Credits: credits, ExpiresAt: s.now().Add(s.ttl).UTC().Format(time.RFC3339),
	}
}

func (s *LocalAgentService) resolveModel(ctx context.Context, userID uint64, requested, credentialRef string) (*provider.Snapshot, error) {
	requested = strings.TrimSpace(requested)
	if requested != "" {
		snap, err := s.authorizedSnapshot(ctx, userID, requested, credentialRef)
		if err != nil {
			return nil, err
		}
		return snap, nil
	}
	var (
		list []provider.ModelInfo
		err  error
	)
	if lister, ok := s.identity.(localAgentUserModelLister); ok {
		list, err = lister.ListModelsForUser(ctx, userID, modelcfg.KindAgent, s.models, credentialRef)
	} else {
		list, err = s.models.ListModels(ctx, modelcfg.KindAgent)
	}
	if err != nil {
		return nil, err
	}
	for _, item := range list {
		snap, snapshotErr := s.authorizedSnapshot(ctx, userID, item.Key, credentialRef)
		if errors.Is(snapshotErr, errcode.ErrAgentModelNA) {
			continue
		}
		if snapshotErr != nil {
			return nil, snapshotErr
		}
		return snap, nil
	}
	return nil, errcode.ErrAgentModelNA
}

func (s *LocalAgentService) authorizedSnapshot(ctx context.Context, userID uint64, key, credentialRef string) (*provider.Snapshot, error) {
	snap, err := resolveLocalModelSnapshot(ctx, s.identity, userID, key, credentialRef, s.models)
	if errors.Is(err, provider.ErrModelUnavailable) {
		return nil, errcode.ErrAgentModelNA
	}
	if err != nil {
		return nil, err
	}
	if snap == nil || snap.Model.Kind != modelcfg.KindAgent {
		return nil, errcode.ErrAgentModelNA
	}
	if snap.UserID == 0 {
		snap.UserID = userID
	} else if snap.UserID != userID {
		return nil, errcode.ErrAgentModelNA
	}
	if strings.TrimSpace(snap.UserSecretName) == "" {
		secretName, err := s.identity.SnapshotCredential(ctx, userID, model.HualongUsageText, credentialRef)
		if err != nil {
			return nil, err
		}
		secretName = strings.TrimSpace(secretName)
		if secretName == "" {
			return nil, errcode.ErrInternal.WithMsg("本地 Agent 计费凭据格式异常")
		}
		snap.UserSecretName = secretName
	}
	if err := s.identity.ValidateUserModel(ctx, userID, snap); err != nil {
		return nil, errcode.ErrAgentModelNA
	}
	return snap, nil
}

func localAgentCredits(snap *provider.Snapshot, call *localAgentCall) int {
	if snap == nil || call == nil {
		return 0
	}
	var usage *modelcfg.Usage
	if !call.missing {
		usage = &modelcfg.Usage{InputTokens: max(0, call.usage.InputTokens), OutputTokens: max(0, call.usage.OutputTokens)}
	}
	quoted := modelcfg.Quote(snap.Model.Pricing, snap.Model.Capabilities, modelcfg.Spec{PromptChars: call.prompts, Params: map[string]any{}})
	return modelcfg.Settle(snap.Model.Pricing, quoted, usage)
}

func newLocalAgentID() string {
	raw := make([]byte, 16)
	if _, err := rand.Read(raw); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(raw)
}

type localAgentCaller struct {
	identity       LocalRuntimeIdentity
	streamer       LocalAgentModelStreamer
	maxOutputBytes int64
}

func (c *localAgentCaller) Complete(ctx context.Context, snap *provider.Snapshot, messages []llmgateway.Message, system string, maxTokens int, tools []llmgateway.ToolDef) (*llmgateway.Result, error) {
	if snap == nil || snap.UserID == 0 || strings.TrimSpace(snap.UserSecretName) == "" {
		return nil, errcode.ErrAgentModelNA
	}
	secret, err := c.identity.ResolveCredentialSecret(ctx, snap.UserID, snap.UserSecretName)
	if err != nil || strings.TrimSpace(secret) == "" {
		return nil, errcode.ErrAgentModelNA
	}
	target := llmgateway.Target{
		ChannelKey: snap.Channel.Key, BaseURL: snap.Channel.BaseURL, APIKey: secret,
		Headers: snap.Channel.Headers, UpstreamModel: snap.Model.UpstreamModel, Format: snap.Model.APIFormat,
		RPS: snap.Channel.RateLimit.RPS, MaxConcurrency: snap.Channel.RateLimit.MaxConcurrency,
		IdleTimeout: snap.Model.IdleTimeout.D(),
	}
	if maxTokens <= 0 && snap.Model.Capabilities.Context != nil {
		maxTokens = snap.Model.Capabilities.Context.Output
	}
	callCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	var emitted atomic.Int64
	var tooLarge atomic.Bool
	emit := func(event llmgateway.Event) {
		size := int64(len(event.Text) + len(event.ToolName) + len(event.ArgsDelta))
		if emitted.Add(size) > c.maxOutputBytes {
			tooLarge.Store(true)
			cancel()
		}
	}
	result, err := c.streamer.Stream(callCtx, target, llmgateway.Request{
		System: system, Messages: messages, Tools: tools, MaxTokens: maxTokens,
	}, emit)
	if tooLarge.Load() {
		return nil, localAgentPublicError(errcode.ErrAgentUnavailable.WithMsg(localAgentOutputTooLargeMessage), errLocalAgentOutputLimit)
	}
	if err != nil {
		return nil, err
	}
	if result == nil {
		return nil, errors.New("模型没有返回结果")
	}
	return result, nil
}
