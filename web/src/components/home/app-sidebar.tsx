import { useId, type ComponentType, type MouseEvent, type SVGProps } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { Clapperboard, Film, FolderOpen, ShieldCheck, ShoppingBag, Workflow } from "lucide-react";

import { CanvasCover } from "@/components/home/canvas-cover";
import { ConversationList } from "@/components/home/conversation-list";
import { INFINITE_CANVAS_PATH, useProGate } from "@/components/home/pro-gate";
import { ListItem, ListSection, ListSkeleton } from "@/components/home/sidebar-list";
import { NAV_LINK_CLASS, NavActiveHighlight, SidebarBrand } from "@/components/home/sidebar-nav";
import { SidebarAccount } from "@/components/home/sidebar-account";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  useSidebar,
} from "@/components/ui/sidebar";
import { useMarketingBusy } from "@/hooks/use-marketing-busy";
import { useRecentCanvases } from "@/hooks/use-recent-canvases";
import { cn } from "@/lib/utils";
import { useCanEnterAdmin } from "@/pages/canvas/chrome/top-right-bar";

/** 侧栏里的一项导航 */
type NavItem = {
  /** 显示名，收起后也是 Tooltip 的文字 */
  label: string;
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  /** 跳转地址 */
  to: string;
  /** 名字右侧的新功能角标 */
  badge?: string;
  /** 进去之前先说明一次（只有无限画布） */
  gate?: boolean;
};

/** 一级导航：只有工作台和作品 */
const NAV: NavItem[] = [
  { label: "工作台", icon: Clapperboard, to: "/" },
  { label: "作品", icon: FolderOpen, to: "/assets" },
];

/** 专业工具：另一套工作流，单独一组，和一级导航隔开 */
const PRO_NAV: NavItem[] = [
  { label: "无限画布", icon: Workflow, to: INFINITE_CANVAS_PATH, gate: true },
  { label: "短剧工作室", icon: Film, to: "/drama" },
  { label: "营销工作室", icon: ShoppingBag, to: "/marketing", badge: "New" },
];

/** 每个分组最多列几项 */
const LIST_LIMIT = 6;

/**
 * 一项导航。onNavigate 是进门前的一道拦截：无限画布第一次进的时候会拦下这次跳转、先说明一次。
 */
function NavButton({
  item,
  active,
  onNavigate,
}: {
  item: NavItem;
  active: boolean;
  onNavigate?: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  const { setOpenMobile } = useSidebar();
  const marketingBusy = useMarketingBusy();
  const busy = item.to === "/marketing" && marketingBusy;

  return (
    <SidebarMenuButton
      isActive={active}
      tooltip={item.label}
      aria-current={active ? "page" : undefined}
      className={NAV_LINK_CLASS}
      render={
        <Link
          to={item.to}
          onClick={(event) => {
            onNavigate?.(event);
            // 被拦下（先弹一次说明）时先别关抽屉
            if (!event.defaultPrevented) setOpenMobile(false);
          }}
        />
      }
    >
      {active && <NavActiveHighlight layoutId="home-nav-active" />}
      <item.icon />
      {/* 收起成图标栏时藏起文字；不能靠「最后一个子元素」规则，带角标的项最后一个是角标 */}
      <span className="group-data-[collapsible=icon]:hidden">{item.label}</span>
      {busy && (
        <span
          role="img"
          aria-label="有生成进行中"
          title="有生成进行中"
          className="bg-beam ml-auto size-1.5 animate-pulse rounded-full group-data-[collapsible=icon]:hidden"
        />
      )}
      {item.badge && (
        <span
          className={cn(
            "bg-beam/15 text-beam rounded-full px-1.5 py-px text-[10px] leading-4 font-medium group-data-[collapsible=icon]:hidden",
            busy ? "ml-1.5" : "ml-auto",
          )}
        >
          {item.badge}
        </span>
      )}
    </SidebarMenuButton>
  );
}

/**
 * 「专业工具」分组的小标题：展开时是「专业工具」加一枚 PRO 角标。
 * 收起成图标栏后这一栏只有 40px 宽、写不下四个字：文字只留给读屏（sr-only），
 * 视觉上留居中的 PRO 角标和一条分隔线，仍然认得出这是一组（里面每项都有 Tooltip）。
 */
function ProGroupHeading({ id }: { id: string }) {
  return (
    <div
      id={id}
      title="专业工具"
      className="text-muted-foreground mt-1 mb-1 flex h-6 items-center gap-2 pr-1.5 pl-3.5 group-data-[collapsible=icon]:mt-2 group-data-[collapsible=icon]:mb-1 group-data-[collapsible=icon]:h-auto group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:border-t group-data-[collapsible=icon]:border-chrome-border group-data-[collapsible=icon]:px-0 group-data-[collapsible=icon]:pt-2"
    >
      <span className="truncate text-xs font-medium group-data-[collapsible=icon]:sr-only">
        专业工具
      </span>
      <span className="bg-muted ring-chrome-border inline-flex shrink-0 items-center rounded-[5px] px-1.5 py-px font-mono text-xs leading-4 tracking-[0.12em] ring-1 group-data-[collapsible=icon]:px-1 group-data-[collapsible=icon]:tracking-[0.04em]">
        PRO
      </span>
    </div>
  );
}

/**
 * 首页、资产、画布列表和各个工作室共用的左侧侧栏（设计稿 docs/品牌包装/登录与首页改版原型）：
 * 华龙 Logo、一级导航（工作台 / 作品）、「专业工具」一组（无限画布 / 短剧工作室 / 营销工作室）、
 * 「最近画布」「对话」两组最近记录，底部是账号菜单（个人中心、管理后台入口只给已确认的管理员、退出登录）；
 * 计费 Key 卡不在这里重复画，工作台顶栏的胶囊已经带着 Key、余额和充值。
 * 专业工具是另一套工作流，不是一级页面：无限画布第一次进之前说明一次，之后直达。
 * 列表都是真实数据，画布来自最近画布，对话来自 store/conversations。
 * 侧栏是底层，内容区是浮在上面的一张圆角页面（inset 变体）。
 * 桌面端可收起成图标栏（⌘B），和后台一样：收起按钮在顶栏左侧（SiteHeader），侧栏右边缘还有一条可点的 Rail；窄屏由 shadcn sidebar 换成从左滑出的抽屉。
 */
export function AppSidebar() {
  const { pathname } = useLocation();
  const { items: canvases, loading: canvasesLoading } = useRecentCanvases(LIST_LIMIT);
  /**
   * 管理后台入口、管理员徽标都读登录时存在本机的角色：刷新页面后 store/admin 回到未加载，
   * 读它会让入口凭空消失；这里也不主动请求角色，普通用户调 /admin/ai/me 会 403 并弹全局 toast。
   */
  const isAdmin = useCanEnterAdmin();
  const navigate = useNavigate();
  /** 进无限画布前的这一次说明：侧栏入口和「最近画布 · 全部」共用同一个弹窗 */
  const { onNavigate: enterInfiniteCanvas, gate } = useProGate();
  /** 给「专业工具」分组当无障碍名，标题里只有 PRO 角标时读屏也能念出全名 */
  const proGroupId = useId();

  return (
    <>
      <Sidebar variant="inset" collapsible="icon">
        {/* Logo 始终左对齐，收起时只把左边距收到让它落在 48px 图标栏正中（4px + 5px + 30px Logo），并随侧栏宽度一起过渡。
            不用 justify-center：收起那一刻侧栏还是展开宽度，Logo 会先跳到正中再随宽度缩回左边；高度也保持 h-9，免得下面的菜单跳一下 */}
        <SidebarHeader className="gap-3 px-2 pt-3 transition-[padding] duration-200 ease-linear group-data-[collapsible=icon]:px-1 motion-reduce:transition-none">
          <div className="flex h-9 items-center pl-1.5 transition-[padding] duration-200 ease-linear group-data-[collapsible=icon]:pl-[5px] motion-reduce:transition-none">
            <SidebarBrand to="/" />
          </div>
        </SidebarHeader>

        <SidebarContent>
          <SidebarGroup className="px-2 group-data-[collapsible=icon]:px-1">
            <SidebarMenu className="gap-0.5">
              {NAV.map((item) => (
                <SidebarMenuItem key={item.label}>
                  <NavButton item={item} active={item.to === pathname} />
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarGroup>

          <SidebarGroup
            role="group"
            aria-labelledby={proGroupId}
            className="px-2 group-data-[collapsible=icon]:px-1"
          >
            <ProGroupHeading id={proGroupId} />
            <SidebarMenu className="gap-0.5">
              {PRO_NAV.map((item) => (
                <SidebarMenuItem key={item.label}>
                  <NavButton
                    item={item}
                    active={item.to === pathname}
                    onNavigate={item.gate ? enterInfiniteCanvas : undefined}
                  />
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarGroup>

          {/* 收起成图标栏后放不下列表，整块隐藏 */}
          <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-2 group-data-[collapsible=icon]:hidden">
            {/* 一张画布都没有时不占位置，省得分组下面挂一行空标题 */}
            {(canvasesLoading || canvases.length > 0) && (
              <ListSection
                title="最近画布"
                action={
                  <Link
                    to={INFINITE_CANVAS_PATH}
                    onClick={enterInfiniteCanvas}
                    className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 rounded px-1 text-xs outline-none focus-visible:ring-2"
                  >
                    全部
                  </Link>
                }
              >
                {canvasesLoading && canvases.length === 0 && <ListSkeleton />}
                {canvases.map((canvas) => (
                  <ListItem
                    key={canvas.id}
                    to={`/canvas/${canvas.id}`}
                    newWindow
                    title={canvas.title}
                    active={false}
                    thumb={
                      canvas.coverUrl ? (
                        <CanvasCover id={canvas.id} coverUrl={canvas.coverUrl} />
                      ) : (
                        <Workflow />
                      )
                    }
                  />
                ))}
              </ListSection>
            )}
            <ConversationList pathname={pathname} />
          </div>
        </SidebarContent>

        <SidebarFooter className="px-2 pb-3 group-data-[collapsible=icon]:px-1">
          <SidebarAccount showKeyCard={false}>
            {isAdmin && (
              <DropdownMenuItem onClick={() => navigate("/admin/ai")}>
                <ShieldCheck />
                管理后台
              </DropdownMenuItem>
            )}
          </SidebarAccount>
        </SidebarFooter>
        <SidebarRail />
      </Sidebar>
      {gate}
    </>
  );
}
