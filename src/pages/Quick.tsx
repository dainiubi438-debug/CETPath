import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import {
  ArrowCounterClockwise,
  ArrowLeft,
  ArrowRight,
  BookmarkSimple,
  Check,
  Shuffle,
  SpeakerHigh,
} from "@phosphor-icons/react";
import { bumpDay, db } from "@/lib/db";
import {
  loadBook,
  phonetic,
  shortTranslation,
  type DictEntry,
} from "@/lib/dict";
import { addToVocab, State } from "@/lib/learning";
import { getRoots, type RootInfo } from "@/lib/roots";
import { passesDone, passNames, todayWords } from "@/lib/passes";
import { useSettings } from "@/lib/settings";
import { getTargetMeta, resolveTargetExam } from "@/lib/targetExam";
import { useEntries } from "@/lib/useEntries";
import { speak } from "@/lib/speech";
import { cn } from "@/lib/utils";
import { WordsTabs } from "@/components/WordsTabs";
import {
  Button,
  LoadingBlock,
  ProgressBar,
  Segmented,
} from "@/components/ui";
import { Formula } from "@/components/MemoryTree";
import { Stamp } from "@/components/paper-ui";

// 极简核心释义：去掉冗长括号和杂项，每个词性只保留最核心的 2-3 个高频义，扫读零负担
const cleanBrief = (e: DictEntry | null | undefined) => {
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
};

function useToday() {
  const [words, setWords] = useState<string[] | null>(null);
  const [roots, setRoots] = useState<Map<string, RootInfo | null>>(new Map());
  useEffect(() => {
    todayWords().then(async (ws) => {
      setWords(ws);
      const rs = await Promise.all(ws.map((w) => getRoots(w).catch(() => null)));
      setRoots(new Map(ws.map((w, i) => [w, rs[i]])));
    });
  }, []);
  const entries = useEntries(words ?? []);
  return { words, roots, entries };
}

/** 快速过一遍（单卡模式，保留原路由兼容） */
export function QuickPassPage() {
  const settings = useSettings();
  const { words, roots, entries } = useToday();
  const [queue, setQueue] = useState<string[] | null>(null);
  const [idx, setIdx] = useState(0);
  const [shown, setShown] = useState(false);
  const [unsure, setUnsure] = useState<Set<string>>(new Set());
  const [round, setRound] = useState<number | null>(null);
  useEffect(() => {
    if (words && !queue) setQueue(words);
  }, [words, queue]);
  useEffect(() => {
    passesDone().then(setRound);
  }, []);
  const word = queue?.[idx];
  const done = !!queue && idx >= queue.length;
  useEffect(() => {
    if (done && queue?.length) void bumpDay({ passes: 1 });
  }, [done, queue]);
  useEffect(() => {
    if (word && settings.autoSpeak) speak(word);
  }, [word, settings.autoSpeak]);

  const judge = (ok: boolean) => {
    if (!queue || !word) return;
    if (!ok && !unsure.has(word)) {
      setUnsure(new Set(unsure).add(word));
      setQueue([...queue, word]);
    }
    setShown(false);
    setIdx(idx + 1);
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!word) return;
      if (e.key === " " || e.key === "Enter") {
        if (
          (e.target as HTMLElement).closest(
            "button, a, input, textarea, [contenteditable]",
          )
        )
          return;
        e.preventDefault();
        if (!shown) setShown(true);
        else judge(true);
      }
      if (shown && e.key === "1") judge(false);
      if (shown && e.key === "2") judge(true);
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  });

  if (!queue) return <LoadingBlock text="正在找今天背过的词…" />;
  const names = passNames(settings.dailyPasses);
  const name = round !== null ? names[Math.min(round, names.length - 1)] : "";
  if (!queue.length)
    return (
      <div className="mx-auto mt-10 max-w-md text-center">
        <p className="text-[15px] text-[var(--ink-700)]">
          今天还没背过词。可以直接打开「瞬猜词尺」快速过词。
        </p>
        <div className="mt-4 flex justify-center gap-2">
          <Link to="/review">
            <Button>去背单词</Button>
          </Link>
          <Link to="/review/digest">
            <Button variant="primary">打开瞬猜词尺</Button>
          </Link>
        </div>
      </div>
    );
  if (done)
    return (
      <div className="card card-raised mx-auto mt-10 max-w-md p-8 text-center">
        <h2 className="t-h2">
          {name ? `${name}这一轮过完了` : "这一轮过完了"}
        </h2>
        <p className="mt-2 text-[14px] text-[var(--ink-500)]">
          过了 {words?.length} 个词，{unsure.size} 个不熟，已经多看了一遍。
        </p>
        <div className="mt-6 flex flex-col gap-2 sm:flex-row">
          <Link to="/review" className="flex-1">
            <Button className="w-full">回背单词</Button>
          </Link>
          <Link to="/review/digest" className="flex-1">
            <Button variant="primary" className="w-full">
              打开瞬猜词尺
            </Button>
          </Link>
        </div>
      </div>
    );

  const e = entries.get(word!);
  const r = roots.get(word!);
  return (
    <div className="mx-auto flex min-h-[calc(100dvh-4rem)] max-w-xl flex-col">
      <div className="flex items-center gap-3">
        <Link to="/review" aria-label="退出">
          <Button size="icon" variant="ghost">
            <ArrowLeft className="size-5" />
          </Button>
        </Link>
        <span className="text-[13px] text-[var(--ink-500)]">
          快速过 · {name}
        </span>
        <ProgressBar value={idx / queue.length} className="flex-1" />
        <span className="num text-[14px] text-[var(--ink-500)]">
          {idx}/{queue.length}
        </span>
      </div>
      <button
        type="button"
        onClick={() => setShown(true)}
        className="card card-raised my-auto px-6 pt-10 pb-8 text-center"
      >
        {unsure.has(word!) && idx >= (words?.length ?? 0) && (
          <span className="tag-paper mb-3">再来一次</span>
        )}
        <div className="serif text-[52px] leading-[1.05] font-semibold break-words">
          {word}
        </div>
        <div className="mt-2 inline-flex items-center gap-2 text-[var(--ink-500)]">
          {e && phonetic(e) && (
            <span className="font-[family-name:var(--font-mono)] text-[14px]">
              {phonetic(e)}
            </span>
          )}
          <SpeakerHigh
            className="size-5"
            onClick={(ev) => {
              ev.stopPropagation();
              speak(word!);
            }}
          />
        </div>
        <div
          className={cn("mt-6 min-h-[92px] transition", !shown && "opacity-0")}
        >
          {shown && (
            <div className="animate-pop flex flex-col items-center gap-3">
              <p className="text-[17px] text-[var(--ink)]">
                {e ? shortTranslation(e) : "…"}
              </p>
              {r?.m.length ? <Formula parts={r.m} size="sm" /> : null}
            </div>
          )}
        </div>
        {!shown && (
          <p className="text-[13px] text-[var(--ink-500)]">
            先想一下意思，点一下看答案
          </p>
        )}
      </button>
      <div className="sticky bottom-0 grid grid-cols-2 gap-2 bg-[var(--paper)] pt-2 pb-[max(1rem,env(safe-area-inset-bottom))]">
        <button
          type="button"
          disabled={!shown}
          onClick={() => judge(false)}
          className="card card-press py-3.5 text-[15px] font-semibold text-[var(--red)] disabled:opacity-40"
        >
          不熟
        </button>
        <button
          type="button"
          disabled={!shown}
          onClick={() => judge(true)}
          className="card card-press py-3.5 text-[15px] font-semibold disabled:opacity-40"
        >
          熟
        </button>
      </div>
    </div>
  );
}

/* ==================== 极简 2.5D 瞬猜词尺 ==================== */

type Hide = "zh" | "en" | "none";
const HIDES: { value: Hide; label: string }[] = [
  { value: "zh", label: "遮释义" },
  { value: "en", label: "遮单词" },
  { value: "none", label: "对照" },
];

type RulerSource = "today" | "vocab" | "due" | "book";

function shuffleWords(arr: string[]): string[] {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export function DigestPage() {
  const settings = useSettings();
  const targetExam = resolveTargetExam(settings);
  const targetMeta = getTargetMeta(targetExam);

  const [pools, setPools] = useState<{
    today: string[];
    vocab: string[];
    due: string[];
    book: string[];
    bookName: string;
  } | null>(null);

  const [source, setSource] = useState<RulerSource>("today");
  const [hide, setHide] = useState<Hide>("zh");

  const [baseWords, setBaseWords] = useState<string[]>([]);
  const [activeWords, setActiveWords] = useState<string[]>([]);
  const [roundHistory, setRoundHistory] = useState<number[]>([]);
  const [peeked, setPeeked] = useState<Set<string>>(new Set());
  const [marked, setMarked] = useState<Set<string>>(new Set());
  const [everMarked, setEverMarked] = useState<Set<string>>(new Set());
  const [finished, setFinished] = useState(false);
  const [savedEverToVocab, setSavedEverToVocab] = useState(false);

  useEffect(() => {
    let live = true;
    (async () => {
      const now = Date.now();
      const bookId = settings.activeBook ?? targetMeta.bookId;
      const [td, vocabRows, dueCards, learnedKeys, bookEntries] =
        await Promise.all([
          todayWords().catch(() => [] as string[]),
          db.vocab.orderBy("addedAt").reverse().toArray(),
          db.cards.where("due").belowOrEqual(now).toArray(),
          db.cards.where("state").notEqual(State.New).primaryKeys(),
          loadBook(bookId).catch(() => [] as DictEntry[]),
        ]);
      if (!live) return;
      const vocabList = vocabRows.map((r) => r.word).slice(0, 60);
      const dueList = [
        ...new Set(
          dueCards.filter((c) => c.state !== State.New).map((c) => c.word),
        ),
      ].slice(0, 60);
      const learnedSet = new Set(learnedKeys.map(String));
      const bookSample = bookEntries
        .map((e) => e.w.toLowerCase())
        .filter((w) => !learnedSet.has(w))
        .slice(0, 35);

      const initial: RulerSource = td.length
        ? "today"
        : vocabList.length
          ? "vocab"
          : dueList.length
            ? "due"
            : "book";

      const chosen =
        initial === "today"
          ? td
          : initial === "vocab"
            ? vocabList
            : initial === "due"
              ? dueList
              : bookSample;

      setPools({
        today: td,
        vocab: vocabList,
        due: dueList,
        book: bookSample,
        bookName: targetMeta.short,
      });
      setSource(initial);
      setBaseWords(chosen);
      setActiveWords(chosen);
      setRoundHistory(chosen.length ? [chosen.length] : []);
    })();
    return () => {
      live = false;
    };
  }, [settings.activeBook, targetMeta.bookId, targetMeta.short]);

  const switchSource = (next: RulerSource) => {
    if (!pools) return;
    const list =
      next === "today"
        ? pools.today
        : next === "vocab"
          ? pools.vocab
          : next === "due"
            ? pools.due
            : pools.book;
    setSource(next);
    setBaseWords(list);
    setActiveWords(list);
    setRoundHistory(list.length ? [list.length] : []);
    setPeeked(new Set());
    setMarked(new Set());
    setEverMarked(new Set());
    setFinished(false);
    setSavedEverToVocab(false);
  };

  const entries = useEntries(activeWords);

  useEffect(() => {
    setPeeked(new Set());
  }, [hide]);

  const roundNum = Math.max(1, roundHistory.length);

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
        setEverMarked((e) => new Set(e).add(w));
        if (hide !== "none") {
          setPeeked((p) => new Set(p).add(w));
        }
      }
      return next;
    });
  };

  const nextRound = () => {
    const remaining = activeWords.filter((w) => marked.has(w));
    if (source === "today") void bumpDay({ passes: 1 });
    if (remaining.length === 0) {
      setFinished(true);
      return;
    }
    setActiveWords(remaining);
    setRoundHistory((h) => [...h, remaining.length]);
    setMarked(new Set());
    setPeeked(new Set());
    if (hide === "none") setHide("zh");
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const restartAll = (shuffle = false) => {
    const list = shuffle ? shuffleWords(baseWords) : baseWords;
    setActiveWords(list);
    setRoundHistory(list.length ? [list.length] : []);
    setMarked(new Set());
    setEverMarked(new Set());
    setPeeked(new Set());
    setFinished(false);
    setSavedEverToVocab(false);
  };

  const availableSources = useMemo(() => {
    if (!pools) return [];
    return [
      { id: "today" as const, label: `今日已背 (${pools.today.length})`, count: pools.today.length },
      { id: "vocab" as const, label: `生词本 (${pools.vocab.length})`, count: pools.vocab.length },
      { id: "due" as const, label: `待复习 (${pools.due.length})`, count: pools.due.length },
      { id: "book" as const, label: `${pools.bookName}抽测 (${pools.book.length})`, count: pools.book.length },
    ].filter((s) => s.count > 0 || s.id === source);
  }, [pools, source]);

  if (!pools) return <LoadingBlock text="正在准备瞬猜词尺…" />;

  return (
    <div className="mx-auto max-w-2xl pb-20">
      <WordsTabs />

      {/* 极简一行控制栏：左词源 + 轮次轨迹，右词尺模式 + 洗牌 */}
      <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {availableSources.length > 1 ? (
            <select
              aria-label="切换词源"
              value={source}
              onChange={(e) => switchSource(e.target.value as RulerSource)}
              className="h-9 cursor-pointer rounded-[10px] bg-white px-3 text-[13.5px] font-semibold text-[var(--ink)] shadow-[var(--elev-1)] outline-none"
            >
              {availableSources.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
          ) : (
            <span className="rounded-[10px] bg-white px-3 py-1.5 text-[13.5px] font-semibold text-[var(--ink)] shadow-[var(--elev-1)]">
              {availableSources[0]?.label ?? "瞬猜词尺"}
            </span>
          )}

          {roundHistory.length > 1 && !finished && (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--blue-tint)] px-2.5 py-1 text-[12px] font-semibold text-[var(--blue)]">
              <span>{roundHistory.join(" → ")}</span>
              <button
                type="button"
                onClick={() => restartAll(false)}
                className="ml-0.5 text-[var(--ink-500)] hover:text-[var(--ink)]"
                title="重置回第 1 轮"
              >
                ↺
              </button>
            </span>
          )}
        </div>

        {activeWords.length > 0 && !finished && (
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
                setActiveWords((ws) => shuffleWords(ws));
                setPeeked(new Set());
              }}
              aria-label="打乱顺序"
              title="打乱顺序"
              className="grid size-9 place-items-center rounded-[10px] bg-white text-[var(--ink-700)] shadow-[var(--elev-1)] transition-transform active:scale-95 hover:text-[var(--ink)]"
            >
              <Shuffle className="size-4" />
            </button>
          </div>
        )}
      </div>

      {/* 主体：纯净双栏白纸 + 2.5D 半透明青玉词尺遮条 + 单枚红点标记 */}
      {!activeWords.length ? (
        <div className="card p-10 text-center">
          <p className="text-[15px] text-[var(--ink-700)]">
            还没有可自检的单词，先选一本词书或在真题里点词加入生词本。
          </p>
          <div className="mt-4 flex justify-center gap-2">
            <Link to="/books">
              <Button variant="primary">去选词书</Button>
            </Link>
          </div>
        </div>
      ) : finished ? (
        <div className="card card-raised mx-auto mt-4 max-w-md p-8 text-center">
          <Stamp size="lg" double animate id="ruler-clear">
            本组清零
          </Stamp>
          <h2 className="t-h2 mt-4">全部过熟了</h2>
          <p className="mt-1.5 text-[14px] text-[var(--ink-500)]">
            {roundHistory.map((n) => `${n}词`).join(" → ")} → 清零
          </p>

          {everMarked.size > 0 && source !== "vocab" && (
            <button
              type="button"
              disabled={savedEverToVocab}
              onClick={async () => {
                for (const w of everMarked) await addToVocab(w);
                setSavedEverToVocab(true);
              }}
              className="mt-4 inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--blue-tint)] px-4 text-[13px] font-medium text-[var(--blue)]"
            >
              {savedEverToVocab ? (
                <Check className="size-4" weight="bold" />
              ) : (
                <BookmarkSimple className="size-4" weight="bold" />
              )}
              {savedEverToVocab
                ? `已将 ${everMarked.size} 个卡壳词加入生词本`
                : `把标过的 ${everMarked.size} 个词收入生词本`}
            </button>
          )}

          <div className="mt-6 flex justify-center gap-2">
            <Button variant="primary" onClick={() => restartAll(true)}>
              <ArrowCounterClockwise className="size-4" /> 洗牌再来一轮
            </Button>
          </div>
        </div>
      ) : (
        <div className="overflow-hidden rounded-[18px] bg-white shadow-[var(--elev-1)]">
          <ul className="divide-y divide-[#f1f5f9]">
            {activeWords.map((w) => {
              const e = entries.get(w);
              const ph = e ? phonetic(e) : "";
              const mean = cleanBrief(e);
              const isMarked = marked.has(w);
              const isPeeked = peeked.has(w);
              const enCovered = hide === "en" && !isPeeked;
              const zhCovered = hide === "zh" && !isPeeked;
              // 词尺宽度随词义字数自然长短变化，像真正盖在字上的半透明塑料词尺
              const stripWidthPct = Math.min(96, Math.max(38, mean.length * 6.5));

              return (
                <li
                  key={w}
                  className={cn(
                    "grid min-h-[52px] grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)_36px] items-center gap-3 px-4 py-2 transition-colors sm:px-5",
                    isMarked ? "bg-[#fff1f2]/65" : "hover:bg-[#f8fafc]",
                  )}
                >
                  {/* 左栏：单词 */}
                  {enCovered ? (
                    <button
                      type="button"
                      onClick={() => togglePeek(w)}
                      aria-label="掀开看单词"
                      style={{ width: `${Math.min(88, Math.max(36, w.length * 8.5))}%` }}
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
                        {e?.w ?? w}
                      </span>
                      {ph && (
                        <span className="hidden font-mono text-[12px] text-[#94a3b8] sm:inline">
                          {ph}
                        </span>
                      )}
                    </button>
                  )}

                  {/* 中栏：2.5D 半透明青玉磨砂词尺条（无杂字，点一下即掀开/盖回） */}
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

                  {/* 右栏：极简圆点标记（不会就点红，会就不管直接往下看） */}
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
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {/* 底部 Apple 悬浮毛玻璃胶囊：sticky 吸底常驻视口，一键把标记词筛入下一轮 */}
      {activeWords.length > 0 && !finished && (
        <div className="pointer-events-none sticky bottom-5 z-30 mt-4 flex justify-center px-4">
          <div className="pointer-events-auto inline-flex items-center gap-3 rounded-full bg-white/90 py-1.5 pr-1.5 pl-4 shadow-[0_12px_32px_-8px_rgba(15,23,42,0.22),0_0_0_1px_rgba(15,23,42,0.08)] backdrop-blur-xl">
            <span className="text-[13px] font-medium text-[#475569]">
              第 <strong className="num text-[#0f172a]">{roundNum}</strong> 轮 ·{" "}
              {marked.size > 0 ? (
                <>
                  标了 <strong className="num text-[#e11d48]">{marked.size}</strong> 个不会
                </>
              ) : (
                <span className="num">{activeWords.length} 词</span>
              )}
            </span>

            <button
              type="button"
              onClick={nextRound}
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
              ) : (
                <>
                  <Check className="size-3.5" weight="bold" />
                  <span>本轮全会了</span>
                </>
              )}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
