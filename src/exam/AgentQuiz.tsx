import { useState } from "react";
import { ArrowCounterClockwise, Check, SpeakerHigh, X } from "@phosphor-icons/react";
import { speak } from "@/lib/speech";
import { cn } from "@/lib/utils";
import type { QuizQ } from "@/lib/agentTools";

/** Agent 出的随堂靶向练习卡：即点即判、对错红蓝批改、支持重做与原句朗读 */
export function AgentQuiz({
  quiz,
}: {
  quiz: { title?: string; questions: QuizQ[] };
}) {
  const [picks, setPicks] = useState<Record<number, string>>({});
  const total = quiz.questions.length;
  const done = Object.keys(picks).length;
  const right = quiz.questions.filter((q, i) => picks[i] === q.answer).length;

  return (
    <section className="mt-2.5 overflow-hidden rounded-[14px] bg-white shadow-[var(--elev-1)]">
      <header className="flex items-center gap-2 border-b border-[var(--line-soft)] bg-[var(--paper-50)] px-3.5 py-2.5 text-[13px]">
        <span className="min-w-0 flex-1 truncate font-semibold text-[var(--ink)]">{quiz.title || "靶向随堂测验"}</span>
        <span className={cn("num font-medium", done === total ? "text-[var(--blue)]" : "text-[var(--ink-500)]")}>
          {done === total ? `答对 ${right} / ${total}` : `${done} / ${total}`}
        </span>
        {done > 0 && (
          <button
            type="button"
            onClick={() => setPicks({})}
            className="inline-flex h-6 items-center gap-1 rounded-full px-2 text-[12px] text-[var(--ink-500)] transition-colors hover:bg-[var(--paper-200)] hover:text-[var(--ink)]"
          >
            <ArrowCounterClockwise className="size-3" /> 重做
          </button>
        )}
      </header>

      <ol className="divide-y divide-[var(--line-soft)]">
        {quiz.questions.map((q, i) => {
          const p = picks[i];
          return (
            <li key={i} className="space-y-2.5 px-3.5 py-3">
              <div className="flex items-start justify-between gap-2">
                <p className="font-serif text-[15px] leading-[1.65] whitespace-pre-line text-[var(--ink)]">
                  <span className="num mr-1.5 font-semibold text-[var(--ink-500)]">{i + 1}.</span>
                  {q.stem}
                </p>
                {/[A-Za-z]/.test(q.stem) && (
                  <button
                    type="button"
                    onClick={() => speak(q.stem.replace(/_+/g, " "))}
                    aria-label="朗读题干"
                    className="mt-0.5 grid size-7 flex-none place-items-center rounded-full text-[var(--ink-500)] hover:bg-[var(--paper-100)] hover:text-[var(--ink)]"
                  >
                    <SpeakerHigh className="size-3.5" />
                  </button>
                )}
              </div>

              <div className="grid gap-1.5">
                {q.options.map((o, j) => {
                  const L = "ABCD"[j];
                  const isRight = L === q.answer;
                  const isMine = p === L;
                  return (
                    <button
                      key={j}
                      type="button"
                      disabled={!!p}
                      onClick={() => setPicks({ ...picks, [i]: L })}
                      className={cn(
                        "flex items-start gap-2 rounded-[9px] px-3 py-2 text-left text-[14px] leading-[1.5] ring-1 transition active:scale-[0.99]",
                        !p
                          ? "bg-white ring-[var(--line)] hover:bg-[var(--paper-50)] hover:ring-[var(--blue-line)]"
                          : isRight
                            ? "bg-[var(--blue-tint)]/75 text-[var(--blue)] ring-[var(--blue-line)]"
                            : isMine
                              ? "bg-[var(--red-tint)] text-[var(--red)] ring-[var(--danger-soft-line)]"
                              : "bg-white opacity-55 ring-[var(--line-soft)]",
                      )}
                    >
                      <span className="num mt-px inline-flex items-center gap-1 font-semibold">
                        {p && isRight && <Check className="size-3.5" weight="bold" />}
                        {p && isMine && !isRight && <X className="size-3.5" weight="bold" />}
                        {L}
                      </span>
                      <span className="font-serif text-[var(--ink)]">{o.replace(/^[A-D][).．、]\s*/, "")}</span>
                    </button>
                  );
                })}
              </div>

              {p && (
                <div className="rounded-[10px] bg-[var(--paper-50)] px-3 py-2 text-[13px] leading-[1.6] text-[var(--ink-700)] ring-1 ring-[var(--line-soft)]">
                  <span className={cn("font-semibold", p === q.answer ? "text-[var(--blue)]" : "text-[var(--red)]")}>
                    {p === q.answer ? "回答正确" : `正确答案 ${q.answer}`}
                  </span>
                  <span className="mx-1.5 text-[var(--ink-300)]">|</span>
                  <span>{q.explain}</span>
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
