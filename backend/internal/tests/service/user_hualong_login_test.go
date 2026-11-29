package service_test

import (
	"context"
	"errors"
	"testing"

	"video-canvas/internal/model"
	"video-canvas/internal/pkg/errcode"
	"video-canvas/internal/service"
)

// hualongTestUser 按 ID 取 fake 仓储里的用户（fake 的 users 是切片，下标不等于 ID）。
func hualongTestUser(repo *fakeUserRepo, id uint64) *model.User {
	for _, u := range repo.users {
		if u.ID == id {
			return u
		}
	}
	return nil
}

// 华龙登录是唯一登录方式：同邮箱的旧画布账号不会被接管，华龙身份拿到一个独立的新账号（邮箱留空）。
func TestHualongLoginDoesNotTakeOverExistingLocalAccountByEmail(t *testing.T) {
	repo := newFakeUserRepo()
	owner := repo.seed(model.User{Username: "owner", Email: "owner@example.test", Role: model.RoleSuperAdmin})
	svc, _, _, _ := newUserSvc(repo, nil)

	view, uid, err := svc.LoginWithHualong(context.Background(), 123, "owner@example.test", "other", "user", service.ClientMeta{})
	if err != nil || view == nil || uid == owner.ID {
		t.Fatalf("华龙登录应建立独立的新账号: uid=%d owner=%d err=%v", uid, owner.ID, err)
	}
	got := hualongTestUser(repo, uid)
	if got == nil || got.Email != "" || got.HualongUserID == nil || *got.HualongUserID != 123 {
		t.Fatalf("新账号不应占用旧账号的邮箱，且应记录华龙 ID: %+v", got)
	}
	if legacy := hualongTestUser(repo, owner.ID); legacy.HualongUserID != nil || legacy.Role != model.RoleSuperAdmin || legacy.Email != "owner@example.test" {
		t.Fatalf("同邮箱的旧账号必须原样保留: %+v", legacy)
	}
}

func TestHualongLoginUsesStableUserIDWhenEmailChanges(t *testing.T) {
	repo := newFakeUserRepo()
	repo.seed(model.User{Username: "admin", Email: "admin@example.test"})
	svc, _, _, _ := newUserSvc(repo, nil)

	_, firstID, err := svc.LoginWithHualong(context.Background(), 123, "old@example.test", "artist", "user", service.ClientMeta{})
	if err != nil {
		t.Fatalf("首次华龙登录: %v", err)
	}
	view, secondID, err := svc.LoginWithHualong(context.Background(), 123, "new@example.test", "artist", "user", service.ClientMeta{})
	if err != nil || view == nil || firstID != secondID {
		t.Fatalf("邮箱变化后仍应登录原画布账号: first=%d second=%d err=%v", firstID, secondID, err)
	}
}

func TestHualongLoginAcceptsOAuthUserWithoutEmail(t *testing.T) {
	repo := newFakeUserRepo()
	svc, _, _, _ := newUserSvc(repo, nil)

	view, uid, err := svc.LoginWithHualong(context.Background(), 456, "", "", "user", service.ClientMeta{})
	if err != nil || view == nil || uid == 0 {
		t.Fatalf("无邮箱的 OAuth 用户应能登录: uid=%d view=%+v err=%v", uid, view, err)
	}
	if got := repo.users[0].Username; got != "hualong-456" {
		t.Fatalf("无邮箱且无用户名时应使用稳定 ID 兜底: %q", got)
	}
	if repo.users[0].Email != "" || repo.users[0].HualongUserID == nil || *repo.users[0].HualongUserID != 456 {
		t.Fatalf("用户身份字段不对: %+v", repo.users[0])
	}
}

func TestHualongRoleDecidesCanvasRole(t *testing.T) {
	ctx := context.Background()

	t.Run("普通用户首次登录只是普通用户，不会因为排在第一位成为管理员", func(t *testing.T) {
		repo := newFakeUserRepo()
		svc, _, _, _ := newUserSvc(repo, nil)
		view, _, err := svc.LoginWithHualong(ctx, 123, "first@example.test", "artist", "user", service.ClientMeta{})
		if err != nil || view == nil || view.Role != model.RoleUser || repo.users[0].Role != model.RoleUser {
			t.Fatalf("普通用户不能被授予管理员权限: view=%+v user=%+v err=%v", view, repo.users[0], err)
		}
	})

	t.Run("华龙管理员首次登录直接成为画布运维（super_admin）", func(t *testing.T) {
		repo := newFakeUserRepo()
		svc, _, _, _ := newUserSvc(repo, nil)
		view, uid, err := svc.LoginWithHualong(ctx, 123, "boss@example.test", "boss", "admin", service.ClientMeta{})
		if err != nil || view == nil || view.Role != model.RoleSuperAdmin || hualongTestUser(repo, uid).Role != model.RoleSuperAdmin {
			t.Fatalf("华龙管理员应是画布 super_admin: view=%+v user=%+v err=%v", view, repo.users[uid], err)
		}
	})

	t.Run("已绑定账号在主站升为管理员后，下次登录同步为 super_admin", func(t *testing.T) {
		repo := newFakeUserRepo()
		id := int64(123)
		user := repo.seed(model.User{Username: "promoted", Email: "promoted@example.test", HualongUserID: &id, Role: model.RoleUser})
		svc, _, _, _ := newUserSvc(repo, nil)
		view, uid, err := svc.LoginWithHualong(ctx, id, "promoted@example.test", "promoted", "admin", service.ClientMeta{})
		if err != nil || view == nil || uid != user.ID || view.Role != model.RoleSuperAdmin || hualongTestUser(repo, user.ID).Role != model.RoleSuperAdmin {
			t.Fatalf("角色应随主站升级: view=%+v user=%+v err=%v", view, hualongTestUser(repo, user.ID), err)
		}
	})

	t.Run("主站取消管理员后，下次登录降为普通用户", func(t *testing.T) {
		repo := newFakeUserRepo()
		id := int64(123)
		user := repo.seed(model.User{Username: "demoted", Email: "demoted@example.test", HualongUserID: &id, Role: model.RoleSuperAdmin})
		svc, _, _, _ := newUserSvc(repo, nil)
		view, _, err := svc.LoginWithHualong(ctx, id, "demoted@example.test", "demoted", "user", service.ClientMeta{})
		if err != nil || view == nil || view.Role != model.RoleUser || hualongTestUser(repo, user.ID).Role != model.RoleUser {
			t.Fatalf("角色应随主站降级: view=%+v user=%+v err=%v", view, hualongTestUser(repo, user.ID), err)
		}
	})

	t.Run("角色同步写库失败时拒绝登录，不能带着旧权限进入", func(t *testing.T) {
		repo := newFakeUserRepo()
		id := int64(123)
		repo.seed(model.User{Username: "promoted", Email: "promoted@example.test", HualongUserID: &id, Role: model.RoleUser})
		repo.errs["Update"] = errBoom
		svc, _, _, _ := newUserSvc(repo, nil)
		if view, _, err := svc.LoginWithHualong(ctx, id, "promoted@example.test", "promoted", "admin", service.ClientMeta{}); !errors.Is(err, errBoom) || view != nil {
			t.Fatalf("写库失败应拒绝登录: view=%+v err=%v", view, err)
		}
	})
}

func TestHualongDisabledUserCannotLogIn(t *testing.T) {
	repo := newFakeUserRepo()
	id := int64(123)
	repo.seed(model.User{Username: "disabled", Email: "disabled@example.test", HualongUserID: &id, Status: model.UserStatusDisabled})
	svc, _, _, _ := newUserSvc(repo, nil)
	view, _, err := svc.LoginWithHualong(context.Background(), id, "disabled@example.test", "disabled", "admin", service.ClientMeta{})
	if err == nil || view != nil {
		t.Fatalf("停用的画布用户不能登录: view=%+v err=%v", view, err)
	}
}

func TestLinkHualong(t *testing.T) {
	ctx := context.Background()
	t.Run("成功：只补华龙身份，用户名与积分不变，角色按主站同步", func(t *testing.T) {
		repo := newFakeUserRepo()
		user := repo.seed(model.User{Username: "artist", Role: model.RoleAdmin, Email: "artist@example.test"})
		repo.credits[user.ID] = &model.UserCredit{UserID: user.ID, Balance: 88}
		svc, _, _, _ := newUserSvc(repo, nil)

		view, uid, err := svc.LinkHualong(ctx, user.ID, 777, "admin", service.ClientMeta{IP: "9.9.9.9"})
		if err != nil || view == nil || uid != user.ID {
			t.Fatalf("绑定应成功: uid=%d view=%+v err=%v", uid, view, err)
		}
		got := hualongTestUser(repo, user.ID)
		if got.HualongUserID == nil || *got.HualongUserID != 777 || got.EmailVerifiedAt == nil {
			t.Fatalf("应写入华龙 ID 和邮箱验证时间: %+v", got)
		}
		if got.Username != "artist" || got.Role != model.RoleSuperAdmin || repo.credits[user.ID].Balance != 88 {
			t.Fatalf("绑定不能改用户名或积分，角色按主站同步: user=%+v credit=%+v", got, repo.credits[user.ID])
		}
		if len(repo.logs) != 1 || repo.logs[0].UserID != user.ID || repo.logs[0].Kind != model.LoginKindLogin {
			t.Fatalf("绑定成功应写登录记录: %+v", repo.logs)
		}
	})

	t.Run("同一华龙 ID 已绑定到目标账号：幂等成功", func(t *testing.T) {
		repo := newFakeUserRepo()
		hualongID := int64(777)
		user := repo.seed(model.User{Username: "artist", HualongUserID: &hualongID})
		svc, _, _, _ := newUserSvc(repo, nil)

		view, uid, err := svc.LinkHualong(ctx, user.ID, hualongID, "user", service.ClientMeta{})
		if err != nil || view == nil || uid != user.ID {
			t.Fatalf("重复绑定应幂等成功: uid=%d view=%+v err=%v", uid, view, err)
		}
	})

	t.Run("目标画布账号已绑定其他华龙账号", func(t *testing.T) {
		repo := newFakeUserRepo()
		bound := int64(111)
		user := repo.seed(model.User{Username: "artist", HualongUserID: &bound})
		svc, _, _, _ := newUserSvc(repo, nil)

		_, _, err := svc.LinkHualong(ctx, user.ID, 222, "user", service.ClientMeta{})
		if codeOf(err) != errcode.ErrHualongCanvasBound.Code || err == nil || err.Error() != errcode.ErrHualongCanvasBound.Error() {
			t.Fatalf("应拒绝覆盖已有绑定: %v", err)
		}
	})

	t.Run("华龙账号已关联另一个画布账号", func(t *testing.T) {
		repo := newFakeUserRepo()
		hualongID := int64(777)
		repo.seed(model.User{Username: "other", HualongUserID: &hualongID})
		target := repo.seed(model.User{Username: "artist"})
		svc, _, _, _ := newUserSvc(repo, nil)

		_, _, err := svc.LinkHualong(ctx, target.ID, hualongID, "user", service.ClientMeta{})
		if codeOf(err) != errcode.ErrHualongAlreadyLinked.Code || err == nil || err.Error() != errcode.ErrHualongAlreadyLinked.Error() {
			t.Fatalf("应拒绝把同一华龙账号绑到第二个画布账号: %v", err)
		}
	})

	t.Run("目标不存在或已停用", func(t *testing.T) {
		repo := newFakeUserRepo()
		disabled := repo.seed(model.User{Username: "disabled", Status: model.UserStatusDisabled})
		svc, _, _, _ := newUserSvc(repo, nil)
		if _, _, err := svc.LinkHualong(ctx, 999, 777, "user", service.ClientMeta{}); codeOf(err) != errcode.ErrUserNotFound.Code {
			t.Fatalf("不存在应返回 20001: %v", err)
		}
		if _, _, err := svc.LinkHualong(ctx, disabled.ID, 777, "user", service.ClientMeta{}); codeOf(err) != errcode.ErrAccountDisabled.Code {
			t.Fatalf("停用应返回 53004: %v", err)
		}
	})

	t.Run("仓储错误透传", func(t *testing.T) {
		for _, op := range []string{"GetByID", "GetByHualongUserID"} {
			repo := newFakeUserRepo()
			target := repo.seed(model.User{Username: "artist"})
			repo.errs[op] = errBoom
			svc, _, _, _ := newUserSvc(repo, nil)
			if _, _, err := svc.LinkHualong(ctx, target.ID, 777, "user", service.ClientMeta{}); !errors.Is(err, errBoom) {
				t.Fatalf("%s 错误应透传: %v", op, err)
			}
		}
	})
}
