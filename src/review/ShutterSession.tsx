import { useCallback, useEffect, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ArrowsClockwise,
  Check,
  Shuffle,
} from "@phosphor-icons/react";
import { db } from "@/lib/db";
import { getEntry, phonetic, shortTranslation, type DictEntry } from "@/lib/dict";
import { Rating, reviewWord, type QueueItem } from "@/lib/learning";
import { speak } from "@/lib/speech";
import { cn } from "@/lib/utils";
import { Button, LoadingBlock, Segmented } from "@/components/ui";
import { Stamp } from "@/components/paper-ui";
import {
  addFragility,
  buildShutterQueue,
  PAGE_SIZE,
  shuffleAvoid,
} from "./shutter";
import { getExamExample, type ExamExample } from "@/lib/wordQuiz";
import { getRoots, type RootInfo } from "@/lib/roots";
import { HighlightSentence } from "@/components/HighlightSentence";

type Hide = "zh" | "en" | "none";
const HIDES: { value: Hide; label: string }[] = [
  { value: "zh", label: "遮释义" },
  { value: "en", label: "遮单词" },
  { value: "none", label: "对照" },
];

interface WordInfo {
  entry: DictEntry | null;
  meaning: string;
  ph: string;
  example: ExamExample | null;
  roots: RootInfo | null;
}

const chunk = <T,>(a: T[], n: number) =>
  Array.from({ length: Math.ceil(a.length / n) }, (_, i) =>
    a.slice(i * n, i * n + n),
  );

function cleanBrief(e: DictEntry | null | undefined, own?: string): string {
  if (own?.trim()) return own.trim();
  if (!e) return "…";
  return shortTranslation(e, 2)
    .replace(/\[[^\]]+\]/g, "")
    .replace(/[（(][^）)]{5,}[）)]/g, "")
    .replace(/\s+/g, " ")
    .split(/[；;\n]\s*/)
    .map((seg) => {
      const m = seg.trim().match(/^([a-z]+\.\s*)(.+)$/i);
      const prefix = m ? m[1] : "";
      const body = m ? m[2] : seg.trim();
      const topSenses = body
        .split(/[,，、]\s*/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 3)
        .join("，");
      return topSenses ? `${prefix}${topSenses}` : "";
    })
    .filter(Boolean)
    .slice(0, 2)
    .join("；");
}

async function loadInfos(items: QueueItem[]): Promise<Map<string, WordInfo>> {
  const words = items.map((i) => i.word);
  const own = await db.vocab.bulkGet(words);
  const all = await Promise.all(
    words.map(async (w, i) => {
      const [entry, example, roots] = await Promise.all([
        getEntry(w).catch(() => undefined),
        getExamExample(w).catch(() => null),
        getRoots(w).catch(() => null),
      ]);
      return [
        w,
        {
          entry: entry ?? null,
          meaning: cleanBrief(entry ?? null, own[i]?.meaning) || "…",
          ph: (entry ? phonetic(entry) : "") ?? "",
          example,
          roots,
        },
      ] as const;
    }),
  );
  return new Map(all);
}

/**
 * 极简 2.5D 标记式「瞬猜词尺」（对接 FSRS 间隔重复）：
 * - 自己往下扫读自检：会的词直接看过去，想核对轻触青玉磨砂词尺条掀开
 * - 这一轮不会的词：点一下右侧圆点标红（自动亮出释义）
 * - 点底部悬浮胶囊「过下一轮」：第 1 轮结果自动记入 FSRS（未标=Good，偷看未标=Hard，标红=Again），下一轮只剩标红词逐轮清零
 */
export function ShutterSession({ onExit }: { onExit: () => void }) {
  const [ready, setReady] = useState(false);
  const [pages, setPages] = useState<QueueItem[][]>([]);
  const [pageIdx, setPageIdx] = useState(0);
  const [activeRows, setActiveRows] = useState<QueueItem[]>([]);
  const [roundHistory, setRoundHistory] = useState<number[]>([]);
  const [infos, setInfos] = useState<Map<string, WordInfo>>(new Map());
  const [hide, setHide] = useState<Hide>("zh");
  const [peeked, setPeeked] = useState<Set<string>>(new Set());
  const [marked, setMarked] = useState<Set<string>>(new Set());
  const [recorded, setRecorded] = useState<Set<string>>(new Set());
  const [groupStumbled, setGroupStumbled] = useState<QueueItem[]>([]);
  const [reverseStage, setReverseStage] = useState(false);
  const [extra, setExtra] = useState(0);
  const [allDone, setAllDone] = useState(false);
  const [summary, setSummary] = useState({ total: 0, stumbled: 0 });

  const begin = useCallback(async (extraNew: number) => {
    setReady(false);
    const queue = await buildShutterQueue(extraNew);
    const paged = chunk(queue, PAGE_SIZE);
    const first = paged[0] ?? [];
    const loaded = first.length ? await loadInfos(first) : new Map<string, WordInfo>();
    if (paged[1]?.length) {
      void loadInfos(paged[1]).then((m) =>
        setInfos((prev) => new Map([...prev, ...m])),
      );
    }
    setPages(paged);
    setPageIdx(0);
    setActiveRows(first);
    setRoundHistory(first.length ? [first.length] : []);
    setInfos(loaded);
    setPeeked(new Set());
    setMarked(new Set());
    setRecorded(new Set());
    setGroupStumbled([]);
    setReverseStage(false);
    setHide("zh");
    setAllDone(paged.length === 0);
    setSummary({ total: queue.length, stumbled: 0 });
    setReady(true);
  }, []);

  useEffect(() => {
    void begin(extra);
  }, [begin, extra]);

  useEffect(() => {
    setPeeked(new Set());
  }, [hide]);

  const togglePeek = (w: string) => {
    setPeeked((prev) => {
      const next = new Set(prev);
      if (next.has(w)) next.delete(w);
      else next.add(w);
      return next;
    });
  };

  const toggleMark = (w: string) => {
    setMarked((prev) => {
      const next = new Set(prev);
      if (next.has(w)) {
        next.delete(w);
      } else {
        next.add(w);
        if (hide !== "none") {
          setPeeked((p) => new Set(p).add(w));
        }
      }
      return next;
    });
  };

  const advanceRoundOrPage = async () => {
    // 第 1 轮结束时把每个词的初检结果记入 FSRS（后续轮次是当场强化清零，不重复刷卡）
    let currentStumbled = groupStumbled;
    if (roundHistory.length === 1 && !reverseStage) {
      const nextRec = new Set(recorded);
      const stumblesList: QueueItem[] = [];
      for (const item of activeRows) {
        if (nextRec.has(item.word)) continue;
        nextRec.add(item.word);
        const isMiss = marked.has(item.word);
        const isPeek = peeked.has(item.word);
        const rating = isMiss
          ? Rating.Again
          : isPeek
            ? Rating.Hard
            : Rating.Good;
        if (isMiss || isPeek) {
          stumblesList.push(item);
        }
        if (isMiss) {
          void addFragility(item.word);
        }
        void reviewWord(item, rating);
      }
      setRecorded(nextRec);
      currentStumbled = stumblesList;
      setGroupStumbled(stumblesList);
      if (stumblesList.length > 0) {
        setSummary((s) => ({ ...s, stumbled: s.stumbled + stumblesList.filter((x) => marked.has(x.word)).length }));
      }
    }

    const remaining = activeRows.filter((r) => marked.has(r.word));
    if (remaining.length > 0) {
      const shuffled =
        remaining.length >= 3
          ? shuffleAvoid(remaining, activeRows.slice(-2))
          : remaining;
      setActiveRows(shuffled);
      setRoundHistory((h) => [...h, shuffled.length]);
      setMarked(new Set());
      setPeeked(new Set());
      if (hide === "none") setHide(reverseStage ? "en" : "zh");
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }

    // 关键记忆升级：本组只要有标红或偷看过的弱词，正向清零后必须自动走一轮「遮单词 · 看考义想英文」反向锁死，破除假熟！
    if (!reverseStage && currentStumbled.length > 0) {
      const revRows =
        currentStumbled.length >= 3
          ? shuffleAvoid(currentStumbled, activeRows.slice(-2))
          : currentStumbled;
      setReverseStage(true);
      setHide("en");
      setActiveRows(revRows);
      setRoundHistory((h) => [...h, revRows.length]);
      setMarked(new Set());
      setPeeked(new Set());
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }

    // 当前组双向已清零，翻到下一组
    const nextIdx = pageIdx + 1;
    if (nextIdx >= pages.length) {
      setAllDone(true);
      return;
    }
    const nextPage = pages[nextIdx];
    const missing = nextPage.filter((q) => !infos.has(q.word));
    if (missing.length) {
      const m = await loadInfos(missing);
      setInfos((prev) => new Map([...prev, ...m]));
    }
    if (pages[nextIdx + 1]) {
      const pre = pages[nextIdx + 1].filter((q) => !infos.has(q.word));
      if (pre.length) {
        void loadInfos(pre).then((m) =>
          setInfos((prev) => new Map([...prev, ...m])),
        );
      }
    }
    setPageIdx(nextIdx);
    setActiveRows(nextPage);
    setRoundHistory([nextPage.length]);
    setGroupStumbled([]);
    setReverseStage(false);
    setMarked(new Set());
    setPeeked(new Set());
    setHide("zh");
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  if (!ready) return <LoadingBlock text="正在准备瞬猜词尺…" />;

  if (allDone) {
    return (
      <div className="card card-raised mx-auto mt-8 max-w-md p-8 text-center">
        <Stamp size="lg" double animate id="shutter-done">
          今日清零
        </Stamp>
        <h2 className="t-h2 mt-4">本轮瞬猜全部过熟了</h2>
        <p className="mt-2 text-[14px] text-[var(--ink-500)]">
          共过完 {summary.total} 词
          {summary.stumbled > 0
            ? `，其中 ${summary.stumbled} 个标红词已逐轮清零并排入复习`
            : "，一遍全通"}
          。
        </p>
        <div className="mt-6 flex flex-col gap-2 sm:flex-row">
          <Button className="flex-1" onClick={onExit}>
            返回单词秘境
          </Button>
          <Button
            variant="primary"
            className="flex-1"
            onClick={() => setExtra((n) => n + PAGE_SIZE)}
          >
            <ArrowsClockwise className="size-4" /> 再加 {PAGE_SIZE} 个新词
          </Button>
        </div>
      </div>
    );
  }

  const roundNum = Math.max(1, roundHistory.length);

  return (
    <div className="mx-auto max-w-2xl pb-20">
      {/* 极简一行顶栏：返回 + 组号/轮次轨迹 + 词尺切换 + 洗牌 */}
      <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onExit}
            aria-label="退出"
            className="grid size-9 place-items-center rounded-[10px] bg-white text-[var(--ink-700)] shadow-[var(--elev-1)] hover:text-[var(--ink)]"
          >
            <ArrowLeft className="size-4" />
          </button>

          <span className="num rounded-[10px] bg-white px-3 py-1.5 text-[13px] font-semibold text-[var(--ink)] shadow-[var(--elev-1)]">
            第 {pageIdx + 1}/{pages.length} 组
          </span>

          {roundHistory.length > 1 && (
            <span
              className={cn(
                "num rounded-full px-2.5 py-1 text-[12px] font-semibold",
                reverseStage
                  ? "bg-[#fff3dc] text-[#b56109] ring-1 ring-[#f2d08b]"
                  : "bg-[var(--blue-tint)] text-[var(--blue)]",
              )}
            >
              {reverseStage ? `反向看义想词 · ${activeRows.length} 词` : roundHistory.join(" → ")}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <Segmented
            label="词尺"
            value={hide}
            options={HIDES}
            onChange={(v) => setHide(v as Hide)}
          />
          <button
            type="button"
            onClick={() => {
              setActiveRows((rs) => shuffleAvoid(rs, []));
              setPeeked(new Set());
            }}
            aria-label="打乱顺序"
            title="打乱顺序"
            className="grid size-9 place-items-center rounded-[10px] bg-white text-[var(--ink-700)] shadow-[var(--elev-1)] transition-transform active:scale-95 hover:text-[var(--ink)]"
          >
            <Shuffle className="size-4" />
          </button>
        </div>
      </div>

      {/* 纯净双栏纸面 + 2.5D 青玉磨砂词尺遮条 + 单枚红点标记 */}
      <div className="shutter-in overflow-hidden rounded-[18px] bg-white shadow-[var(--elev-1)]">
        <ul className="divide-y divide-[#f1f5f9]">
          {activeRows.map((item) => {
            const w = item.word;
            const info = infos.get(w);
            const mean = info?.meaning ?? "…";
            const ph = info?.ph ?? "";
            const isMarked = marked.has(w);
            const isPeeked = peeked.has(w);
            const enCovered = hide === "en" && !isPeeked;
            const zhCovered = hide === "zh" && !isPeeked;
            const stripWidthPct = Math.min(96, Math.max(38, mean.length * 6.5));

            const showAnchor = isMarked || isPeeked;
            const rootParts = info?.roots?.m ?? [];

            return (
              <li
                key={w}
                className={cn(
                  "px-4 py-2 transition-colors sm:px-5",
                  isMarked ? "bg-[#fff1f2]/65" : "hover:bg-[#f8fafc]",
                )}
              >
                <div className="grid min-h-[44px] grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)_36px] items-center gap-3">
                  {enCovered ? (
                    <button
                      type="button"
                      onClick={() => togglePeek(w)}
                      aria-label="掀开看单词"
                      style={{
                        width: `${Math.min(88, Math.max(36, w.length * 8.5))}%`,
                      }}
                      className="yz-ruler-strip h-7 rounded-[8px]"
                    />
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        speak(w);
                        if (hide === "en") togglePeek(w);
                      }}
                      className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-left"
                    >
                      <span
                        className={cn(
                          "font-serif text-[19px] font-semibold tracking-[-0.01em]",
                          isMarked ? "text-[#e11d48]" : "text-[#0f172a]",
                        )}
                      >
                        {info?.entry?.w ?? w}
                      </span>
                      {ph && (
                        <span className="hidden font-mono text-[12px] text-[#94a3b8] sm:inline">
                          {ph}
                        </span>
                      )}
                    </button>
                  )}

                  {zhCovered ? (
                    <button
                      type="button"
                      onClick={() => togglePeek(w)}
                      aria-label="掀开看释义"
                      style={{ width: `${stripWidthPct}%` }}
                      className="yz-ruler-strip h-7 rounded-[8px]"
                    />
                  ) : (
                    <button
                      type="button"
                      onClick={() => hide === "zh" && togglePeek(w)}
                      className={cn(
                        "truncate text-left text-[14.5px] text-[#334155]",
                        hide === "zh" && "cursor-pointer hover:text-[#0f172a]",
                      )}
                    >
                      {mean}
                    </button>
                  )}

                  <button
                    type="button"
                    aria-label={isMarked ? "取消标记" : "标记不会"}
                    aria-pressed={isMarked}
                    onClick={() => toggleMark(w)}
                    className="grid size-8 place-items-center rounded-full transition-transform active:scale-90"
                  >
                    <span
                      className={cn(
                        "grid size-5 place-items-center rounded-full transition-all",
                        isMarked
                          ? "yz-mark-dot-on text-white"
                          : "border border-[#cbd5e1] bg-white hover:border-[#fb7185]",
                      )}
                    >
                      {isMarked && <span className="size-1.5 rounded-full bg-white" />}
                    </span>
                  </button>
                </div>

                {/* 掀开或标红不会时，就地展开词根拆解与真题原句锚点，帮大脑当场建立记忆抓手而非死记 */}
                {showAnchor && (rootParts.length > 0 || info?.example) && (
                  <div className="mt-1.5 mb-1 space-y-1 rounded-[10px] bg-[#f8fafc] px-3 py-2 text-[12.5px] text-[#475569] ring-1 ring-[#e2e8f0]">
                    {rootParts.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="rounded bg-[#e0f2fe] px-1.5 py-0.5 text-[11px] font-semibold text-[#0284c7]">拆根</span>
                        {rootParts.map((p, idx2) => (
                          <span key={idx2}>
                            {idx2 > 0 && <span className="mx-1 text-[#94a3b8]">+</span>}
                            <strong className="font-serif text-[#0f172a]">{p[0]}</strong>
                            <span className="ml-0.5 text-[#64748b]">({p[1]})</span>
                          </span>
                        ))}
                      </div>
                    )}
                    {info?.example && !enCovered && (
                      <div className="leading-relaxed">
                        <HighlightSentence sentence={info.example.s} word={info.example.f || w} className="font-serif text-[13px] text-[#1e293b]" />
                        {info.example.z && <span className="ml-1.5 text-[12px] text-[#64748b]">{info.example.z}</span>}
                      </div>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </div>

      {/* 底部常驻悬浮毛玻璃过轮胶囊 */}
      <div className="pointer-events-none sticky bottom-5 z-30 mt-4 flex justify-center px-4">
        <div className="pointer-events-auto inline-flex items-center gap-3 rounded-full bg-white/90 py-1.5 pr-1.5 pl-4 shadow-[0_12px_32px_-8px_rgba(15,23,42,0.22),0_0_0_1px_rgba(15,23,42,0.08)] backdrop-blur-xl">
          <span className="text-[13px] font-medium text-[#475569]">
            第 <strong className="num text-[#0f172a]">{roundNum}</strong> 轮 ·{" "}
            {marked.size > 0 ? (
              <>
                标了 <strong className="num text-[#e11d48]">{marked.size}</strong> 个不会
              </>
            ) : (
              <span className="num">{activeRows.length} 词</span>
            )}
          </span>

          <button
            type="button"
            onClick={() => void advanceRoundOrPage()}
            className={cn(
              "yz-keycap inline-flex h-9 items-center gap-1.5 rounded-full px-4 text-[13px] font-semibold text-white",
              marked.size > 0
                ? "bg-gradient-to-b from-[#3b82f6] to-[#2563eb] shadow-[0_2px_0_#1d4ed8]"
                : "bg-gradient-to-b from-[#10b981] to-[#059669] shadow-[0_2px_0_#047857]",
            )}
          >
            {marked.size > 0 ? (
              <>
                <span>过下一轮 ({marked.size})</span>
                <ArrowRight className="size-3.5" weight="bold" />
              </>
            ) : !reverseStage && (roundHistory.length === 1 ? peeked.size > 0 : groupStumbled.length > 0) ? (
              <>
                <span>进反向看义锁死</span>
                <ArrowRight className="size-3.5" weight="bold" />
              </>
            ) : pageIdx + 1 < pages.length ? (
              <>
                <Check className="size-3.5" weight="bold" />
                <span>本组全会 · 下一组</span>
              </>
            ) : (
              <>
                <Check className="size-3.5" weight="bold" />
                <span>本组全会了</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
