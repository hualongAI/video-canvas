import { useCallback, useState } from "react";
import { useNavigate } from "react-router";
import { toast } from "sonner";

import { createCanvas } from "@/api/canvas";
import type { RecordDto } from "@/api/conversation/type";
import type { TaskOutput, TaskView } from "@/api/generation-task/type";
import { mergeRecordTasks } from "@/hooks/use-record-actions";
import { useTasksStore } from "@/store/tasks";
import {
  buildOutputCanvasGraph,
  buildRecordCanvasGraph,
  hasSendableOutputs,
  recordCanvasTitle,
  sendableOutput,
} from "@/utils/conversation/to-canvas";
import { ApiError } from "@/utils/requests/request";

/**
 * 把对话记录里成功生成的图片、视频发到一张新画布。
 * 任务快照从任务库取最新版本；没有可发送的结果时提示，创建成功后跳到画布页。
 * @returns send 发送整条记录的全部结果；sendOutput 只发送一份产出；busy 是否正在创建画布
 */
export function useSendToCanvas() {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);

  /** 用图谱新建画布并打开；请求层的 ApiError 已经弹过提示，这里只兜底非请求错误 */
  const createAndOpen = useCallback(
    async (record: RecordDto, graph: ReturnType<typeof buildRecordCanvasGraph>) => {
      setBusy(true);
      try {
        const canvas = await createCanvas({ title: recordCanvasTitle(record), graph });
        navigate(`/canvas/${canvas.id}`);
        return true;
      } catch (error) {
        if (!(error instanceof ApiError)) toast.error("发到画布失败，请稍后重试");
        return false;
      } finally {
        setBusy(false);
      }
    },
    [navigate],
  );

  const send = useCallback(
    async (record: RecordDto): Promise<boolean> => {
      const tasks = mergeRecordTasks(record, useTasksStore.getState().tasks);
      if (!hasSendableOutputs(tasks)) {
        toast.error("没有可发送的生成结果");
        return false;
      }
      return createAndOpen(record, buildRecordCanvasGraph(record, tasks));
    },
    [createAndOpen],
  );

  const sendOutput = useCallback(
    async (record: RecordDto, task: TaskView, output: TaskOutput): Promise<boolean> => {
      if (!sendableOutput(task, output)) {
        toast.error("这个结果不能发到画布");
        return false;
      }
      return createAndOpen(record, buildOutputCanvasGraph(record, task, output));
    },
    [createAndOpen],
  );

  return { send, sendOutput, busy };
}
