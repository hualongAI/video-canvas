package service

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"strconv"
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
	gateway     *UserGatewayService
	users       *UserService
	store       HualongPendingStore
	credentials *HualongCredentialService
}

type hualongPending struct {
	Browser       string                  `json:"browser"`
	Authorization HualongAuthorization    `json:"authorization"`
	LinkUserID    uint64                  `json:"link_user_id"`
	Usage         string                  `json:"usage"`
	Choice        *model.HualongKeyChoice `json:"choice,omitempty"`
	Provisioned   *HualongProvisionedKey  `json:"provisioned,omitempty"`
	Key           string                  `json:"provisioned_key,omitempty"` // 兼容升级前已写入的短期 pending
}

// NewHualongSelectionService 创建华龙待选会话服务；多凭据服务为可选依赖，便于旧测试和旧部署分阶段装配。
func NewHualongSelectionService(gateway *UserGatewayService, users *UserService, store HualongPendingStore, credentials ...*HualongCredentialService) *HualongSelectionService {
	service := &HualongSelectionService{gateway: gateway, users: users, store: store}
	if len(credentials) > 0 {
		service.credentials = credentials[0]
	}
	return service
}

// Prepare 保持旧 video 调用兼容。
func (s *HualongSelectionService) Prepare(ctx context.Context, code string, linkUserID uint64) (string, *model.HualongSelectionView, error) {
	return s.PrepareForUsage(ctx, code, linkUserID, model.HualongUsageVideo)
}

// PrepareForUsage 只兑换身份，再尽力读取用途候选；候选接口故障不阻断无 Key 普通登录。
func (s *HualongSelectionService) PrepareForUsage(ctx context.Context, code string, linkUserID uint64, usage string) (string, *model.HualongSelectionView, error) {
	// 1. 身份兑换与 Key 候选分离；登录只需要主站已验证身份。
	authorization, err := s.gateway.ExchangeIdentityForUsage(ctx, code, usage)
	if err != nil {
		return "", nil, err
	}
	if options, optionErr := s.gateway.KeyOptionsForUsage(ctx, authorization.AccessToken, authorization.Usage); optionErr == nil {
		authorization.Options = *options
	}
	id, err := RandomStateHex()
	if err != nil {
		return "", nil, errcode.ErrInternal
	}
	pending := &hualongPending{Browser: id, Authorization: *authorization, LinkUserID: linkUserID, Usage: authorization.Usage}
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

// Complete 原子消费选择；skip 只允许普通登录，绑定必须新增并默认使用所选 Key。
func (s *HualongSelectionService) Complete(ctx context.Context, id string, choice model.HualongKeyChoice, meta ClientMeta) (*model.HualongSelectionCompleteView, error) {
	// 1. skip 与 Key 选择互斥；其余请求至少要有一个合法 ID。
	if choice.Skip && (choice.APIKeyID != nil || choice.GroupID != nil) {
		return nil, errcode.ErrInvalidParams.WithMsg("跳过 Key 配置时不能同时选择 Key")
	}
	if !choice.Skip && !validHualongChoice(choice) {
		return nil, errcode.ErrInvalidParams.WithMsg("请选择已有 Key、自动创建分组，或跳过 Key 配置")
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
	// 2. 绑定必须完成 Key 配置，不能用 skip 把身份绑定伪装成 Key 开通。
	if choice.Skip && pending.LinkUserID != 0 {
		return nil, errcode.ErrInvalidParams.WithMsg("绑定华龙账号时必须完成 Key 配置")
	}
	usage := pending.Usage
	if choice.Usage != "" {
		requested, ok := model.NormalizeHualongUsage(choice.Usage)
		if !ok || requested != usage {
			return nil, errcode.ErrHualongUsageInvalid
		}
	}
	choice.Usage = usage
	// 3. 重试仅恢复原授权的剩余 TTL；已取得的 Key 一起留在 Redis，避免二次生成。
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

// complete 校验主站给定范围，开 Key 后先登录，再把 Key 写入加密存储和用途默认值。
func (s *HualongSelectionService) complete(ctx context.Context, p *hualongPending, choice model.HualongKeyChoice, meta ClientMeta) (*model.HualongSelectionCompleteView, error) {
	if choice.Skip {
		view, _, err := s.login(ctx, p, meta)
		if err != nil {
			return nil, err
		}
		return &model.HualongSelectionCompleteView{LoginView: *view, LinkMode: false}, nil
	}
	if !hualongChoiceAllowed(p.Authorization.Options, choice) || (p.Choice != nil && !sameHualongChoice(*p.Choice, choice)) {
		return nil, errcode.ErrInvalidParams.WithMsg("Key 选择无效，请使用当前选项")
	}
	// 1. 首次确认固定选择；上游出错也只重试同一 token 和选择，主站一次性令牌兜底拒绝重放。
	storedChoice := choice
	storedChoice.Skip = false
	p.Choice = &storedChoice
	var provisioned *HualongProvisionedKey
	if p.Provisioned == nil && p.Key == "" {
		var err error
		provisioned, err = s.gateway.ProvisionKeyForUsage(ctx, p.Authorization.AccessToken, choice, p.Usage)
		if err != nil {
			var business *errcode.Error
			if errors.As(err, &business) && business.Code == errcode.ErrHualongChoiceUnavailable.Code {
				p.Choice = nil
			}
			return nil, err
		}
		p.Provisioned = provisioned
		p.Authorization.AccessToken = ""
	} else if p.Provisioned != nil {
		provisioned = p.Provisioned
	} else {
		provisioned = &HualongProvisionedKey{Key: p.Key}
	}
	// 2. 身份登录不依赖 Key；显式绑定目标来自回调 state，不能由浏览器改绑到另一画布账号。
	view, uid, err := s.login(ctx, p, meta)
	if err != nil {
		return nil, err
	}
	if err := s.storeKey(ctx, uid, p.Usage, choice, p.Authorization.Options, provisioned); err != nil {
		return nil, err
	}
	return &model.HualongSelectionCompleteView{LoginView: *view, LinkMode: p.LinkUserID != 0}, nil
}

func (s *HualongSelectionService) storeKey(ctx context.Context, userID uint64, usage string, choice model.HualongKeyChoice,
	options model.HualongKeyOptions, provisioned *HualongProvisionedKey) error {
	if err := s.gateway.StoreUserKey(ctx, userID, provisioned.Key); err != nil {
		return errcode.ErrInternal.WithMsg("保存华龙网关密钥失败，请重试")
	}
	if s.credentials == nil {
		return nil
	}
	input := hualongSSOKeyFromProvision(usage, choice, options, provisioned)
	if _, err := s.credentials.StoreSSO(ctx, userID, input); err != nil {
		return errcode.ErrInternal.WithMsg("保存华龙 Key 用途失败，请重试")
	}
	return nil
}

func hualongSSOKeyFromProvision(usage string, choice model.HualongKeyChoice, options model.HualongKeyOptions, provisioned *HualongProvisionedKey) HualongSSOKey {
	input := HualongSSOKey{
		Key: provisioned.Key, ExternalID: provisioned.Credential.ID,
		Name: provisioned.Credential.Name, MaskedKey: provisioned.Credential.MaskedKey,
		GroupIDs: provisioned.Credential.GroupIDs, GroupNames: provisioned.Credential.GroupNames,
		Usages: append([]string{}, provisioned.Credential.Usages...), DefaultUsage: usage,
	}
	if len(input.Usages) == 0 {
		input.Usages = []string{usage}
	}
	if choice.APIKeyID != nil {
		applySSOAPIKeyOption(&input, *choice.APIKeyID, options.APIKeys)
	}
	if choice.GroupID != nil {
		applySSOGroupOption(&input, *choice.GroupID, options.Groups, provisioned.Key)
	}
	finalizeSSOKeyMetadata(&input)
	return input
}

// applySSOAPIKeyOption 用主站候选补齐旧 provision 响应缺少的已有 Key 元数据。
func applySSOAPIKeyOption(input *HualongSSOKey, keyID int64, options []model.HualongKeyOption) {
	for _, option := range options {
		if option.ID != keyID {
			continue
		}
		input.ExternalID = firstNonEmptyString(input.ExternalID, "api-key:"+itoa64(option.ID))
		input.Name = firstNonEmptyString(input.Name, option.Name)
		input.MaskedKey = firstNonEmptyString(input.MaskedKey, option.MaskedKey)
		applySSOAPIKeyGroups(input, option)
		return
	}
}

// applySSOAPIKeyGroups 补齐已有 Key 的全部绑定分组，主站返回的多分组优先。
func applySSOAPIKeyGroups(input *HualongSSOKey, option model.HualongKeyOption) {
	if len(input.GroupIDs) == 0 {
		input.GroupIDs = append([]int64{}, option.GroupIDs...)
		if len(input.GroupIDs) == 0 && option.GroupID > 0 {
			input.GroupIDs = []int64{option.GroupID}
		}
	}
	if len(input.GroupNames) == 0 {
		input.GroupNames = append([]string{}, option.GroupNames...)
		if len(input.GroupNames) == 0 && option.GroupName != "" {
			input.GroupNames = []string{option.GroupName}
		}
	}
}

// applySSOGroupOption 用自动建 Key 的分组补齐名称和绑定元数据。
func applySSOGroupOption(input *HualongSSOKey, groupID int64, options []model.HualongGroupOption, key string) {
	for _, option := range options {
		if option.ID == groupID {
			input.Name = firstNonEmptyString(input.Name, option.Name+" 自动创建")
			if len(input.GroupIDs) == 0 {
				input.GroupIDs = []int64{option.ID}
			}
			if len(input.GroupNames) == 0 {
				input.GroupNames = []string{option.Name}
			}
			break
		}
	}
	input.ExternalID = firstNonEmptyString(input.ExternalID, "auto:"+secretFingerprint(key))
}

// finalizeSSOKeyMetadata 保证公开字段和稳定 ExternalID 非空。
func finalizeSSOKeyMetadata(input *HualongSSOKey) {
	input.Name = firstNonEmptyString(input.Name, "华龙 Key")
	input.MaskedKey = firstNonEmptyString(input.MaskedKey, maskHualongKey(input.Key))
	if input.ExternalID == "" {
		input.ExternalID = "key:" + secretFingerprint(input.Key)
	}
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
	usage, ok := model.NormalizeHualongUsage(pending.Usage)
	if !ok {
		return nil, errcode.ErrHualongUsageInvalid
	}
	pending.Usage = usage
	pending.Authorization.Usage = usage
	return &pending, nil
}

// view 只投影明确允许浏览器展示的字段。
func (p *hualongPending) view() *model.HualongSelectionView {
	return &model.HualongSelectionView{User: p.Authorization.User, LinkMode: p.LinkUserID != 0, Usage: p.Usage,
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

func itoa64(value int64) string {
	return strconv.FormatInt(value, 10)
}
