import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import {
  ArrowCounterClockwise,
  ArrowUp,
  ArrowUpRight,
  CaretDown,
  Check,
  Copy,
  GearSix,
  MagnifyingGlass,
  Sparkle,
  SpeakerHigh,
  Stop,
} from "@phosphor-icons/react";
import {
  DISPLAY_ONLY_TOOLS,
  QUERY_TOOLS,
  quizOf,
  runTool,
  type ToolEnv,
} from "@/lib/agentTools";
import { AgentQuiz } from "./AgentQuiz";
import { AnswerPick, SaveAnswer } from "./AnswerPick";
import { AgentVisual, VISUAL_TOOLS } from "./AgentVisuals";
import { AgentActivate } from "@/components/AgentActivate";
import { db, type ChatRow } from "@/lib/db";
import {
  pickedModel,
  remember,
  setPickedModel,
  streamChat,
  useAgentState,
  useAgentModels,
  type AgentContext,
  type ChatMsg,
} from "@/lib/agent";
import { speak } from "@/lib/speech";
import { cn } from "@/lib/utils";
import { EmptyState, Spinner } from "@/components/ui";
import { Markdown } from "@/components/Markdown";

/** 一次提问的对象：卷面上的一句（可带点的那个词），或一个具体英语学习场景 */
export type AgentThread = { id: string; ctx: AgentContext };

// 换标签、收起面板再打开，同一句的对话还在
const threads = new Map<string, ChatMsg[]>();
/** 删掉一段对话时连内存里的缓存一起清掉，不然同一句再问会把删掉的内容带回来 */
export const forgetThread = (id: string) => void threads.delete(id);

const REVIEW_AUTO_PROMPT =
  "帮我复盘这套卷子：错在哪、为什么错、哪类题花的时间多，优先点出最值得深挖的错题。";

/** 旧版在句子/查词会话上误触发了整卷复盘首问：打开同一句时自动识别并重问正确的单句/单词问题 */
const isMisroutedReviewChat = (id: string, msgs?: ChatMsg[] | null) =>
  !id.startsWith("paper:") &&
  Boolean(msgs?.length && msgs[0].role === "user" && msgs[0].content === REVIEW_AUTO_PROMPT);

const firstAsk = (ctx: AgentContext) => {
  if (ctx.question) return ctx.question;
  if (ctx.scenario === "writing" && ctx.writingDraft)
    return "请按真题评分标准红笔批改我的这篇作答，标出逐句修改原因并给出升格示范。";
  if (ctx.scenario === "listening" && ctx.sentence)
    return "这句听力原文为什么容易听漏？帮我点出连读弱读、信号词和句子骨架。";
  if (ctx.word)
    return `「${ctx.word}」在这句真题语境里是什么意思、常考熟词僻义和同义替换是什么？`;
  if (ctx.sentence)
    return "这句我没看懂，请用可视化语法树抽出主干脊柱并展开各级从句修饰。";
  if (ctx.review) return REVIEW_AUTO_PROMPT;
  return "这句我没看懂，请用可视化语法树抽出主干脊柱并展开各级从句修饰。";
};

/** 紧贴真题卷面与刚才生成的图解，给出下一步深挖卷面的追问（不做无意义的测试出题） */
function followUpChips(
  ctx: AgentContext,
  msgs: ChatMsg[],
  hasPaperPages: boolean,
): string[] {
  if (msgs.length === 0) {
    if (ctx.scenario === "writing")
      return [
        "按真题评分标准红笔批改",
        "只抓语法硬伤和中式表达",
        "给一版高分升格范文",
      ];
    if (ctx.scenario === "listening")
      return [
        "哪里有连读弱读容易听漏？",
        "把这句拆成语法树",
        "这句藏了什么听力设题信号？",
      ];
    if (ctx.scenario === "vocab")
      return [
        "拆清熟词僻义与真题搭配",
        "它在阅读里常怎么同义改写？",
      ];
    if (ctx.article)
      return [
        "画出这篇的行文逻辑脉络图",
        "挑两句最难的长句拆语法树",
        "整理这篇的高频同义替换词伙",
      ];
    if (ctx.word && ctx.sentence)
      return [
        "拆清熟词僻义与真题搭配",
        "把这句拆成可视化语法树",
        "它在阅读里常怎么同义改写？",
      ];
    if (ctx.sentence)
      return [
        "拆成可视化语法树",
        "挑出句中熟词僻义与搭配",
        "讲讲这句翻译成中文怎么顺语序",
      ];
    if (ctx.review)
      return ctx.reviewReady === false
        ? [
            "画出当前这篇的行文逻辑脉络图",
            "这类题怎么抓题眼回文定位？",
            "挑出当前页最难的一句拆语法树",
          ]
        : [
            "帮我诊断整卷失分重灾区",
            "逐道画出我错题的破题推导链",
            "画出错题最多那篇的行文逻辑脉络图",
            "挑出本卷最难的长句拆语法树",
          ];
    return [
      "画出文章的行文逻辑脉络图",
      "某道难题为什么选这个？画破题推导链",
      "粘贴长难句拆可视化语法树",
    ];
  }

  const lastAssistant = [...msgs].reverse().find((m) => m.role === "assistant");
  const names = new Set((lastAssistant?.calls ?? []).map((c) => c.name));

  if (names.has("show_sentence_map")) {
    return [
      ...(ctx.word ? [`把「${ctx.word}」加入生词本`] : []),
      "这句在阅读里会怎么同义改写",
      "挑出句中熟词僻义与高频词伙",
      "按英译汉采分点顺一下中文语序",
      ...(hasPaperPages && !ctx.word ? ["把这句结构标到卷面上"] : []),
    ].slice(0, 4);
  }
  if (names.has("show_answer_map") || names.has("show_steps")) {
    return [
      "把定位句拆成可视化语法树",
      "画出这一篇的行文逻辑脉络图",
      "深挖错项原词拼接陷阱",
      "把这题同义替换做成词卡",
    ];
  }
  if (names.has("show_logic_map")) {
    return [
      "把核心主旨段长难句拆成语法树",
      "结合行文脉络讲讲主旨题怎么选",
      "分析文中例证段如何支撑论点",
    ];
  }
  if (names.has("show_cards")) {
    return [
      ...(ctx.sentence ? ["把原句拆成可视化语法树"] : []),
      ...(hasPaperPages ? ["结合这段讲讲对应题目怎么定位排除"] : []),
      "把这些词全部加进生词本",
      "看它在阅读选项里的常见替换词",
    ].slice(0, 4);
  }
  if (names.has("show_writing_review")) {
    return [
      "再给一版更精炼好背的考场范文",
      "指出最影响档次的 2 个扣分硬伤",
      "把亮点词伙整理成词卡",
    ];
  }
  if (ctx.scenario === "listening") {
    return [
      "标出连读、弱读与失爆位置",
      "把这句拆成可视化语法树",
      "提取这句的听力设题信号词",
    ];
  }
  if (ctx.word && ctx.sentence) {
    return [
      "把这句拆成可视化语法树",
      `把「${ctx.word}」加入生词本`,
      "讲讲它在选项里常见的同义改写",
    ];
  }
  if (ctx.sentence) {
    return [
      "拆成可视化语法树",
      "整理这句的熟词僻义词卡",
      "按翻译采分点顺一下中文语序",
    ];
  }
  if (ctx.review) {
    return [
      "逐题画出我做错那几道的破题推导链",
      "画出错题最多那篇的行文逻辑图",
      "把错题涉及的同义替换做成词卡",
    ];
  }
  return [
    "画出段落行文逻辑图",
    "用破题推导链拆解这道题",
    "把关键长句拆成语法树",
  ];
}

/** 对话标题：卷面上问的那句、批改草稿，否则第一句提问 */
export const chatTitle = (c: Pick<ChatRow, "ctx" | "messages">) => {
  const first = c.messages.find((m) => m.role === "user")?.content ?? "";
  if (c.ctx.scenario === "writing" && c.ctx.writingDraft) {
    const d = c.ctx.writingDraft.replace(/\s+/g, " ").trim();
    return d.length > 34 ? `批改：${d.slice(0, 34).trimEnd()}…` : `批改：${d}`;
  }
  if (c.ctx.sentence) {
    const s = c.ctx.sentence.replace(/\s+/g, " ").trim();
    if (s.length <= 42) return `“${s}”`;
    const cut = s.slice(0, 40).replace(/\s+[A-Za-z'-]*$/, "").trimEnd();
    return `“${cut}…”`;
  }
  const clean = (first || c.ctx.question || "新对话").replace(/\s+/g, " ").trim();
  return clean.length > 42 ? `${clean.slice(0, 40).trimEnd()}…` : clean;
};

const when = (t: number) => {
  const d = new Date(t);
  const hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
  return d.toDateString() === new Date().toDateString()
    ? hm
    : `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
};

/** inDock：做题页右侧面板里，多一个"去 AI 助教页"的链接 */
export function AgentPanel({
  thread,
  inDock,
  noAutoAsk,
  env,
}: {
  thread: AgentThread | null;
  inDock?: boolean;
  noAutoAsk?: boolean;
  env?: ToolEnv;
}) {
  const state = useAgentState();
  const enabled = state === null ? null : state === "on";
  const [msgs, setMsgs] = useState<ChatMsg[]>(() =>
    thread ? (threads.get(thread.id) ?? []) : [],
  );
  const [draft, setDraft] = useState("");
  // 哪段对话正在回答：回答中切到别的对话，流式内容只写回原来那段，不串到眼前这段
  const [busyId, setBusyId] = useState<string | null>(null);
  const busy = busyId !== null && busyId === thread?.id;
  const viewing = useRef(thread?.id);
  viewing.current = thread?.id;
  const [think, setThink] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [noted, setNoted] = useState<string[]>([]);
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const [draftExpanded, setDraftExpanded] = useState(false);

  const lastAnswer = msgs.map((m) => m.role).lastIndexOf("assistant");
  const lastUserIdx = msgs.map((m) => m.role).lastIndexOf("user");
  const abort = useRef<AbortController | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const asked = useRef<string | null>(null);

  const scrollToBottom = (force = false) => {
    const el = list.current;
    if (!el) return;
    if (force) stickToBottom.current = true;
    if (stickToBottom.current) el.scrollTop = el.scrollHeight;
  };

  useEffect(() => {
    let live = true;
    stickToBottom.current = true;
    const mem = thread ? threads.get(thread.id) : undefined;
    if (thread && isMisroutedReviewChat(thread.id, mem)) {
      threads.delete(thread.id);
      void db.chats.delete(thread.id);
      setMsgs([]);
    } else {
      setMsgs(mem ?? []);
    }
    setError(null);
    setNoted([]);
    setDraftExpanded(false);
    // 历史对话（AI 助教页、上次打开）从本机库里取；若命中旧版误触发整卷复盘的脏记录则自动清理
    if (thread && !threads.has(thread.id))
      void db.chats.get(thread.id).then((row) => {
        if (!live || !row?.messages.length || threads.has(thread.id)) return;
        if (isMisroutedReviewChat(thread.id, row.messages)) {
          void db.chats.delete(thread.id);
          return;
        }
        threads.set(thread.id, row.messages);
        setMsgs(row.messages);
      });
    return () => {
      live = false;
    };
  }, [thread]);

  useEffect(() => () => abort.current?.abort(), []);

  useEffect(() => {
    scrollToBottom();
  }, [msgs, busy]);

  const send = async (text: string, fromHistory?: ChatMsg[]) => {
    if (!thread || busyId !== null || !text.trim()) return;
    const id = thread.id;
    const prior = fromHistory ?? threads.get(id) ?? [];
    const base: ChatMsg[] = [
      ...prior,
      { role: "user" as const, content: text.trim(), at: Date.now() },
    ];
    let ctx = thread.ctx; // 存进本机的上下文（识别出手写笔记后换成带笔记的）
    const put = (next: ChatMsg[], persist = false) => {
      threads.set(id, next);
      if (viewing.current === id) setMsgs(next);
      if (persist)
        void (next.length
          ? db.chats.put({ id, ctx, messages: next, updatedAt: Date.now() })
          : db.chats.delete(id));
    };
    stickToBottom.current = true;
    put([...base, { role: "assistant", content: "" }]);
    if (!fromHistory) setDraft("");
    setError(null);
    setBusyId(id);
    const ctl = new AbortController();
    abort.current = ctl;
    try {
      // 做题页：先把手写笔记识别成文字带上（识别过的有缓存）
      const ink = env?.ink ? await env.ink(ctl.signal).catch(() => "") : "";
      if (ctl.signal.aborted) throw new DOMException("stopped", "AbortError");
      const view = env?.where?.();
      const live = {
        ...thread.ctx,
        ...(ink ? { ink } : {}),
        ...(view ? { view } : {}),
      };
      ctx = live;
      let curList: ChatMsg[] = base;
      let answer = "";
      // 只有真正查询本机数据的工具（查词、读生词本、读薄弱点）才需要继续下一轮请求；
      // 展示类卡片（结构图、答案图、词汇卡、批改卡、题卡）本轮已渲染完毕，直接结束，避免二次复读刷屏
      for (let step = 0; step < 4; step++) {
        const cur = curList;
        setThink("");
        const r = await streamChat(
          cur,
          live,
          (all) => put([...cur, { role: "assistant", content: all }]),
          ctl.signal,
          true,
          setThink,
        );
        if (r.text) answer = r.text;
        curList = [
          ...cur,
          {
            role: "assistant",
            content: r.text,
            at: Date.now(),
            ...(r.calls.length ? { calls: r.calls } : {}),
          },
        ];
        if (!r.calls.length) break;
        let badQuiz = false;
        for (const c of r.calls) {
          const res = await runTool(c.name, c.args, env ?? {});
          if (c.name === "show_quiz" && !quizOf(c)) badQuiz = true;
          curList = [
            ...curList,
            {
              role: "tool",
              callId: c.id,
              label: res.label,
              content: res.result,
            },
          ];
        }
        const needsQuery = r.calls.some((c) => QUERY_TOOLS.has(c.name));
        const hasDeliverable =
          Boolean(r.text.trim()) ||
          r.calls.some(
            (c) =>
              DISPLAY_ONLY_TOOLS.has(c.name) &&
              !(c.name === "show_quiz" && badQuiz),
          );
        if (!needsQuery && hasDeliverable) break;
        put([...curList, { role: "assistant", content: "" }]);
      }
      put(curList, true);
      if (answer.trim()) {
        // 后台整理长期记忆：只看这一问一答，不拖慢下一次提问
        void remember(
          base.slice(-1).concat({ role: "assistant", content: answer }),
        ).then(
          (changed) => changed && setNoted(["已更新学习者档案"]),
          () => {},
        );
      }
    } catch (e) {
      put(base.slice(0, -1));
      if (viewing.current === id) {
        if (!fromHistory) setDraft(text);
        if ((e as Error).name !== "AbortError")
          setError((e as Error).message || "出错了");
      }
    } finally {
      setBusyId(null);
      setThink("");
      abort.current = null;
    }
  };

  // 第一次打开这句（本机也没有历史，或刚清掉误触发复盘的脏记录）：自动问一句
  useEffect(() => {
    const cached = thread ? threads.get(thread.id) : undefined;
    if (thread && isMisroutedReviewChat(thread.id, cached)) {
      threads.delete(thread.id);
    }
    if (
      !thread ||
      !enabled ||
      noAutoAsk ||
      asked.current === thread.id ||
      ((threads.get(thread.id)?.length ?? 0) > 0 && !isMisroutedReviewChat(thread.id, threads.get(thread.id)))
    )
      return;
    asked.current = thread.id;
    const id = thread.id;
    void db.chats.get(id).then((row) => {
      if (row?.messages.length && isMisroutedReviewChat(id, row.messages)) {
        void db.chats.delete(id);
      } else if (row?.messages.length || (threads.get(id)?.length ?? 0) > 0) {
        return;
      }
      void send(firstAsk(thread.ctx));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [thread, enabled, noAutoAsk]);

  if (enabled === null)
    return (
      <div className="grid place-items-center py-16">
        <Spinner />
      </div>
    );
  if (state === "locked") return <AgentActivate />;
  if (!enabled)
    return (
      <div className="px-4 py-10">
        <EmptyState
          icon={<Sparkle className="size-6" />}
          title="AI 助教还没开通"
          desc="管理员在后台（/admin）填好模型接口后就能用。"
        />
      </div>
    );
  if (!thread)
    return (
      <div className="px-4 py-10">
        <EmptyState
          icon={<Sparkle className="size-6" />}
          title={
            inDock ? "点卷面上的词，再点“问 AI”" : "选择一个英语场景，或直接提问"
          }
          desc={
            inDock
              ? "也可以长按卷面句子，在底部浮条上点“问 AI”。"
              : "支持拆长难句、红笔改作文译文、词汇辨析与薄弱项靶向刷题。"
          }
        />
      </div>
    );

  const word = thread.ctx.word;
  const quote = word
    ? thread.ctx.sentence
        .split(
          new RegExp(
            `(\\b${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b)`,
            "i",
          ),
        )
        .map((p, i) =>
          i % 2 ? (
            <mark
              key={i}
              className="rounded-[4px] bg-[var(--mark-tint)] px-1 font-medium text-[var(--ink)]"
            >
              {p}
            </mark>
          ) : (
            p
          ),
        )
    : thread.ctx.sentence;

  const writingDraft = thread.ctx.writingDraft?.trim() ?? "";
  const draftWords = writingDraft
    ? writingDraft.split(/\s+/).filter(Boolean).length
    : 0;

  // 建立 callId -> 工具名 映射，区分卡片工具、查询工具与写入动作回执
  const callNames = new Map<string, string>();
  for (const m of msgs) {
    for (const c of m.calls ?? []) callNames.set(c.id, c.name);
  }

  const chips = followUpChips(thread.ctx, msgs, Boolean(env?.pages));

  const copyText = async (text: string, idx: number) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedIdx(idx);
      setTimeout(() => setCopiedIdx((cur) => (cur === idx ? null : cur)), 1600);
    } catch {
      // ignore clipboard denial
    }
  };

  return (
    <div
      ref={list}
      onScroll={() => {
        const el = list.current;
        if (el)
          stickToBottom.current =
            el.scrollHeight - el.scrollTop - el.clientHeight < 120;
      }}
      className="flex min-h-0 flex-1 flex-col overflow-y-auto"
    >
      <AnswerPick root={list} paper={env?.paper} />

      {/* 顶部语境锚点区 */}
      <div className="space-y-2 px-4 pt-3">
        {!inDock && (
          <div className="flex items-center gap-2 text-[12.5px] text-[var(--ink-500)]">
            <Sparkle className="size-3.5 text-[var(--blue)]" weight="fill" />
            <span className="flex-1">AI 助教 · 结合你的长期记忆与薄弱点讲解</span>
            <Link to="/settings#memory" className="hover:text-[var(--ink)]">
              学习者档案
            </Link>
          </div>
        )}
        {thread.ctx.review && (
          <p className="flex items-center gap-1.5 text-[12px] text-[var(--ink-500)]">
            <span
              className={cn(
                "size-1.5 rounded-full",
                thread.ctx.reviewReady === false
                  ? "bg-[var(--ink-300,#c4c8d0)]"
                  : "bg-[var(--blue)]",
              )}
            />
            {thread.ctx.reviewReady === false
              ? "已同步整套卷面与作答进度；交卷后自动读取对错和用时"
              : "已同步整套卷面、每题选项、对错与用时"}
          </p>
        )}
        {quote && (
          <div className="flex items-start justify-between gap-2 rounded-[12px] bg-[var(--paper-50)] px-3.5 py-2.5 ring-1 ring-[var(--line-soft)]">
            <p className="min-w-0 flex-1 font-serif text-[14.5px] leading-[1.65] text-[var(--ink)]">
              {quote}
            </p>
            {/[A-Za-z]/.test(thread.ctx.sentence) && (
              <button
                type="button"
                onClick={() => speak(thread.ctx.sentence)}
                aria-label="朗读原句"
                title="朗读原句"
                className="grid size-7 flex-none place-items-center rounded-full text-[var(--ink-500)] hover:bg-[var(--paper-200)]/60 hover:text-[var(--ink)]"
              >
                <SpeakerHigh className="size-4" />
              </button>
            )}
          </div>
        )}
        {!quote && writingDraft && (
          <div className="rounded-[12px] bg-[var(--paper-50)] px-3.5 py-2.5 ring-1 ring-[var(--line-soft)]">
            <button
              type="button"
              onClick={() => setDraftExpanded((v) => !v)}
              className="flex w-full items-center justify-between gap-2 text-left text-[12px] font-medium text-[var(--ink-500)]"
            >
              <span>待批改草稿 · {draftWords} 词</span>
              <CaretDown
                className={cn(
                  "size-3.5 transition-transform",
                  draftExpanded && "rotate-180",
                )}
                weight="bold"
              />
            </button>
            <p
              className={cn(
                "mt-1 font-serif text-[13.5px] leading-[1.65] whitespace-pre-wrap text-[var(--ink-700)]",
                !draftExpanded && "line-clamp-2",
              )}
            >
              {writingDraft}
            </p>
          </div>
        )}
      </div>

      {/* 对话流主体 */}
      <div className="flex-1 space-y-4 px-4 py-3" aria-live="polite">
        {inDock && msgs.length === 0 && !busy && (
          <div className="flex flex-col items-center gap-2 px-5 pt-14 text-center">
            <Sparkle className="size-6 text-[var(--blue)]" weight="duotone" />
            <p className="text-[15px] font-semibold text-[var(--ink)]">
              问这套卷的任何问题
            </p>
            <p className="text-[13px] leading-[1.6] text-[var(--ink-500)]">
              点题号拆答案、点长句画主干、点生词记搭配，或交卷后复盘整卷错因。
            </p>
          </div>
        )}

        {msgs.map((m, i) => {
          if (m.role === "user") {
            return (
              <div key={i} className="flex flex-col items-end gap-1 pt-1">
                {m.at && (
                  <span className="text-[11px] text-[var(--ink-500)] num">
                    {when(m.at)}
                  </span>
                )}
                <div className="max-w-[88%] rounded-[14px] rounded-br-[4px] bg-[var(--blue-tint)] px-3.5 py-2 text-[14px] leading-[1.6] whitespace-pre-wrap text-[var(--ink)]">
                  {m.content}
                </div>
              </div>
            );
          }

          if (m.role === "tool") {
            const toolName = m.callId ? callNames.get(m.callId) : undefined;
            if (toolName && DISPLAY_ONLY_TOOLS.has(toolName)) return null;
            if (toolName && QUERY_TOOLS.has(toolName)) {
              return (
                <div
                  key={i}
                  className="flex items-center gap-1.5 text-[12px] text-[var(--ink-500)]"
                >
                  <MagnifyingGlass className="size-3.5 flex-none" />
                  <span>{m.label ?? "查阅了本机学习记录"}</span>
                </div>
              );
            }
            const failed = /没有|没找到|缺|出错|不对/.test(m.label ?? "");
            return (
              <div key={i}>
                <span
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[12px] ring-1",
                    failed
                      ? "bg-[var(--paper-50)] text-[var(--ink-500)] ring-[var(--line-soft)]"
                      : "bg-[var(--paper-100)] text-[var(--ink-700)] ring-[var(--line-soft)]",
                  )}
                >
                  {!failed && (
                    <Check
                      className="size-3 flex-none text-[var(--blue)]"
                      weight="bold"
                    />
                  )}
                  <span>{m.label ?? "已执行操作"}</span>
                </span>
              </div>
            );
          }

          const streaming = busy && i === msgs.length - 1;
          const hasVisuals = Boolean(
            m.calls?.some(
              (c) => VISUAL_TOOLS.has(c.name) || c.name === "show_quiz",
            ),
          );

          return (
            <div key={i} className="space-y-2">
              {m.content ? (
                <div data-answer>
                  <Markdown text={m.content} />
                </div>
              ) : (
                !hasVisuals &&
                streaming && (
                  <span className="flex min-w-0 items-center gap-2 py-1 text-[13.5px] text-[var(--ink-500)]">
                    <Spinner />
                    <span className="shrink-0">正在分析…</span>
                    {think && (
                      <span className="truncate text-[12px] text-[var(--ink-500)]">
                        {think.slice(-60).replace(/\s+/g, " ")}
                      </span>
                    )}
                  </span>
                )
              )}

              {m.calls?.map((c) => {
                const quiz = c.name === "show_quiz" ? quizOf(c) : null;
                if (quiz) return <AgentQuiz key={c.id} quiz={quiz} />;
                return VISUAL_TOOLS.has(c.name) ? (
                  <AgentVisual
                    key={c.id}
                    call={c}
                    paper={env?.paper}
                    env={env}
                  />
                ) : null;
              })}

              {!streaming && (m.content || hasVisuals) && (
                <div className="-ml-2 flex flex-wrap items-center gap-1 pt-1 pb-0.5 text-[12px] text-[var(--ink-500)]">
                  {m.content && (
                    <>
                      <button
                        type="button"
                        onClick={() => void copyText(m.content, i)}
                        className="inline-flex h-7 items-center gap-1 rounded-[7px] px-2 font-medium transition-colors hover:bg-[var(--paper-100)] hover:text-[var(--ink)]"
                      >
                        {copiedIdx === i ? (
                          <Check
                            className="size-3.5 text-[var(--blue)]"
                            weight="bold"
                          />
                        ) : (
                          <Copy className="size-3.5" />
                        )}
                        {copiedIdx === i ? "已复制" : "复制"}
                      </button>
                      <SaveAnswer text={m.content} paper={env?.paper} />
                    </>
                  )}
                  {i === lastAnswer && lastUserIdx >= 0 && (
                    <button
                      type="button"
                      onClick={() =>
                        void send(
                          msgs[lastUserIdx].content,
                          msgs.slice(0, lastUserIdx),
                        )
                      }
                      className="inline-flex h-7 items-center gap-1 rounded-[7px] px-2 font-medium transition-colors hover:bg-[var(--paper-100)] hover:text-[var(--ink)]"
                    >
                      <ArrowCounterClockwise className="size-3.5" />
                      重新生成
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}

        {error && (
          <p className="rounded-[10px] bg-[var(--red-tint,#fdecec)] px-3 py-2 text-[13.5px] text-[var(--red)]">
            {error}
          </p>
        )}
        {noted.length > 0 && !busy && (
          <p className="text-[12px] text-[var(--ink-500)]">
            {noted.join("；")}
          </p>
        )}
      </div>

      {/* 底部常驻场景追问条 + 悬浮白卡输入框（去掉生硬通栏横线，拉开左右呼吸感） */}
      <div className="sticky bottom-0 bg-gradient-to-t from-white via-white/97 to-white/75 px-4 pt-2.5 pb-3.5 backdrop-blur-md">
        {!busy && chips.length > 0 && (
          <div className="-mx-1 mb-2.5 flex items-center gap-2 overflow-x-auto px-1 py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {chips.map((q) => (
              <button
                key={q}
                type="button"
                disabled={busyId !== null}
                onClick={() => void send(q)}
                className="group inline-flex h-8 flex-none items-center gap-1.5 rounded-full bg-white px-3 text-[12.5px] font-medium text-[#334155] shadow-[0_1px_2px_rgba(15,23,42,0.05),0_0_0_1px_rgba(15,23,42,0.09)] transition-all hover:-translate-y-px hover:bg-[#eff6ff] hover:text-[var(--blue)] hover:shadow-[0_3px_8px_-2px_rgba(22,119,255,0.16),0_0_0_1px_rgba(22,119,255,0.35)] active:translate-y-0 disabled:opacity-40"
              >
                <span>{q}</span>
                <ArrowUpRight className="size-3 text-[#94a3b8] transition-colors group-hover:text-[var(--blue)]" weight="bold" />
              </button>
            ))}
          </div>
        )}
        <form
          className="rounded-[16px] bg-white px-3.5 pt-2.5 pb-2 shadow-[0_4px_16px_-4px_rgba(15,23,42,0.08),0_0_0_1px_rgba(15,23,42,0.1)] transition-shadow focus-within:shadow-[0_6px_22px_-4px_rgba(22,119,255,0.16),0_0_0_1.5px_rgba(22,119,255,0.6)]"
          onSubmit={(e) => {
            e.preventDefault();
            void send(draft);
          }}
        >
          <textarea
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              e.currentTarget.style.height = "auto";
              e.currentTarget.style.height = `${Math.min(128, e.currentTarget.scrollHeight)}px`;
            }}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing
              ) {
                e.preventDefault();
                void send(draft);
              }
            }}
            rows={1}
            placeholder={
              thread.ctx.scenario === "writing"
                ? "追问修改原因，或让助教重写某一句…"
                : thread.ctx.sentence
                  ? "追问句法细节、同义改写或译法…"
                  : "输入题号、原词原句或继续追问…"
            }
            className="block max-h-32 min-h-[26px] w-full resize-none bg-transparent text-[14px] leading-[22px] text-[var(--ink)] outline-none placeholder:text-[#94a3b8] focus-visible:outline-none"
            style={{ outline: "none", ...(draft ? {} : { height: 26 }) }}
            aria-label="追问"
          />
          <div className="mt-1.5 flex items-center gap-2">
            <ModelPicker />
            <span className="flex-1" />
            <span className="hidden text-[11.5px] text-[#94a3b8] sm:inline">
              Enter 发送
            </span>
            {busy ? (
              <button
                type="button"
                onClick={() => abort.current?.abort()}
                className="grid size-8 flex-none place-items-center rounded-full bg-[var(--ink)] text-white shadow-xs transition-transform active:scale-95"
                aria-label="停止"
              >
                <Stop className="size-3.5" weight="fill" />
              </button>
            ) : (
              <button
                type="submit"
                disabled={!draft.trim()}
                className={cn(
                  "grid size-8 flex-none place-items-center rounded-full transition-all active:scale-95",
                  draft.trim()
                    ? "bg-[var(--blue)] text-white shadow-[0_2px_6px_rgba(22,119,255,0.35)] hover:bg-[var(--blue-hover)]"
                    : "bg-[#eef1f5] text-[#94a3b8]",
                )}
                aria-label="发送"
              >
                <ArrowUp className="size-4" weight="bold" />
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}

/** 输入框左下角模型徽章：演示模式下提供一键接入自己模型的直达胶囊；多模型时支持即时切换 */
function ModelPicker() {
  const m = useAgentModels();
  const [v, setV] = useState(() => pickedModel() ?? "");
  if (!m?.default) return null;
  if (m.models.length < 2) {
    if (m.default === "演示回答") {
      return (
        <Link
          to="/settings#agent"
          className="inline-flex h-6 items-center gap-1 rounded-full bg-[#f1f5f9] px-2.5 text-[11.5px] font-medium text-[#475569] transition-colors hover:bg-[#eff6ff] hover:text-[var(--blue)]"
          title="当前使用内置离线演示回答，点击前往设置接入你自己的大模型"
        >
          <GearSix className="size-3" weight="bold" />
          <span>演示模式 · 接模型</span>
        </Link>
      );
    }
    return (
      <span className="inline-flex h-6 max-w-[200px] items-center truncate rounded-full bg-[#f8fafc] px-2.5 text-[11.5px] font-medium text-[#64748b] ring-1 ring-[#e2e8f0]">
        {m.default}
      </span>
    );
  }
  const cur = m.models.includes(v) ? v : m.default;
  return (
    <select
      aria-label="模型"
      value={cur}
      onChange={(e) => {
        setV(e.target.value);
        setPickedModel(e.target.value);
      }}
      className="h-6 max-w-[200px] cursor-pointer truncate rounded-full bg-[#f8fafc] px-2.5 text-[11.5px] font-medium text-[#475569] ring-1 ring-[#e2e8f0] outline-none transition-colors hover:bg-[#f1f5f9] hover:text-[#0f172a] focus:ring-[var(--blue)]"
    >
      {m.models.map((x) => (
        <option key={x} value={x}>
          {x}
        </option>
      ))}
    </select>
  );
}
