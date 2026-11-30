package service_test

import (
	"context"
	"testing"
	"time"

	"video-canvas/internal/model"
	"video-canvas/internal/pkg/logger"
	"video-canvas/internal/provider"
	"video-canvas/internal/provider/modelcfg"
	"video-canvas/internal/service"
)

type asyncSubmitResult struct {
	view *model.LocalRuntimeTaskView
	err  error
}

// submitAsyncRuntime 在受理后模拟浏览器请求结束，生成任务必须仍可继续。
func submitAsyncRuntime(t *testing.T, env *localRuntimeEnv, key string) *model.LocalRuntimeTaskView {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan asyncSubmitResult, 1)
	go func() {
		view, err := env.svc.SubmitTask(ctx, 7, key, localRuntimeSubmitReq("draw"))
		done <- asyncSubmitResult{view, err}
	}()
	select {
	case result := <-done:
		if result.err != nil || result.view == nil {
			t.Fatalf("未受理任务：%+v", result)
		}
		return result.view
	case <-time.After(200 * time.Millisecond):
		t.Fatal("发送未及时返回受理回执")
		return nil
	}
}

// waitAsyncRuntimeStatus 只读取任务状态，不提前触发产物领取。
func waitAsyncRuntimeStatus(t *testing.T, env *localRuntimeEnv, id uint64, status string) *model.LocalRuntimeTaskView {
	t.Helper()
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		views, err := env.svc.ListTasks(context.Background(), 7, nil)
		if err != nil {
			t.Fatal(err)
		}
		for _, view := range views {
			if view.ID == id && view.Status == status {
				return &view
			}
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("任务 %d 未进入 %s", id, status)
	return nil
}

func TestLocalRuntimeAsyncSubmitAcknowledgesBeforeImageCompletes(t *testing.T) {
	started, release := make(chan context.Context, 1), make(chan struct{})
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{}, func(ctx context.Context, _ *provider.Snapshot, _ provider.SubmitInput) (*provider.SubmitResult, error) {
		started <- ctx
		select {
		case <-release:
			return localRuntimeImmediate(provider.Output{Type: provider.OutputText, Text: "done"})(ctx, nil, provider.SubmitInput{})
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	})
	defer close(release)
	requestCtx, cancelRequest := context.WithCancel(context.Background())
	defer cancelRequest()
	done := make(chan asyncSubmitResult, 1)
	go func() {
		view, err := env.svc.SubmitTask(requestCtx, 7, "async-image", localRuntimeSubmitReq("draw"))
		done <- asyncSubmitResult{view, err}
	}()
	var result asyncSubmitResult
	select {
	case result = <-done:
	case <-time.After(200 * time.Millisecond):
		t.Fatal("慢生图仍占住初次发送；受理回执应先于图片返回")
	}
	if result.err != nil || result.view == nil || result.view.ID == 0 || model.IsTerminalStatus(result.view.Status) {
		t.Fatalf("没有返回进行中的任务回执：%+v", result)
	}
	cancelRequest()
	var executionCtx context.Context
	select {
	case executionCtx = <-started:
	case <-time.After(time.Second):
		t.Fatal("后台提交未启动")
	}
	if executionCtx.Err() != nil || !logger.PrivateContent(executionCtx) {
		t.Fatal("已受理任务应脱离浏览器请求并保留隐私标记")
	}
	if _, ok := executionCtx.Deadline(); !ok {
		t.Fatal("后台提交必须受任务时限约束")
	}
	retried, err := env.svc.SubmitTask(context.Background(), 7, "async-image", localRuntimeSubmitReq("retry"))
	if err != nil || retried.ID != result.view.ID {
		t.Fatalf("同一幂等键没有复用任务：view=%+v err=%v", retried, err)
	}
	submits, _, _ := env.executor.counts()
	if submits != 1 {
		t.Fatalf("同一次发送调用了 %d 次上游", submits)
	}
}

func TestLocalRuntimeAsyncSubmitFailureIsVisibleWithoutResubmission(t *testing.T) {
	release := make(chan struct{})
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{}, func(ctx context.Context, _ *provider.Snapshot, _ provider.SubmitInput) (*provider.SubmitResult, error) {
		select {
		case <-release:
			return nil, &provider.Error{Class: provider.ClassSubmitUnknown, Message: "private upstream payload"}
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	})
	done := make(chan asyncSubmitResult, 1)
	go func() {
		view, err := env.svc.SubmitTask(context.Background(), 7, "async-unknown", localRuntimeSubmitReq("draw"))
		done <- asyncSubmitResult{view, err}
	}()
	var result asyncSubmitResult
	select {
	case result = <-done:
	case <-time.After(200 * time.Millisecond):
		close(release)
		t.Fatal("受理任务仍在等待上游结果")
	}
	close(release)
	if result.err != nil || result.view == nil {
		t.Fatalf("受理失败：%+v", result)
	}
	view := waitAsyncRuntimeStatus(t, env, result.view.ID, model.LocalRuntimeTaskUnknown)
	if view.Recoverable || view.ErrorCode != "submit_unknown" || view.ErrorMessage == "private upstream payload" {
		t.Fatalf("未知提交结果必须安全展示且不可自动重发：%+v", view)
	}
	retried, err := env.svc.SubmitTask(context.Background(), 7, "async-unknown", localRuntimeSubmitReq("again"))
	submits, _, _ := env.executor.counts()
	if err != nil || retried.ID != view.ID || submits != 1 {
		t.Fatalf("未知任务被重新提交：view=%+v err=%v submits=%d", retried, err, submits)
	}
}

func TestLocalRuntimeAsyncCloseCancelsAndWaitsForSubmit(t *testing.T) {
	started, canceled, release := make(chan struct{}), make(chan struct{}), make(chan struct{})
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{}, func(ctx context.Context, _ *provider.Snapshot, _ provider.SubmitInput) (*provider.SubmitResult, error) {
		close(started)
		<-ctx.Done()
		close(canceled)
		<-release
		return nil, ctx.Err()
	})
	go func() {
		_, _ = env.svc.SubmitTask(context.Background(), 7, "async-close", localRuntimeSubmitReq("draw"))
	}()
	select {
	case <-started:
	case <-time.After(time.Second):
		close(release)
		t.Fatal("后台提交未启动")
	}
	closed := make(chan struct{})
	go func() { env.svc.Close(); close(closed) }()
	select {
	case <-canceled:
	case <-time.After(200 * time.Millisecond):
		close(release)
		t.Fatal("关闭服务没有取消正在提交的请求")
	}
	select {
	case <-closed:
		close(release)
		t.Fatal("上游尚未退出，服务已提前关闭")
	default:
	}
	close(release)
	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Fatal("后台提交退出后关闭仍未完成")
	}
}

func TestLocalRuntimeAsyncImageCompletesAfterAcknowledgement(t *testing.T) {
	release := make(chan struct{})
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{}, func(ctx context.Context, _ *provider.Snapshot, in provider.SubmitInput) (*provider.SubmitResult, error) {
		select {
		case <-release:
			return localRuntimeImmediate(provider.Output{Type: provider.OutputText, MediaType: model.KindText, Text: "result"})(ctx, nil, in)
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	})
	view := submitAsyncRuntime(t, env, "async-result")
	close(release)
	waitAsyncRuntimeStatus(t, env, view.ID, model.TaskFinalizing)
	finished, err := env.svc.GetTask(context.Background(), 7, view.ID)
	if err != nil || finished.Status != model.TaskSucceeded || len(finished.Outputs) != 1 || finished.Outputs[0].Text != "result" {
		t.Fatalf("受理后的结果未完成领取：view=%+v err=%v", finished, err)
	}
}

func TestLocalRuntimeAsyncCancelInterruptsSubmitAndDiscardsLateResult(t *testing.T) {
	started, canceled := make(chan struct{}), make(chan struct{})
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{}, func(ctx context.Context, _ *provider.Snapshot, in provider.SubmitInput) (*provider.SubmitResult, error) {
		close(started)
		<-ctx.Done()
		close(canceled)
		return localRuntimeImmediate(provider.Output{Type: provider.OutputText, Text: "late"})(ctx, nil, in)
	})
	view := submitAsyncRuntime(t, env, "async-cancel")
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("上游提交未启动")
	}
	after, err := env.svc.CancelTask(context.Background(), 7, view.ID)
	if err != nil || after.Status != model.TaskCanceled {
		t.Fatalf("取消未生效：view=%+v err=%v", after, err)
	}
	select {
	case <-canceled:
	case <-time.After(time.Second):
		t.Fatal("取消未传递至正在提交的上游请求")
	}
	env.svc.Close()
	after, err = env.svc.GetTask(context.Background(), 7, view.ID)
	if err != nil || after.Status != model.TaskCanceled || len(after.Outputs) != 0 {
		t.Fatalf("迟到结果复活了已取消任务：view=%+v err=%v", after, err)
	}
}

func TestLocalRuntimeAsyncSubmitDeadlineExpiresWithoutRetry(t *testing.T) {
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{}, func(ctx context.Context, _ *provider.Snapshot, _ provider.SubmitInput) (*provider.SubmitResult, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	})
	env.registry.snap.Model.Deadline = modelcfg.Duration(30 * time.Millisecond)
	view := submitAsyncRuntime(t, env, "async-deadline")
	expired := waitAsyncRuntimeStatus(t, env, view.ID, model.TaskExpired)
	if expired.ErrorCode != "memory_expired" || expired.Recoverable {
		t.Fatalf("到期状态不正确：%+v", expired)
	}
	submits, _, _ := env.executor.counts()
	if submits != 1 {
		t.Fatalf("到期后调用上游 %d 次", submits)
	}
}

func TestLocalRuntimeAsyncSubmitPanicKeepsUnknownReceipt(t *testing.T) {
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{}, func(context.Context, *provider.Snapshot, provider.SubmitInput) (*provider.SubmitResult, error) {
		panic("private model response must not be exposed")
	})
	view := submitAsyncRuntime(t, env, "async-panic")
	unknown := waitAsyncRuntimeStatus(t, env, view.ID, model.LocalRuntimeTaskUnknown)
	if unknown.ErrorCode != "submit_unknown" || unknown.Recoverable {
		t.Fatalf("后台异常不得丢回执或自动重试：%+v", unknown)
	}
}

func TestLocalRuntimeAsyncRejectsNewTaskAfterClose(t *testing.T) {
	env := newLocalRuntimeEnv(t, service.LocalRuntimeOptions{}, nil)
	env.svc.Close()
	view, err := env.svc.SubmitTask(context.Background(), 7, "closed", localRuntimeSubmitReq("draw"))
	if err == nil || view != nil || len(env.repo.snapshot()) != 0 {
		t.Fatalf("已关闭服务仍受理新任务：view=%+v err=%v", view, err)
	}
	submits, _, _ := env.executor.counts()
	if submits != 0 {
		t.Fatal("已关闭服务仍调用上游")
	}
}
