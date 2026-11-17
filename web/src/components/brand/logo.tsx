import type { ImgHTMLAttributes } from "react";

import { cn } from "@/lib/utils";

/**
 * 华龙 Logo：主站同款品牌图（web/public/logo-hualong.jpg，192×192 优化版）。
 * 上游「华龙」的「流光」三笔 SVG 已随品牌替换移除；组件签名保留 size / bright / animated，
 * 调用方无需改动——bright 与光束色无关了（图片自带配色），animated 的分层动效降级为整图淡入。
 */
type LogoProps = Omit<ImgHTMLAttributes<HTMLImageElement>, "viewBox" | "width" | "height"> & {
  size?: number;
  bright?: boolean;
  animated?: boolean;
};

export function Logo({
  size = 32,
  bright: _bright = false,
  animated = false,
  className,
  style,
  ...props
}: LogoProps) {
  return (
    <img
      src="/logo-hualong.jpg"
      alt="华龙"
      width={size}
      height={size}
      aria-hidden="true"
      data-slot="logo"
      data-animated={animated ? "true" : undefined}
      className={cn("shrink-0 rounded-[18%] object-cover", className)}
      style={{ width: size, height: size, ...style }}
      {...props}
    />
  );
}
