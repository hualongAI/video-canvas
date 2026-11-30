package service_test

import (
	"context"
	"testing"
	"time"

	"video-canvas/internal/model"
	"video-canvas/internal/provider"
	"video-canvas/internal/provider/modelcfg"
	"video-canvas/internal/service"
)

func TestLocalRuntimePollDeadlineExpiresInsteadOfFailing(t *testing.T) {
	queryStarted := make(chan struct{}, 1)
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{PollInterval: time.Millisecond}, func(context.Context, *provider.Snapshot, provider.SubmitInput) (*provider.SubmitResult, error) {
		return &provider.SubmitResult{ProviderTaskID: "poll-deadline"}, nil
	})
	env.registry.snap.Model.Deadline = modelcfg.Duration(40 * time.Millisecond)
	env.executor.queryFn = func(ctx context.Context, _ *provider.Snapshot, _ provider.TaskRef) (*provider.QueryResult, error) {
		select {
		case queryStarted <- struct{}{}:
		default:
		}
		<-ctx.Done()
		return nil, ctx.Err()
	}

	view, err := env.svc.SubmitTask(context.Background(), 7, "poll-deadline", localRuntimeSubmitReq("draw"))
	if err != nil {
		t.Fatalf("提交任务失败：%v", err)
	}
	select {
	case <-queryStarted:
	case <-time.After(time.Second):
		t.Fatal("轮询没有使用任务 context 调用 Query")
	}
	expired := localRuntimeWaitView(t, env, 7, view.ID, "poll-deadline", func(view model.LocalRuntimeTaskView) bool {
		return model.IsTerminalStatus(view.Status)
	}, "轮询任务进入终态")
	if expired.Status != model.TaskExpired || expired.GenerationStatus != model.TaskExpired {
		t.Fatalf("Query 随任务 deadline 退出后应标记 expired，实际：%+v", expired)
	}
	if expired.ErrorCode != "memory_expired" || expired.Recoverable {
		t.Fatalf("deadline 终态信息不正确：%+v", expired)
	}
}
