package service

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"sync"
	"time"

	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/pkg/idcodec"
	"video-canvas/internal/pkg/logger"
	"video-canvas/internal/provider"
	"video-canvas/internal/repository"
)

const (
	localRuntimeDefaultMaxAssetBytes      int64  = 512 << 20
	localRuntimeDefaultMaxUploadBytes     int64  = 95 << 20
	localRuntimeDefaultMaxMemoryBytes     int64  = 2 << 30
	localRuntimeDefaultMaxInputBytes      int64  = 256 << 10
	localRuntimeDefaultAssetTTL                  = 2 * time.Hour
	localRuntimeDefaultTaskTTL                   = 2 * time.Hour
	localRuntimeDefaultSignedURLTTL              = 15 * time.Minute
	localRuntimeDefaultPollInterval              = 2 * time.Second
	localRuntimeDefaultMaxTasks                  = 256
	localRuntimeDefaultMaxTasksPerUser           = 20
	localRuntimeDefaultMaxUserMemoryBytes        = 1 << 30
	localRuntimeDefaultCleanupInterval           = 30 * time.Second
	localRuntimeMaxIdempotencyKeyLen             = 128
	localRuntimeMaxSafeJSONInteger        uint64 = 1<<53 - 1
)

var (
	// ErrLocalRuntimeAssetTooLarge 表示单个文件超过内存素材上限。
	ErrLocalRuntimeAssetTooLarge = errors.New("本地运行时素材超过大小限制")
	// ErrLocalRuntimeMemoryFull 表示受限内存总容量已满，不自动挤掉其他用户仍可能领取的数据。
	ErrLocalRuntimeMemoryFull = errors.New("本地运行时内存空间不足")
	// ErrLocalRuntimeAssetExpired 表示素材已超过内存 TTL。
	ErrLocalRuntimeAssetExpired = errors.New("本地运行时素材已过期")
	// ErrLocalRuntimeAssetInvalid 表示内容不是允许的图片、视频或音频格式。
	ErrLocalRuntimeAssetInvalid = errors.New("本地运行时素材格式不受支持")
	// ErrLocalRuntimeCapacity 表示活动任务数量超过本实例保护上限。
	ErrLocalRuntimeCapacity = errors.New("本地运行时任务容量已满")
	// ErrLocalRuntimeUnavailable 表示本地运行时依赖未完整装配。
	ErrLocalRuntimeUnavailable = errors.New("本地运行时不可用")
)

// LocalRuntimeTaskRepo 是本地运行时最小回执的数据访问接口，由 repository.LocalRuntimeTaskRepository 实现。
type LocalRuntimeTaskRepo interface {
	// Create 按用户与幂等键插入回执；冲突时 inserted=false，不修改已有行。
	Create(ctx context.Context, row *model.LocalRuntimeTaskReceipt) (inserted bool, err error)
	// FindByID 按 id + user_id 查询回执，不存在或不属于该用户返回 repository.ErrNotFound。
	FindByID(ctx context.Context, userID, id uint64) (*model.LocalRuntimeTaskReceipt, error)
	// FindByIdempotencyKey 按 user_id + idempotency_key 查询回执，不存在返回 repository.ErrNotFound。
	FindByIdempotencyKey(ctx context.Context, userID uint64, key string) (*model.LocalRuntimeTaskReceipt, error)
	// List 按创建时间倒序返回该用户最多 limit 条回执。
	List(ctx context.Context, userID uint64, limit int) ([]model.LocalRuntimeTaskReceipt, error)
	// Update 按 id + user_id 更新状态字段，不存在或不属于该用户返回 repository.ErrNotFound。
	Update(ctx context.Context, row *model.LocalRuntimeTaskReceipt) error
}

// LocalRuntimeIdentity 按用途冻结用户华龙 Key，并复用现有模型权限校验。
// 真实实现是 UserGatewayService；本地运行时不允许回落到渠道 Key。
type LocalRuntimeIdentity interface {
	// SnapshotCredential 按用途和可选 credential_ref 返回当前用户不可变的密钥版本名。
	SnapshotCredential(ctx context.Context, userID uint64, usage, credentialRef string) (string, error)
	// ResolveCredentialSecret 只读取该用户命名空间下的冻结凭据，不得回退当前默认值。
	ResolveCredentialSecret(ctx context.Context, userID uint64, secretName string) (string, error)
	// ValidateUserModel 校验冻结 Key 是否有权使用快照中的上游模型。
	ValidateUserModel(ctx context.Context, userID uint64, snap *provider.Snapshot) error
}

// LocalRuntimeExecutorFactory 用同一套插件宿主配置装配绑定受限内存素材的 Executor。
// 主程序传入的工厂应克隆现有 plugin.Options，只替换 Assets 与 Saver 后调用 plugin.New。
type LocalRuntimeExecutorFactory func(provider.AssetStore, provider.AssetSaver) provider.Executor

// LocalRuntimeOptions 是本实例内容内存的容量与 TTL 边界。
// 所有字段为 0 时使用安全默认值；这些值只影响临时内容，不影响账户、鉴权或最小任务回执。
type LocalRuntimeOptions struct {
	MaxAssetBytes      int64
	MaxUploadBytes     int64
	MaxMemoryBytes     int64
	MaxInputBytes      int64
	AssetTTL           time.Duration
	TaskTTL            time.Duration
	SignedURLTTL       time.Duration
	PollInterval       time.Duration
	MaxTasks           int
	MaxTasksPerUser    int
	MaxUserMemoryBytes int64
	CleanupInterval    time.Duration
	AssetBaseURL       string
	URLSigningKey      []byte
}

// LocalRuntimeDeps 是本地运行时服务的显式依赖，由 initialize/app.go 组装。
type LocalRuntimeDeps struct {
	Repo            LocalRuntimeTaskRepo
	Registry        provider.Registry
	Identity        LocalRuntimeIdentity
	ExecutorFactory LocalRuntimeExecutorFactory
	Now             func() time.Time
	Options         LocalRuntimeOptions
}

// LocalRuntimeAssetInput 是浏览器参考素材的内存上传参数。
type LocalRuntimeAssetInput struct {
	FileName string
	Size     int64
	Body     io.Reader
}

// LocalRuntimeMedia 是受限内存中的一份可读取素材。
type LocalRuntimeMedia struct {
	Meta model.Asset
	Body []byte
}

// LocalRuntimeService 提供不落内容磁盘的临时素材、模型任务和用户领取通道。
// 它同时持有受限内存 AssetStore/Saver、插件 Executor 和只含最小字段的任务回执仓储。
type LocalRuntimeService struct {
	repo      LocalRuntimeTaskRepo
	registry  provider.Registry
	identity  LocalRuntimeIdentity
	executor  provider.Executor
	assets    *localRuntimeMemoryAssetStore
	opts      LocalRuntimeOptions
	signing   []byte
	now       func() time.Time
	submitMu  sync.Mutex
	tasks     map[uint64]*localRuntimeTask
	taskByKey map[string]*localRuntimeTask

	cleanupCancel context.CancelFunc
	cleanupDone   chan struct{}
	closeOnce     sync.Once
	closed        bool
	pollWG        sync.WaitGroup
}

// NewLocalRuntimeService 创建本地运行时服务；受限内存先于 Executor 创建，再通过工厂装配插件素材能力。
func NewLocalRuntimeService(deps LocalRuntimeDeps) (*LocalRuntimeService, error) {
	// 1. 仓库、注册表、身份适配器和 Executor 工厂缺一不可；缺失时拒绝启动，避免静默回落到旧磁盘链路。
	if deps.Repo == nil || deps.Registry == nil || deps.Identity == nil || deps.ExecutorFactory == nil {
		return nil, ErrLocalRuntimeUnavailable
	}
	opts := withLocalRuntimeDefaults(deps.Options)
	now := deps.Now
	if now == nil {
		now = time.Now
	}

	// 2. 签名键为空时只在本进程随机生成；重启后仍有内存的任务本来就不存在，旧领取令牌自然失效。
	signing := append([]byte(nil), opts.URLSigningKey...)
	if len(signing) == 0 {
		signing = make([]byte, 32)
		if _, err := rand.Read(signing); err != nil {
			return nil, fmt.Errorf("生成本地运行时素材签名键失败: %w", err)
		}
	}
	svc := &LocalRuntimeService{
		repo: deps.Repo, registry: deps.Registry, identity: deps.Identity,
		opts: opts, signing: signing, now: now,
		tasks: map[uint64]*localRuntimeTask{}, taskByKey: map[string]*localRuntimeTask{},
	}
	svc.assets = newLocalRuntimeMemoryAssetStore(now, opts, svc.signedAssetURL)

	// 3. Executor 必须绑定同一份受限内存 AssetStore/Saver，插件准备文件和二进制响应都不会进入旧 AssetService。
	exec := deps.ExecutorFactory(svc.assets, svc.assets)
	if exec == nil {
		return nil, ErrLocalRuntimeUnavailable
	}
	svc.executor = exec
	svc.startCleanupLoop()
	return svc, nil
}

func withLocalRuntimeDefaults(opts LocalRuntimeOptions) LocalRuntimeOptions {
	if opts.MaxAssetBytes <= 0 {
		opts.MaxAssetBytes = localRuntimeDefaultMaxAssetBytes
	}
	if opts.MaxUploadBytes <= 0 {
		opts.MaxUploadBytes = localRuntimeDefaultMaxUploadBytes
	}
	opts.MaxUploadBytes = min(opts.MaxUploadBytes, opts.MaxAssetBytes)
	if opts.MaxMemoryBytes <= 0 {
		opts.MaxMemoryBytes = localRuntimeDefaultMaxMemoryBytes
	}
	if opts.MaxInputBytes <= 0 {
		opts.MaxInputBytes = localRuntimeDefaultMaxInputBytes
	}
	if opts.AssetTTL <= 0 {
		opts.AssetTTL = localRuntimeDefaultAssetTTL
	}
	if opts.TaskTTL <= 0 {
		opts.TaskTTL = localRuntimeDefaultTaskTTL
	}
	if opts.SignedURLTTL <= 0 {
		opts.SignedURLTTL = localRuntimeDefaultSignedURLTTL
	}
	if opts.PollInterval <= 0 {
		opts.PollInterval = localRuntimeDefaultPollInterval
	}
	if opts.MaxTasks <= 0 {
		opts.MaxTasks = localRuntimeDefaultMaxTasks
	}
	if opts.MaxTasksPerUser <= 0 {
		opts.MaxTasksPerUser = localRuntimeDefaultMaxTasksPerUser
	}
	if opts.MaxUserMemoryBytes <= 0 {
		opts.MaxUserMemoryBytes = localRuntimeDefaultMaxUserMemoryBytes
	}
	if opts.CleanupInterval <= 0 {
		opts.CleanupInterval = localRuntimeDefaultCleanupInterval
	}
	opts.AssetBaseURL = normalizeLocalRuntimeAssetBase(opts.AssetBaseURL)
	opts.URLSigningKey = nil
	return opts
}

// MaxAssetBytes 返回浏览器单次上传上限 min(opts.MaxAssetBytes, 95 MiB)。
// 生成下载/领取仍直接使用 opts.MaxAssetBytes 的原值。
func (s *LocalRuntimeService) MaxAssetBytes() int64 { return s.opts.MaxUploadBytes }

// MaxTaskBodyBytes 返回任务 JSON 请求体上限，包含输入上限之外的模型键和 JSON 结构开销。
func (s *LocalRuntimeService) MaxTaskBodyBytes() int64 { return s.opts.MaxInputBytes + 64<<10 }

// Close 停止周期清理协程；应用退出时应调用，测试也用它避免遗留后台定时器。
func (s *LocalRuntimeService) Close() {
	s.closeOnce.Do(func() {
		s.submitMu.Lock()
		s.closed = true
		for _, task := range s.tasks {
			task.mu.Lock()
			task.cancelRequested = true
			if task.cancel != nil {
				task.cancel()
			}
			if task.materializeCancel != nil {
				task.materializeCancel()
			}
			task.mu.Unlock()
		}
		s.submitMu.Unlock()
		if s.cleanupCancel != nil {
			s.cleanupCancel()
		}
	})
	if s.cleanupDone != nil {
		<-s.cleanupDone
	}
	s.pollWG.Wait()
}

// MemoryAssetBytes 返回当前受限内存素材占用；读取不会触发清理，供测试和运维观测周期清理是否生效。
func (s *LocalRuntimeService) MemoryAssetBytes() int64 { return s.assets.usageBytes() }

// UploadAsset 把浏览器参考素材读入受限内存，并返回带稳定读取路径的素材视图。
func (s *LocalRuntimeService) UploadAsset(ctx context.Context, userID uint64, in LocalRuntimeAssetInput) (*model.AssetView, error) {
	// 1. 未登录、空内容或声明大小超限都在读取前拒绝。
	if userID == 0 {
		return nil, errcode.ErrUnauthorized
	}
	if in.Body == nil {
		return nil, errcode.ErrAssetInvalid.WithMsg("请选择要上传的文件")
	}
	if in.Size > s.opts.MaxUploadBytes {
		return nil, localRuntimeUploadTooLargeError(s.opts.MaxUploadBytes)
	}
	// 2. 只写受限内存；类型按内容嗅探，文件名仅清洗后用于展示。
	asset, err := s.assets.put(
		ctx, userID, 0, "", in.FileName, "", min(s.opts.MaxAssetBytes, s.opts.MaxUploadBytes), in.Body,
	)
	if err != nil {
		if errors.Is(err, ErrLocalRuntimeAssetTooLarge) {
			return nil, localRuntimeUploadTooLargeError(s.opts.MaxUploadBytes)
		}
		return nil, localRuntimeAssetError(err)
	}
	return localRuntimeAssetView(asset, s.assetPath(asset.ID)), nil
}

func localRuntimeUploadTooLargeError(maxBytes int64) error {
	return errcode.ErrAssetTooLarge.WithMsg(fmt.Sprintf(
		"本地运行时单次上传不能超过 %d MiB", maxBytes>>20,
	))
}

// OpenAsset 读取当前用户的一份受限内存素材。
func (s *LocalRuntimeService) OpenAsset(ctx context.Context, userID, id uint64) (*LocalRuntimeMedia, error) {
	if userID == 0 {
		return nil, errcode.ErrUnauthorized
	}
	asset, body, err := s.assets.open(ctx, userID, id)
	if err != nil {
		return nil, localRuntimeAssetError(err)
	}
	return &LocalRuntimeMedia{Meta: asset, Body: body}, nil
}

// OpenSignedAsset 用短期签名令牌读取素材，令牌同时绑定用户、任务和素材 ID。
// GET 路由可以放在无需登录的位置供上游拉取，但令牌缺失、过期或绑定字段不一致时一律拒绝。
func (s *LocalRuntimeService) OpenSignedAsset(ctx context.Context, token string, id uint64) (*LocalRuntimeMedia, error) {
	// 1. 先验证签名、过期时间与 URL 路径里的素材 ID，攻击者不能把令牌换到另一份素材。
	claims, err := s.verifyAssetToken(token)
	if err != nil || claims.AssetID != id {
		return nil, errcode.ErrForbidden.WithMsg("素材领取地址无效或已过期")
	}

	// 2. 再验证内存记录与令牌中的用户、任务完全一致，防止内部状态串用。
	asset, body, err := s.assets.openSigned(ctx, id, claims.UserID, claims.TaskID)
	if err != nil {
		return nil, localRuntimeAssetError(err)
	}
	return &LocalRuntimeMedia{Meta: asset, Body: body}, nil
}

type localRuntimeAssetClaims struct {
	AssetID uint64
	UserID  uint64
	TaskID  uint64
	Expires int64
}

func (s *LocalRuntimeService) signedAssetURL(asset model.Asset) string {
	exp := s.now().Add(s.opts.SignedURLTTL).Unix()
	claims := localRuntimeAssetClaims{AssetID: asset.ID, UserID: asset.UserID, Expires: exp}
	if asset.TaskID != nil {
		claims.TaskID = *asset.TaskID
	}
	return s.assetPath(asset.ID) + "?token=" + s.signAssetClaims(claims)
}

func (s *LocalRuntimeService) signAssetClaims(claims localRuntimeAssetClaims) string {
	payload := fmt.Sprintf("%d:%d:%d:%d", claims.AssetID, claims.UserID, claims.TaskID, claims.Expires)
	encoded := base64.RawURLEncoding.EncodeToString([]byte(payload))
	mac := hmac.New(sha256.New, s.signing)
	_, _ = mac.Write([]byte(encoded))
	return encoded + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func (s *LocalRuntimeService) verifyAssetToken(token string) (localRuntimeAssetClaims, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 2 {
		return localRuntimeAssetClaims{}, errors.New("令牌格式错误")
	}
	mac := hmac.New(sha256.New, s.signing)
	_, _ = mac.Write([]byte(parts[0]))
	want := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	if !hmac.Equal([]byte(parts[1]), []byte(want)) {
		return localRuntimeAssetClaims{}, errors.New("令牌签名错误")
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return localRuntimeAssetClaims{}, err
	}
	values := strings.Split(string(raw), ":")
	if len(values) != 4 {
		return localRuntimeAssetClaims{}, errors.New("令牌载荷错误")
	}
	ids := make([]uint64, 0, 3)
	for _, value := range values[:3] {
		id, parseErr := strconv.ParseUint(value, 10, 64)
		if parseErr != nil {
			return localRuntimeAssetClaims{}, parseErr
		}
		ids = append(ids, id)
	}
	exp, err := strconv.ParseInt(values[3], 10, 64)
	if err != nil || s.now().Unix() >= exp {
		return localRuntimeAssetClaims{}, errors.New("令牌已过期")
	}
	return localRuntimeAssetClaims{AssetID: ids[0], UserID: ids[1], TaskID: ids[2], Expires: exp}, nil
}

func (s *LocalRuntimeService) assetPath(id uint64) string {
	return s.opts.AssetBaseURL + "/local-runtime/assets/" + strconv.FormatUint(id, 10)
}

func normalizeLocalRuntimeAssetBase(raw string) string {
	base := strings.TrimRight(strings.TrimSpace(raw), "/")
	if base == "" {
		return "/api/v1"
	}
	for strings.HasSuffix(base, "/api/v1/api/v1") {
		base = strings.TrimSuffix(base, "/api/v1")
	}
	if strings.HasSuffix(base, "/api/v1") {
		return base
	}
	return base + "/api/v1"
}

func localRuntimePrivateContext() context.Context {
	return logger.WithPrivateContent(context.Background())
}

func (s *LocalRuntimeService) startCleanupLoop() {
	ctx, cancel := context.WithCancel(localRuntimePrivateContext())
	s.cleanupCancel = cancel
	s.cleanupDone = make(chan struct{})
	go func() {
		defer close(s.cleanupDone)
		ticker := time.NewTicker(s.opts.CleanupInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case now := <-ticker.C:
				s.cleanupExpired(now)
			}
		}
	}()
}

func (s *LocalRuntimeService) cleanupExpired(now time.Time) {
	// 1. 素材存储先按自己的 TTL 释放文件，再从任务表移除过期任务状态；两条链路互不依赖请求。
	s.assets.cleanupExpired(now)
	s.submitMu.Lock()
	expired := make([]*localRuntimeTask, 0)
	for id, task := range s.tasks {
		task.mu.Lock()
		isExpired := !now.Before(task.ExpiresAt)
		cancel := task.cancel
		key := localRuntimeTaskKey(task.UserID, task.IdempotencyKey)
		task.mu.Unlock()
		if !isExpired {
			continue
		}
		if cancel != nil {
			cancel()
		}
		delete(s.tasks, id)
		delete(s.taskByKey, key)
		expired = append(expired, task)
	}
	s.submitMu.Unlock()

	// 2. 任务从内存映射移除后保留最小回执的 expired 状态；提示词、快照和产物引用都已释放。
	for _, task := range expired {
		ctx, cancel := context.WithTimeout(localRuntimePrivateContext(), localRuntimePersistFallbackTimeout)
		s.expireTask(ctx, task)
		cancel()
		s.assets.deleteTaskAssets(task.UserID, task.ID)
	}
}

func localRuntimeAssetView(asset model.Asset, url string) *model.AssetView {
	return &model.AssetView{
		ID: asset.ID, Kind: asset.Kind, URL: url, MimeType: asset.MimeType,
		ByteSize: asset.ByteSize, Width: asset.Width, Height: asset.Height,
		DurationMs: asset.DurationMs, FileName: asset.FileName,
	}
}

func localRuntimeAssetError(err error) error {
	switch {
	case errors.Is(err, provider.ErrAssetNotFound), errors.Is(err, ErrLocalRuntimeAssetExpired):
		return errcode.ErrAssetNotFound
	case errors.Is(err, ErrLocalRuntimeAssetTooLarge):
		return errcode.ErrAssetTooLarge
	case errors.Is(err, ErrLocalRuntimeAssetInvalid):
		return errcode.ErrAssetInvalid.WithMsg("仅支持有效的图片、视频或音频文件")
	case errors.Is(err, ErrLocalRuntimeMemoryFull):
		return errcode.ErrAssetTooLarge.WithMsg("本地运行时临时空间已满，请稍后重试")
	default:
		return err
	}
}

func localRuntimeTaskRef(id uint64) string { return idcodec.Encode(id) }

func localRuntimeNotFound(err error) bool { return errors.Is(err, repository.ErrNotFound) }
