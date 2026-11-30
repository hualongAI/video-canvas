package service

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"mime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"video-canvas/internal/model"
	"video-canvas/internal/provider"
)

type localRuntimeMemoryAsset struct {
	meta      model.Asset
	data      []byte
	expiresAt time.Time
}

type localRuntimeMemoryAssetStore struct {
	mu           sync.Mutex
	items        map[uint64]*localRuntimeMemoryAsset
	usedBytes    int64
	userBytes    map[uint64]int64
	reserved     int64
	userReserved map[uint64]int64
	nextID       atomic.Uint64
	maxAsset     int64
	maxMemory    int64
	maxUser      int64
	ttl          time.Duration
	now          func() time.Time
	signedURLOf  func(model.Asset) string
}

var (
	_ provider.AssetStore = (*localRuntimeMemoryAssetStore)(nil)
	_ provider.AssetSaver = (*localRuntimeMemoryAssetStore)(nil)
)

// newLocalRuntimeMemoryAssetStore 创建由总容量和 TTL 双约束的内存素材存储。
func newLocalRuntimeMemoryAssetStore(now func() time.Time, opts LocalRuntimeOptions, signedURLOf func(model.Asset) string) *localRuntimeMemoryAssetStore {
	store := &localRuntimeMemoryAssetStore{
		items: map[uint64]*localRuntimeMemoryAsset{}, maxAsset: opts.MaxAssetBytes,
		maxMemory: opts.MaxMemoryBytes, maxUser: opts.MaxUserMemoryBytes,
		ttl: opts.AssetTTL, now: now, signedURLOf: signedURLOf,
		userBytes: map[uint64]int64{}, userReserved: map[uint64]int64{},
	}
	var seed [8]byte
	if _, err := rand.Read(seed[:]); err == nil {
		value := binary.LittleEndian.Uint64(seed[:]) % (localRuntimeMaxSafeJSONInteger - 1)
		store.nextID.Store(value + 1)
	} else {
		store.nextID.Store(uint64(now().UnixNano())%(localRuntimeMaxSafeJSONInteger-1) + 1)
	}
	return store
}

// Get 实现 provider.AssetStore：只返回当前用户仍在 TTL 内的素材元数据。
func (s *localRuntimeMemoryAssetStore) Get(ctx context.Context, userID, assetID uint64) (*model.Asset, error) {
	asset, _, err := s.open(ctx, userID, assetID)
	if err != nil {
		return nil, err
	}
	return &asset, nil
}

// Open 实现 provider.AssetStore：返回受限内存内容与短期签名地址，调用方负责关闭 Body。
func (s *localRuntimeMemoryAssetStore) Open(ctx context.Context, userID, assetID uint64) (*provider.AssetFile, error) {
	asset, data, err := s.open(ctx, userID, assetID)
	if err != nil {
		return nil, err
	}
	return &provider.AssetFile{
		Asset: &asset, Body: io.NopCloser(bytes.NewReader(data)),
		URL: s.signedURLOf(asset), Remote: true,
	}, nil
}

// SaveGenerated 实现 provider.AssetSaver：二进制产物只进入受限内存，不插入 assets 表。
func (s *localRuntimeMemoryAssetStore) SaveGenerated(ctx context.Context, in provider.SaveGeneratedInput) (*model.Asset, string, error) {
	if in.Body == nil {
		return nil, "", errors.New("生成产物缺少内容")
	}
	asset, err := s.put(ctx, in.UserID, in.TaskID, in.Kind, in.FileName, in.MimeType, in.MaxBytes, in.Body)
	if err != nil {
		return nil, "", err
	}
	return &asset, s.signedURLOf(asset), nil
}

func (s *localRuntimeMemoryAssetStore) open(ctx context.Context, userID, assetID uint64) (model.Asset, []byte, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return model.Asset{}, nil, err
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.cleanupLocked(s.now())
	item, ok := s.items[assetID]
	if !ok {
		return model.Asset{}, nil, provider.ErrAssetNotFound
	}
	if userID != 0 && item.meta.UserID != userID {
		return model.Asset{}, nil, provider.ErrAssetNotFound
	}
	return item.meta, item.data, nil
}

func (s *localRuntimeMemoryAssetStore) openSigned(ctx context.Context, assetID, userID, taskID uint64) (model.Asset, []byte, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return model.Asset{}, nil, err
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.cleanupLocked(s.now())
	item, ok := s.items[assetID]
	if !ok {
		return model.Asset{}, nil, provider.ErrAssetNotFound
	}
	itemTaskID := uint64(0)
	if item.meta.TaskID != nil {
		itemTaskID = *item.meta.TaskID
	}
	if item.meta.UserID != userID || itemTaskID != taskID {
		return model.Asset{}, nil, provider.ErrAssetNotFound
	}
	return item.meta, item.data, nil
}

func (s *localRuntimeMemoryAssetStore) put(ctx context.Context, userID, taskID uint64, wantKind, fileName, declaredMime string, maxBytes int64, body io.Reader) (model.Asset, error) {
	// 1. 请求已经取消时不再分配内存。
	if err := ctx.Err(); err != nil {
		return model.Asset{}, err
	}
	limit := s.maxAsset
	if maxBytes > 0 && maxBytes < limit {
		limit = maxBytes
	}
	reserved, err := s.reserveMemory(userID, limit)
	if err != nil {
		return model.Asset{}, err
	}
	held := true
	defer func() {
		if held {
			s.releaseReservation(userID, reserved)
		}
	}()

	// 2. 多读 1 字节用于确认是否超限，内容始终在受限内存中完成，不调用 ParseMultipartForm 或临时文件。
	data, err := io.ReadAll(io.LimitReader(body, reserved))
	if err != nil {
		return model.Asset{}, err
	}
	if int64(len(data)) > limit {
		return model.Asset{}, ErrLocalRuntimeAssetTooLarge
	}
	if len(data) == 0 {
		return model.Asset{}, ErrLocalRuntimeAssetInvalid
	}

	// 3. 类型以 magic bytes 为主；冷门容器只有在声明的 MIME 本身属于允许种类时才兜底。
	mimeType, kind, ok := localRuntimeContentType(data, declaredMime)
	if !ok {
		return model.Asset{}, ErrLocalRuntimeAssetInvalid
	}
	if err := localRuntimeInvalidKind(wantKind, kind); err != nil {
		return model.Asset{}, err
	}
	id := s.nextSafeAssetID()
	taskRef := taskID
	asset := model.Asset{
		ID: id, UserID: userID, Kind: kind, MimeType: mimeType,
		ByteSize: int64(len(data)), Source: model.AssetSourceUpload,
		FileName:  sanitizeAssetFileName(fileName),
		CreatedAt: s.now(),
	}
	if taskID != 0 {
		asset.Source = model.AssetSourceGenerated
		asset.TaskID = &taskRef
	}
	if asset.FileName == "" {
		asset.FileName = "content" + mimeExtension(mimeType)
	}

	// 4. 读取成功后把预留原子转成实际占用；实际大小只会小于或等于预留，不需要二次竞争容量。
	if err := s.commitReservation(userID, reserved, int64(len(data))); err != nil {
		return model.Asset{}, err
	}
	held = false
	s.mu.Lock()
	s.cleanupLocked(s.now())
	s.items[id] = &localRuntimeMemoryAsset{meta: asset, data: data, expiresAt: s.now().Add(s.ttl)}
	s.mu.Unlock()
	return asset, nil
}

func (s *localRuntimeMemoryAssetStore) reserveMemory(userID uint64, limit int64) (int64, error) {
	reserved := limit
	if reserved < int64(^uint64(0)>>1) {
		reserved++
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.cleanupLocked(s.now())
	if s.usedBytes+s.reserved+reserved > s.maxMemory ||
		s.userBytes[userID]+s.userReserved[userID]+reserved > s.maxUser {
		return 0, ErrLocalRuntimeMemoryFull
	}
	s.reserved += reserved
	s.userReserved[userID] += reserved
	return reserved, nil
}

func (s *localRuntimeMemoryAssetStore) releaseReservation(userID uint64, reserved int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.reserved -= reserved
	s.userReserved[userID] -= reserved
	if s.userReserved[userID] <= 0 {
		delete(s.userReserved, userID)
	}
}

func (s *localRuntimeMemoryAssetStore) commitReservation(userID uint64, reserved, actual int64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.usedBytes+actual > s.maxMemory || s.userBytes[userID]+actual > s.maxUser {
		return ErrLocalRuntimeMemoryFull
	}
	s.reserved -= reserved
	s.userReserved[userID] -= reserved
	if s.userReserved[userID] <= 0 {
		delete(s.userReserved, userID)
	}
	s.usedBytes += actual
	s.userBytes[userID] += actual
	return nil
}

func (s *localRuntimeMemoryAssetStore) nextSafeAssetID() uint64 {
	for {
		current := s.nextID.Load()
		next := current + 1
		if next == 0 || next > localRuntimeMaxSafeJSONInteger {
			next = 1
		}
		if s.nextID.CompareAndSwap(current, next) {
			return next
		}
	}
}

func (s *localRuntimeMemoryAssetStore) cleanupLocked(now time.Time) {
	for id, item := range s.items {
		if !now.Before(item.expiresAt) {
			s.usedBytes -= int64(len(item.data))
			s.userBytes[item.meta.UserID] -= int64(len(item.data))
			delete(s.items, id)
		}
	}
}

func (s *localRuntimeMemoryAssetStore) cleanupExpired(now time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.cleanupLocked(now)
}

func (s *localRuntimeMemoryAssetStore) usageBytes() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.usedBytes
}

func (s *localRuntimeMemoryAssetStore) deleteTaskAssets(userID, taskID uint64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, item := range s.items {
		if item.meta.UserID != userID || item.meta.TaskID == nil || *item.meta.TaskID != taskID {
			continue
		}
		s.usedBytes -= int64(len(item.data))
		s.userBytes[userID] -= int64(len(item.data))
		delete(s.items, id)
	}
}

func localRuntimeContentType(data []byte, declaredKind string) (mimeType, kind string, ok bool) {
	headLen := min(len(data), assetHeadLen)
	mimeType, ok = sniffAssetMime(data[:headLen])
	if !ok {
		mimeType = normalizedRuntimeMime(declaredKind)
		kind = assetKindOfMime(mimeType)
		return mimeType, kind, kind == model.KindImage || kind == model.KindVideo || kind == model.KindAudio
	}
	kind = assetKindOfMime(mimeType)
	return mimeType, kind, kind == model.KindImage || kind == model.KindVideo || kind == model.KindAudio
}

func normalizedRuntimeMime(raw string) string {
	value := strings.TrimSpace(raw)
	if parsed, _, err := mime.ParseMediaType(value); err == nil {
		return parsed
	}
	return value
}

func mimeExtension(mimeType string) string {
	switch mimeType {
	case "image/png":
		return ".png"
	case "image/jpeg":
		return ".jpg"
	case "image/webp":
		return ".webp"
	case "video/mp4":
		return ".mp4"
	case "video/quicktime":
		return ".mov"
	case "video/webm":
		return ".webm"
	case "audio/mpeg":
		return ".mp3"
	case "audio/wav", "audio/x-wav":
		return ".wav"
	case "audio/mp4", "audio/x-m4a":
		return ".m4a"
	default:
		return ""
	}
}

func localRuntimeCompatibleKind(got, want string) bool {
	if want == "" {
		return true
	}
	if want == "generated" {
		return got == model.KindImage || got == model.KindVideo || got == model.KindAudio
	}
	return got == want
}

func localRuntimeInvalidKind(want, got string) error {
	if localRuntimeCompatibleKind(got, want) {
		return nil
	}
	return fmt.Errorf("%w：声明为 %s，实际为 %s", ErrLocalRuntimeAssetInvalid, want, got)
}
