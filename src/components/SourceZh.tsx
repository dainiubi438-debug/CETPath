import { useEffect, useState } from "react";
import type { VocabSource } from "@/lib/db";
import { translationLines, type DictEntry } from "@/lib/dict";
import { pickSense } from "@/lib/senseMatch";
import { sourceZh } from "@/lib/sourceZh";
import { cn } from "@/lib/utils";

/** 生词出处句下面的「本句考义」与整句中文译文（旧生词未存 sense 时自动从译文与词典义项对齐补齐） */
export function SourceZh({
  word,
  s,
  entry,
  className,
}: {
  word: string;
  s: VocabSource;
  entry?: DictEntry | null;
  className?: string;
}) {
  const [zh, setZh] = useState<string | null | undefined>(s.zh);
  useEffect(() => {
    let off = false;
    setZh(s.zh);
    if (!s.zh)
      sourceZh(s).then(
        (z) => !off && setZh(z),
        () => !off && setZh(null),
      );
    return () => {
      off = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [word, s.paperId, s.sentence, s.zh]);

  const matched = !s.sense && zh && entry ? pickSense(translationLines(entry), zh) : null;
  const ctxSense = s.sense?.trim() || (matched ? `${matched.pos ? `${matched.pos} ` : ""}${matched.text}` : "");

  if (zh === undefined && !ctxSense) {
    return <div className={cn("text-[13px] text-[var(--ink-500)]", className)}>译文加载中…</div>;
  }
  if (!zh && !ctxSense) return null;

  return (
    <div className={cn("space-y-1", className)}>
      {ctxSense && (
        <div className="flex flex-wrap items-baseline gap-1.5 text-[13.5px]">
          <span className="rounded-[4px] bg-[var(--blue-tint)] px-1.5 py-[1px] text-[11.5px] font-semibold text-[var(--blue)]">
            本句考义
          </span>
          <span className="font-medium text-[var(--ink)]">{ctxSense}</span>
        </div>
      )}
      {zh && <div className="text-[14px] leading-relaxed text-[var(--ink-700)]">{zh}</div>}
    </div>
  );
}
