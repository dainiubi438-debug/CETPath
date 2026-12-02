import { useCallback, useEffect, useReducer, useRef, useState, type PointerEvent as RPointerEvent } from "react";
import { ArrowLeft, ArrowsClockwise, Question, SpeakerHigh, SpeakerSlash } from "@phosphor-icons/react";
import { db } from "@/lib/db";
import { getEntry, phonetic, type DictEntry } from "@/lib/dict";
import { getRoots, type RootInfo } from "@/lib/roots";
import { confusablesOf, type Confusable } from "@/lib/confusables";
import { Rating, reviewWord, type QueueItem } from "@/lib/learning";
import { setSetting, useSettings } from "@/lib/settings";
import { speak } from "@/lib/speech";
import { cn } from "@/lib/utils";
import { Button, LoadingBlock } from "@/components/ui";
import { Stamp } from "@/components/paper-ui";
import { addFragility, buildShutterQueue, coreMeaning, FAST_MS, HOLD_MS, moreMeanings, PAGE_SIZE, posOf, shuffleAvoid, SLOW_MS, type PosTone } from "./shutter";

type Outcome = "fast" | "slow" | "miss";

interface Info {
  entry: DictEntry | null;
  meaning: string;
  more: string[];
  pos: ReturnType<typeof posOf>;
  roots: RootInfo | null;
  confusable?: Confusable;
}

interface Tally {
  fast: number;
  reveals: number;
  stumbles: number; // 揭开过或想得慢的次数
}

interface Session {
  pages: QueueItem[][];
  page: number;
  pass: number;
  rows: QueueItem[];
  focus: number;
  revealed: boolean;
  focusAt: number; // 焦点进这一行的时间（换遍时往后推一点，给眼睛回到顶部的时间）
  marks: Map<string, Outcome>; // 这一遍每行的结果
  tally: Map<string, Tally>; // 这一页里每个词累计的秒懂、揭开次数
  recorded: Set<string>; // 这次已经记进 FSRS 的词
  stats: { fast: number; slow: number; miss: number; startedAt: number };
  done: boolean;
  flash: string | null; // 页刮空时的提示
}

const POS_TONE: Record<PosTone, string> = {
  v: "bg-[var(--blue-tint)] text-[var(--blue-hover)]",
  n: "bg-[var(--green-tint)] text-[var(--green-dark)]",
  adj: "bg-[#f1ecfb] text-[#6a4bb0]",
  adv: "bg-[var(--mark-tint)] text-[var(--mark-ink)]",
  other: "bg-[var(--paper-200)] text-[var(--ink-500)]",
};

const chunk = <T,>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
const coarse = () => typeof matchMedia !== "undefined" && matchMedia("(pointer: coarse)").matches;

async function loadInfos(items: QueueItem[]): Promise<Map<string, Info>> {
  const words = items.map((i) => i.word);
  const own = await db.vocab.bulkGet(words);
  const all = await Promise.all(
    words.map(async (w, i) => {
      const [entry, roots, conf] = await Promise.all([getEntry(w).catch(() => undefined), getRoots(w), confusablesOf(w).catch(() => [])]);
      const meaning = coreMeaning(entry, own[i]?.meaning) || "（词典里没有）";
      return [
        w,
        {
          entry: entry ?? null,
          meaning,
          more: moreMeanings(entry, meaning),
          pos: posOf(entry),
          roots,
          confusable: conf[0],
        },
      ] as const;
    }),
  );
  return new Map(all);
}

/** 瞬猜词尺：一页 15 行遮住中文，拇指/笔在右栏往下滑，或者 J 认识、按住空格看中文；认识的收起，剩下的打乱再来，直到这一页刮空 */
export function ShutterSession({ onExit }: { onExit: () => void }) {
  const settings = useSettings();
  const S = useRef<Session | null>(null);
  const infos = useRef(new Map<string, Info>());
  const [, render] = useReducer((x: number) => x + 1, 0);
  const [ready, setReady] = useState(false);
  const [extra, setExtra] = useState(0);
  const [sound, setSound] = useState(settings.autoSpeak);
  const [help, setHelp] = useState(false);
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const rowEls = useRef<(HTMLLIElement | null)[]>([]);
  const touch = useRef(coarse());
  const paused = help || !settings.shutterTipSeen;

  const loadPage = useCallback(async (s: Session, page: number) => {
    const need = s.pages[page].filter((q) => !infos.current.has(q.word));
    if (need.length) for (const [k, v] of await loadInfos(need)) infos.current.set(k, v);
    // 预取下一页
    const nxt = s.pages[page + 1];
    if (nxt) void loadInfos(nxt.filter((q) => !infos.current.has(q.word))).then((m) => m.forEach((v, k) => infos.current.set(k, v)));
  }, []);

  const begin = useCallback(
    async (extraNew: number) => {
      setReady(false);
      const queue = await buildShutterQueue(extraNew);
      const pages = chunk(queue, PAGE_SIZE);
      const s: Session = {
        pages,
        page: 0,
        pass: 1,
        rows: pages[0] ?? [],
        focus: 0,
        revealed: false,
        focusAt: performance.now() + 500,
        marks: new Map(),
        tally: new Map(),
        recorded: new Set(),
        stats: { fast: 0, slow: 0, miss: 0, startedAt: Date.now() },
        done: pages.length === 0,
        flash: null,
      };
      if (pages.length) await loadPage(s, 0);
      s.focusAt = performance.now() + 1000;
      S.current = s;
      setReady(true);
    },
    [loadPage],
  );

  useEffect(() => {
    void begin(0);
  }, [begin]);

  const reveal = useCallback(() => {
    const s = S.current;
    if (!s || s.done || s.revealed || !s.rows[s.focus]) return;
    s.revealed = true;
    const w = s.rows[s.focus].word;
    const t = s.tally.get(w) ?? { fast: 0, reveals: 0, stumbles: 0 };
    s.tally.set(w, { ...t, reveals: t.reveals + 1 });
    render();
  }, []);

  /** 换下一页；最后一页刮空就结束 */
  const nextPage = useCallback(
    async (s: Session) => {
      if (s.page + 1 >= s.pages.length) {
        s.done = true;
        render();
        return;
      }
      s.flash = `第 ${s.page + 1} 页刮空了`;
      s.page += 1;
      s.pass = 1;
      s.rows = [];
      render();
      await loadPage(s, s.page);
      s.rows = s.pages[s.page];
      s.focus = 0;
      s.revealed = false;
      s.marks = new Map();
      s.tally = new Map();
      s.focusAt = performance.now() + 1000;
      render();
      setTimeout(() => {
        if (S.current === s) {
          s.flash = null;
          render();
        }
      }, 1100);
    },
    [loadPage],
  );

  /** 一遍滑完：认识的收起，剩下的洗牌再来 */
  const endPass = useCallback(
    (s: Session) => {
      const left = s.rows.filter((q) => {
        const t = s.tally.get(q.word);
        const need = q.isNew && (t?.stumbles ?? 0) > 0 ? 2 : 1; // 一次就秒懂的直接收起；新词卡过壳要再秒懂 2 次
        return !(s.marks.get(q.word) === "fast" && (t?.fast ?? 0) >= need);
      });
      if (!left.length) {
        void nextPage(s);
        return;
      }
      s.rows = shuffleAvoid(left, s.rows.slice(-2));
      s.pass += 1;
      s.focus = 0;
      s.revealed = false;
      s.marks = new Map();
      s.focusAt = performance.now() + 700;
    },
    [nextPage],
  );

  /** 焦点行出结果，焦点下移；返回这一遍是否结束 */
  const judge = useCallback((): boolean => {
    const s = S.current;
    if (!s || s.done) return false;
    const item = s.rows[s.focus];
    if (!item) return false;
    const dwell = performance.now() - s.focusAt;
    const out: Outcome = s.revealed ? "miss" : dwell <= FAST_MS ? "fast" : "slow";
    s.marks.set(item.word, out);
    const t = s.tally.get(item.word) ?? { fast: 0, reveals: 0, stumbles: 0 };
    s.tally.set(item.word, out === "fast" ? { ...t, fast: t.fast + 1 } : { ...t, stumbles: t.stumbles + 1 });
    if (!s.recorded.has(item.word)) {
      s.recorded.add(item.word);
      s.stats[out] += 1;
      const grade = out === "fast" ? Rating.Good : out === "slow" ? Rating.Hard : Rating.Again;
      chain.current = chain.current
        .then(() => reviewWord(item, grade))
        .then(() => (out === "miss" ? addFragility(item.word) : undefined))
        .catch(() => {});
    } else if (out === "miss") {
      chain.current = chain.current.then(() => addFragility(item.word)).catch(() => {});
    }
    // 下一行：往下找还没判的；跳着点过的话，再回头找上面漏下的
    const open = (i: number) => !s.marks.has(s.rows[i].word);
    const below = s.rows.findIndex((_, i) => i > s.focus && open(i));
    const next = below >= 0 ? below : s.rows.findIndex((_, i) => open(i));
    if (next >= 0) {
      s.focus = next;
      s.revealed = false;
      s.focusAt = performance.now();
      render();
      return false;
    }
    endPass(s);
    render();
    return true;
  }, [endPass]);

  /** 点了别的行：焦点直接跳过去，从这行开始计时。已经判过的行跳不过去，返回 false */
  const focusRow = useCallback(
    (i: number): boolean => {
      const s = S.current;
      if (!s || s.done || !s.rows[i]) return false;
      if (i === s.focus) return true;
      if (s.marks.has(s.rows[i].word)) return false;
      // 看过中文再跳走，这一行就算没认出来
      if (s.revealed && judge()) return false;
      if (s.marks.has(s.rows[i].word)) return false;
      s.focus = i;
      s.revealed = false;
      s.focusAt = performance.now();
      render();
      return true;
    },
    [judge],
  );

  // 停到 2 秒还没动作，自动揭开中文
  const s = S.current;
  const focusWord = s && !s.done ? s.rows[s.focus]?.word : undefined;
  useEffect(() => {
    const cur = S.current;
    if (!cur || !focusWord || cur.revealed || paused) return;
    const wait = Math.max(0, cur.focusAt + SLOW_MS - performance.now());
    const t = setTimeout(reveal, wait);
    return () => clearTimeout(t);
  }, [focusWord, s?.pass, s?.page, s?.revealed, reveal, paused]);

  // 焦点到哪一行读哪一行（快速连滑时不读，停一下才读）
  useEffect(() => {
    if (!focusWord || !sound) return;
    const t = setTimeout(() => void speak(focusWord, 1.1), 160);
    return () => clearTimeout(t);
  }, [focusWord, s?.pass, sound]);

  // 键盘：J / ↓ 认识，按住空格看中文、松开下一行，V 发音
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (paused || e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      // 键盘移到按钮上时，空格交给按钮自己
      if (e.key === " " && e.target instanceof Element && e.target.closest("button, a, select")) return;
      const k = e.key.toLowerCase();
      if (k === "j" || e.key === "ArrowDown") {
        e.preventDefault();
        if (!e.repeat) judge();
      } else if (e.key === " ") {
        e.preventDefault();
        if (!e.repeat) reveal();
      } else if (k === "v" && focusWord) speak(focusWord);
    };
    const up = (e: KeyboardEvent) => {
      if (!paused && e.key === " " && S.current?.revealed && !(e.target instanceof Element && e.target.closest("button, a, select"))) {
        e.preventDefault();
        judge();
      }
    };
    addEventListener("keydown", down);
    addEventListener("keyup", up);
    return () => {
      removeEventListener("keydown", down);
      removeEventListener("keyup", up);
    };
  }, [judge, reveal, focusWord, paused]);

  // 拇指拉帘：在右栏往下滑，每越过一行的边界就判一行；停住 0.6 秒或往左拨揭开中文
  const drag = useRef<{
    id: number;
    x: number;
    y: number;
    y0: number;
    t0: number;
    row: number;
    hold: ReturnType<typeof setTimeout> | null;
    locked: boolean;
  } | null>(null);
  // 按每行实际位置找手指所在行（打开提示的那一行更高）
  const rowAt = (y: number) => {
    const n = S.current?.rows.length ?? 0;
    for (let i = 0; i < n; i++) {
      const r = rowEls.current[i]?.getBoundingClientRect();
      if (r && y < r.bottom) return i;
    }
    return n;
  };
  const armHold = () => {
    const d = drag.current;
    if (!d) return;
    if (d.hold) clearTimeout(d.hold);
    d.hold = setTimeout(reveal, HOLD_MS);
  };
  const onDown = (e: RPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const row = rowAt(e.clientY);
    const s0 = S.current;
    // 按在这一遍已经判过的行上：不揭开也不判别的行
    if (s0 && row < s0.rows.length && !focusRow(row)) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    touch.current = e.pointerType !== "mouse";
    drag.current = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      y0: e.clientY,
      t0: performance.now(),
      row,
      hold: null,
      locked: false,
    };
    const cur = S.current;
    // 换遍后第一下按下才开始计时
    if (cur && cur.focus === 0 && cur.focusAt > performance.now()) cur.focusAt = performance.now();
    armHold();
  };
  const onMove = (e: RPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId || d.locked) return;
    const dx = e.clientX - d.x;
    if (dx < -28) {
      reveal();
      d.x = e.clientX;
    }
    const r = rowAt(e.clientY);
    if (Math.abs(e.clientY - d.y) > 6) {
      d.y = e.clientY;
      armHold();
    }
    // 手指离开哪一行，只判那一行；进到的行没判过，焦点就跟过去
    while (r > d.row) {
      const left = d.row;
      d.row += 1;
      const cur = S.current;
      if (cur && cur.focus === left && judge()) {
        d.locked = true; // 一遍滑完，抬手再滑下一遍
        if (d.hold) clearTimeout(d.hold);
        break;
      }
      focusRow(d.row);
    }
  };
  const onUp = (e: RPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    if (d.hold) clearTimeout(d.hold);
    drag.current = null;
    // 轻点一下遮挡条：没看中文就揭开，已经揭开就到下一行
    if (!d.locked && Math.abs(e.clientY - d.y0) < 8 && performance.now() - d.t0 < HOLD_MS) {
      if (S.current?.revealed) judge();
      else reveal();
    }
  };

  if (!ready || !s) return <LoadingBlock text="正在铺词表…" />;

  if (s.done) {
    const n = s.recorded.size;
    const mins = Math.max(1, Math.round((Date.now() - s.stats.startedAt) / 60_000));
    return (
      <div className="card card-raised board mx-auto mt-6 max-w-lg p-8 pt-10 text-center">
        <Stamp size="lg" double animate id="shutter-done">
          整页刮空
        </Stamp>
        <h2 className="t-h2 mt-5">{n ? `${s.pages.length} 页都刮空了` : "今天没有要刮的词"}</h2>
        {n > 0 && (
          <dl className="mt-6 grid grid-cols-3 divide-x divide-[var(--line)]">
            {[
              ["个词", n],
              ["第一遍秒懂", `${Math.round((s.stats.fast / n) * 100)}%`],
              ["分钟", mins],
            ].map(([label, v]) => (
              <div key={label} className="flex flex-col-reverse">
                <dt className="t-label mt-1">{label}</dt>
                <dd className="num text-[36px] leading-10">{v}</dd>
              </div>
            ))}
          </dl>
        )}
        {s.stats.miss > 0 && <p className="mt-4 text-[13px] text-[var(--ink-500)]">揭开过中文的 {s.stats.miss} 个词记为易忘，明天和 7 天、14 天后会再出现。</p>}
        <div className="mt-8 flex flex-col gap-2 sm:flex-row">
          <Button
            className="flex-1"
            onClick={() => {
              const more = extra + PAGE_SIZE;
              setExtra(more);
              void begin(more);
            }}
          >
            <ArrowsClockwise className="size-4" /> 再刮一页新词
          </Button>
          <Button variant="primary" className="flex-1" onClick={onExit}>
            回单词秘境
          </Button>
        </div>
      </div>
    );
  }

  const page = s.pages[s.page];
  const cleared = page.length - s.rows.length;
  const fItem = s.rows[s.focus];
  const fInfo = fItem && infos.current.get(fItem.word);
  const tipSeen = settings.shutterTipSeen;

  return (
    <div
      className="mx-auto flex min-h-[calc(100dvh-4rem)] max-w-2xl flex-col select-none"
      // 鼠标点过的按钮不留焦点，免得之后的空格落到按钮上
      onClickCapture={(e) => {
        if (e.detail > 0) (e.target as Element).closest("button")?.blur();
      }}
    >
      {/* 顶栏：退出、页胶囊、这一遍还剩几个 */}
      <div className="flex items-center gap-2">
        <Button size="icon" variant="ghost" aria-label="退出" onClick={onExit}>
          <ArrowLeft className="size-5" />
        </Button>
        <ol className="flex min-w-0 flex-1 items-center gap-1" aria-label={`第 ${s.page + 1} 页，共 ${s.pages.length} 页`}>
          {s.pages.map((p, i) => (
            <li key={i} className="h-2 min-w-1.5 flex-1 overflow-hidden rounded-full bg-[var(--paper-300)]">
              <span
                className="block h-full rounded-full bg-[var(--blue)] transition-[width] duration-200"
                style={{
                  width: i < s.page ? "100%" : i === s.page ? `${(cleared / p.length) * 100}%` : "0%",
                }}
              />
            </li>
          ))}
        </ol>
        <Button size="icon" variant="ghost" aria-label={sound ? "关掉发音" : "打开发音"} onClick={() => setSound(!sound)}>
          {sound ? <SpeakerHigh className="size-5" /> : <SpeakerSlash className="size-5" />}
        </Button>
        <Button size="icon" variant="ghost" aria-label="怎么用" onClick={() => setHelp(!help)}>
          <Question className="size-5" />
        </Button>
      </div>
      <div className="mt-2 flex items-baseline gap-2 px-1 text-[13px] text-[var(--ink-500)]">
        <span className="font-semibold text-[var(--ink)]">
          第 {s.page + 1} 页<span className="font-normal text-[var(--ink-500)]"> / {s.pages.length}</span>
        </span>
        <span>· 第 {s.pass} 遍</span>
        <span className="ml-auto">{s.pass === 1 ? `${s.rows.length} 个词` : `还剩 ${s.rows.length} 个`}</span>
      </div>

      {/* 词表：三列，左词性、中英文、右遮挡条 */}
      <div className="card card-raised relative mt-2 overflow-hidden">
        {s.flash && (
          <div className="animate-pop absolute inset-x-0 top-3 z-20 flex justify-center">
            <span className="rounded-full bg-[var(--ink)] px-4 py-1.5 text-[13px] text-white shadow-[var(--elev-2)]">{s.flash} ✓</span>
          </div>
        )}
        {(help || !tipSeen) && (
          <div className="absolute inset-0 z-10 flex items-center justify-center bg-white/80 p-5 backdrop-blur-[2px]">
            <div className="card card-raised max-w-sm p-5 text-[14px] leading-relaxed text-[var(--ink-700)]">
              <h3 className="t-h2 mb-3 text-[17px]">怎么刮</h3>
              <ul className="space-y-2">
                <li>
                  <b className="text-[var(--ink)]">先想意思。</b>
                  中文被遮住，看英文 1 秒内想出来就往下走，想不出就看一眼，不要卡着。
                </li>
                <li>
                  <b className="text-[var(--ink)]">手机、平板：</b>
                  手指或笔按在右边遮挡条上往下滑；在某一行停住，或往左拨一下，就露出中文。
                </li>
                <li>
                  <b className="text-[var(--ink)]">电脑：</b>按 <kbd className="kbd">J</kbd> 认识；按住 <kbd className="kbd">空格</kbd> 看中文，松开到下一行。
                </li>
                <li>
                  <b className="text-[var(--ink)]">越刷越薄。</b>
                  一遍滑完，认识的词收起来，剩下的打乱再来，直到这一页刮空。
                </li>
              </ul>
              <Button
                variant="primary"
                className="mt-4 w-full"
                onClick={() => {
                  setHelp(false);
                  if (!tipSeen) void setSetting("shutterTipSeen", true);
                  s.focusAt = performance.now() + 300;
                  render();
                }}
              >
                知道了，开始
              </Button>
            </div>
          </div>
        )}
        <div className="relative">
          <ul>
            {s.rows.map((q, i) => {
              const info = infos.current.get(q.word);
              const focus = i === s.focus;
              const mark = s.marks.get(q.word);
              const open = focus && s.revealed;
              const t = s.tally.get(q.word);
              const drawer = focus && (t?.reveals ?? 0) >= 2 && info && (info.roots?.m.length || info.confusable);
              return (
                <li
                  key={`${s.page}-${s.pass}-${q.word}`}
                  ref={(el) => {
                    rowEls.current[i] = el;
                  }}
                  className={cn("shutter-in relative border-b border-[var(--line-soft)] last:border-0", focus && "bg-[var(--blue-tint)]/70")}
                  style={{
                    animationDelay: s.pass > 1 ? `${Math.min(i, 8) * 12}ms` : undefined,
                  }}
                >
                  <div
                    className="relative grid grid-cols-[46px_minmax(0,1fr)_43%] items-center sm:grid-cols-[64px_minmax(0,1fr)_42%]"
                    style={{
                      height: "clamp(38px, calc((100dvh - 230px) / 15), 46px)",
                    }}
                  >
                    <div className="flex items-center justify-center">
                      <i
                        className={cn(
                          "absolute top-1/2 left-1.5 size-1.5 -translate-y-1/2 rounded-full",
                          mark === "fast" ? "bg-[var(--green)]" : mark === "miss" ? "bg-[var(--gold-dark)]" : mark === "slow" ? "shadow-[inset_0_0_0_1.5px_var(--ink-300)]" : "bg-transparent",
                        )}
                      />
                      {info?.pos && <span className={cn("w-[34px] rounded-[5px] py-px text-center text-[10.5px] leading-[16px] font-semibold sm:w-[38px] sm:text-[11px]", POS_TONE[info.pos.tone])}>{info.pos.label}</span>}
                    </div>
                    <button
                      type="button"
                      tabIndex={-1}
                      onClick={() => {
                        focusRow(i);
                        speak(q.word);
                      }}
                      className={cn("flex min-w-0 items-baseline gap-1.5 pr-2 text-left", focus ? "text-[var(--ink)]" : "text-[var(--ink-700)]")}
                    >
                      <span className={cn("serif truncate leading-none sm:text-[18px]", q.word.length > 9 ? "text-[15px]" : "text-[17px]", focus ? "font-bold" : "font-semibold")}>
                        {q.word}
                      </span>
                      {q.isNew && s.pass === 1 && <span className="flex-none text-[10px] font-semibold text-[var(--blue)]">新</span>}
                    </button>
                    <div className="pr-2.5">
                      <div
                        className={cn(
                          "relative flex h-[30px] items-center overflow-hidden rounded-[8px] px-2.5 transition-colors duration-100",
                          open ? "bg-[var(--mark-tint)] shadow-[inset_0_0_0_1px_var(--gold)]" : "shutter-mask",
                          mark === "miss" && !focus && "shadow-[inset_0_0_0_1.5px_var(--gold)]",
                        )}
                      >
                        {open ? (
                          <span className="animate-pop truncate text-[15px] font-medium text-[var(--ink)]">
                            {info?.meaning}
                            {info?.more.length && (t?.reveals ?? 0) >= 2 ? <span className="ml-1.5 text-[12px] font-normal text-[var(--ink-500)]">{info.more.join("；")}</span> : null}
                          </span>
                        ) : (
                          focus && <span className="text-[12px] text-[var(--ink-300)]">{touch.current ? "停住看中文" : "空格 看中文"}</span>
                        )}
                      </div>
                    </div>
                  </div>
                  {focus && !s.revealed && (
                    <span
                      key={`${s.pass}-${s.focus}`}
                      className="shutter-breath pointer-events-none absolute bottom-0 left-0 h-[2px] w-full bg-[var(--blue)]/45"
                      style={{
                        animationDuration: `${SLOW_MS}ms`,
                        animationDelay: `${Math.max(0, s.focusAt - performance.now())}ms`,
                      }}
                    />
                  )}
                  {drawer && (
                    <div className="animate-pop flex h-[30px] items-center gap-3 overflow-hidden bg-[var(--mark-tint)]/60 pr-3 pl-[12%] text-[12.5px] text-[var(--ink-700)]">
                      {info.roots?.m.length ? (
                        <span className="truncate">
                          {info.roots.m.map((p, k) => (
                            <span key={k}>
                              {k > 0 && <span className="px-1 text-[var(--ink-300)]">+</span>}
                              <b className="serif font-semibold text-[var(--ink)] shadow-[inset_0_-0.45em_0_var(--mark)]">{p[0]}</b>
                              <span className="ml-0.5">{p[1]}</span>
                            </span>
                          ))}
                        </span>
                      ) : null}
                      {info.confusable && (
                        <span className="ml-auto flex-none truncate text-[var(--ink-500)]">
                          易混 <span className="serif text-[var(--ink)]">{info.confusable.word}</span> {info.confusable.brief}
                        </span>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          {/* 右栏手势区：盖在遮挡条那一列上，滑动不滚动页面 */}
          <div className="absolute inset-y-0 right-0 w-[43%] touch-none" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} aria-hidden />
          {!s.rows.length && <LoadingBlock text="下一页…" />}
        </div>
      </div>

      {/* 底栏：不想滑的时候用按钮 */}
      <div className="sticky bottom-0 mt-auto grid grid-cols-2 gap-2 bg-[var(--paper)] pt-3 pb-[max(1rem,env(safe-area-inset-bottom))]">
        {s.revealed ? (
          <button type="button" onClick={() => judge()} className="card card-press flex h-12 items-center justify-center gap-2 text-[15px] font-semibold text-[var(--mark-ink)]">
            记下了，下一个
          </button>
        ) : (
          <button type="button" onClick={reveal} disabled={!fItem} className="card card-press flex h-12 items-center justify-center gap-2 text-[15px] font-semibold text-[var(--ink-700)]">
            看中文 <kbd className="kbd hidden sm:inline-flex">空格</kbd>
          </button>
        )}
        <button type="button" onClick={() => judge()} disabled={!fItem || s.revealed} className="btn btn-primary btn-lg h-12 disabled:opacity-40">
          认识 <kbd className="kbd hidden border-white/40 bg-white/15 text-white sm:inline-flex">J</kbd>
        </button>
      </div>
      {fInfo?.entry && phonetic(fInfo.entry) && <p className="sr-only">{phonetic(fInfo.entry)}</p>}
    </div>
  );
}
