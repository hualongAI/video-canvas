import { useEffect, useState } from "react";
import { useLocation } from "react-router";

import { ChromePill, ChromeSeparator } from "@/components/canvas/chrome/chrome";
import { KeyChip } from "@/components/credentials/key-chip";
import { AnnouncementBar } from "@/components/home/announcement-bar";
import { SITE_HEADER_CENTER_ID } from "@/components/home/site-header-center";
import { ThemeToggle } from "@/components/theme-toggle";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { useAnnouncements } from "@/hooks/use-announcements";
import { cn } from "@/lib/utils";
import { CreditsMenu } from "@/pages/canvas/chrome/top-right-bar";
import { useBillingStore } from "@/store/billing";

/**
 * 首页与所有画布页的顶栏：吸顶、半透明，滚动后多一条底边。
 * 左边是侧栏开关（桌面端收起 / 展开，窄屏打开抽屉，和后台顶栏一致）；
 * 工作台（首页）的「工作台」标题也放在这里、和右边的胶囊同一行（设计稿 docs/design/工作台首页），窄屏放不下，改由页面自己画。
 * 右边是一颗半透明胶囊：Key | 主题切换 | 余额 / 充值；账号相关的都在侧栏底部的账号菜单里。
 * Key 放在最左：它是「这次生成花谁的钱」，比主题和余额更应该先被看到；
 * 只有开了华龙计费才出现（没开时这颗按钮没有意义，KeyChip 自己也返回 null）。
 * 正中留一个挂载点（SITE_HEADER_CENTER_ID），给各页面放收起后的工具条。
 * 正中还悬浮着公告胶囊（设计稿 docs/design/公告），不占布局；挂载点被工具条占用时它自动隐藏（index.css），
 * 窄屏中间放不下，改浮在顶栏下方。画布编辑器、短剧工作台不用这个顶栏，所以不显示公告。
 */
export function SiteHeader() {
  const [scrolled, setScrolled] = useState(false);
  const announcements = useAnnouncements();
  const isHome = useLocation().pathname === "/";
  const billingEnabled = useBillingStore((state) => state.hualongBillingEnabled);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 4);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  return (
    <header
      data-slot="site-header"
      className={cn(
        "bg-background/80 sticky top-0 z-20 flex h-14 shrink-0 items-center gap-2 border-b border-transparent px-4 backdrop-blur-xl transition-colors duration-150 md:rounded-t-[22px] md:px-5",
        scrolled && "border-border",
      )}
    >
      <SidebarTrigger className="size-8 rounded-full" />
      {isHome && (
        <h1 className="font-display hidden truncate text-[28px] leading-none font-bold tracking-tight md:ml-1 md:block">
          工作台
        </h1>
      )}
      <div
        id={SITE_HEADER_CENTER_ID}
        className="absolute top-1/2 left-1/2 flex -translate-x-1/2 -translate-y-1/2 justify-center"
      />
      {announcements.visible.length > 0 && (
        <div className="announcement-float pointer-events-none absolute top-1/2 left-1/2 z-10 flex w-[min(36rem,calc(100%-22rem))] -translate-x-1/2 -translate-y-1/2 justify-center transition-[opacity,visibility] duration-150 max-md:top-[calc(100%+0.375rem)] max-md:w-[calc(100%-2rem)] max-md:translate-y-0">
          <div className="pointer-events-auto flex max-w-full min-w-0">
            <AnnouncementBar items={announcements.visible} onClose={announcements.close} />
          </div>
        </div>
      )}
      <div className="flex-1" />
      <ChromePill>
        {billingEnabled && (
          <>
            <KeyChip />
            <ChromeSeparator />
          </>
        )}
        <ThemeToggle />
        <ChromeSeparator />
        <CreditsMenu />
      </ChromePill>
    </header>
  );
}
