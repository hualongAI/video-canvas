package service

// 华龙卫星登录：用户在网关面板登录后授权回跳，画布按网关用户 ID 找/建用户并直接发会话。
// 密码体系不参与（本地密码随机不可用），身份完全由网关的卫星授权码背书。

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"

	"golang.org/x/crypto/bcrypt"

	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/repository"
)

type hualongSecretPresence interface {
	// HasSecret 判断指定名称的加密凭证是否已保存。
	HasSecret(ctx context.Context, name string) (bool, error)
}

// ErrLocalLoginDisabled 华龙登录启用后，画布自己的账号密码登录与注册关闭，统一走华龙账号。
var ErrLocalLoginDisabled = errcode.ErrInvalidParams.WithMsg("本站已启用华龙账号登录，请使用华龙账号登录")

// canvasRoleForHualong 把主站角色映射为画布角色：主站管理员 → 画布运维（super_admin），其余为普通用户。
// 画布角色每次登录都按主站同步，不再在画布内单独维护。
func canvasRoleForHualong(role string) string {
	if strings.EqualFold(strings.TrimSpace(role), "admin") {
		return model.RoleSuperAdmin
	}
	return model.RoleUser
}

// LoginWithHualong 按稳定的华龙用户 ID 登录，发画布会话 token；角色按主站角色同步。
// 邮箱只是展示信息：华龙登录是唯一登录方式，同邮箱的旧画布账号不会被接管，新账号改用空邮箱建立。
// OAuth 用户可能没有邮箱，此时用户名兜底为 hualong-<id>。
func (s *UserService) LoginWithHualong(ctx context.Context, hualongID int64, email, username, role string, meta ClientMeta) (*model.LoginView, uint64, error) {
	email = normalizeEmail(email)
	if hualongID <= 0 {
		return nil, 0, errcode.ErrInvalidParams.WithMsg("网关没有返回完整身份")
	}

	// 1. 先按不可变的华龙 ID 查询；邮箱可能变化，不能用作身份凭据。
	if user, err := s.Repo.GetByHualongUserID(ctx, hualongID); err == nil {
		return s.finishHualongLogin(ctx, user, role, meta)
	} else if !errors.Is(err, repository.ErrNotFound) {
		return nil, 0, err
	}
	// 2. 同邮箱的旧画布账号不能仅凭邮箱被接管：新账号改用空邮箱，旧账号原样保留（上线前由运维清理）。
	//    OAuth 用户可能没有邮箱，此时稳定 ID 已足够区分新账号。
	if email != "" {
		if exists, err := s.Repo.EmailExists(ctx, email); err != nil {
			return nil, 0, err
		} else if exists {
			email = ""
		}
	}

	// 3. 新用户：随机密码（本地密码登录已关闭），角色按主站角色映射。
	if username == "" {
		if email == "" {
			username = fmt.Sprintf("hualong-%d", hualongID)
		} else {
			username = strings.SplitN(email, "@", 2)[0]
		}
	}
	username = sanitizeUsername(username)
	raw := make([]byte, 24)
	if _, err := rand.Read(raw); err != nil {
		return nil, 0, fmt.Errorf("生成随机密码失败：%w", err)
	}
	hashed, err := bcrypt.GenerateFromPassword(raw, bcrypt.DefaultCost)
	if err != nil {
		return nil, 0, err
	}
	initial, err := s.Policy.InitialCredits(ctx)
	if err != nil {
		return nil, 0, err
	}
	user := &model.User{Username: username, Email: email, Password: string(hashed), Status: model.UserStatusActive, HualongUserID: &hualongID, Role: canvasRoleForHualong(role)}
	return s.createHualongLogin(ctx, user, username, role, raw, initial, meta)
}

// createHualongLogin 在注册锁内重试同名竞争，然后为已创建账号签发会话。
func (s *UserService) createHualongLogin(ctx context.Context, user *model.User, username, role string, raw []byte, initial int, meta ClientMeta) (*model.LoginView, uint64, error) {
	var err error
	created := false
	for attempt := 0; attempt < 3; attempt++ {
		err = s.Repo.WithTx(ctx, func(tx repository.UserTx) error {
			return s.registerHualongInTx(ctx, tx, user, initial, meta)
		})
		if errors.Is(err, errcode.ErrEmailExists) {
			if existing, lookupErr := s.Repo.GetByHualongUserID(ctx, *user.HualongUserID); lookupErr == nil {
				return s.finishHualongLogin(ctx, existing, role, meta)
			}
			// 锁内才发现同邮箱旧账号：新账号放弃邮箱后重建，不占用旧账号的邮箱
			if user.Email != "" {
				user.Email = ""
				continue
			}
		}
		if !errors.Is(err, errcode.ErrUserExists) {
			created = err == nil
			break
		}
		user.Username = fmt.Sprintf("%s-%x", username[:min(len(username), 24)], raw[attempt%len(raw):attempt%len(raw)+2]) // min 用语言内置
	}
	if err != nil {
		return nil, 0, err
	}
	if !created {
		return nil, 0, errcode.ErrInvalidCredential
	}
	v, err4 := s.issueToken(user)
	return v, user.ID, err4
}

// LinkHualong 把已验证的华龙稳定 ID 显式绑定到当前画布账号，并为该画布账号签发会话。
// 绑定只补身份字段，不合并、不改用户名或积分，角色按主站同步；目标已绑同一 ID 时幂等成功。
func (s *UserService) LinkHualong(ctx context.Context, userID uint64, hualongID int64, role string, meta ClientMeta) (*model.LoginView, uint64, error) {
	// 1. 参数先做最小校验，避免无效事务。
	if userID == 0 || hualongID <= 0 {
		return nil, 0, errcode.ErrInvalidParams.WithMsg("绑定身份不完整")
	}

	// 2. 在同一身份事务内复核目标账号和华龙 ID：注册锁同时串行化新账号创建，
	//    防止两个实例同时把同一个华龙 ID 绑到不同画布账号。
	var target *model.User
	err := s.Repo.WithTx(ctx, func(tx repository.UserTx) error {
		var err error
		target, err = s.linkHualongInTx(ctx, tx, userID, hualongID)
		return err
	})
	if err != nil {
		return nil, 0, err
	}

	// 3. 身份提交后统一走登录收尾：更新最近登录、写审计并给目标画布账号签发 token。
	return s.finishHualongLogin(ctx, target, role, meta)
}

// HualongBound 判断当前用户是否同时有华龙稳定 ID 和已保存的用户密钥，供 /me 展示绑定状态。
func (s *MeService) HualongBound(ctx context.Context, userID uint64) (bool, error) {
	// 1. 用户没有稳定 ID 时必然未绑定，不额外查凭证表。
	user, err := s.loadUser(ctx, userID)
	if err != nil {
		return false, err
	}
	if user.HualongUserID == nil {
		return false, nil
	}
	// 2. 身份迁移与密钥写入是两个步骤；只有密钥也已落库才算前端可用的完整绑定。
	secrets, ok := s.Repo.(hualongSecretPresence)
	if !ok {
		return false, nil
	}
	return secrets.HasSecret(ctx, UserGatewaySecretName(userID))
}

// finishHualongLogin 检查账号状态、按主站角色同步画布角色，并为已绑定用户签发会话。
// 角色同步失败时拒绝登录：不能让已失去主站管理员的账号继续拿着画布管理权限。
func (s *UserService) finishHualongLogin(ctx context.Context, user *model.User, role string, meta ClientMeta) (*model.LoginView, uint64, error) {
	if user.Status == model.UserStatusDisabled {
		return nil, 0, errcode.ErrAccountDisabled
	}
	if want := canvasRoleForHualong(role); user.Role != want {
		if err := s.Repo.Update(ctx, user.ID, map[string]any{"role": want}); err != nil {
			return nil, 0, err
		}
		user.Role = want
	}
	// 更新登录时间是辅助信息，失败不影响已验证身份的用户登录。
	_ = s.Repo.Update(ctx, user.ID, map[string]any{"last_login_at": time.Now()})
	s.logLogin(ctx, user.ID, model.LoginKindLogin, model.LoginResultOK, meta)
	view, err := s.issueToken(user)
	return view, user.ID, err
}

// registerHualongInTx 在注册锁内复核身份与唯一性，按调用方给定的角色创建用户及其积分账户。
func (s *UserService) registerHualongInTx(ctx context.Context, tx repository.UserTx, user *model.User, initial int, meta ClientMeta) error {
	if err := tx.LockRegistration(ctx); err != nil {
		return err
	}
	if existing, err := tx.GetByHualongUserID(ctx, *user.HualongUserID); err == nil && existing != nil {
		return errcode.ErrEmailExists
	} else if err != nil && !errors.Is(err, repository.ErrNotFound) {
		return err
	}
	if user.Email != "" {
		if exists, err := tx.EmailExists(ctx, user.Email); err != nil {
			return err
		} else if exists {
			return errcode.ErrEmailExists
		}
	}
	// 用户名被占：让外层换名重试
	if exists, err := tx.UsernameExists(ctx, user.Username); err != nil {
		return err
	} else if exists {
		return errcode.ErrUserExists
	}
	now := time.Now()
	user.LastLoginAt = &now
	user.EmailVerifiedAt = &now
	if err := tx.Create(ctx, user); err != nil {
		if errors.Is(err, repository.ErrDuplicate) {
			return errcode.ErrUserExists
		}
		return err
	}
	if err := tx.CreateCredit(ctx, user.ID, initial); err != nil {
		return err
	}
	return tx.InsertLoginLog(ctx, &model.UserLoginLog{
		UserID: user.ID, Kind: model.LoginKindRegister, Result: model.LoginResultOK, IP: meta.IP, UserAgent: truncate(meta.UserAgent, maxUserAgentLen),
	})
}

// sanitizeUsername 用户名只留安全字符，防注入与怪名。
func sanitizeUsername(s string) string {
	var b strings.Builder
	for _, r := range strings.TrimSpace(s) {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '_', r == '-', r == '.', r > 127:
			b.WriteRune(r)
		default:
			b.WriteRune('_')
		}
	}
	out := b.String()
	if out == "" {
		return "hualong-" + hex.EncodeToString(make([]byte, 3))
	}
	return out
}

// linkHualongInTx 在注册锁内核对稳定身份、账号状态与唯一绑定，并补上身份字段。
func (s *UserService) linkHualongInTx(ctx context.Context, tx repository.UserTx, userID uint64, hualongID int64) (*model.User, error) {
	if err := tx.LockRegistration(ctx); err != nil {
		return nil, err
	}
	user, err := tx.GetByID(ctx, userID)
	if errors.Is(err, repository.ErrNotFound) {
		return nil, errcode.ErrUserNotFound
	}
	if err != nil {
		return nil, err
	}
	if user.Status == model.UserStatusDisabled {
		return nil, errcode.ErrAccountDisabled
	}
	if user.HualongUserID != nil {
		if *user.HualongUserID == hualongID {
			return user, nil
		}
		return nil, errcode.ErrHualongCanvasBound
	}
	bound, err := tx.GetByHualongUserID(ctx, hualongID)
	if err == nil && bound.ID != userID {
		return nil, errcode.ErrHualongAlreadyLinked
	}
	if err != nil && !errors.Is(err, repository.ErrNotFound) {
		return nil, err
	}

	verifiedAt := time.Now()
	if err := tx.Update(ctx, userID, map[string]any{
		"hualong_user_id":   hualongID,
		"email_verified_at": verifiedAt,
	}); err != nil {
		return nil, err
	}
	user.HualongUserID = &hualongID
	user.EmailVerifiedAt = &verifiedAt
	return user, nil
}
