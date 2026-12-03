import { ChevronRight } from "lucide-react";
import { Link } from "react-router";

import { RecordView } from "@/components/conversation/record-view";
import { addResultAsReference } from "@/hooks/use-record-actions";
import { useRecentRecords } from "@/hooks/use-recent-records";

/**
 * 首页「最近生成」：展示最近一段对话里最新的几条记录，并给出进入对话页的入口。
 * 记录和对话页共用 RecordView，结果可以直接用作参考图。
 */
export function RecentRecords() {
  const { records, conversationId } = useRecentRecords();
  if (records.length === 0 || !conversationId) return null;

  return (
    <section data-slot="recent-records" className="mt-10">
      <div className="mb-3 flex h-6 items-center justify-between gap-4">
        <h2 className="text-sm font-medium">最近生成</h2>
        <Link
          to={`/conversations/${conversationId}`}
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 inline-flex items-center gap-0.5 rounded-md px-1 text-[13px] transition-colors duration-120 outline-none focus-visible:ring-3"
        >
          查看对话
          <ChevronRight className="size-3.5" aria-hidden />
        </Link>
      </div>

      <div className="bg-card border-border flex flex-col gap-6 rounded-3xl border p-4 shadow-[0_1px_2px_oklch(0_0_0/0.04),0_18px_40px_-28px_oklch(0_0_0/0.35)] md:p-5 [&>[data-slot=conversation-record]]:mb-0">
        {records.map((record) => (
          <RecordView
            key={record.id}
            record={record}
            conversationId={conversationId}
            onUseAsRef={addResultAsReference}
          />
        ))}
      </div>
    </section>
  );
}
