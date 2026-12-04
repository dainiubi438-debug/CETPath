import { useEffect, useRef, useState } from "react";
import { Check, Eye, Lightbulb, SpeakerHigh, X } from "@phosphor-icons/react";
import type { Grade } from "ts-fsrs";
import type { DictEntry } from "@/lib/dict";
import { phonetic } from "@/lib/dict";
import { Rating } from "@/lib/learning";
import type { RootInfo } from "@/lib/roots";
import { speak } from "@/lib/speech";
import { cn } from "@/lib/utils";
import { HighlightSentence } from "@/components/HighlightSentence";
import {
  buildMeaningChoices,
  buildReverseWordChoices,
  compactCoreText,
  maskSentenceWord,
  type ExamExample,
  type QuizChoice,
} from "@/lib/wordQuiz";

/**
 * 三阶真题主动提取卡（治好“背完跟没背一样”）：
 * - stage = "en2zh"（一阶正向语境实测）：看英文 + 真题原句（隐去中文防剧透）→ 4 个同词性高频考义里秒选，
 *   按真实反应耗时与是否借助词根提示客观给出 Good / Hard / Again，彻底取代自欺欺人的主观“点认识”；
 * - stage = "cloze"（二阶反向语境回填）：一阶答错或犹豫的新词，隔 4 张卡换方向回来——
 *   给出核心考义 + 真题挖空句 + 整句译文 → 从 4 个形近易混词中精准选回原词，破除短期视觉假熟！
 */
export function ActiveQuizCard({
  word,
  entry,
  roots,
  example,
  isNew,
  stage,
  roundSalt,
  onResult,
}: {
  word: string;
  entry: DictEntry;
  roots: RootInfo | null;
  example: ExamExample | null;
  isNew: boolean;
  stage: "en2zh" | "cloze";
  roundSalt: number;
  onResult: (grade: Grade) => void;
}) {
  const [choices, setChoices] = useState<QuizChoice[] | null>(null);
  const [pickedKey, setPickedKey] = useState<string | null>(null);
  const [hintStep, setHintStep] = useState(0);
  const startedAt = useRef(Date.now());
  const timerRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    setChoices(null);
    setPickedKey(null);
    setHintStep(0);
    startedAt.current = Date.now();
    const loader =
      stage === "cloze"
        ? buildReverseWordChoices(word, entry, roundSalt)
        : buildMeaningChoices(word, entry, roundSalt);
    void loader.then((cs) => {
      if (!cancelled) {
        setChoices(cs);
        startedAt.current = Date.now();
      }
    });
    return () => {
      cancelled = true;
      clearTimeout(timerRef.current);
    };
  }, [word, entry, stage, roundSalt]);

  const choose = (c: QuizChoice) => {
    if (pickedKey !== null) return;
    setPickedKey(c.key);
    const elapsed = Date.now() - startedAt.current;
    let grade: Grade;
    if (!c.correct) {
      grade = Rating.Again;
    } else if (hintStep > 0 || elapsed > 6500) {
      grade = Rating.Hard;
    } else {
      grade = Rating.Good;
    }
    if (stage === "cloze") {
      speak(entry.w || word);
    }
    // 选对短暂亮绿 280ms 顺滑翻面看记忆锚点；选错停 520ms 看清对比再展开深度拆解
    timerRef.current = window.setTimeout(() => onResult(grade), c.correct ? 280 : 520);
  };

  const giveUp = () => {
    if (pickedKey !== null) return;
    setPickedKey("0");
    if (stage === "cloze") speak(entry.w || word);
    timerRef.current = window.setTimeout(() => onResult(Rating.Again), 360);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!choices || pickedKey !== null || e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key === "1" || e.key === "2" || e.key === "3" || e.key === "4") {
        const hit = choices.find((c) => c.key === e.key);
        if (hit) {
          e.preventDefault();
          choose(hit);
        }
      } else if (e.key === "0" || e.key === " ") {
        e.preventDefault();
        giveUp();
      } else if ((e.key === "h" || e.key === "H") && roots?.m?.length) {
        e.preventDefault();
        setHintStep((s) => Math.min(2, s + 1));
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  });

  const parts = roots?.m ?? [];
  const ph = phonetic(entry);
  const coreMeaning = compactCoreText(entry);
  const maskedSent = example ? maskSentenceWord(example.s, word, example.f) : null;

  return (
    <div className="space-y-3.5">
      {/* 顶部题面卡 */}
      <div className="card card-raised relative px-5 pt-6 pb-5 text-center sm:px-6 [container-type:inline-size]">
        <div className="mb-2 flex items-center justify-between gap-2">
          <span
            className={cn(
              "inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[12px] font-semibold",
              stage === "cloze"
                ? "bg-[#fff3dc] text-[#b56109] ring-1 ring-[#f2d08b]"
                : isNew
                  ? "bg-[var(--blue-tint)] text-[var(--blue)]"
                  : "bg-[var(--paper-100)] text-[var(--ink-700)]",
            )}
          >
            {stage === "cloze" ? "二阶反向锁死 · 语境选词" : isNew ? "新词初测 · 语境认义" : "主动提取 · 秒选考义"}
          </span>
          {entry.n ? (
            <span className="text-[12px] text-[var(--ink-500)]">真题考过 {entry.n} 套</span>
          ) : null}
        </div>

        {stage === "en2zh" ? (
          <>
            <h1
              className="serif mt-1 leading-[1.08] font-semibold tracking-[-0.02em] break-words text-[var(--ink)]"
              style={{ fontSize: `clamp(26px, calc(100cqw / ${((entry.w || word).length * 0.62).toFixed(2)}), 50px)` }}
            >
              {entry.w || word}
            </h1>
            <button
              type="button"
              onClick={() => speak(entry.w || word)}
              className="mt-2 inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-[var(--ink-500)] transition hover:bg-[var(--paper-100)] hover:text-[var(--ink)]"
            >
              {ph && <span className="font-[family-name:var(--font-mono)] text-[13.5px]">{ph}</span>}
              <SpeakerHigh className="size-4.5" />
            </button>

            {/* 词根阶梯提示：自己想不起来时先拆词根推演，不直接摊牌 */}
            {parts.length > 0 && (
              <div className="mt-2 flex flex-col items-center gap-1.5">
                {hintStep > 0 && (
                  <div className="flex flex-wrap justify-center gap-1.5">
                    {parts.map((p, i) => (
                      <span key={i} className="flex items-center gap-1">
                        {i > 0 && <span className="text-[var(--ink-300)]">+</span>}
                        <span className="rounded-[8px] bg-[var(--paper-50)] px-2 py-0.5 text-[13px] shadow-[inset_0_0_0_1px_var(--line)]">
                          <b className="serif font-semibold text-[var(--ink)]">{p[0]}</b>
                          {hintStep > 1 && <span className="ml-1 text-[12px] text-[var(--blue)]">{p[1]}</span>}
                        </span>
                      </span>
                    ))}
                  </div>
                )}
                {hintStep < 2 && pickedKey === null && (
                  <button
                    type="button"
                    onClick={() => setHintStep((s) => s + 1)}
                    className="inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-[12.5px] text-[var(--blue)] hover:bg-[var(--blue-tint)]"
                  >
                    <Lightbulb className="size-3.5" />
                    {hintStep === 0 ? "词根拆解提示 (H)" : "看词根含义"}
                  </button>
                )}
              </div>
            )}

            {/* 真题原句语境锚点（作答前只给英文原句助推语感，不漏中文底牌） */}
            {example && (
              <div className="mt-3.5 rounded-[12px] bg-[var(--paper-50)] px-3.5 py-2.5 text-left ring-1 ring-[var(--line-soft)]">
                <HighlightSentence sentence={example.s} word={example.f || word} className="serif text-[14.5px] leading-[1.6] text-[var(--ink)]" />
                <div className="mt-1 text-[11.5px] text-[var(--ink-500)]">—— {example.p}</div>
              </div>
            )}
          </>
        ) : (
          /* 二阶反向锁死：看真题高频核心考义 + 挖空真题原句 → 选出准确的英文词形 */
          <div className="mt-1 space-y-3 text-left">
            <div className="rounded-[12px] bg-[var(--blue-tint)]/65 px-4 py-3 text-center ring-1 ring-[var(--blue-line)]">
              <div className="text-[12px] font-medium text-[var(--blue)]">真题高频核心考义</div>
              <div className="mt-1 text-[19px] font-semibold leading-snug text-[var(--ink)]">{coreMeaning}</div>
            </div>
            {example && maskedSent && (
              <div className="rounded-[12px] bg-[var(--paper-50)] px-3.5 py-3 ring-1 ring-[var(--line-soft)]">
                <p className="serif text-[15.5px] leading-[1.65] text-[var(--ink)]">
                  {maskedSent.split("______").map((seg, i, arr) => (
                    <span key={i}>
                      {seg}
                      {i < arr.length - 1 && (
                        <span className="mx-1 inline-block min-w-[68px] border-b-2 border-[var(--blue)] bg-[var(--blue-tint)]/50 px-2 text-center font-semibold text-[var(--blue)]">
                          {pickedKey !== null ? entry.w || word : " ? "}
                        </span>
                      )}
                    </span>
                  ))}
                </p>
                {example.z && <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--ink-500)]">{example.z}</p>}
                <div className="mt-1 text-[11.5px] text-[var(--ink-400)]">—— {example.p}</div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 4 选 1 客观提取靶区（同词性真题考义 / 形近易混英文词） */}
      <div className="grid gap-2">
        {choices
          ? choices.map((c) => {
              const isPicked = pickedKey === c.key;
              const reveal = pickedKey !== null;
              const showRight = reveal && c.correct;
              const showWrong = isPicked && !c.correct;
              return (
                <button
                  key={c.key}
                  type="button"
                  disabled={reveal}
                  onClick={() => choose(c)}
                  className={cn(
                    "card card-press flex min-h-[52px] w-full items-center gap-3 px-4 py-3 text-left transition-all",
                    showRight && "!bg-[#ecf9f2] !shadow-[inset_0_0_0_2px_#17995a] text-[#0e6239]",
                    showWrong && "!bg-[#fff1f0] !shadow-[inset_0_0_0_2px_var(--red)] text-[var(--red)]",
                    !showRight && !showWrong && reveal && "opacity-55",
                  )}
                >
                  <span
                    className={cn(
                      "num grid size-6 flex-none place-items-center rounded-[7px] text-[12.5px] font-semibold",
                      showRight
                        ? "bg-[#17995a] text-white"
                        : showWrong
                          ? "bg-[var(--red)] text-white"
                          : "bg-[var(--paper-100)] text-[var(--ink-700)] ring-1 ring-[var(--line)]",
                    )}
                  >
                    {showRight ? <Check className="size-3.5" weight="bold" /> : showWrong ? <X className="size-3.5" weight="bold" /> : c.key}
                  </span>
                  <span className={cn("min-w-0 flex-1 leading-snug", stage === "cloze" ? "serif text-[18px] font-semibold tracking-[-0.01em]" : "text-[15.5px] font-medium")}>
                    {c.text}
                  </span>
                  {reveal && stage === "cloze" && c.sub && (
                    <span className="max-w-[46%] truncate text-[12.5px] text-[var(--ink-500)]">{c.sub}</span>
                  )}
                </button>
              );
            })
          : Array.from({ length: 4 }, (_, i) => (
              <div key={i} className="card h-[52px] animate-pulse bg-[var(--paper-50)]" />
            ))}
      </div>

      {/* 诚实兜底：不盲猜，直接进入拆解记忆并排入二阶回炉 */}
      <button
        type="button"
        disabled={pickedKey !== null}
        onClick={giveUp}
        className="flex h-10 w-full items-center justify-center gap-1.5 rounded-[10px] text-[13.5px] text-[var(--ink-500)] transition hover:bg-[var(--paper-100)] hover:text-[var(--ink)] disabled:opacity-40"
      >
        <Eye className="size-4" />
        没印象，不盲猜 · 直接看词根与真题拆解（空格 / 0）
      </button>
    </div>
  );
}
