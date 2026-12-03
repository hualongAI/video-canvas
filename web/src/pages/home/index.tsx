import { useEffect, useState } from "react";
import { motion, useReducedMotion } from "motion/react";

import { KeyGuide } from "@/components/credentials/key-guide";
import { Composer } from "@/components/home/composer";
import { GreetingTitle } from "@/components/home/greeting-title";
import { RecentRecords } from "@/components/home/recent-records";
import { DURATION, EASE_OUT } from "@/lib/motion";
import { useComposerStore } from "@/store/composer";
import { takeCarry } from "@/utils/home/carry";
import { greeting } from "@/utils/home/home";

/**
 * 创作页（简单工作台）：问候语 + 首次 Key 引导 + 输入卡片 + 最近生成。
 * 画布、短剧、营销的入口已经挪到左侧栏，这里只留「一句话出图 / 出视频」这一条主路径，
 * 不再有顶部的四段胶囊和三个 tab 内容区，也没有标题后方的光晕、标题与卡片上的流光。
 * 内容整体按视口高度留出顶部空白，视觉上居中偏上；用 svh 比例而不是把整组内容垂直居中，
 * 这样有「最近生成」和没有时标题都不会跳。
 */
export default function Home() {
  /** 问候语只在进入页面时算一次 */
  const [hello] = useState(() => greeting(new Date().getHours()));
  const fill = useComposerStore((state) => state.fill);
  const mode = useComposerStore((state) => state.mode);
  const reduced = useReducedMotion();
  const rise = reduced ? 0 : 6;
  /** 引导条跟着输入卡片的模式走：切到视频而视频 Key 没配时，提示也跟着换 */
  const usage = mode === "video" ? "video" : "image";

  /** 登录页「做同款」带来的提示词：只取一次，填进输入卡片并聚焦，不自动提交，由用户确认后再发 */
  useEffect(() => {
    const carried = takeCarry();
    if (carried) fill(carried);
  }, [fill]);

  return (
    <div className="mx-auto w-full max-w-260 overflow-x-clip px-4 pt-[clamp(1rem,10svh,6rem)] pb-24 md:px-6">
      <div className="relative flex flex-col items-center gap-6 pt-3 text-center">
        <GreetingTitle hello={hello} />
      </div>

      <motion.div
        initial={{ opacity: 0, y: rise }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: DURATION.base, ease: EASE_OUT, delay: 0.3 }}
        className="mt-7"
      >
        <KeyGuide usage={usage} />
        <Composer target="new" />
        <RecentRecords />
      </motion.div>
    </div>
  );
}
