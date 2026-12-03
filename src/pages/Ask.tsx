import { paperPath } from "@/lib/attempts";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router";
import { useLiveQuery } from "dexie-react-hooks";
import {
  ArrowSquareOut,
  ArrowUp,
  BookBookmark,
  CaretDown,
  ChatsCircle,
  FileText,
  GitBranch,
  List,
  NotePencil,
  PenNib,
  Trash,
  TreeStructure,
  X,
} from "@phosphor-icons/react";
import { db, type ChatRow } from "@/lib/db";
import {
  EXAMS,
  loadPaperIndex,
  peekPaperIndex,
  type ExamId,
  type PaperIndexItem,
} from "@/lib/papers";
import { useSettings } from "@/lib/settings";
import { normalizeTargetExam, resolveTargetExam } from "@/lib/targetExam";
import { sentenceKey } from "@/lib/trans";
import { cn } from "@/lib/utils";
import {
  AgentPanel,
  chatTitle,
  forgetThread,
  type AgentThread,
} from "@/exam/AgentPanel";
import type { AgentScenario } from "@/lib/agent";

type WorkbenchMode = "sentence" | "question" | "writing" | "vocab";

const MODES: {
  id: WorkbenchMode;
  label: string;
  desc: string;
  icon: typeof TreeStructure;
}[] = [
  {
    id: "sentence",
    label: "长难句语法树",
    desc: "抽出「主语 → 谓语 → 宾语」极简脊柱，并将各级从句、分词与插入语按母词树状挂接展开",
    icon: TreeStructure,
  },
  {
    id: "question",
    label: "难题推导导图",
    desc: "把阅读推理/态度/七选五/完形的破题思路画成流程图：审题锁眼 → 原文锚点 → 推导链 → 错项致命词划除",
    icon: GitBranch,
  },
  {
    id: "writing",
    label: "主观题红笔批改",
    desc: "针对真题作文与英汉互译逐句删改升格，对照题目要求检查漏译、逻辑与中式表达",
    icon: PenNib,
  },
  {
    id: "vocab",
    label: "熟词僻义·同义替换",
    desc: "拆解卷面熟词僻义、真题高频词伙与阅读选项同义改写链",
    icon: BookBookmark,
  },
];

const SENTENCE_SAMPLES: Record<string, string[]> = {
  cet4: [
    "What makes reading online tricky is that distractions are always just a click away, pulling our attention before we grasp the main idea.",
    "Only when people realize the long-term cost of convenience will they start cutting back on disposable plastics.",
  ],
  cet6: [
    "Were it not for the rapid decline in battery costs over the past decade, electric vehicles would have remained a niche luxury rather than a mainstream option.",
    "The notion that artificial intelligence can effortlessly replace human judgment overlooks the subtle ethical trade-offs embedded in everyday decisions.",
  ],
  kaoyan1: [
    "Yet the fact that courts have repeatedly ruled against monopoly practices—even when consumers pay nothing upfront—suggests antitrust law is adapting to digital markets.",
    "Much as scholars welcome open access to academic publishing, universities still struggle to fund article processing fees without squeezing library budgets.",
  ],
  "ielts-a": [
    "While urbanization has undeniably concentrated economic opportunity, the resulting strain on public transit demands far more than incremental road widening.",
    "Seldom do archaeological findings overturn an established timeline overnight; instead, they accumulate until the old consensus becomes untenable.",
  ],
  "ielts-gt": [
    "Should you wish to extend your tenancy beyond the initial twelve-month period, written notice must reach the property manager at least thirty days in advance.",
    "Employees who complete the safety workshop prior to Friday will be eligible for flexible shift scheduling next quarter.",
  ],
};

const QUESTION_SAMPLES: Record<string, string[]> = {
  cet4: [
    "第 51 题为什么选 C？帮我画出从题干定位到排除干扰项的破题推导图",
    "画出这篇仔细阅读各段的行文逻辑脉络图（现象 → 转折 → 结论）",
    "四级段落信息匹配题遇到原词重合很多的选项，怎么识破原词复现陷阱？",
  ],
  cet6: [
    "第 51 题态度/推理题为什么选 C？帮我画四阶破题推导流并划掉错项致命词",
    "画出这篇阅读的行文逻辑脉络导图，标出主旨核心段在哪",
    "六级选词填空当一个空同时能填形容词和过去分词时，怎么按语法槽位秒判？",
  ],
  kaoyan1: [
    "第 22 题作者对算法推荐的态度怎么推出来的？帮我画出破题推导图与错项陷阱",
    "画出这篇 Text 的篇章行文逻辑脉络图（引入 → 转折立论 → 例证服从关系）",
    "考研新题型七选五怎么用指代词（such / these / it）和逻辑衔接画排除链？",
  ],
  "ielts-a": [
    "第 19 题 TRUE / FALSE / NOT GIVEN 怎么判定边界？帮我画证据对比推导图",
    "画出这篇雅思阅读各段的 List of Headings 行文脉络导图",
    "雅思阅读配对题同义替换跨度很大时，怎么抓逻辑主谓对应？",
  ],
  "ielts-gt": [
    "第 24 题段落细节配对怎么定位？帮我画出同义改写推导图",
    "画出这篇实用长文的结构脉络导图",
    "雅思听力填空题遇到说话人中途自我纠正（sorry / actually）怎么抓真答案？",
  ],
};

const VOCAB_SAMPLES: Record<string, string[]> = {
  cet4: [
    "辨析 adapt / adopt / adept 的词义和真题搭配",
    "辨析 attribute to / contribute to / distribute",
    "整理阅读题干高频态度词（skeptical / cautious / approving）",
  ],
  cet6: [
    "辨析 contend / compete / contest 在阅读观点题里的用法",
    "辨析 complement / compliment 与 perspective / prospect",
    "整理六级阅读常见的同义替换动词组",
  ],
  kaoyan1: [
    "考研阅读高频熟词僻义：address / entertain / subject / fine 常考什么意思？",
    "辨析 subscribe to / prescribe / ascribe to / inscribe",
    "整理考研态度题高频褒贬与干扰词（ambivalent / prudent / indifferent）",
  ],
  "ielts-a": [
    "辨析 mitigate / alleviate / exacerbate 在剑雅阅读与写作里的同义替换",
    "整理剑雅阅读常见“因果与抑制”类同义改写词组",
    "辨析 plausible / feasible / viable 的语境差异",
  ],
  "ielts-gt": [
    "辨析 eligible / entitled / qualified 在规章通知里的搭配",
    "辨析 reimburse / compensate / refund 的使用场景",
    "整理雅思书信正式与半正式高频功能表达",
  ],
};

const SCENARIO_BADGE: Partial<Record<AgentScenario, string>> = {
  sentence: "语法树",
  writing: "红笔批改",
  vocab: "熟词辨析",
  listening: "精听",
  speaking: "口语",
};

const FREE = "";
type Group = { key: string; paper?: PaperIndexItem; chats: ChatRow[] };

const asks = (c: ChatRow) => c.messages.filter((m) => m.role === "user").length;
const day = (t: number) => {
  const d = new Date(t);
  return d.toDateString() === new Date().toDateString()
    ? `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`
    : `${d.getMonth() + 1}月${d.getDate()}日`;
};
const shortTitle = (p: PaperIndexItem) =>
  [
    EXAMS.find((e) => e.id === p.exam)?.short ?? p.exam,
    p.month ? `${p.year}.${p.month}` : `${p.year}`,
    p.set ? `第${p.set}套` : p.label,
  ]
    .filter(Boolean)
    .join(" ");

const paperLink = (id: string, chat?: string) => {
  const sec = chat?.match(/^paper:[^#:]+#([^:]+):/)?.[1];
  return `${paperPath(id, sec && sec !== "retry" ? sec : undefined)}?agent=1${chat ? `&chat=${encodeURIComponent(chat)}` : ""}`;
};

export function AskPage() {
  const settings = useSettings();
  const targetExam: ExamId = resolveTargetExam(settings);
  const examName =
    EXAMS.find((e) => e.id === targetExam)?.name ?? "英语四六级·考研·雅思";

  const chats = useLiveQuery(
    () => db.chats.orderBy("updatedAt").reverse().toArray(),
    [],
  );
  const attempts = useLiveQuery(
    () => db.attempts.orderBy("updatedAt").reverse().limit(12).toArray(),
    [],
  );

  const [index, setIndex] = useState(peekPaperIndex);
  useEffect(() => void loadPaperIndex().then(setIndex, () => {}), []);
  const byTitle = useMemo(
    () => new Map(index?.map((p) => [p.title, p])),
    [index],
  );
  const byId = useMemo(() => new Map(index?.map((p) => [p.id, p])), [index]);

  const [searchParams, setSearchParams] = useSearchParams();
  const initialMode = ((): WorkbenchMode => {
    const m = searchParams.get("mode");
    return MODES.some((x) => x.id === m) ? (m as WorkbenchMode) : "sentence";
  })();

  const [mode, setMode] = useState<WorkbenchMode>(initialMode);
  const [thread, setThread] = useState<AgentThread | null>(null);
  const [draft, setDraft] = useState("");
  const [writeKind, setWriteKind] = useState<"writing" | "translation">(
    "writing",
  );
  const [writePrompt, setWritePrompt] = useState("");
  const [gen, setGen] = useState(0);
  const [drawer, setDrawer] = useState(false);
  const [folded, setFolded] = useState<Record<string, boolean>>({});
  const qParam = searchParams.get("q");

  useEffect(() => {
    const text = qParam?.trim().replace(/\s+/g, " ");
    if (!text) return;
    const question = /[\u4e00-\u9fff]/.test(text);
    setThread(
      question
        ? { id: `q:${Date.now()}`, ctx: { sentence: "", question: text } }
        : {
            id: `${sentenceKey(text)}:`,
            ctx: { sentence: text, scenario: "sentence" },
          },
    );
    setGen((g) => g + 1);
    setDraft("");
    const next = new URLSearchParams(searchParams);
    next.delete("q");
    setSearchParams(next, { replace: true });
  }, [qParam, searchParams, setSearchParams]);

  const groups = useMemo(() => {
    const map = new Map<string, Group>();
    for (const c of chats ?? []) {
      const key = c.ctx.paper ?? FREE;
      let g = map.get(key);
      if (!g) map.set(key, (g = { key, paper: byTitle.get(key), chats: [] }));
      g.chats.push(c);
    }
    return [...map.values()];
  }, [chats, byTitle]);

  const recent = useMemo(() => {
    const targetPapers = (index ?? []).filter(
      (p) => normalizeTargetExam(p.exam) === targetExam,
    );
    const seen = (attempts ?? [])
      .map((a) => byId.get(a.paperId))
      .filter(
        (p): p is PaperIndexItem =>
          !!p && normalizeTargetExam(p.exam) === targetExam,
      );
    const unique: PaperIndexItem[] = [];
    for (const p of seen) {
      if (!unique.some((x) => x.id === p.id)) unique.push(p);
    }
    return (unique.length ? unique : targetPapers).slice(0, 4);
  }, [attempts, byId, index, targetExam]);

  const launchThread = (next: AgentThread) => {
    setThread(next);
    setGen((g) => g + 1);
    setDraft("");
  };

  const submitCurrent = (overrideText?: string) => {
    const raw = (overrideText ?? draft).trim();
    if (!raw) return;

    if (mode === "writing") {
      const promptClean = writePrompt.trim();
      const askMsg =
        writeKind === "translation"
          ? `请按${examName}翻译评分标准红笔批改我的译文，标出漏译、语序与搭配问题，并给出高分参考译文。`
          : `请按${examName}写作评分标准红笔批改我的作文，给出预估分档、逐句红笔修改原因与升格高分范文。`;
      launchThread({
        id: `write:${Date.now()}`,
        ctx: {
          sentence: "",
          scenario: "writing",
          writingPrompt: promptClean || undefined,
          writingDraft: raw,
          question: askMsg,
        },
      });
      return;
    }

    const clean = raw.replace(/\s+/g, " ");
    if (mode === "sentence") {
      const hasChinese = /[\u4e00-\u9fff]/.test(clean);
      launchThread(
        hasChinese
          ? {
              id: `sent:${Date.now()}`,
              ctx: { sentence: "", scenario: "sentence", question: clean },
            }
          : {
              id: `${sentenceKey(clean)}:`,
              ctx: { sentence: clean, scenario: "sentence" },
            },
      );
      return;
    }

    if (mode === "vocab") {
      const singleEn =
        /^[A-Za-z][A-Za-z' -]{0,36}$/.test(clean) &&
        clean.split(/\s+/).length <= 4;
      launchThread({
        id: `vocab:${Date.now()}`,
        ctx: {
          sentence: "",
          scenario: "vocab",
          question: singleEn
            ? `请做词汇卡拆解「${clean}」在${examName}真题中的熟词僻义、常考搭配、同义替换与真题例句。`
            : clean,
        },
      });
      return;
    }

    // question mode: 难题推导导图 / 篇章脉络图
    const isEnglishSentence =
      !/[\u4e00-\u9fff]/.test(clean) && clean.split(/\s+/).length >= 6;
    launchThread(
      isEnglishSentence
        ? {
            id: `${sentenceKey(clean)}:`,
            ctx: { sentence: clean, scenario: "sentence" },
          }
        : {
            id: `q:${Date.now()}`,
            ctx: { sentence: "", question: clean },
          },
    );
  };

  const fresh = () => {
    setThread(null);
    setDrawer(false);
    setGen((g) => g + 1);
  };
  const open = (c: ChatRow) => {
    setThread({ id: c.id, ctx: c.ctx });
    setDrawer(false);
  };
  const remove = (c: ChatRow) => {
    forgetThread(c.id);
    void db.chats.delete(c.id);
    if (thread?.id === c.id) fresh();
  };

  const history = groups.length ? (
    <div className="space-y-3">
      {groups.map((g) => {
        const shut = folded[g.key];
        return (
          <section key={g.key || "free"}>
            <div className="group/h flex items-center gap-1 pr-1">
              <button
                type="button"
                onClick={() => setFolded((f) => ({ ...f, [g.key]: !shut }))}
                className="flex min-w-0 flex-1 items-center gap-1.5 rounded-[8px] px-2 py-1.5 text-left text-[12px] font-medium text-[var(--ink-500)] hover:bg-[var(--fill-quiet)]"
                aria-expanded={!shut}
              >
                {g.key ? (
                  <FileText className="size-[15px] flex-none" />
                ) : (
                  <ChatsCircle className="size-[15px] flex-none" />
                )}
                <span className="truncate" title={g.paper?.title ?? g.key}>
                  {g.key
                    ? g.paper
                      ? shortTitle(g.paper)
                      : g.key
                    : "单句与单题图解"}
                </span>
                <span className="flex-none tabular-nums text-[var(--ink-400)]">
                  {g.chats.length}
                </span>
                <CaretDown
                  className={cn(
                    "ml-auto size-3 flex-none transition-transform",
                    shut && "-rotate-90",
                  )}
                  weight="bold"
                />
              </button>
              {g.paper && (
                <Link
                  to={paperLink(g.paper.id)}
                  title="打开这套卷，在卷面旁边接着问"
                  className="grid size-7 flex-none place-items-center rounded-[8px] text-[var(--ink-500)] hover:bg-[var(--fill-quiet)] hover:text-[var(--blue)]"
                  aria-label={`打开${g.paper.title}`}
                >
                  <ArrowSquareOut className="size-[15px]" />
                </Link>
              )}
            </div>
            {!shut && (
              <div className="mt-0.5 space-y-0.5">
                {g.chats.map((c) => {
                  const tag = c.ctx.scenario
                    ? SCENARIO_BADGE[c.ctx.scenario]
                    : c.ctx.sentence
                      ? "语法树"
                      : undefined;
                  return (
                    <div
                      key={c.id}
                      className={cn(
                        "group flex items-center rounded-[10px] transition-colors hover:bg-[var(--fill-quiet)]",
                        thread?.id === c.id && "bg-[var(--fill-quiet)]",
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => open(c)}
                        className="min-w-0 flex-1 py-2 pr-1 pl-3 text-left"
                      >
                        <p className="truncate text-[13.5px] text-[var(--ink)]">
                          {chatTitle(c)}
                        </p>
                        <p className="truncate text-[11.5px] text-[var(--ink-500)]">
                          {tag ? `${tag} · ` : ""}
                          {day(c.updatedAt)} · {asks(c)} 问
                        </p>
                      </button>
                      <button
                        type="button"
                        onClick={() => remove(c)}
                        className="mr-1 grid size-8 flex-none place-items-center rounded-[8px] text-[var(--ink-500)] opacity-0 group-hover:opacity-100 hover:text-[var(--red)] focus-visible:opacity-100 pointer-coarse:opacity-100"
                        aria-label="删掉这段对话"
                      >
                        <Trash className="size-4" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        );
      })}
    </div>
  ) : (
    <div className="mx-1.5 mt-2 rounded-[12px] border border-dashed border-[var(--line)] bg-white/60 p-3.5 text-center">
      <ChatsCircle className="mx-auto size-5 text-[var(--ink-300)]" />
      <p className="mt-1.5 text-[12.5px] font-medium text-[var(--ink-700)]">
        暂无图解记录
      </p>
      <p className="mt-0.5 text-[11.5px] leading-[1.55] text-[var(--ink-500)]">
        拆过的长难句语法树、难题破题流与作文批改会自动按试卷归档到这里。
      </p>
    </div>
  );

  const sidebar = (close?: ReactNode) => (
    <>
      <div className="flex h-12 flex-none items-center gap-1 border-b border-[var(--line-soft)] px-2.5">
        <button
          type="button"
          onClick={fresh}
          className="flex flex-1 items-center gap-2 rounded-[9px] px-2.5 py-1.5 text-[13.5px] font-semibold text-[var(--ink)] transition-colors hover:bg-white hover:shadow-2xs"
        >
          <NotePencil className="size-[17px] text-[var(--blue)]" weight="bold" />
          新建图解
        </button>
        {close}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2.5 py-2.5">
        {history}
      </div>
    </>
  );

  const total = chats?.length ?? 0;
  const paper = thread?.ctx.paper ? byTitle.get(thread.ctx.paper) : undefined;
  const activeMeta = MODES.find((m) => m.id === mode) ?? MODES[0];
  const draftWords =
    mode === "writing" && draft.trim()
      ? draft.trim().split(/\s+/).filter(Boolean).length
      : 0;

  const sentenceSamples =
    SENTENCE_SAMPLES[targetExam] ?? SENTENCE_SAMPLES.cet6;
  const questionSamples =
    QUESTION_SAMPLES[targetExam] ?? QUESTION_SAMPLES.cet6;
  const vocabSamples = VOCAB_SAMPLES[targetExam] ?? VOCAB_SAMPLES.cet6;

  return (
    <div className="card relative flex h-[calc(100dvh-96px)] min-h-[420px] overflow-hidden">
      <aside className="hidden w-[268px] flex-none flex-col border-r border-[var(--line)] bg-[var(--paper-100)] lg:flex">
        {sidebar()}
      </aside>

      {drawer && (
        <div className="absolute inset-0 z-20 flex lg:hidden">
          <aside className="flex w-[300px] max-w-[85%] flex-col bg-[var(--paper-100)] shadow-[var(--elev-3)]">
            {sidebar(
              <button
                type="button"
                onClick={() => setDrawer(false)}
                className="grid size-9 place-items-center rounded-[10px] text-[var(--ink-500)] hover:bg-[var(--fill-quiet)]"
                aria-label="收起历史对话"
              >
                <X className="size-[18px]" />
              </button>,
            )}
          </aside>
          <button
            type="button"
            className="flex-1 bg-black/20"
            onClick={() => setDrawer(false)}
            aria-label="收起历史对话"
          />
        </div>
      )}

      <main className="flex min-w-0 flex-1 flex-col">
        <div
          className={cn(
            "flex h-12 flex-none items-center gap-2 px-3",
            thread ? "border-b border-[var(--line)]" : "lg:hidden",
          )}
        >
          <button
            type="button"
            onClick={() => setDrawer(true)}
            className="flex flex-none items-center gap-1.5 rounded-[8px] px-2 py-1.5 text-[13px] text-[var(--ink-700)] hover:bg-[var(--fill-quiet)] lg:hidden"
            aria-label="历史对话"
          >
            <List className="size-[18px]" />
            {!thread && <span>历史{total ? ` ${total}` : ""}</span>}
          </button>
          {thread && (
            <div className="flex min-w-0 flex-1 items-center gap-2 lg:pl-1">
              <p className="min-w-0 truncate text-[14px] font-medium text-[var(--ink)]">
                {chatTitle(
                  chats?.find((c) => c.id === thread.id) ?? {
                    ctx: thread.ctx,
                    messages: [],
                  },
                )}
              </p>
              {thread.ctx.paper &&
                (paper ? (
                  <Link
                    to={paperLink(paper.id, thread.id)}
                    className="flex max-w-[45%] flex-none items-center gap-1 rounded-full bg-[var(--fill-quiet)] px-2.5 py-1 text-[12px] text-[var(--ink-700)] hover:text-[var(--blue)]"
                    title="回到卷面接着问：Agent 能看到原卷、作答和笔记，还能在卷子上标记"
                  >
                    <FileText className="size-3.5 flex-none" />
                    <span className="truncate">{shortTitle(paper)}</span>
                    <ArrowSquareOut className="size-3 flex-none" />
                  </Link>
                ) : (
                  <span className="max-w-[45%] flex-none truncate rounded-full bg-[var(--fill-quiet)] px-2.5 py-1 text-[12px] text-[var(--ink-500)]">
                    {thread.ctx.paper}
                  </span>
                ))}
            </div>
          )}
          <button
            type="button"
            onClick={fresh}
            className="ml-auto flex flex-none items-center gap-1.5 rounded-[8px] px-2.5 py-1.5 text-[13px] text-[var(--ink-700)] hover:bg-[var(--fill-quiet)]"
          >
            <NotePencil className="size-4" />
            <span>{thread ? "返回工作台" : "新建"}</span>
          </button>
        </div>

        {thread ? (
          <div className="mx-auto flex min-h-0 w-full max-w-[820px] flex-1 flex-col">
            <AgentPanel key={gen} thread={thread} />
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 sm:px-6">
            <div className="mx-auto flex w-full max-w-[740px] flex-1 flex-col justify-center py-8">
              <h1 className="text-[24px] font-semibold tracking-tight text-[var(--ink)] sm:text-[26px]">
                真题可视化图解台
              </h1>
              <p className="mt-1 text-[13.5px] text-[var(--ink-500)]">
                专为 {examName} 真题服务：把绕不开的长难句拆成可展开语法树，把卡壳的难题画成破题推导流
              </p>

              {/* 四大真题服务模式 */}
              <div
                role="tablist"
                aria-label="真题可视化工具"
                className="mt-5 flex items-center gap-1.5 overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
              >
                {MODES.map((m) => {
                  const Icon = m.icon;
                  const active = mode === m.id;
                  return (
                    <button
                      key={m.id}
                      role="tab"
                      aria-selected={active}
                      type="button"
                      onClick={() => setMode(m.id)}
                      className={cn(
                        "inline-flex h-9 flex-none items-center gap-1.5 rounded-full px-3.5 text-[13px] font-medium transition-colors",
                        active
                          ? "bg-[var(--ink)] text-white"
                          : "bg-[var(--paper-100)] text-[var(--ink-700)] hover:bg-[var(--paper-200)]/70",
                      )}
                    >
                      <Icon
                        className="size-4"
                        weight={active ? "fill" : "regular"}
                      />
                      {m.label}
                    </button>
                  );
                })}
              </div>

              <p className="mt-3 text-[13px] text-[var(--ink-500)]">
                {activeMeta.desc}
              </p>

              {/* 输入区 */}
              <div className="mt-3 rounded-[18px] bg-white p-3 shadow-[var(--elev-1)]">
                {mode === "writing" && (
                  <div className="mb-2.5 space-y-2 border-b border-[var(--line-soft)] pb-2.5">
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setWriteKind("writing")}
                        className={cn(
                          "rounded-full px-2.5 py-1 text-[12px] font-medium transition-colors",
                          writeKind === "writing"
                            ? "bg-[var(--red-tint)] text-[var(--red)]"
                            : "text-[var(--ink-500)] hover:bg-[var(--paper-100)]",
                        )}
                      >
                        真题作文批改
                      </button>
                      <button
                        type="button"
                        onClick={() => setWriteKind("translation")}
                        className={cn(
                          "rounded-full px-2.5 py-1 text-[12px] font-medium transition-colors",
                          writeKind === "translation"
                            ? "bg-[var(--red-tint)] text-[var(--red)]"
                            : "text-[var(--ink-500)] hover:bg-[var(--paper-100)]",
                        )}
                      >
                        真题翻译批改
                      </button>
                    </div>
                    <input
                      type="text"
                      value={writePrompt}
                      onChange={(e) => setWritePrompt(e.target.value)}
                      placeholder={
                        writeKind === "translation"
                          ? "粘贴真题翻译原句（选填，用于逐点核查采分点与漏译）"
                          : "粘贴真题作文题目要求 / 图画主题（选填，用于核查切题度）"
                      }
                      className="w-full rounded-[10px] bg-[var(--paper-50)] px-3 py-2 text-[13px] text-[var(--ink)] ring-1 ring-[var(--line-soft)] outline-none focus-visible:outline-none placeholder:text-[var(--ink-500)] focus:ring-[var(--blue)]/45"
                      style={{ outline: "none" }}
                    />
                  </div>
                )}

                <textarea
                  value={draft}
                  autoFocus
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (
                      e.key === "Enter" &&
                      !e.shiftKey &&
                      !e.nativeEvent.isComposing &&
                      mode !== "writing"
                    ) {
                      e.preventDefault();
                      submitCurrent();
                    }
                  }}
                  rows={mode === "writing" ? 5 : 3}
                  placeholder={
                    mode === "sentence"
                      ? "粘贴真题阅读或翻译里看不懂的英文长难句…"
                      : mode === "question"
                        ? "粘贴做错的题干+选项+原文定位段，或直接问某道题的推理逻辑与篇章脉络…"
                        : mode === "writing"
                          ? writeKind === "translation"
                            ? "粘贴你的译文草稿…"
                            : "粘贴你的作文草稿（Ctrl/Cmd + Enter 提交红笔批改）…"
                          : "输入真题里的生词、熟词僻义或易混搭配（如 contend / subscribe to）…"
                  }
                  onKeyUp={(e) => {
                    if (
                      mode === "writing" &&
                      e.key === "Enter" &&
                      (e.metaKey || e.ctrlKey)
                    ) {
                      submitCurrent();
                    }
                  }}
                  className={cn(
                    "block w-full resize-none bg-transparent px-1.5 pt-1 text-[15px] leading-[1.65] outline-none focus-visible:outline-none placeholder:text-[var(--ink-500)]",
                    (mode === "sentence" || mode === "writing") && "font-serif",
                  )}
                  style={{ outline: "none" }}
                  aria-label="输入研习内容"
                />

                <div className="mt-2 flex items-center justify-between gap-2 pt-1">
                  <span className="text-[12px] text-[var(--ink-500)]">
                    {mode === "writing"
                      ? draftWords > 0
                        ? `已输入 ${draftWords} 词 · 对照真题标准逐句红笔修改`
                        : "生成估分章、逐句删改对照与升格范文"
                      : mode === "sentence"
                        ? "生成「主干脊柱 + 可折叠父子语法树」"
                        : mode === "question"
                          ? "生成「四阶破题推导流」或「篇章行文脉络图」"
                          : "生成「本句语境义 + 真题同义替换词卡」"}
                  </span>
                  <button
                    type="button"
                    disabled={!draft.trim()}
                    onClick={() => submitCurrent()}
                    className={cn(
                      "inline-flex h-9 items-center gap-1.5 rounded-full px-4 text-[13px] font-semibold transition-all active:scale-95 disabled:bg-[#eef1f5] disabled:text-[#94a3b8] disabled:shadow-none",
                      mode === "writing"
                        ? "bg-[var(--red)] text-white shadow-[0_2px_6px_rgba(217,48,37,0.28)]"
                        : "bg-[var(--blue)] text-white shadow-[0_2px_6px_rgba(22,119,255,0.3)] hover:bg-[var(--blue-hover)]",
                    )}
                    aria-label="发送"
                  >
                    <span>
                      {mode === "writing"
                        ? "红笔批改"
                        : mode === "sentence"
                          ? "画语法树"
                          : mode === "question"
                            ? "画推导图"
                            : "查语境义"}
                    </span>
                    <ArrowUp className="size-4" weight="bold" />
                  </button>
                </div>
              </div>

              {/* 示例快选 */}
              <div className="mt-4">
                {mode === "sentence" && (
                  <div className="space-y-1.5">
                    {sentenceSamples.map((s) => (
                      <button
                        key={s}
                        type="button"
                        onClick={() => submitCurrent(s)}
                        className="block w-full rounded-[12px] bg-[var(--paper-50)] px-3.5 py-2.5 text-left font-serif text-[13.5px] leading-[1.6] text-[var(--ink-700)] ring-1 ring-[var(--line-soft)] transition-colors hover:bg-white hover:text-[var(--ink)] hover:ring-[var(--line)]"
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                )}

                {mode === "question" && (
                  <div className="flex flex-wrap gap-2">
                    {questionSamples.map((s) => (
                      <button
                        key={s}
                        type="button"
                        onClick={() => submitCurrent(s)}
                        className="rounded-full bg-[var(--paper-50)] px-3.5 py-1.5 text-[12.5px] text-[var(--ink-700)] ring-1 ring-[var(--line)] transition-colors hover:bg-white hover:text-[var(--blue)]"
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                )}

                {mode === "vocab" && (
                  <div className="flex flex-wrap gap-2">
                    {vocabSamples.map((s) => (
                      <button
                        key={s}
                        type="button"
                        onClick={() => submitCurrent(s)}
                        className="rounded-full bg-[var(--paper-50)] px-3.5 py-1.5 text-[12.5px] text-[var(--ink-700)] ring-1 ring-[var(--line)] transition-colors hover:bg-white hover:text-[var(--blue)]"
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* 真题卷面分屏直达（最推荐主路径） */}
              {recent.length > 0 && (
                <div className="mt-7 border-t border-[var(--line-soft)] pt-5">
                  <p className="text-[12.5px] font-medium text-[var(--ink-700)]">
                    更推荐直接打开真题卷面分屏提问：AI 自动读取整套原卷与你的选项，图解里的题号与定位句点击即跳回原卷
                  </p>
                  <div className="mt-2.5 grid gap-2 sm:grid-cols-2">
                    {recent.map((p) => {
                      const n =
                        groups.find((g) => g.paper?.id === p.id)?.chats
                          .length ?? 0;
                      return (
                        <Link
                          key={p.id}
                          to={paperLink(p.id)}
                          className="flex items-center gap-2.5 rounded-[12px] bg-white px-3.5 py-2.5 ring-1 ring-[var(--line)] transition-colors hover:ring-[var(--blue)]/50"
                        >
                          <FileText className="size-[17px] flex-none text-[var(--blue)]" />
                          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--ink)]">
                            {p.title}
                          </span>
                          {n > 0 ? (
                            <span className="num flex-none text-[12px] text-[var(--ink-500)]">
                              {n} 段图解
                            </span>
                          ) : (
                            <ArrowSquareOut className="size-3.5 flex-none text-[var(--ink-400)]" />
                          )}
                        </Link>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
