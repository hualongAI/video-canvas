package service

// 华龙卫星登录：用户在网关面板登录后授权回跳，画布按网关给的邮箱找/建用户并直接发会话。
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

// LoginWithHualong 卫星登录：按邮箱找用户（没有则创建，首个用户=超管），发会话 token。
// username 由网关提供，为空时取邮箱前缀；与已有本地用户撞用户名时自动加后缀。
func (s *UserService) LoginWithHualong(ctx context.Context, email, username string, meta ClientMeta) (*model.LoginView, uint64, error) {
	email = normalizeEmail(email)
	if email == "" {
		return nil, 0, errcode.ErrInvalidParams.WithMsg("网关没有返回邮箱")
	}

	// 1. 已有用户：按邮箱找（注册锁外先查，命中即登录）
	if exists, err := s.Repo.EmailExists(ctx, email); err != nil {
		return nil, 0, err
	} else if exists {
		user, err := s.findUserByEmail(ctx, email)
		if err != nil {
			return nil, 0, err
		}
		if user.Status == model.UserStatusDisabled {
			return nil, 0, errcode.ErrAccountDisabled
		}
		now := time.Now()
		_ = s.Repo.Update(ctx, user.ID, map[string]any{"last_login_at": now})
		s.logLogin(ctx, user.ID, model.LoginKindLogin, model.LoginResultOK, meta)
		v, err := s.issueToken(user)
		return v, user.ID, err
	}

	// 2. 新用户：随机密码（不可登录本地密码面），首用户=超管
	if username == "" {
		username = strings.SplitN(email, "@", 2)[0]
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
	user := &model.User{Username: username, Email: email, Password: string(hashed), Status: model.UserStatusActive}
	created := false
	for attempt := 0; attempt < 3; attempt++ {
		err = s.Repo.WithTx(ctx, func(tx repository.UserTx) error {
			return s.registerHualongInTx(ctx, tx, user, initial, meta)
		})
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
		// 并发下别人先建了同邮箱：回落到已有用户登录
		u2, err2 := s.findUserByEmail(ctx, email)
		if err2 != nil {
			return nil, 0, err
		}
		v, err3 := s.issueToken(u2)
		return v, u2.ID, err3
	}
	v, err4 := s.issueToken(user)
	return v, user.ID, err4
}

// registerHualongInTx 卫星登录建号事务：锁内复核首用户与唯一性，写积分与登录记录（邮箱视为已验证）。
func (s *UserService) registerHualongInTx(ctx context.Context, tx repository.UserTx, user *model.User, initial int, meta ClientMeta) error {
	if err := tx.LockRegistration(ctx); err != nil {
		return err
	}
	n, err := tx.Count(ctx)
	if err != nil {
		return err
	}
	if exists, err := tx.EmailExists(ctx, user.Email); err != nil {
		return err
	} else if exists {
		return errcode.ErrEmailExists
	}
	// 用户名被占：让外层换名重试
	if exists, err := tx.UsernameExists(ctx, user.Username); err != nil {
		return err
	} else if exists {
		return errcode.ErrUserExists
	}
	user.Role = model.RoleUser
	if n == 0 {
		user.Role = model.RoleSuperAdmin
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

// findUserByEmail 邮箱没有直接的仓库方法：注册锁事务里查（EmailExists+Create 同一事务口径）。
// 这里用只读事务查一次。
func (s *UserService) findUserByEmail(ctx context.Context, email string) (*model.User, error) {
	var found *model.User
	err := s.Repo.WithTx(ctx, func(tx repository.UserTx) error {
		u, err := tx.GetByEmail(ctx, email)
		found = u
		return err
	})
	if err != nil {
		return nil, err
	}
	return found, nil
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
