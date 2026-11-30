package repository_test

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"video-canvas/internal/model"
	. "video-canvas/internal/repository"
)

func TestLocalRuntimeTaskRepositoryConcurrentReceiptAndIsolation(t *testing.T) {
	ctx := context.Background()
	db := isolatedDB(t, &model.LocalRuntimeTaskReceipt{})
	repo := NewLocalRuntimeTaskRepository(db)
	now := time.Now().UTC().Truncate(time.Microsecond)
	const workers = 20

	var inserted atomic.Int32
	errs := make(chan error, workers)
	var wg sync.WaitGroup
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			row := &model.LocalRuntimeTaskReceipt{
				UserID: 7, IdempotencyKey: "agent:same", ModelKey: "text:agent.chat",
				Status: model.TaskRunning, GenerationStatus: model.TaskRunning,
				MemoryStatus: model.LocalRuntimeMemoryPending, Version: 1,
				CreatedAt: now, UpdatedAt: now,
			}
			ok, err := repo.Create(ctx, row)
			if err == nil && ok {
				inserted.Add(1)
			}
			errs <- err
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("并发创建失败：%v", err)
		}
	}
	if inserted.Load() != 1 {
		t.Fatalf("同用户同幂等键只能插入一次，实际 %d", inserted.Load())
	}
	row, err := repo.FindByIdempotencyKey(ctx, 7, "agent:same")
	if err != nil {
		t.Fatalf("查询回执失败：%v", err)
	}

	other := &model.LocalRuntimeTaskReceipt{
		UserID: 8, IdempotencyKey: "agent:same", ModelKey: "text:agent.chat",
		Status: model.TaskRunning, GenerationStatus: model.TaskRunning,
		MemoryStatus: model.LocalRuntimeMemoryPending, Version: 1,
		CreatedAt: now, UpdatedAt: now,
	}
	ok, err := repo.Create(ctx, other)
	if err != nil || !ok {
		t.Fatalf("不同用户可使用同键：ok=%v err=%v", ok, err)
	}
	if _, err := repo.FindByID(ctx, 8, row.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("跨用户按 ID 查询必须隐藏：%v", err)
	}

	row.Status = model.TaskSucceeded
	row.GenerationStatus = model.LocalRuntimeGenerationSucceeded
	row.MemoryStatus = model.LocalRuntimeMemoryReady
	row.Version++
	row.UpdatedAt = now.Add(time.Second)
	if err := repo.Update(ctx, row); err != nil {
		t.Fatalf("更新状态失败：%v", err)
	}
	updated, err := repo.FindByID(ctx, 7, row.ID)
	if err != nil {
		t.Fatalf("读取更新后回执失败：%v", err)
	}
	if updated.IdempotencyKey != "agent:same" || updated.ModelKey != "text:agent.chat" ||
		updated.Status != model.TaskSucceeded || updated.MemoryStatus != model.LocalRuntimeMemoryReady {
		t.Fatalf("状态更新破坏了不可变字段：%+v", updated)
	}

	// 更旧的版本即使最后到达也不能覆盖已经写入的终态。
	stale := *updated
	stale.Status = model.TaskCanceled
	stale.Version = 2
	if err := repo.Update(ctx, &stale); !errors.Is(err, ErrStaleVersion) {
		t.Fatalf("倒序更新应返回 ErrStaleVersion：%v", err)
	}
	finalRow, err := repo.FindByID(ctx, 7, row.ID)
	if err != nil || finalRow.Status != model.TaskSucceeded || finalRow.Version != updated.Version {
		t.Fatalf("旧版本覆盖了新终态：row=%+v err=%v", finalRow, err)
	}
}

func TestLocalRuntimeTaskReceiptSchemaContainsNoContentColumns(t *testing.T) {
	db := isolatedDB(t, &model.LocalRuntimeTaskReceipt{})
	rows, err := db.Raw(`SELECT column_name FROM information_schema.columns
		WHERE table_schema = current_schema() AND table_name = 'local_runtime_task_receipts'`).Rows()
	if err != nil {
		t.Fatalf("读取表结构失败：%v", err)
	}
	defer rows.Close()
	forbidden := map[string]bool{
		"input": true, "input_json": true, "output": true, "output_json": true,
		"prompt": true, "request_body": true, "response_body": true, "result": true,
	}
	for rows.Next() {
		var column string
		if err := rows.Scan(&column); err != nil {
			t.Fatalf("读取列名失败：%v", err)
		}
		if forbidden[column] {
			t.Fatalf("最小回执表不能包含创作正文列：%s", column)
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("遍历列名失败：%v", err)
	}
}
