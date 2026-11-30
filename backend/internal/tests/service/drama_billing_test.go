package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"

	"video-canvas/internal/drama"
	"video-canvas/internal/model"
	"video-canvas/internal/provider"
	"video-canvas/internal/service"
)

type testBillingMode struct {
	mu       sync.Mutex
	external bool
	key      string
	err      error
	users    []uint64
	usages   []string
}

func (b *testBillingMode) ExternalBilling() bool { return b.external }

func (b *testBillingMode) ResolveUserKeyForUsage(_ context.Context, userID uint64, usage, _ string) (string, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.users = append(b.users, userID)
	b.usages = append(b.usages, usage)
	return b.key, b.err
}

func (b *testBillingMode) SnapshotCredential(_ context.Context, userID uint64, usage, _ string) (string, error) {
	return fmt.Sprintf("user-gwkey:%d:%s-test", userID, usage), b.err
}

func (b *testBillingMode) ResolveCredentialSecret(ctx context.Context, userID uint64, _ string) (string, error) {
	return b.ResolveUserKeyForUsage(ctx, userID, model.HualongUsageText, "")
}

func (b *testBillingMode) resolvedUsers() []uint64 {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]uint64(nil), b.users...)
}

func (b *testBillingMode) resolvedUsages() []string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]string(nil), b.usages...)
}

type frozenCredentialBilling struct {
	*testBillingMode
	snapshot  string
	frozenKey string
	mu        sync.Mutex
	usages    []string
	resolved  []string
}

func (b *frozenCredentialBilling) SnapshotCredential(_ context.Context, _ uint64, usage, _ string) (string, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.usages = append(b.usages, usage)
	return b.snapshot, nil
}

func (b *frozenCredentialBilling) ResolveCredentialSecret(_ context.Context, _ uint64, name string) (string, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.resolved = append(b.resolved, name)
	return b.frozenKey, nil
}

func (b *frozenCredentialBilling) frozenState() ([]string, []string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]string(nil), b.usages...), append([]string(nil), b.resolved...)
}

type failingCreditPolicy struct{}

func (failingCreditPolicy) InitialCredits(context.Context) (int, error) {
	return 0, errors.New("外部计费不应读取画布初始积分")
}

// 积分流水必须满足 freeze = settle + refund，且失败任务整笔退回、不扣费。
func TestDramaLedgerConservation(t *testing.T) {
	for _, tc := range []struct {
		name    string
		outputs []string
		status  string
		settled int
	}{
		// 每次成功调用计费 5；剧本只有创作段一次调用
		{"成功只结算实际费用", []string{"剧本创作稿"}, "succeeded", 5},
		{"校验两次失败整笔退回", []string{" ", " \n "}, "failed", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newDramaMemory()
			dramaAddEpisode(r, 1, "")
			s, _ := dramaTestService(r, &dramaTextStreamer{outputs: tc.outputs}, nil)
			j, err := s.CreateJob(context.Background(), 7, 1, &model.DramaJobReq{Step: "scripts", Episodes: []int{1}})
			if err != nil {
				t.Fatal(err)
			}
			if err := s.HandleDrama(context.Background(), 7, 1, uint64(j.ID)); err != nil {
				t.Fatal(err)
			}
			sum := map[string]int{}
			for _, e := range r.ledger {
				sum[e.Type] += e.Amount
			}
			if sum[model.LedgerFreeze] != sum[model.LedgerSettle]+sum[model.LedgerRefund] {
				t.Fatalf("流水不守恒: %v", sum)
			}
			if sum[model.LedgerSettle] != tc.settled || r.jobs[0].Status != tc.status || r.credit.Frozen != 0 {
				t.Fatalf("sum=%v job=%+v credit=%+v", sum, r.jobs[0], r.credit)
			}
			// 重复投递终态任务不得再次结算或调用模型。
			if err := s.HandleDrama(context.Background(), 7, 1, uint64(j.ID)); err != nil {
				t.Fatal(err)
			}
			if r.credit.Balance != 1000-tc.settled {
				t.Fatalf("重复投递改变了余额: %+v", r.credit)
			}
		})
	}
}

func TestDramaExternalBillingSkipsCanvasCredits(t *testing.T) {
	r := newDramaMemory()
	r.credit.Balance = 0
	dramaAddEpisode(r, 1, "")
	billing := &frozenCredentialBilling{
		testBillingMode: &testBillingMode{external: true, key: "changed-current-key"},
		snapshot:        "user-gwkey:7:text-v1",
		frozenKey:       "frozen-text-key",
	}
	e := &dramaTextStreamer{outputs: []string{`{"script_md":"外部计费剧本"}`}}
	s, _ := dramaTestServiceWithOptions(r, e, nil, billing, failingCreditPolicy{}, nil)

	j, err := s.CreateJob(context.Background(), 7, 1, &model.DramaJobReq{Step: "scripts", Episodes: []int{1}})
	if err != nil {
		t.Fatal(err)
	}
	if got := r.jobs[0].FrozenCredits; got != 0 {
		t.Fatalf("外部计费任务冻结额应为 0：%d", got)
	}
	var frozen provider.Snapshot
	if err := json.Unmarshal(r.jobs[0].ConfigSnapshot, &frozen); err != nil {
		t.Fatal(err)
	}
	if frozen.UserSecretName != billing.snapshot {
		t.Fatalf("提交时必须冻结 text 用途 Key：%q", frozen.UserSecretName)
	}
	if err := s.HandleDrama(context.Background(), 7, 1, uint64(j.ID)); err != nil {
		t.Fatal(err)
	}
	job := r.jobs[0]
	if job.Status != "succeeded" || job.FrozenCredits != 0 || job.Credits != 0 {
		t.Fatalf("应保留成功状态且金额归零：%+v", job)
	}
	if r.credit.Balance != 0 || r.credit.Frozen != 0 || len(r.ledger) != 0 {
		t.Fatalf("外部计费不应动画布账户或流水：credit=%+v ledger=%+v", r.credit, r.ledger)
	}
	if len(e.targets) == 0 || e.targets[0].APIKey != billing.frozenKey {
		t.Fatalf("worker 必须使用提交时冻结的 Key：%+v", e.targets)
	}
	usages, resolved := billing.frozenState()
	if len(usages) != 1 || usages[0] != "text" ||
		len(resolved) != 1 || resolved[0] != billing.snapshot {
		t.Fatalf("提交/执行凭据轨迹不符：usages=%v resolved=%v", usages, resolved)
	}
}

// 拆解里写提示词失败不影响拆解：资产留在画布上，接续的提示词任务只处理这次新建的资产，而不是整张画布。
func TestDramaAssetPromptsRetryKeepsNewAssetList(t *testing.T) {
	r := newDramaMemory()
	r.project.Ratio = "9:16"
	dramaAddEpisode(r, 1, "正文")
	asset := drama.Asset{Type: "character", Name: "林川", Aliases: []string{}, Episodes: []int{1}, Description: "人物"}
	raw, _ := json.Marshal(drama.BreakdownOutput{Assets: []drama.Asset{asset}})
	good, _ := json.Marshal(drama.AssetPromptsOutput{Prompts: []drama.AssetPrompt{{NodeID: "new", Prompt: "角色正向描述"}}})
	// 拆解：创作段、格式段；提示词：创作段、格式段两次非法；接续任务：创作段、格式段
	e := &dramaTextStreamer{outputs: []string{"拆解稿", string(raw), "提示词稿", `{bad`, `{bad`, "提示词稿二", string(good)}}
	c := &dramaPipelineCanvas{created: []service.DramaCanvasAsset{{NodeID: "new", Asset: asset}}}
	c.mem = r
	s, _ := dramaTestService(r, e, c)
	ctx := context.Background()

	j, err := s.CreateJob(ctx, 7, 1, &model.DramaJobReq{Step: "breakdown", Episodes: []int{1}})
	if err != nil {
		t.Fatal(err)
	}
	if err = s.HandleDrama(ctx, 7, 1, uint64(j.ID)); err != nil {
		t.Fatal(err)
	}
	// 拆解里的提示词两次输出非法：拆解照样成功、只扣拆解那次，接一个提示词任务。
	// 拆解两次调用各 5；提示词的两段有一段失败，这次的提示词不扣费
	if r.jobs[0].Status != "succeeded" || r.jobs[0].Credits != 10 || c.applied != 1 || len(r.jobs) != 2 || r.jobs[1].Step != "asset_prompts" {
		t.Fatalf("jobs=%+v applied=%d", r.jobs, c.applied)
	}
	if err = s.HandleDrama(ctx, 7, 1, r.jobs[1].ID); err != nil {
		t.Fatal(err)
	}
	last := e.prompts[len(e.prompts)-1]
	if r.jobs[1].Status != "succeeded" || c.prompts["new"] != "角色正向描述" || !strings.Contains(last, `"node_id":"new"`) {
		t.Fatalf("job=%+v prompts=%v prompt=%s", r.jobs[1], c.prompts, last)
	}
	// 失败的提示词不扣费，成功的拆解与接续任务各扣一次。
	if r.credit.Balance != 1000-4*5 || r.credit.Frozen != 0 {
		t.Fatalf("credit=%+v", r.credit)
	}
}
