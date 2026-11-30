package service

import (
	"errors"

	"video-canvas/internal/provider"
)

const (
	localRuntimeMaxPreparedBytes = 64 << 10
	localRuntimeMaxStateBytes    = 64 << 10
	localRuntimeMaxOutputs       = 64
	localRuntimeMaxResultBytes   = 4 << 20
	localRuntimeMaxURLBytes      = 32 << 10
)

func validateLocalRuntimePrepared(prepared []byte) error {
	if len(prepared) > localRuntimeMaxPreparedBytes {
		return errors.New("准备阶段结果超过单任务上限")
	}
	return nil
}

func validateLocalRuntimeQueryResult(result *provider.QueryResult) error {
	if result == nil {
		return errors.New("上游结果为空")
	}
	if len(result.State) > localRuntimeMaxStateBytes {
		return errors.New("插件状态超过单任务上限")
	}
	if len(result.Outputs) > localRuntimeMaxOutputs {
		return errors.New("产物数量超过单任务上限")
	}
	total := 0
	for _, output := range result.Outputs {
		total += len(output.Text) + len(output.Mime) + len(output.MediaType)
		if len(output.URL) > localRuntimeMaxURLBytes {
			return errors.New("产物 URL 超过单任务上限")
		}
		if total > localRuntimeMaxResultBytes {
			return errors.New("文本产物总大小超过单任务上限")
		}
	}
	return nil
}
