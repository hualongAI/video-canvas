package service

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"time"

	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
)

// HualongPendingStore 是待选会话的持久化边界；Take 必须原子读取并删除。
type HualongPendingStore interface {
	// Save 写入待选会话或失败重试的数据，不能延长原授权到期时间。
	Save(ctx context.Context, id, value string, ttl time.Duration) error
	// Load 只读获取待选会话；不存在返回空串。
	Load(ctx context.Context, id string) (string, error)
	// Take 原子领取会话；同一时间至多有一个确认者，不存在返回空串。
	Take(ctx context.Context, id string) (string, error)
}

// HualongSelectionService 管理浏览器绑定的短期选择，确认前不建立画布会话。
type HualongSelectionService struct {
	gateway *UserGatewayService
	users   *UserService
	store   HualongPendingStore
}

type hualongPending struct {
	Browser       string                  `json:"browser"`
	Authorization HualongAuthorization    `json:"authorization"`
	LinkUserID    uint64                  `json:"link_user_id"`
	Choice        *model.HualongKeyChoice `json:"choice,omitempty"`
	Key           string                  `json:"provisioned_key,omitempty"`
}

// NewHualongSelectionService 创建华龙待选会话服务，依赖只由初始化层组装。
func NewHualongSelectionService(gateway *UserGatewayService, users *UserService, store HualongPendingStore) *HualongSelectionService {
	return &HualongSelectionService{gateway: gateway, users: users, store: store}
}

// Prepare 兑换 code 并暂存主站身份与选项，返回只供安全 Cookie 使用的随机标识。
func (s *HualongSelectionService) Prepare(ctx context.Context, code string, linkUserID uint64) (string, *model.HualongSelectionView, error) {
	// 1. 不在回调阶段开通 Key；token 和身份只写 Redis，浏览器只拿脱敏投影。
	authorization, err := s.gateway.ExchangeOptions(ctx, code)
	if err != nil {
		return "", nil, err
	}
	id, err := RandomStateHex()
	if err != nil {
		return "", nil, errcode.ErrInternal
	}
	pending := &hualongPending{Browser: id, Authorization: *authorization, LinkUserID: linkUserID}
	// 2. TTL 从兑换开始计时，不因网络耗时或失败重试延长。
	if err := s.save(ctx, id, pending); err != nil {
		return "", nil, err
	}
	return id, pending.view(), nil
}

// Read 为持有 HttpOnly Cookie 的浏览器读取公开选项，拒绝过期或跨浏览器访问。
func (s *HualongSelectionService) Read(ctx context.Context, id string) (*model.HualongSelectionView, error) {
	// 1. 不读取空标识，避免落到共享空键。
	if id == "" {
		return nil, errcode.ErrHualongSelectionExpired
	}
	raw, err := s.store.Load(ctx, id)
	if err != nil {
		return nil, errcode.ErrInternal.WithMsg("读取 Key 选择失败，请重试")
	}
	// 2. 投影时绝不返回 access_token 或 provisioned_key。
	pending, err := decodeHualongPending(raw, id)
	if err != nil {
		return nil, err
	}
	return pending.view(), nil
}

// Complete 原子消费选择，按原绑定目标登录、同步角色并加密保存 Key；失败在剩余 TTL 内可重试。
func (s *HualongSelectionService) Complete(ctx context.Context, id string, choice model.HualongKeyChoice, meta ClientMeta) (*model.HualongSelectionCompleteView, error) {
	// 1. 无效请求不触碰待选会话；一次性 GETDEL 防止并发重复开通。
	if !validHualongChoice(choice) {
		return nil, errcode.ErrInvalidParams.WithMsg("请选择已有 Key 或自动创建分组")
	}
	if id == "" {
		return nil, errcode.ErrHualongSelectionExpired
	}
	raw, err := s.store.Take(ctx, id)
	if err != nil {
		return nil, errcode.ErrInternal.WithMsg("读取 Key 选择失败，请重试")
	}
	pending, err := decodeHualongPending(raw, id)
	if err != nil {
		return nil, err
	}
	// 2. 重试仅恢复原授权的剩余 TTL；已取得的 Key 一起留在 Redis，避免二次生成。
	view, completeErr := s.complete(ctx, pending, choice, meta)
	if completeErr != nil {
		retryCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
		defer cancel()
		if err := s.save(retryCtx, id, pending); err != nil {
			return nil, errcode.ErrInternal.WithMsg("Key 选择保存失败，请重新授权")
		}
		return nil, completeErr
	}
	return view, nil
}

// complete 校验主站给定的范围，开通后仅在本地进行登录和加密保存。
func (s *HualongSelectionService) complete(ctx context.Context, p *hualongPending, choice model.HualongKeyChoice, meta ClientMeta) (*model.HualongSelectionCompleteView, error) {
	if !hualongChoiceAllowed(p.Authorization.Options, choice) || (p.Choice != nil && !sameHualongChoice(*p.Choice, choice)) {
		return nil, errcode.ErrInvalidParams.WithMsg("Key 选择无效，请使用当前选项")
	}
	// 1. 首次确认固定选择；上游出错也只重试同一 token 和选择，主站一次性令牌兜底拒绝重放。
	p.Choice = &choice
	if p.Key == "" {
		key, err := s.gateway.ProvisionKey(ctx, p.Authorization.AccessToken, choice)
		if err != nil {
			// 主站明确未开通的冲突允许改选；网络或未知失败仍固定原选择，避免不确定结果下重复创建。
			var business *errcode.Error
			if errors.As(err, &business) && business.Code == errcode.ErrHualongChoiceUnavailable.Code {
				p.Choice = nil
			}
			return nil, err
		}
		p.Key = key
		p.Authorization.AccessToken = ""
	}
	// 2. 显式绑定目标来自回调 state，不能由浏览器提交或改绑到另一画布账号。
	view, uid, err := s.login(ctx, p, meta)
	if err != nil {
		return nil, err
	}
	if err := s.gateway.StoreUserKey(ctx, uid, p.Key); err != nil {
		return nil, errcode.ErrInternal.WithMsg("保存华龙网关密钥失败，请重试")
	}
	return &model.HualongSelectionCompleteView{LoginView: *view, LinkMode: p.LinkUserID != 0}, nil
}

// login 复用现有角色同步与显式绑定规则；会话仅在 Key 加密落库成功后响应给浏览器。
func (s *HualongSelectionService) login(ctx context.Context, p *hualongPending, meta ClientMeta) (*model.LoginView, uint64, error) {
	user := p.Authorization.User
	if p.LinkUserID != 0 {
		return s.users.LinkHualong(ctx, p.LinkUserID, user.ID, user.Role, meta)
	}
	return s.users.LoginWithHualong(ctx, user.ID, user.Email, user.Username, user.Role, meta)
}

// save 保存剩余有效时间，禁止过期 pending 被失败重试复活。
func (s *HualongSelectionService) save(ctx context.Context, id string, pending *hualongPending) error {
	ttl := time.Until(pending.Authorization.ExpiresAt)
	if ttl <= 0 {
		return errcode.ErrHualongSelectionExpired
	}
	raw, err := json.Marshal(pending)
	if err != nil || s.store.Save(ctx, id, string(raw), min(ttl, 5*time.Minute)) != nil {
		return errcode.ErrInternal.WithMsg("保存 Key 选择失败，请重新授权")
	}
	return nil
}

// decodeHualongPending 检查随机浏览器绑定与绝对有效期。
func decodeHualongPending(raw, browser string) (*hualongPending, error) {
	var pending hualongPending
	if json.Unmarshal([]byte(raw), &pending) != nil || browser == "" ||
		subtle.ConstantTimeCompare([]byte(pending.Browser), []byte(browser)) != 1 ||
		!time.Now().Before(pending.Authorization.ExpiresAt) {
		return nil, errcode.ErrHualongSelectionExpired
	}
	return &pending, nil
}

// view 只投影明确允许浏览器展示的字段。
func (p *hualongPending) view() *model.HualongSelectionView {
	return &model.HualongSelectionView{User: p.Authorization.User, LinkMode: p.LinkUserID != 0,
		KeyOptions: p.Authorization.Options, ExpiresAt: p.Authorization.ExpiresAt.Unix()}
}

// hualongChoiceAllowed 提前拒绝不在当前选项内的 ID；最终权限仍由主站重新校验。
func hualongChoiceAllowed(options model.HualongKeyOptions, choice model.HualongKeyChoice) bool {
	for _, key := range options.APIKeys {
		if choice.APIKeyID != nil && key.ID == *choice.APIKeyID {
			return true
		}
	}
	for _, group := range options.Groups {
		if choice.GroupID != nil && group.ID == *choice.GroupID {
			return true
		}
	}
	return false
}

// sameHualongChoice 固定失败重试的选择，防止不确定的上游响应后改选重复开通。
func sameHualongChoice(a, b model.HualongKeyChoice) bool {
	return (a.APIKeyID != nil && b.APIKeyID != nil && *a.APIKeyID == *b.APIKeyID) ||
		(a.GroupID != nil && b.GroupID != nil && *a.GroupID == *b.GroupID)
}
