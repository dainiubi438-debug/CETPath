import { createContext, useContext, useState, type ReactNode } from "react";
import { Check, Crosshair } from "@phosphor-icons/react";
import { cn } from "@/lib/utils";

/** Agent 回答和卷面的连接：点引用的原句或原词滚到卷面对应位置并闪烁高亮，点“第 N 题”跳到那题。在做题页生效 */
export type PaperLink = {
  locate: (text: string, anchor?: string) => boolean;
  question: (n: number) => boolean;
};

export const PaperLinkCtx = createContext<PaperLink | null>(null);
export const usePaperLink = () => useContext(PaperLinkCtx);

const LINK =
  "cursor-pointer rounded-[3px] text-left underline decoration-[#3b82f6]/60 decoration-dotted decoration-[1.5px] underline-offset-[3px] transition-colors hover:bg-[#eff6ff]/80 hover:decoration-[#2563eb] hover:decoration-solid";

export function Quote({
  text,
  anchor,
  className,
  children,
}: {
  text: string;
  anchor?: string;
  className?: string;
  children: ReactNode;
}) {
  const link = usePaperLink();
  const [status, setStatus] = useState<"idle" | "hit" | "miss">("idle");

  if (!link || !/[A-Za-z]{2,}/.test(text)) {
    return <span className={className}>{children}</span>;
  }

  const trigger = () => {
    const ok = link.locate(text, anchor);
    setStatus(ok ? "hit" : "miss");
    window.setTimeout(() => setStatus("idle"), 1400);
  };

  return (
    <span
      role="button"
      tabIndex={0}
      title={
        status === "miss"
          ? "卷面当前区域未找到该词句"
          : status === "hit"
            ? "已在卷面高亮定位"
            : "点击在卷面上定位高亮"
      }
      onClick={(e) => {
        e.stopPropagation();
        trigger();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          trigger();
        }
      }}
      className={cn(
        className,
        LINK,
        status === "hit" && "bg-[#dbeafe] text-[#1d4ed8] decoration-solid",
        status === "miss" && "no-underline opacity-80",
      )}
    >
      {children}
    </span>
  );
}

/** 显式「定位原卷」胶囊按钮：只在试卷页（PaperLinkCtx 存在时）显示，一眼可点 */
export function LocatePill({
  text,
  anchor,
  label = "定位",
  className,
}: {
  text: string;
  anchor?: string;
  label?: string;
  className?: string;
}) {
  const link = usePaperLink();
  const [status, setStatus] = useState<"idle" | "hit" | "miss">("idle");

  if (!link || !/[A-Za-z]{2,}/.test(text)) return null;

  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        const ok = link.locate(text, anchor);
        setStatus(ok ? "hit" : "miss");
        window.setTimeout(() => setStatus("idle"), 1500);
      }}
      title="点击滚回试卷原句/原词并高亮"
      className={cn(
        "inline-flex h-6 shrink-0 items-center gap-1 rounded-full px-2 text-[11px] font-bold transition-all active:scale-95",
        status === "hit"
          ? "bg-[#dbeafe] text-[#1d4ed8] ring-1 ring-[#60a5fa]"
          : status === "miss"
            ? "bg-[#f1f5f9] text-[#94a3b8]"
            : "bg-white/90 text-[#2563eb] shadow-2xs ring-1 ring-[#bfdbfe] hover:bg-[#eff6ff]",
        className,
      )}
    >
      {status === "hit" ? (
        <>
          <Check className="size-3" weight="bold" />
          <span>已定位</span>
        </>
      ) : (
        <>
          <Crosshair className="size-3" weight="bold" />
          <span>{status === "miss" ? "非原卷词" : label}</span>
        </>
      )}
    </button>
  );
}

export function QLink({ n, children }: { n: number; children: ReactNode }) {
  const link = usePaperLink();
  if (!link) return <>{children}</>;
  return (
    <span
      role="button"
      tabIndex={0}
      title={`跳到试卷第 ${n} 题`}
      onClick={(e) => {
        e.stopPropagation();
        link.question(n);
      }}
      onKeyDown={(e) => e.key === "Enter" && link.question(n)}
      className={cn("font-semibold text-[var(--blue)]", LINK)}
    >
      {children}
    </span>
  );
}
