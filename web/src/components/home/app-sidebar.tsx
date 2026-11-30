import type { ComponentType, SVGProps } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import {
  Clapperboard,
  Compass,
  Film,
  FolderOpen,
  ShieldCheck,
  ShoppingBag,
  Workflow,
} from "lucide-react";

import { CanvasCover } from "@/components/home/canvas-cover";
import { ConversationList } from "@/components/home/conversation-list";
import { ListItem, ListSection, ListSkeleton } from "@/components/home/sidebar-list";
import {
  NAV_ITEM_CLASS,
  NAV_LINK_CLASS,
  NavActiveHighlight,
  SidebarBrand,
} from "@/components/home/sidebar-nav";
import { SidebarAccount } from "@/components/home/sidebar-account";
import { SoonTip } from "@/components/home/soon";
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
  /** 跳转地址；没有就是还没上线的入口 */
  to?: string;
  /** 名字右侧的新功能角标 */
  badge?: string;
};

const NAV: NavItem[] = [
  { label: "创作", icon: Clapperboard, to: "/" },
  { label: "探索", icon: Compass },
  { label: "资产", icon: FolderOpen, to: "/assets" },
  { label: "短剧工作室", icon: Film, to: "/drama" },
  { label: "营销工作室", icon: ShoppingBag, to: "/marketing", badge: "New" },
];

/** 每个分组最多列几项 */
const LIST_LIMIT = 6;

/** 一项导航：能用的是链接，没上线的禁用并提示「即将上线」 */
function NavButton({ item, active }: { item: NavItem; active: boolean }) {
  const { setOpenMobile } = useSidebar();
  const marketingBusy = useMarketingBusy();
  const busy = item.to === "/marketing" && marketingBusy;
  const content = (
    <>
      <item.icon />
      {/* 收起成图标栏时藏起文字；不能靠「最后一个子元素」规则，带角标的项最后一个是角标 */}
      <span className="group-data-[collapsible=icon]:hidden">{item.label}</span>
    </>
  );

  if (!item.to) {
    return (
      <SoonTip side="right" className="block cursor-not-allowed">
        <SidebarMenuButton disabled className={NAV_ITEM_CLASS}>
          {content}
        </SidebarMenuButton>
      </SoonTip>
    );
  }
  return (
    <SidebarMenuButton
      isActive={active}
      tooltip={item.label}
      className={NAV_LINK_CLASS}
      render={<Link to={item.to} onClick={() => setOpenMobile(false)} />}
    >
      {active && <NavActiveHighlight layoutId="home-nav-active" />}
      {content}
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
 * 首页、资产、对话和画布列表共用的左侧侧栏（设计稿 docs/品牌包装/登录与首页改版原型）：
 * 华龙 Logo、导航（创作 / 探索 / 资产）、「对话」和「画布」两组最近记录，
 * 底部是账号菜单（个人中心、管理后台入口只给已确认的管理员、退出登录）。
 * 对话和画布都是真实数据：对话来自 store/conversations，画布是最近画布。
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

  return (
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

        {/* 收起成图标栏后放不下列表，整块隐藏 */}
        <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-2 group-data-[collapsible=icon]:hidden">
          <ConversationList pathname={pathname} />
          <ListSection
            title="画布"
            action={
              <Link
                to="/canvases"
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
        </div>
      </SidebarContent>

      <SidebarFooter className="px-2 pb-3 group-data-[collapsible=icon]:px-1">
        <SidebarAccount>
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
  );
}
