/**
 * 预览版（npm run build:preview，纯静态托管，没有后台）：
 * 页面里所有 /api/ 请求在浏览器里就地处理。Agent 用学习者自己在设置里填的 OpenAI 兼容接口，
 * 浏览器直接调（Key 只存在本机）；没填就回一段演示回答。系统提示词和工具定义构建时从 server/agent_server.py 导出。
 */
import { buildTurns, looksLikeSignatureError, pickExt, providerKey } from "./toolCallsCore";

export const IS_PREVIEW = import.meta.env.VITE_PREVIEW === "1";

export type PreviewModel = { base_url: string; api_key: string; model: string };
export const PREVIEW_MODEL_KEY = "yz-preview-model";
const CFG_KEY = PREVIEW_MODEL_KEY;
export const DEMO_MODEL = "演示回答";
/** 正式版模型下拉里"自己的模型"那一项 */
export const ownModelName = (c: PreviewModel) => `自定义 · ${c.model}`;
const PICK_KEY = "yz-agent-model"; // 和 agent.ts 的 MODEL_KEY 一致

export function previewModel(): PreviewModel | null {
  try {
    const c = JSON.parse(localStorage.getItem(CFG_KEY) || "null") as PreviewModel | null;
    return c?.base_url && c.api_key && c.model ? c : null;
  } catch {
    return null;
  }
}
export const savePreviewModel = (c: PreviewModel | null) => (c ? localStorage.setItem(CFG_KEY, JSON.stringify(c)) : localStorage.removeItem(CFG_KEY));

type Prompts = {
  system: string;
  longGuide: string;
  cetGuides: Record<string, string>;
  cetWords: [string, string][];
  ieltsGuides?: Record<string, string>;
  ieltsWords?: [string, string][];
  kaoyanGuides?: Record<string, string>;
  kaoyanWords?: [string, string][];
  remember: string;
  tools: unknown[];
};
let promptsP: Promise<Prompts> | null = null;
const prompts = () => {
  promptsP ??= fetch("/agent-prompts.json").then((r) => {
    if (!r.ok) throw new Error("预览版缺少 Agent 提示词文件");
    return r.json() as Promise<Prompts>;
  });
  promptsP.catch(() => (promptsP = null));
  return promptsP;
};

const json = (status: number, d: unknown) => new Response(JSON.stringify(d), { status, headers: { "Content-Type": "application/json" } });
const s = (v: unknown, n: number) => String(v ?? "").slice(0, n);

function today() {
  const d = new Date(Date.now() + (480 + new Date().getTimezoneOffset()) * 60_000);
  return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

type Ctx = Record<string, unknown>;

// 下面几段照搬 server/agent_server.py 的同名函数：拼给模型的上下文要和线上一致
function profileBlock(d: Ctx) {
  const parts: string[] = [];
  if (typeof d.profile === "string" && d.profile.trim()) parts.push("### 学习者档案（长期记忆）\n" + d.profile.slice(0, 3000));
  if (typeof d.stats === "string" && d.stats.trim()) parts.push("### 学习数据（应用自动统计）\n" + d.stats.slice(0, 1500));
  return parts.join("\n\n") || "（还不了解这位学习者）";
}

function cetKind(last: string, ctx: Ctx, words: [string, string][]): string | null {
  if (ctx.article || !/四级|六级/.test(String(ctx.paper ?? ""))) return null;
  const view = String(ctx.view ?? "");
  const sec = view.match(/（(听力|选词填空|长篇阅读|仔细阅读|阅读理解|写作|翻译)）/);
  const num = /第\s*(\d{1,2})\s*题/;
  if (!num.test(last) && !words.some(([, p]) => new RegExp(p).test(last)) && sec)
    return ({ 听力: "listening", 选词填空: "banked", 长篇阅读: "matching", 仔细阅读: "careful", 阅读理解: "careful", 写作: "writing", 翻译: "translation" } as Record<string, string>)[sec[1]];
  for (const src of [last, view]) {
    const m = src.match(num);
    if (!m) {
      const hit = words.find(([, p]) => new RegExp(p).test(src));
      if (hit) return hit[0];
      continue;
    }
    const n = Number(m[1]);
    return n <= 25 ? "listening" : n <= 35 ? "banked" : n <= 45 ? "matching" : n <= 55 ? "careful" : null;
  }
  return null;
}

function ieltsKind(last: string, ctx: Ctx, words?: [string, string][]): string | null {
  if (ctx.article || !words?.length) return null;
  const paper = String(ctx.paper ?? "");
  const view = String(ctx.view ?? "");
  if (!/雅思|剑雅|机经|IELTS|Writing Task/i.test(`${paper} ${view}`)) return null;
  for (const src of [last, view, paper]) {
    for (const [k, pat] of words) {
      if (new RegExp(pat, "i").test(src)) return k;
    }
  }
  return "reading";
}

function kaoyanKind(last: string, ctx: Ctx, words?: [string, string][]): string | null {
  if (ctx.article || !words?.length) return null;
  const paper = String(ctx.paper ?? "");
  const view = String(ctx.view ?? "");
  if (!/考研|英语[（(]?[一二12][）)]?/.test(`${paper} ${view}`)) return null;
  const sec = view.match(/（(完形|完形填空|阅读|阅读理解|新题型|翻译|写作)）/);
  const num = /第\s*(\d{1,2})\s*题/;
  if (!num.test(last) && !words.some(([, p]) => new RegExp(p, "i").test(last)) && sec)
    return ({ 完形: "cloze", 完形填空: "cloze", 阅读: "reading", 阅读理解: "reading", 新题型: "newtype", 翻译: "translation", 写作: "writing" } as Record<string, string>)[sec[1]];
  for (const src of [last, view]) {
    const m = src.match(num);
    if (m) {
      const n = Number(m[1]);
      if (n >= 1 && n <= 20) return "cloze";
      if (n >= 21 && n <= 40) return "reading";
      if (n >= 41 && n <= 45) return "newtype";
      if (n >= 46 && n <= 50) return "translation";
      if (n >= 51 && n <= 52) return "writing";
    }
    for (const [k, pat] of words) {
      if (new RegExp(pat, "i").test(src)) return k;
    }
  }
  return null;
}

const QUESTION_OR_REVIEW_RE = /第\s*\d{1,2}\s*题|错题|复盘|失分|未答|这道题|哪道题|为什么选|怎么选|选项|题干/;

function contextBlock(ctx: Ctx, isFollowup = false, lastUser = "") {
  const p: string[] = [];
  if (ctx.article) {
    p.push(`学习者在读一篇外刊：${s(ctx.paper, 200)}（${s(ctx.article, 300)}）。这不是考试卷，没有作答记录，别提复盘和错题。按四六级阅读的角度讲：长难句、同义替换、话题词汇；让出题就按四六级阅读题型（仔细阅读单选、段落匹配、选词填空）用 show_quiz 出。`);
    if (ctx.paperText) p.push("文章原文（标题在第一行）：\n" + s(ctx.paperText, 30000));
    if (ctx.sentence) p.push(`${isFollowup ? "最初点开的句子锚点" : "正在看的句子"}：${s(ctx.sentence, 1200)}`);
    if (ctx.word) p.push(`${isFollowup ? "最初点开的词/短语锚点" : "他点的词"}：${s(ctx.word, 60)}`);
    return p.join("\n");
  }
  const sc = String(ctx.scenario ?? "");
  const hasLocalTarget = Boolean(ctx.sentence || ctx.word || ctx.writingDraft || sc);
  const asksPaperQ = QUESTION_OR_REVIEW_RE.test(lastUser);
  const isPureLocalTurn1 = hasLocalTarget && !isFollowup && !asksPaperQ;

  if (ctx.paper) {
    const title = s(ctx.paper, 80);
    p.push(`试卷：${title}`);
    if (/雅思|剑雅|机经|IELTS|Writing Task/i.test(title)) p.push("这是雅思（IELTS）真题卷：只按雅思机考命题规律、同义替换与 Band 评分标准讲解，不要扯四六级或考研。");
    else if (/四级|六级/.test(title)) p.push("这是大学英语四六级（CET）的卷子：只从四六级的角度讲，不要提考研。");
    else if (title.includes("考研")) p.push("这是考研英语的卷子：从考研的角度讲。");
  }
  if (isPureLocalTurn1) {
    if (ctx.word) {
      p.push(`【当前唯一核心任务：单点词/短语解析】学习者在卷面上选中了「${s(ctx.word, 60)}」并点击提问。请只围绕下面这句话调用 show_cards 讲解该词/短语的本句语境义、真题常见考义、搭配与同义替换，正文只配 1 句点拨；严禁跑去分析整套试卷错题、未答情况或做整卷复盘！`);
    } else if (ctx.sentence && !["writing", "speaking", "listening"].includes(sc)) {
      p.push("【当前唯一核心任务：单句精讲】学习者在卷面上点击了「问这句」。请只围绕下面这句英文拆解主干脊柱与从句修饰（长难句直接调用 show_sentence_map，正文最多 1 句点睛）；严禁跑去分析整套试卷错题、未答情况或做整卷复盘！");
    }
  }
  if (ctx.sentence) {
    if (isFollowup) {
      p.push(
        `本段对话最初点开的句子锚点：${s(ctx.sentence, 1200)}` +
          (ctx.word ? `（最初点的词/短语：${s(ctx.word, 60)}）` : "") +
          "\n【重要追问指引】当前是后续追问轮次。若学习者转向追问某道具体题目（如“第 46 题”“这道题怎么选”“为什么选 C”）、段落逻辑或其他句子，请直接从下方『这套卷的原文』、『学习者此刻在卷面上的位置』与『作答记录』中读取完整题干、四个选项和原文段落精准作答，绝不可说看不到试卷或题目信息！若仍在追问当前词句本身，则继续围绕该词句深入讲解，不要主动展开整卷错题复盘。",
      );
    } else {
      p.push(`正在看的句子：${s(ctx.sentence, 1200)}`);
    }
  }
  if (ctx.question && !ctx.sentence) p.push("这次不是针对某个句子，是一般的备考问题。");
  if (!hasLocalTarget) {
    if (ctx.review && ctx.reviewReady === false) p.push("学习者正在做这套卷，还没交卷。下面是作答进度；他问到具体题目时照常直接解答：\n" + s(ctx.review, 2000));
    else if (ctx.review) p.push("这次是做完一套题后的复盘。作答数据（错题、没答和超时的题逐条列出）：\n" + s(ctx.review, 9000));
  } else if ((isFollowup || asksPaperQ) && ctx.review) {
    p.push("【本卷作答与错题记录（仅当学习者明确追问具体题目或错题时查阅；若仍在讨论词句本身，切勿主动展开整卷错题复盘）】\n" + s(ctx.review, 6000));
  }
  if (ctx.view) p.push("学习者此刻在卷面上的位置：" + s(ctx.view, 300));
  if (ctx.marks) p.push("学习者在卷面上的标注（高亮、划线、便签）：\n" + s(ctx.marks, 3000));
  if (ctx.ink) p.push("学习者的手写笔记（已从笔迹识别成文字，可能有个别字认错）。先读懂它们：他圈了哪些词、写了什么释义、可能卡在哪；被问到笔记时归纳成几条要点，别逐条照念：\n" + s(ctx.ink, 3000));
  if (ctx.paperText)
    p.push("这套卷的原文（按页，从卷面文字层取；扫描卷可能有个别识别错字，按上下文理解）。问到某题时直接从这里找题目、选项和文章。每句一行，文章正文按卷面分好了段，标着〔第 N 段〕（每篇从 1 数，跨页接着数）；说“第几段”“第几句”、引用原文时都按这里的分段和分句来，别自己重新数：\n" + s(ctx.paperText, 40000));
  if (ctx.word && !isFollowup) p.push(`他点的词：${s(ctx.word, 60)}（请结合该句语境调用 show_cards 展示语境义、常考义、搭配与同义替换，正文只用一句话点拨）`);
  if (ctx.syntax) p.push(`这句已有的结构解析（可参考，有错可以纠正）：${JSON.stringify(ctx.syntax).slice(0, 2000)}`);
  if (sc === "listening") p.push("当前场景：听力精练（精听/听写/跟读）。重点分析这句为什么容易听不出（连读、弱读、吞音、失爆、英美音差异）、信号词和听力设题点；若句子结构复杂同时调 show_sentence_map，若有核心听力词块调 show_cards。");
  else if (sc === "writing") p.push("当前场景：写作/翻译红笔批改。必须调用 show_writing_review 输出估分、维度评价、2–4 处红笔逐句纠错升格、完整高分范文/参考译文与亮点词块；正文只写一句总体鼓励或提分关键，不要重复卡片内容。");
  else if (sc === "speaking") p.push("当前场景：口语模考考官点评。必须调用 show_writing_review（kind='speaking'）输出预估分档、四维简评、2–3 处口语表达纠错升级、地道自然高分改写版及口语词块；并在正文里给出 1 个英文考官追问供学习者继续对练。");
  else if (sc === "vocab") p.push("当前场景：词汇/短语深度辨析与记忆。必须调用 show_cards 为所问的每个词或短语生成结构化词卡（语境义、常考义、搭配、真题同义替换与例句），正文用一两句话点破易混点。");
  else if (sc === "drill") p.push("当前场景：靶向刷题特训。若还未读取学习者薄弱点或生词本，先调用 get_weak_points 或 list_vocab，再调用 show_quiz 生成 3–4 道高质量真题风格单选题。");
  if (ctx.writingPrompt) p.push("题目要求：\n" + s(ctx.writingPrompt, 2000));
  if (ctx.writingDraft) p.push("学习者的作答原文：\n" + s(ctx.writingDraft, 6000));
  if (ctx.referenceAnswer) p.push("官方参考范文/译文（供批改对标参考）：\n" + s(ctx.referenceAnswer, 3000));
  return p.join("\n");
}

/** 历史消息 → 发给模型的 turns（保留接口给的扩展字段、修掉不合法的工具历史，见 toolCallsCore.ts） */
const cleanTurns = (msgs: unknown, c?: PreviewModel | null) => buildTurns(msgs, { strict: false, from: providerKey(c?.base_url, c?.model) });

/** 这个模型被接口因为"历史里缺签名"拒绝过：记住，以后回放历史时把没签名的工具轮整轮不发 */
const STRICT_KEY = "yz-toolcall-strict";
const strictList = (): string[] => {
  try {
    const a = JSON.parse(localStorage.getItem(STRICT_KEY) || "[]") as unknown;
    return Array.isArray(a) ? a.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};
const rememberStrict = (key: string) => {
  const a = strictList();
  if (!a.includes(key)) localStorage.setItem(STRICT_KEY, JSON.stringify([...a, key].slice(-50)));
};

async function upstream(c: PreviewModel, body: Record<string, unknown>, signal?: AbortSignal | null) {
  let r: Response;
  try {
    r = await fetch(c.base_url.replace(/\/+$/, "") + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${c.api_key}` },
      body: JSON.stringify({ model: c.model, ...body }),
      signal,
    });
  } catch (e) {
    if ((e as Error).name === "AbortError") throw e;
    throw new Error("连不上你填的接口：检查接口地址；也可能是这家接口不允许网页直接调用");
  }
  if (!r.ok) {
    const t = await r.text().catch(() => "");
    let msg = t.slice(0, 200);
    try {
      const d = JSON.parse(t) as { error?: { message?: string } | string };
      msg = (typeof d.error === "string" ? d.error : d.error?.message) || msg;
    } catch {
      /* 不是 JSON */
    }
    throw new Error(r.status === 401 ? "API Key 不对" : `模型接口出错（${r.status}）${msg ? "：" + msg : ""}`);
  }
  return r;
}

const sse = (d: unknown) => `data: ${typeof d === "string" ? d : JSON.stringify(d)}\n\n`;
const streamOf = (run: (push: (d: unknown) => void) => Promise<void>) => {
  const enc = new TextEncoder();
  return new Response(
    new ReadableStream({
      async start(ctrl) {
        const push = (d: unknown) => ctrl.enqueue(enc.encode(sse(d)));
        try {
          await run(push);
        } catch (e) {
          // 学习者点了停止：让读流的一端也收到 AbortError，恢复问题而不是把半截回答存成完整的
          if ((e as Error).name === "AbortError") return ctrl.error(e);
          push({ error: (e as Error).message });
        }
        push("[DONE]");
        ctrl.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream" } },
  );
};

function demoPayload(data: Ctx): { text: string; calls: { id: string; name: string; args: string }[] } {
  const ctx = (data.context && typeof data.context === "object" ? data.context : {}) as Ctx;
  const turns = cleanTurns(data.messages);
  const last = [...turns].reverse().find((t) => t.role === "user")?.content ?? "";
  const scenario = s(ctx.scenario, 32).trim();
  const tip = "（当前为演示模式：前往 **设置 → Agent 模型** 填入兼容接口与 API Key 即可实时调用真实大模型。）";

  if (scenario === "writing" || scenario === "speaking" || /批改|作文|译文|升格|口语/.test(last)) {
    const isSpeak = scenario === "speaking" || /口语/.test(last);
    return {
      text: `已生成红笔诊断与升格示范 ${tip}`,
      calls: [
        {
          id: "demo_write_1",
          name: "show_writing_review",
          args: JSON.stringify({
            kind: isSpeak ? "speaking" : "writing",
            title: isSpeak ? "口语考官精修（演示）" : "写作红笔精修（演示）",
            score: isSpeak ? "Band 6.5 → 7.5" : "11.5 / 15 分",
            verdict: "观点切题、结构清楚，但存在中式动宾搭配与句式单一问题；升级连接与动词词伙后可稳进高分档。",
            dimensions: [
              { name: "切题与内容", score: "良好", note: "论点明确，因果链条完整" },
              { name: "衔接与连贯", score: "中等", note: "建议减少机械的 Firstly / Secondly" },
              { name: "词汇地道度", score: "待提升", note: "多处使用 make / get 万能动词" },
              { name: "句法多样性", score: "中等", note: "可穿插让步状语与非谓语结构" },
            ],
            edits: [
              {
                tag: "中式搭配",
                original: "More and more people pay attention to mental health nowadays.",
                revised: "Public awareness of mental well-being has grown markedly in recent years.",
                reason: "用名词短语 Public awareness of... 替代口语化的 More and more people，语气更贴合书面高分标准。",
              },
              {
                tag: "句式升格",
                original: "Technology brings convenience, but it also makes us feel lonely.",
                revised: "Much as digital tools streamline daily life, they can inadvertently deepen social isolation.",
                reason: "用 Much as 引导让步从句，并以 streamline / deepen social isolation 替换泛词。",
              },
            ],
            upgraded:
              "Public awareness of mental well-being has grown markedly in recent years. Much as digital tools streamline daily communication, over-reliance on screens can inadvertently deepen social isolation. Striking a deliberate balance between online efficiency and face-to-face connection is therefore essential.",
            highlights: [
              { phrase: "mental well-being", meaning: "心理健康（高分替换 mental health）" },
              { phrase: "streamline daily life", meaning: "简化日常生活、提高效率" },
              { phrase: "strike a deliberate balance", meaning: "有意识地取得平衡" },
            ],
          }),
        },
      ],
    };
  }

  if (scenario === "vocab" || Boolean(ctx.word) || /辨析|词汇卡|搭配|什么意思/.test(last)) {
    const typedWord = last.match(/[A-Za-z][A-Za-z'-]{2,28}/)?.[0] ?? "";
    const pickedWord = s(ctx.word, 40).trim() || typedWord;
    const paperLines = s(ctx.paperText, 40000)
      .split("\n")
      .map((l) => l.replace(/^〔第\s*\d+\s*段〕\s*/, "").trim())
      .filter((l) => /[A-Za-z]{4,}/.test(l));
    const matchedPaperSent =
      pickedWord && paperLines.length
        ? paperLines.find((l) => new RegExp(`\\b${pickedWord.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i").test(l)) ?? ""
        : "";
    const pickedSent = s(ctx.sentence, 360).trim() || matchedPaperSent;
    return {
      text: pickedWord
        ? `结合卷面原句语境，「${pickedWord}」的核心考义与同义改写已整理成卡 ${tip}`
        : `重点词汇与常考词伙已整理成卡 ${tip}`,
      calls: [
        {
          id: "demo_cards_1",
          name: "show_cards",
          args: JSON.stringify({
            cards: [
              {
                front: pickedWord || "contend",
                phonetic: pickedWord ? undefined : "/kənˈtend/",
                pos: pickedWord ? "真题核心词" : "v.",
                here: pickedWord
                  ? "对……负有责任的；应作解释的（hold sb. accountable for 追究某人对……的责任）"
                  : "（阅读高频义）声称，主张；竞争",
                back: pickedWord
                  ? "真题高频词伙：hold...accountable for（让……对……负责）；be accountable to sb.（向某人负责）。"
                  : "1. 声称、主张（阅读观点题高频信号词，后接 that 从句）\n2. 竞争、争夺（contend for）\n3. 对付、处理难题（contend with）",
                collocations: pickedWord
                  ? [`hold bankers ${pickedWord} for`, `${pickedWord} to the public`]
                  : ["contend that... 主张……", "contend with 应对（困境）", "contend for 争夺"],
                synonyms: pickedWord ? ["responsible", "liable", "answerable"] : ["argue", "maintain", "assert"],
                example:
                  pickedSent ||
                  "Critics contend that relying solely on standardized tests narrows the curriculum.",
                exampleZh: pickedSent
                  ? undefined
                  : "批评者主张，单纯依赖标准化考试会让课程变得狭隘。",
              },
              ...(pickedWord
                ? []
                : [
                    {
                      front: "subscribe to",
                      phonetic: "/səbˈskraɪb tuː/",
                      pos: "phr.",
                      here: "赞同，认可（观点/理论）",
                      back: "熟词僻义重点：除“订阅”外，阅读中接抽象名词（view / theory / notion）一律译为“赞同、认同”。",
                      collocations: ["subscribe to the view 赞同这一观点", "subscribe to a journal 订阅期刊"],
                      synonyms: ["endorse", "embrace", "agree with"],
                      example: "Few economists today subscribe to the notion that markets are always self-correcting.",
                      exampleZh: "如今很少有经济学家认同“市场总能自我修正”这一观点。",
                    },
                  ]),
            ],
          }),
        },
      ],
    };
  }

  if (scenario === "drill" || /出\s*\d+\s*道|考考我/.test(last)) {
    return {
      text: `来试试这 2 道核心考点巩固题 ${tip}`,
      calls: [
        {
          id: "demo_quiz_1",
          name: "show_quiz",
          args: JSON.stringify({
            title: "高频熟词僻义与语法快练（演示）",
            questions: [
              {
                stem: "Many behavioral scientists ______ to the view that habits are shaped more by environment than willpower.",
                options: ["subscribe", "prescribe", "ascribe", "inscribe"],
                answer: "A",
                explain: "subscribe to the view 表示“赞同/认同某种观点”；prescribe 开处方/规定，ascribe...to 把……归因于，inscribe 铭刻。",
              },
              {
                stem: "______ it not for the timely funding, the archaeological excavation would have been halted.",
                options: ["Were", "Had", "Should", "If"],
                answer: "A",
                explain: "Were it not for... 是对现在或一般情况的虚拟语气省略 if 倒装结构，意为“要不是因为……”。",
              },
            ],
          }),
        },
      ],
    };
  }

  if (/脉络|行文|篇章|七选五|排序|List of Headings/.test(last)) {
    return {
      text: `这篇阅读采用典型的「旧识引入 → 转折立论 → 案例支撑」三层推进结构 ${tip}`,
      calls: [
        {
          id: "demo_logic_1",
          name: "show_logic_map",
          args: JSON.stringify({
            title: "阅读篇章行文逻辑脉络图",
            thesis: "免费数字平台同样会通过数据壁垒损害竞争，现代反垄断司法正在突破“唯价格论”。",
            nodes: [
              {
                stage: "第 1 段 · 传统观念引入",
                summary: "过去几十年反垄断审查只看“消费者是否多掏钱”，免费服务长期处于监管盲区。",
                quote: "For decades, antitrust enforcement hinged almost exclusively on consumer prices.",
                questions: ["第 21 题"],
              },
              {
                stage: "第 2–3 段 · 转折立论（全文主旨核心）",
                relation: "转折推翻旧标准 · Yet / However",
                summary: "指出零价格平台以隐私与注意力换取垄断地位，挤压创新与观点多样性，法院开始转向。",
                quote: "Yet the fact that courts have repeatedly ruled against monopoly practices suggests antitrust law is adapting.",
                questions: ["第 22 题", "第 23 题"],
                core: true,
              },
              {
                stage: "第 4 段 · 判例呼应与展望",
                relation: "例证支撑上段主旨 · For instance",
                summary: "引用近期判例作为论据（注意：例证题答案永远指向上一段的核心论点，而非例子本身）。",
                questions: ["第 24 题（例证题）", "第 25 题（主旨题）"],
              },
            ],
          }),
        },
      ],
    };
  }

  if (/第\s*\d+\s*题|干扰项|排除|为什么选|破题|推导/.test(last)) {
    return {
      text: `抓住第 3 段 Yet 转折后的态度收敛，直接排除偷换主旨与绝对化错项 ${tip}`,
      calls: [
        {
          id: "demo_ans_1",
          name: "show_answer_map",
          args: JSON.stringify({
            question: "第 22 题 · 作者对数字平台算法推荐的态度",
            kind: "观点态度 / 推理题",
            answer: "选 C",
            ask: "判定作者本人（而非平台方）对个性化算法推荐（algorithmic feeds）的真实评价倾向",
            keywords: ["algorithmic feeds", "author's attitude", "Yet while"],
            locate: "第 3 段第 2 句（让步转折结构 Yet while...）",
            quote: "Yet while personalized feeds boost short-term engagement, they subtly narrow the spectrum of viewpoints users encounter.",
            quoteZh: "然而，尽管个性化信息流提升了短期互动率，它却在不知不觉中收窄了用户接触到的观点范围。",
            logicSteps: [
              { tag: "1. 转折定调", detail: "while 从句（提升互动率）只是让步铺垫，主句 subtly narrow... 才是作者落脚点" },
              { tag: "2. 语义收敛", detail: "narrow the spectrum of viewpoints = 限制接触多元观点的广度（审慎批评）" },
              { tag: "3. 边界防超", detail: "作者仅指出“收窄视野”的弊端，并未滑向“全面立法取缔”或“摧毁媒体”" },
            ],
            pairs: [
              { source: "narrow the spectrum of viewpoints", option: "limit exposure to diverse perspectives" },
              { source: "subtly（不知不觉地）", option: "cautiously critical（审慎指出隐忧）" },
            ],
            options: [
              {
                letter: "C",
                text: "They inadvertently limit users' exposure to diverse perspectives.",
                right: true,
                why: "limit exposure to diverse perspectives 与原文主句 narrow the spectrum of viewpoints 构成严密同义改写。",
              },
              {
                letter: "A",
                text: "They primarily serve to enrich public debate through higher engagement.",
                right: false,
                trap: "正反颠倒",
                flaw: "enrich public debate",
                why: "拿 while 让步部分的 engagement 嫁接出与主句 narrow 完全相反的“丰富公共讨论”。",
              },
              {
                letter: "B",
                text: "They ought to be outlawed immediately to protect consumer privacy.",
                right: false,
                trap: "无中生有",
                flaw: "outlawed immediately",
                why: "原文完全未提及“立即立法取缔”。",
              },
              {
                letter: "D",
                text: "They have irreversibly destroyed traditional investigative journalism.",
                right: false,
                trap: "程度篡改",
                flaw: "irreversibly destroyed",
                why: "把“收窄视野”夸大篡改成绝对化的“不可逆摧毁传统调查新闻”。",
              },
            ],
          }),
        },
      ],
    };
  }

  const rawLastEn =
    !ctx.sentence && /[A-Za-z]{4,}/.test(last) && !/[\u4e00-\u9fff]/.test(last)
      ? s(last, 500).trim()
      : "";
  const demoSent =
    s(ctx.sentence, 500).trim() ||
    rawLastEn ||
    "Yet the fact that courts have repeatedly ruled against monopoly practices—even when consumers pay nothing upfront—suggests antitrust law is adapting to digital markets.";

  // 若卷面本身带有预置 syntax 结构（如考研/四六级仔细阅读），把 main(主干) + parts(挂接分支) 转成可点击定位卷面的 2.5D 语法树！
  type PrePiece = { t?: string; r?: string; of?: string; note?: string };
  const preSyn =
    ctx.syntax && typeof ctx.syntax === "object"
      ? (ctx.syntax as { main?: PrePiece[]; parts?: PrePiece[]; zh?: string; points?: string[] })
      : null;
  const synParts =
    preSyn && (Array.isArray(preSyn.main) || Array.isArray(preSyn.parts))
      ? [
          ...(preSyn.main ?? [])
            .filter((p) => typeof p?.t === "string" && p.t.trim())
            .map((p) => {
              const r = String(p.r ?? "");
              const role = /主语/.test(r)
                ? "subject"
                : /谓语|系动/.test(r)
                  ? "predicate"
                  : /宾语|表语|补语/.test(r)
                    ? "object"
                    : "other";
              return {
                text: p.t!.trim(),
                role,
                label: r || undefined,
                level: 0,
                note: p.note,
              };
            }),
          ...(preSyn.parts ?? [])
            .filter((p) => typeof p?.t === "string" && p.t.trim())
            .map((p) => {
              const r = String(p.r ?? "");
              const isSub = /从句/.test(r);
              return {
                text: p.t!.trim(),
                role: isSub ? "clause" : "modifier",
                label: r || undefined,
                level: 1,
                modifies: p.of,
                note: p.note,
              };
            }),
        ]
      : null;

  return {
    text: demoSent.startsWith("Yet the fact")
      ? `先抽出「the fact → suggests → 宾语从句」三词主干脊柱，再看挂在 fact 下的两层从句树 ${tip}`
      : `已按卷面原句「${demoSent.split(/\s+/).slice(0, 5).join(" ")}...」生成可定位语法结构树 ${tip}`,
    calls: [
      {
        id: "demo_sent_1",
        name: "show_sentence_map",
        args: JSON.stringify({
          sentence: demoSent,
          parts:
            demoSent.startsWith("Yet the fact")
              ? [
                  { text: "Yet", role: "other", label: "句首转折", level: 0, note: "承接上段，引出相反事实" },
                  { text: "the fact", role: "subject", label: "主句主语", level: 0, note: "核心名词主语“这一事实”" },
                  {
                    text: "that courts have repeatedly ruled against monopoly practices",
                    role: "clause",
                    label: "同位语从句",
                    level: 1,
                    modifies: "the fact",
                    note: "具体解释 the fact 的内容：法院屡次裁定垄断行为违法",
                  },
                  {
                    text: "—even when consumers pay nothing upfront—",
                    role: "modifier",
                    label: "让步状语插入语",
                    level: 2,
                    modifies: "ruled against monopoly practices",
                    note: "双破折号补充让步条件：即便消费者前期分文未付",
                  },
                  { text: "suggests", role: "predicate", label: "主句谓语", level: 0, note: "整句真正的谓语动词“表明”（单数呼应 the fact）" },
                  {
                    text: "antitrust law is adapting to digital markets.",
                    role: "object",
                    label: "宾语从句（省 that）",
                    level: 0,
                    note: "suggests 的核心结论：反垄断法正在适应数字市场",
                  },
                ]
              : synParts?.length
                ? synParts
                : (() => {
                    const hasPaper = Boolean(ctx.paperId || ctx.paperText);
                    // 按逗号/连词把任意长句切成主干+从句树演示（在卷面内支持点击定位卷面）
                    const chunks = demoSent
                      .split(/(?<=,)\s+|\s+—\s*/)
                      .map((x) => x.trim())
                      .filter((x) => /[A-Za-z]{2,}/.test(x));
                    if (chunks.length >= 2) {
                      const [first, ...rest] = chunks;
                      const cleanFirst = first.replace(/[,.;:!?—-]+$/g, "");
                      return [
                        {
                          text: cleanFirst,
                          role: "subject",
                          label: hasPaper ? "主干核心块（点此定位卷面）" : "主句核心块",
                          level: 0,
                        },
                        ...rest.map((c, idx) => ({
                          text: c,
                          role: idx % 2 === 0 ? "clause" : "modifier",
                          label: hasPaper
                            ? idx % 2 === 0
                              ? "从句/分句（点此定位卷面）"
                              : "修饰语块（点此定位卷面）"
                            : idx % 2 === 0
                              ? "伴随/结果分句"
                              : "修饰语块",
                          level: 1,
                          modifies: cleanFirst.split(/\s+/).slice(-2).join(" "),
                        })),
                      ];
                    }
                    return [
                      {
                        text: demoSent,
                        role: "subject",
                        label: hasPaper ? "卷面原句（点此定位卷面）" : "核心原句",
                        level: 0,
                      },
                    ];
                  })(),
          points:
            preSyn?.points?.length
              ? preSyn.points
              : demoSent.startsWith("Yet the fact")
                ? [
                    "抓主干技巧：遇到 the fact that... + 双破折号，先一路跳到破折号后的谓语 suggests",
                    "单复数印证：suggests 带 -s，直接印证主语是单数 the fact 而非复数 practices 或 markets",
                  ]
                : ctx.paperId || ctx.paperText
                  ? ["点击上方任意色块或「定位」按钮，试卷会自动滚到对应原词原句并高亮闪烁"]
                  : ["先读通上方宝石蓝主句骨架，再顺着贝塞尔树枝看后接分句如何补充结果或条件"],
          translation:
            preSyn?.zh ||
            (demoSent.startsWith("Yet the fact")
              ? "然而，即便消费者前期无需支付任何费用，法院仍屡次裁定垄断行为违法——这一事实表明反垄断法正在适应数字市场。"
              : undefined),
        }),
      },
    ],
  };
}

async function chat(data: Ctx, signal?: AbortSignal | null) {
  const c = previewModel();
  if (!c) {
    const demo = demoPayload(data);
    return streamOf(async (push) => {
      for (const piece of demo.text.match(/[\s\S]{1,8}/g) ?? []) {
        signal?.throwIfAborted();
        push({ t: piece });
        await new Promise((r) => setTimeout(r, 14));
      }
      if (data.tools && demo.calls.length) push({ calls: demo.calls });
    });
  }
  const pr = await prompts();
  const turns = cleanTurns(data.messages, c);
  if (!turns.length || !["user", "tool"].includes(turns[turns.length - 1].role)) return json(400, { error: "没有问题" });
  const ctx = (data.context && typeof data.context === "object" ? data.context : {}) as Ctx;
  const last = [...turns].reverse().find((t) => t.role === "user")?.content ?? "";
  const isFollowup = turns.filter((t) => t.role === "user").length >= 2;
  const hasLocalTarget = Boolean(ctx.sentence || ctx.word || ctx.writingDraft || ctx.scenario);
  const isPureLocalTurn1 = hasLocalTarget && !isFollowup && !QUESTION_OR_REVIEW_RE.test(last);
  let sys = pr.system + `\n\n今天是 ${today()}。` + "\n\n## 关于这位学习者\n" + profileBlock(data);
  if ((ctx.sentence && !ctx.word && !isFollowup) || /长难句|句子|这句|主干|结构|拆解|从句|语法树/.test(last)) sys += pr.longGuide;
  if (!isPureLocalTurn1) {
    const kind = cetKind(last, ctx, pr.cetWords);
    if (kind) sys += "\n\n## 这类题怎么讲（名师方法，照这个思路讲，但不要提出处；回答格式仍按上面的要求，简短）\n" + pr.cetGuides[kind];
    const ikind = ieltsKind(last, ctx, pr.ieltsWords);
    if (ikind && pr.ieltsGuides?.[ikind]) sys += "\n\n## 雅思这类题怎么讲（回答格式仍按上面的要求，简短直接）\n" + pr.ieltsGuides[ikind];
    const kkind = kaoyanKind(last, ctx, pr.kaoyanWords);
    if (kkind && pr.kaoyanGuides?.[kkind]) sys += "\n\n## 考研英语这类题怎么讲（名师方法，照这个思路讲，但不要提出处；回答格式仍按上面的要求，简短直接）\n" + pr.kaoyanGuides[kkind];
  }
  const cb = contextBlock(ctx, isFollowup, last);
  if (cb) sys += "\n\n" + cb;
  let r: Response;
  const key = providerKey(c.base_url, c.model);
  const strict = strictList().includes(key);
  const send = (s: boolean) => upstream(c, { messages: [{ role: "system", content: sys }, ...buildTurns(data.messages, { strict: s, from: key })], stream: true, max_tokens: 8000, ...(data.tools ? { tools: pr.tools } : {}) }, signal);
  try {
    r = await send(strict);
  } catch (e) {
    // 接口因为历史里缺签名拒绝了：记住这个模型要校验，去掉没签名的工具轮再试一次
    if (strict || !looksLikeSignatureError((e as Error).message)) return json(502, { error: (e as Error).message });
    rememberStrict(key);
    try {
      r = await send(true);
    } catch (e2) {
      return json(502, { error: (e2 as Error).message });
    }
  }
  return streamOf(async (push) => {
    const reader = r.body!.getReader();
    const dec = new TextDecoder();
    const calls = new Map<number, { id: string; name: string; args: string; ext: Record<string, unknown> }>();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const raw of lines) {
        const line = raw.trim();
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") continue;
        let d: { content?: string; reasoning_content?: string; tool_calls?: ({ index?: number; id?: string; function?: { name?: string; arguments?: string } } & Record<string, unknown>)[] };
        try {
          d = JSON.parse(payload).choices?.[0]?.delta ?? {};
        } catch {
          continue;
        }
        if (d.reasoning_content) push({ think: d.reasoning_content });
        for (const tc of d.tool_calls ?? []) {
          const k = tc.index ?? 0;
          const x = calls.get(k) ?? { id: "", name: "", args: "", ext: {} };
          x.id = tc.id || x.id;
          x.name = x.name || tc.function?.name || "";
          x.args += tc.function?.arguments ?? "";
          Object.assign(x.ext, pickExt(tc)); // 接口给的扩展字段整条留好，回放时原样发回
          calls.set(k, x);
        }
        if (d.content) push({ t: d.content });
      }
    }
    const out = [...calls.entries()].sort((a, b) => a[0] - b[0]).filter(([, x]) => x.name).map(([k, x]) => ({ id: x.id || `call_${k}`, name: x.name, args: x.args || "{}", ...(Object.keys(x.ext).length ? { ext: { from: key, fields: x.ext } } : {}) }));
    if (out.length) push({ calls: out });
  });
}

async function complete(c: PreviewModel, messages: unknown[], max_tokens: number, temperature: number) {
  const r = await upstream(c, { messages, stream: false, max_tokens, temperature });
  const d = (await r.json()) as { choices?: { message?: { content?: string } }[] };
  return (d.choices?.[0]?.message?.content ?? "").trim();
}

/** 设置页"测试连接" */
export async function testPreviewModel(c: PreviewModel): Promise<string> {
  return complete(c, [{ role: "user", content: "用一句中文回答：你是什么模型？" }], 60, 0);
}

async function handle(path: string, body: Ctx, signal?: AbortSignal | null): Promise<Response> {
  const c = previewModel();
  switch (path) {
    case "/api/agent/status":
      return json(200, { enabled: true, locked: false, activated: true });
    case "/api/agent/models":
      return json(200, c ? { models: [c.model], default: c.model } : { models: [DEMO_MODEL], default: DEMO_MODEL });
    case "/api/agent/chat":
      return chat(body, signal);
    case "/api/agent/sent": {
      const sent = s(body.sentence, 800).trim();
      if (!c || !sent) return json(503, { error: "预览版没接模型" });
      try {
        return json(200, { zh: (await complete(c, [{ role: "user", content: "把下面这句英语考试原文翻成通顺的中文，只输出译文：\n" + sent }], 600, 0.2)).slice(0, 600) });
      } catch (e) {
        return json(502, { error: (e as Error).message });
      }
    }
    case "/api/agent/phrase": {
      const phrase = s(body.phrase, 80).trim();
      const sent = s(body.sentence, 800).trim();
      const hint = s(body.hint, 120).trim();
      if (!c || !phrase || !sent) return json(503, { error: "预览版没接模型" });
      try {
        const prompt =
          "给出下面这个英文短语在该句语境下的准确中文释义（给四六级/考研/雅思学习者看）。\n" +
          "要求：只输出简洁的中文释义（2–14字，最多24字），不要解释、不要引号、不要句号、不要翻整句。\n" +
          `短语：${phrase}\n句子：${sent}` +
          (hint ? `\n词典参考：${hint}` : "");
        const raw = await complete(c, [{ role: "user", content: prompt }], 80, 0.1);
        const zh = raw.split(/\r?\n/)[0].replace(/^[\s"'“”‘’]+|[\s"'“”‘’。；;，,：:]+$/g, "").slice(0, 40);
        return json(200, { zh });
      } catch (e) {
        return json(502, { error: (e as Error).message });
      }
    }
    case "/api/agent/gloss": {
      const word = s(body.word, 60).trim();
      const sent = s(body.sentence, 800).trim();
      if (!c || !word || !sent) return json(503, { error: "预览版没接模型" });
      try {
        const out = await complete(c, [{ role: "user", content: `英语考试原文：${sent}\n\n单词：${word}\n\n这个词在这句话里是什么意思？只输出一行：词性缩写 + 空格 + 最贴切的中文释义（不超过 12 个字），例如：vt. 镇压` }], 600, 0);
        return json(200, { zh: out.split("\n")[0].slice(0, 40) });
      } catch (e) {
        return json(502, { error: (e as Error).message });
      }
    }
    case "/api/agent/remember": {
      const turns = cleanTurns(body.messages, c);
      if (!c || !turns.length) return json(200, { profile: null });
      const pr = await prompts();
      const convo = turns.filter((t) => (t.role === "user" || t.role === "assistant") && t.content).map((t) => `${t.role === "user" ? "学习者" : "助教"}：${t.content.slice(0, 1500)}`).join("\n");
      try {
        const text = (await complete(c, [{ role: "system", content: pr.remember + `\n今天是 ${today()}，写日期时用完整年份。` }, { role: "user", content: `现在的档案：\n${s(body.profile, 3000) || "（空的）"}\n\n对话：\n${convo}` }], 1600, 0)).replace(/^```(?:markdown|md)?\s*|\s*```$/g, "").trim();
        return json(200, { profile: !text || text.toUpperCase().startsWith("NOCHANGE") ? null : text.slice(0, 4000) });
      } catch (e) {
        return json(502, { error: (e as Error).message });
      }
    }
    case "/api/auth/me":
      return json(401, { error: "预览版没有账号" });
  }
  return json(503, { error: "预览版没有这项服务" });
}

/** 预览版启动时调用：接管同源的 /api/ 请求，默认按"先不登录"进入应用 */
export function installPreview() {
  document.documentElement.classList.add("yz-preview");
  localStorage.setItem("yz-guest", "1");
  const orig = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
    if (u.origin !== location.origin || !u.pathname.startsWith("/api/")) return orig(input, init);
    let body: Ctx = {};
    try {
      body = init?.body && typeof init.body === "string" ? (JSON.parse(init.body) as Ctx) : {};
    } catch {
      /* 不是 JSON */
    }
    return handle(u.pathname, body, init?.signal);
  };
}

/**
 * 正式版：学习者在设置里填了自己的 OpenAI 兼容接口时，模型下拉多一项"自定义 · 模型名"。
 * 选了它（或服务器没开 Agent、要激活码）就在浏览器里直接调他自己的接口；否则照旧走服务器。
 */
export function installOwnModel() {
  const orig = window.fetch.bind(window);
  let server: Promise<boolean> | null = null;
  const probe = (init?: RequestInit) =>
    (server ??= orig("/api/agent/status", { headers: init?.headers })
      .then((r) => (r.ok ? r.json() : {}))
      .then((d: { enabled?: boolean; locked?: boolean; activated?: boolean }) => !!d.enabled && !(d.locked && !d.activated))
      .catch(() => false));
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const c = previewModel();
    const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
    if (!c || u.origin !== location.origin || !u.pathname.startsWith("/api/agent/")) return orig(input, init);
    const own = ownModelName(c);
    switch (u.pathname) {
      case "/api/agent/status":
        server = null;
        await probe(init);
        return json(200, { enabled: true, locked: false, activated: true });
      case "/api/agent/models": {
        if (!(await probe(init))) return json(200, { models: [own], default: own });
        type M = { models?: string[]; default?: string };
        const d: M = await orig(input, init)
          .then((r) => (r.ok ? (r.json() as Promise<M>) : {}))
          .catch(() => ({}));
        const list = (d.models?.length ? d.models : d.default ? [d.default] : []).filter((m) => m !== own);
        return json(200, { models: [...list, own], default: d.default || list[0] || own });
      }
      case "/api/agent/chat":
      case "/api/agent/remember":
      case "/api/agent/gloss":
      case "/api/agent/sent": {
        let body: Ctx = {};
        try {
          body = init?.body && typeof init.body === "string" ? (JSON.parse(init.body) as Ctx) : {};
        } catch {
          /* 不是 JSON */
        }
        if (localStorage.getItem(PICK_KEY) === own || !(await probe(init))) return handle(u.pathname, body, init?.signal);
      }
    }
    return orig(input, init);
  };
}
