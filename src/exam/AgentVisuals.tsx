import { Fragment, useMemo, useState, type ReactNode } from "react";
import {
  ArrowRight,
  BookmarkSimple,
  CaretDown,
  CaretRight,
  Check,
  Copy,
  GitBranch,
  Highlighter,
  Lightbulb,
  Plus,
  SpeakerHigh,
  TreeStructure,
  X,
} from "@phosphor-icons/react";
import { useLiveQuery } from "dexie-react-hooks";
import { db } from "@/lib/db";
import { toLemma } from "@/lib/dict";
import { addToVocab, removeFromVocab } from "@/lib/learning";
import { findSpan, type ToolEnv } from "@/lib/agentTools";
import { cn } from "@/lib/utils";
import type { ToolCall } from "@/lib/agent";
import { addMethod, hasSentenceMethod } from "@/lib/methods";
import type { Paper } from "@/lib/papers";
import { speak } from "@/lib/speech";
import { sentenceMapToSyntaxEntry } from "@/lib/syntax";
import { sentenceKey } from "@/lib/trans";
import { LocatePill, QLink, Quote, usePaperLink } from "./paperLink";

const arr = <T,>(x: unknown): T[] => (Array.isArray(x) ? (x as T[]) : []);
const str = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : undefined);
const parse = <T,>(c: ToolCall): T | null => {
  try {
    return JSON.parse(c.args) as T;
  } catch {
    return null;
  }
};

/* ==================== 1. 2.5D 果子树状长难句拆解图 ==================== */

type Part = {
  text: string;
  role?: string;
  level?: number;
  label?: string;
  modifies?: string;
  note?: string;
};

type RoleKey = "subject" | "predicate" | "object" | "clause" | "modifier" | "other";

type NormPart = {
  idx: number;
  text: string;
  role: RoleKey;
  level: number;
  label: string;
  modifies?: string;
  note?: string;
};

type SyntaxTreeNode = {
  part: NormPart;
  children: SyntaxTreeNode[];
};

const ROLE_STYLE: Record<
  RoleKey,
  {
    name: string;
    tile: string;
    pill: string;
    stroke: string;
    port: string;
  }
> = {
  subject: {
    name: "主语",
    tile: "yz-tile-blue",
    pill: "bg-[#2563eb] text-white",
    stroke: "#3b82f6",
    port: "bg-[#2563eb]",
  },
  predicate: {
    name: "谓语",
    tile: "yz-tile-coral",
    pill: "bg-[#e11d48] text-white",
    stroke: "#f43f5e",
    port: "bg-[#e11d48]",
  },
  object: {
    name: "宾语",
    tile: "yz-tile-emerald",
    pill: "bg-[#059669] text-white",
    stroke: "#10b981",
    port: "bg-[#059669]",
  },
  clause: {
    name: "从句",
    tile: "yz-tile-violet",
    pill: "bg-[#7c3aed] text-white",
    stroke: "#8b5cf6",
    port: "bg-[#7c3aed]",
  },
  modifier: {
    name: "修饰",
    tile: "yz-tile-amber",
    pill: "bg-[#d97706] text-white",
    stroke: "#f59e0b",
    port: "bg-[#d97706]",
  },
  other: {
    name: "衔接",
    tile: "yz-tile-slate",
    pill: "bg-[#475569] text-white",
    stroke: "#94a3b8",
    port: "bg-[#64748b]",
  },
};

function normalizeRoleKey(role?: string, label?: string): RoleKey {
  if (
    role === "subject" ||
    role === "predicate" ||
    role === "object" ||
    role === "clause" ||
    role === "modifier" ||
    role === "other"
  )
    return role;
  const text = `${role ?? ""} ${label ?? ""}`;
  if (/主语/.test(text) && !/从句/.test(text)) return "subject";
  if (/谓语|系动词/.test(text)) return "predicate";
  if (/宾语|表语|补足语/.test(text) && !/从句/.test(text)) return "object";
  if (/从句/.test(text)) return "clause";
  if (/状语|定语|分词|介词|不定式|插入|同位语|修饰/.test(text)) return "modifier";
  return "other";
}

function buildSyntaxForest(parts: NormPart[]): SyntaxTreeNode[] {
  const nodes: SyntaxTreeNode[] = parts.map((part) => ({ part, children: [] }));
  const roots: SyntaxTreeNode[] = [];

  for (let i = 0; i < nodes.length; i++) {
    const cur = nodes[i];
    if (cur.part.level === 0) {
      roots.push(cur);
      continue;
    }

    let parent: SyntaxTreeNode | null = null;
    const mod = cur.part.modifies?.toLowerCase().trim();

    if (mod && !/整句|全句|主句/.test(mod)) {
      for (let j = i - 1; j >= 0; j--) {
        if (
          nodes[j].part.level < cur.part.level &&
          nodes[j].part.text.toLowerCase().includes(mod)
        ) {
          parent = nodes[j];
          break;
        }
      }
      if (!parent) {
        for (let j = i + 1; j < nodes.length; j++) {
          if (
            nodes[j].part.level < cur.part.level &&
            nodes[j].part.text.toLowerCase().includes(mod)
          ) {
            parent = nodes[j];
            break;
          }
        }
      }
    }

    if (!parent) {
      for (let j = i - 1; j >= 0; j--) {
        if (
          nodes[j].part.level < cur.part.level &&
          nodes[j].part.role !== "other"
        ) {
          parent = nodes[j];
          break;
        }
      }
    }

    if (parent) parent.children.push(cur);
    else roots.push(cur);
  }

  return roots;
}

function countDescendants(node: SyntaxTreeNode): number {
  return node.children.reduce((sum, c) => sum + 1 + countDescendants(c), 0);
}

/** 弧形 SVG 树枝连接器（彩色果子树状分叉曲线 + 端点圆珠） */
function CurvedBranchConnector({
  color,
  isLast,
}: {
  color: string;
  isLast: boolean;
}) {
  return (
    <svg
      aria-hidden
      className="pointer-events-none absolute -left-[26px] top-0 h-full w-[26px] overflow-visible"
    >
      {/* 纵向延续主枝（非最后一个兄弟节点时继续向下延伸） */}
      {!isLast && (
        <line
          x1="6"
          y1="0"
          x2="6"
          y2="100%"
          stroke="#cbd5e1"
          strokeWidth="2"
          strokeDasharray="3 3"
        />
      )}
      {/* 圆润三次贝塞尔果子分枝曲线 */}
      <path
        d="M 6 0 C 6 18, 8 22, 24 22"
        fill="none"
        stroke={color}
        strokeWidth="2.2"
        strokeLinecap="round"
      />
      <circle cx="24" cy="22" r="3" fill={color} />
    </svg>
  );
}

function SentenceMap({
  data,
  paper,
  env,
}: {
  data: { sentence?: string; translation?: string; points?: unknown; parts?: Part[] };
  paper?: Pick<Paper, "id" | "title">;
  env?: ToolEnv;
}) {
  const [trunkOnly, setTrunkOnly] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<number, boolean>>({});
  const [markedOnPage, setMarkedOnPage] = useState<number | null>(null);

  const normParts = useMemo<NormPart[]>(() => {
    return arr<Part>(data.parts)
      .filter((p) => p && typeof p.text === "string" && p.text.trim())
      .map((p, idx) => {
        const rawRole = str(p.role);
        const rawLabel =
          str(p.label) ||
          (rawRole && !(rawRole in ROLE_STYLE) ? rawRole : undefined);
        const role = normalizeRoleKey(rawRole, rawLabel);
        const inferredMod =
          str(p.modifies) ||
          rawLabel?.match(/修饰\s*([A-Za-z][A-Za-z' -]*)/)?.[1]?.trim();
        const level =
          typeof p.level === "number"
            ? Math.max(0, Math.min(3, p.level))
            : role === "clause" || role === "modifier"
              ? 1
              : 0;
        return {
          idx,
          text: p.text.trim(),
          role,
          level,
          label: rawLabel || ROLE_STYLE[role].name,
          modifies: inferredMod,
          note: str(p.note),
        };
      });
  }, [data.parts]);

  const forest = useMemo(() => buildSyntaxForest(normParts), [normParts]);
  const spineParts = useMemo(
    () =>
      normParts.filter(
        (p) =>
          p.level === 0 &&
          (p.role === "subject" || p.role === "predicate" || p.role === "object"),
      ),
    [normParts],
  );
  const branchRoots = useMemo(
    () => forest.filter((r) => r.children.length > 0 || r.part.level > 0),
    [forest],
  );
  const hasBranches = useMemo(
    () => normParts.some((p) => p.level >= 1),
    [normParts],
  );

  const points = arr<unknown>(data.points)
    .map(str)
    .filter((x): x is string => !!x)
    .slice(0, 2);

  const syn = sentenceMapToSyntaxEntry({
    sentence: str(data.sentence),
    translation: str(data.translation),
    parts: normParts,
  });
  const sent =
    str(data.sentence) || syn?.en || normParts.map((p) => p.text).join(" ");
  const saved =
    useLiveQuery(() => (sent ? hasSentenceMethod(sent) : false), [sent]) ??
    false;

  if (!normParts.length) return null;

  const canMarkPaper = !!(env?.paper && env?.pages && syn && sent);

  const saveSentence = () => {
    if (!sent || saved) return;
    const source = paper
      ? { paperId: paper.id, paperTitle: paper.title, sentence: sent }
      : undefined;
    void addMethod({
      sentence: sent,
      translation: str(data.translation) || syn?.zh || undefined,
      syntax: syn ? { ...syn, ...(points.length ? { points } : {}) } : undefined,
      from: "agent",
      source,
    });
  };

  const markToPaper = async () => {
    if (!env?.paper || !env?.pages || !syn || !sent) return;
    const hit = findSpan(env.pages, sent);
    if (!hit) return;
    const pg = env.pages[hit.page - 1];
    const pageSent = pg.s[pg.w[hit.a][5]] || sent;
    const key = sentenceKey(pageSent);
    const now = Date.now();
    await db.aiSyntax.put({
      id: `${env.paper.id}:${key}`,
      paperId: env.paper.id,
      key,
      entry: {
        ...syn,
        group: "ai",
        en: pageSent,
        points: points.length ? points : syn.points,
        zh: str(data.translation) || syn.zh,
      },
      createdAt: now,
      updatedAt: now,
    });
    setMarkedOnPage(hit.page);
  };

  const paperLink = usePaperLink();

  const renderBranchNode = (
    node: SyntaxTreeNode,
    isLast: boolean,
  ): ReactNode => {
    const { part, children } = node;
    const st = ROLE_STYLE[part.role];
    const isShut = Boolean(collapsed[part.idx]);
    const subCount = countDescendants(node);

    return (
      <li key={part.idx} className="relative pt-1">
        <CurvedBranchConnector color={st.stroke} isLast={isLast} />

        <div className={cn("yz-keycap px-3 py-2.5", st.tile)}>
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className={cn(
                "inline-flex items-center rounded-[6px] px-2 py-0.5 text-[11px] font-bold tracking-wide",
                st.pill,
              )}
            >
              {part.label}
            </span>

            {part.modifies && (
              <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-[#64748b]">
                <span>挂于</span>
                <code className="rounded-[5px] bg-white/90 px-1.5 py-px font-serif text-[12px] font-semibold text-[#0f172a] shadow-2xs">
                  <Quote text={part.modifies} anchor={sent}>
                    {part.modifies}
                  </Quote>
                </code>
              </span>
            )}

            <div className="ml-auto flex items-center gap-1">
              <LocatePill text={part.text} anchor={sent} label="定位" />
              {children.length > 0 && (
                <button
                  type="button"
                  onClick={() =>
                    setCollapsed((prev) => ({
                      ...prev,
                      [part.idx]: !prev[part.idx],
                    }))
                  }
                  className="inline-flex h-6 items-center gap-0.5 rounded-full bg-white/90 px-2 text-[11px] font-semibold text-[#475569] shadow-2xs hover:text-[#0f172a]"
                >
                  {isShut ? (
                    <>
                      <CaretRight className="size-3" weight="bold" />+{subCount} 子层
                    </>
                  ) : (
                    <>
                      <CaretDown className="size-3" weight="bold" />收起
                    </>
                  )}
                </button>
              )}
            </div>
          </div>

          <p className="mt-1 font-serif text-[14.5px] font-medium leading-[1.55] text-[#0f172a]">
            <Quote text={part.text} anchor={sent}>
              {part.text}
            </Quote>
          </p>

          {part.note && (
            <p className="mt-0.5 text-[12px] text-[#64748b]">{part.note}</p>
          )}
        </div>

        {children.length > 0 && !isShut && (
          <ul className="mt-2 space-y-2 pl-[28px]">
            {children.map((ch, idx) =>
              renderBranchNode(ch, idx === children.length - 1),
            )}
          </ul>
        )}
      </li>
    );
  };

  return (
    <section className="@container mt-2.5 overflow-hidden rounded-[16px] bg-white shadow-[var(--elev-1)]">
      {/* 极简工具头 */}
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[#e2e8f0] px-4 py-2.5">
        <div className="flex items-center gap-2 text-[13px] font-bold text-[#0f172a]">
          <TreeStructure className="size-4 text-[#2563eb]" weight="duotone" />
          <span>2.5D 语法结构树</span>
          {sent && (
            <button
              type="button"
              onClick={() => speak(sent)}
              className="inline-flex h-6 items-center gap-1 rounded-full bg-[#f1f5f9] px-2 text-[11.5px] font-medium text-[#475569] hover:text-[#0f172a]"
            >
              <SpeakerHigh className="size-3.5" /> 朗读
            </button>
          )}
          {sent && <LocatePill text={sent} label="定位原句" />}
        </div>

        <div className="flex items-center gap-1.5">
          {hasBranches && (
            <button
              type="button"
              onClick={() => {
                setTrunkOnly((v) => !v);
                setCollapsed({});
              }}
              className={cn(
                "inline-flex h-7 items-center rounded-full px-3 text-[12px] font-semibold transition-all",
                trunkOnly
                  ? "bg-[#2563eb] text-white shadow-[0_2px_0_#1d4ed8]"
                  : "bg-[#f1f5f9] text-[#334155] hover:bg-[#e2e8f0]",
              )}
            >
              {trunkOnly ? "展开从句树" : "只看主干"}
            </button>
          )}
          {canMarkPaper && (
            <button
              type="button"
              disabled={markedOnPage !== null}
              onClick={() => void markToPaper()}
              className="inline-flex h-7 items-center gap-1 rounded-full bg-[#f1f5f9] px-2.5 text-[12px] font-medium text-[#334155] hover:text-[#2563eb]"
            >
              <Highlighter className="size-3.5" />
              {markedOnPage !== null ? `第${markedOnPage}页` : "标卷面"}
            </button>
          )}
          {sent && (
            <button
              type="button"
              disabled={saved}
              onClick={saveSentence}
              className="inline-flex h-7 items-center gap-1 rounded-full bg-[#f1f5f9] px-2.5 text-[12px] font-medium text-[#334155] hover:text-[#2563eb] disabled:text-[#2563eb]"
            >
              {saved ? <Check className="size-3" weight="bold" /> : <Lightbulb className="size-3.5" />}
              {saved ? "已收藏" : "收句子"}
            </button>
          )}
        </div>
      </header>

      {/* 核心画布：凹陷点阵底板 + 五色 2.5D 立体键帽 + 彩色贝塞尔树枝 */}
      <div className="yz-stage-25d space-y-4 p-4">
        {/* 顶部：蓝(主) ━━▶ 红(谓) ━━▶ 绿(宾) 立体键帽主干脊柱 */}
        {spineParts.length > 0 && (
          <div>
            <div className="mb-2 flex items-center gap-2">
              <span className="rounded-full bg-[#0f172a] px-2 py-0.5 text-[10.5px] font-bold tracking-wider text-white">
                主干脊柱
              </span>
              <span className="text-[11.5px] font-medium text-[#64748b]">
                先读通这 {spineParts.length} 块，整句骨架一秒立住
              </span>
            </div>

            <div className="flex flex-wrap items-stretch gap-2">
              {spineParts.map((sp, i) => {
                const st = ROLE_STYLE[sp.role];
                return (
                  <Fragment key={sp.idx}>
                    {i > 0 && (
                      <div className="flex items-center px-0.5 text-[#64748b]">
                        <ArrowRight className="size-4" weight="bold" />
                      </div>
                    )}
                    <div
                      onClick={() => {
                        if (paperLink) paperLink.locate(sp.text, sent);
                        else speak(sp.text);
                      }}
                      className={cn(
                        "yz-keycap flex min-w-[130px] flex-1 cursor-pointer flex-col gap-1.5 px-3 py-2.5",
                        st.tile,
                      )}
                      title={paperLink ? "点击在试卷上定位该主干词块" : "点击发音"}
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span
                          className={cn(
                            "shrink-0 whitespace-nowrap rounded-[5px] px-1.5 py-0.5 text-[10.5px] font-bold",
                            st.pill,
                          )}
                        >
                          {st.name}
                        </span>
                        {sp.note && (
                          <span className="truncate text-[11.5px] text-[#64748b]">
                            {sp.note}
                          </span>
                        )}
                      </div>
                      <p className="font-serif text-[15.5px] font-bold leading-[1.35] text-[#0f172a]">
                        <Quote text={sp.text} anchor={sent}>
                          {sp.text}
                        </Quote>
                      </p>
                    </div>
                  </Fragment>
                );
              })}
            </div>
          </div>
        )}

        {/* 下方：按母词挂接展开的紫(从句) / 金(修饰) 果子树状分支 */}
        {!trunkOnly && branchRoots.length > 0 && (
          <div className="space-y-3 pt-1">
            {branchRoots.map((root) => {
              // 句首独立前导修饰（没有母主干词）
              if (root.part.level > 0) {
                return (
                  <ul key={root.part.idx} className="pl-[28px]">
                    {renderBranchNode(root, true)}
                  </ul>
                );
              }
              const st = ROLE_STYLE[root.part.role];
              return (
                <div key={root.part.idx}>
                  {/* 母节点锚点胶囊 */}
                  <div className="inline-flex items-center gap-1.5 rounded-full bg-white px-2.5 py-1 shadow-xs ring-1 ring-[#cbd5e1]">
                    <span className={cn("size-2.5 rounded-full", st.port)} />
                    <span className="text-[11px] font-semibold text-[#64748b]">
                      从主干
                    </span>
                    <span className="font-serif text-[13px] font-bold text-[#0f172a]">
                      <Quote text={root.part.text} anchor={sent}>
                        {root.part.text}
                      </Quote>
                    </span>
                    <span className="text-[11px] font-semibold text-[#64748b]">
                      长出的分支
                    </span>
                  </div>

                  <ul className="mt-2 space-y-2.5 pl-[34px]">
                    {root.children.map((ch, idx) =>
                      renderBranchNode(ch, idx === root.children.length - 1),
                    )}
                  </ul>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 底部：干净利落的顺译 + 1-2条破局点（绝不重复罗列切分） */}
      {(str(data.translation) || points.length > 0) && (
        <footer className="space-y-2 border-t border-[#e2e8f0] bg-white px-4 py-3">
          {str(data.translation) && (
            <p className="text-[14.5px] font-medium leading-[1.65] text-[#0f172a]">
              <span className="mr-2 inline-block rounded-[5px] bg-[#eff6ff] px-1.5 py-0.5 text-[11px] font-bold text-[#2563eb]">
                顺译
              </span>
              {str(data.translation)}
            </p>
          )}
          {points.length > 0 && (
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-[12.5px] text-[#475569]">
              {points.map((pt, i) => (
                <span key={i}>• {pt}</span>
              ))}
            </div>
          )}
        </footer>
      )}
    </section>
  );
}

/* ==================== 2. 2.5D 难题分叉推导图（色彩分明：蓝审题 → 金铁证 → 紫推导 → 绿命中 / 红划除） ==================== */

type Step = { title?: string; detail?: string; quote?: string };
function Steps({ data }: { data: { question?: string; steps?: Step[]; answer?: string } }) {
  const steps = arr<Step>(data.steps)
    .filter((s) => s && typeof s === "object")
    .map((s) => ({ title: str(s.title), detail: str(s.detail), quote: str(s.quote) }))
    .filter((s) => s.title || s.detail);
  if (!steps.length) return null;
  return (
    <section className="@container mt-2.5 overflow-hidden rounded-[16px] bg-white shadow-[var(--elev-1)]">
      {(str(data.question) || str(data.answer)) && (
        <header className="flex items-center justify-between gap-2 border-b border-[#e2e8f0] px-4 py-2.5">
          <span className="min-w-0 truncate text-[13px] font-bold text-[#0f172a]">{str(data.question) ?? "解题推导链"}</span>
          {str(data.answer) && (
            <span className="rounded-full bg-[#059669] px-2.5 py-0.5 text-[12px] font-bold text-white">{str(data.answer)}</span>
          )}
        </header>
      )}
      <div className="yz-stage-25d space-y-2.5 p-4">
        {steps.map((s, i) => (
          <div key={i} className="yz-keycap yz-tile-slate px-3.5 py-2.5">
            <div className="flex items-center gap-2">
              <span className="num grid size-5 place-items-center rounded-full bg-[#0f172a] text-[11px] font-bold text-white">
                {i + 1}
              </span>
              {s.title && <span className="text-[13.5px] font-bold text-[#0f172a]">{s.title}</span>}
            </div>
            {s.detail && <p className="mt-1 text-[13px] text-[#334155]">{s.detail}</p>}
            {s.quote && (
              <p className="mt-1.5 rounded-[8px] bg-white/90 px-2.5 py-1.5 font-serif text-[13.5px] text-[#0f172a]">
                <Quote text={s.quote}>{s.quote}</Quote>
              </p>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

type Opt = {
  letter?: string;
  key?: string;
  text?: string;
  right?: boolean;
  ok?: boolean;
  trap?: string;
  flaw?: string;
  why?: string;
};
type Pair = { source?: string; option?: string; from?: string; to?: string };
type LogicStep = { tag?: string; detail?: string };

function OptionTextWithFlaw({ text, flaw }: { text: string; flaw?: string }) {
  if (!flaw) return <>{text}</>;
  const k = text.toLowerCase().indexOf(flaw.toLowerCase());
  if (k < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, k)}
      <span className="rounded-[4px] bg-[#ffe4e6] px-1 font-semibold text-[#e11d48] line-through decoration-[#e11d48] decoration-2">
        {text.slice(k, k + flaw.length)}
      </span>
      {text.slice(k + flaw.length)}
    </>
  );
}

function HighlightQuoteSpans({ text, spans }: { text: string; spans: string[] }) {
  const valid = spans.filter((s) => s && s.length >= 3);
  if (!valid.length) return <>{text}</>;
  const first = valid.find((s) => text.toLowerCase().includes(s.toLowerCase()));
  if (!first) return <>{text}</>;
  const idx = text.toLowerCase().indexOf(first.toLowerCase());
  return (
    <>
      {text.slice(0, idx)}
      <mark className="rounded-[4px] bg-[#fef08a] px-1 font-bold text-[#0f172a]">
        {text.slice(idx, idx + first.length)}
      </mark>
      {text.slice(idx + first.length)}
    </>
  );
}

/** 居中彩色 SVG 向下连接箭杆 */
function StageBridgeSvg({ color }: { color: string }) {
  return (
    <div className="flex justify-center py-0.5" aria-hidden>
      <svg width="24" height="22" viewBox="0 0 24 22" className="overflow-visible">
        <line x1="12" y1="0" x2="12" y2="16" stroke={color} strokeWidth="2.2" strokeLinecap="round" />
        <path d="M 7 13 L 12 19 L 17 13" fill="none" stroke={color} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </div>
  );
}

function AnswerMap({
  data,
}: {
  data: {
    question?: string;
    kind?: string;
    answer?: string;
    ask?: string;
    keywords?: unknown;
    locate?: string;
    quote?: string;
    quoteZh?: string;
    logicSteps?: LogicStep[];
    pairs?: Pair[];
    options?: Opt[];
  };
}) {
  const keywords = arr<unknown>(data.keywords)
    .map(str)
    .filter((x): x is string => !!x)
    .slice(0, 4);

  const logicSteps = arr<LogicStep>(data.logicSteps)
    .map((s) => ({ tag: str(s?.tag), detail: str(s?.detail) }))
    .filter((s): s is { tag: string; detail: string } => !!(s.tag && s.detail));

  const pairs = arr<Pair>(data.pairs)
    .map((p) => ({
      source: str(p?.source) || str(p?.from),
      option: str(p?.option) || str(p?.to),
    }))
    .filter((p): p is { source: string; option: string } => !!(p.source && p.option));

  const opts = arr<Opt>(data.options)
    .map((o) => ({
      letter: str(o?.letter) || str(o?.key),
      text: str(o?.text),
      right: o?.right === true || o?.ok === true,
      trap: str(o?.trap),
      flaw: str(o?.flaw),
      why: str(o?.why),
    }))
    .filter((o) => o.letter || o.text);

  if (!str(data.quote) && !opts.length) return null;

  const qTitle = str(data.question) ?? "真题破题思维树";
  const qNumMatch = qTitle.match(/第\s*(\d{1,3})\s*题/);
  const rightOpts = opts.filter((o) => o.right);
  const wrongOpts = opts.filter((o) => !o.right);

  return (
    <section className="@container mt-2.5 overflow-hidden rounded-[16px] bg-white shadow-[var(--elev-1)]">
      {/* 顶栏 */}
      <header className="flex flex-wrap items-center gap-2 border-b border-[#e2e8f0] px-4 py-2.5">
        <GitBranch className="size-4 flex-none text-[#2563eb]" weight="duotone" />
        <span className="min-w-0 flex-1 truncate text-[13.5px] font-bold text-[#0f172a]">
          {qNumMatch ? <QLink n={Number(qNumMatch[1])}>{qTitle}</QLink> : qTitle}
        </span>
        {str(data.kind) && (
          <span className="rounded-full bg-[#f1f5f9] px-2.5 py-0.5 text-[11.5px] font-semibold text-[#475569]">
            {str(data.kind)}
          </span>
        )}
        {str(data.answer) && (
          <span className="num rounded-full bg-[#059669] px-2.5 py-0.5 text-[12px] font-bold text-white shadow-[0_2px_0_#047857]">
            {str(data.answer)}
          </span>
        )}
      </header>

      <div className="yz-stage-25d p-4">
        {/* 第 1 阶（宝石蓝 2.5D）：题眼锁定 */}
        {(str(data.ask) || keywords.length > 0) && (
          <div className="yz-keycap yz-tile-blue px-3.5 py-2.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="rounded-[6px] bg-[#2563eb] px-2 py-0.5 text-[11px] font-bold text-white">
                ① 题眼锁定
              </span>
              {keywords.map((kw) => (
                <span
                  key={kw}
                  className="rounded-full bg-white px-2.5 py-0.5 font-serif text-[12px] font-semibold text-[#1d4ed8] shadow-2xs ring-1 ring-[#bfdbfe]"
                >
                  <Quote text={kw} anchor={str(data.quote)}>
                    {kw}
                  </Quote>
                </span>
              ))}
            </div>
            {str(data.ask) && (
              <p className="mt-1.5 text-[13.5px] font-medium text-[#1e293b]">
                {str(data.ask)}
              </p>
            )}
          </div>
        )}

        {/* 第 2 阶（琥珀金 2.5D）：原文证据锚点 */}
        {str(data.quote) && (
          <>
            {(str(data.ask) || keywords.length > 0) && (
              <StageBridgeSvg color="#f59e0b" />
            )}
            <div className="yz-keycap yz-tile-amber px-3.5 py-2.5">
              <div className="mb-1 flex items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="rounded-[6px] bg-[#d97706] px-2 py-0.5 text-[11px] font-bold text-white">
                    ② 原文铁证
                  </span>
                  {str(data.locate) && (
                    <span className="text-[12px] font-semibold text-[#92400e]">
                      {str(data.locate)}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <LocatePill text={str(data.quote)!} label="定位原句" />
                  <button
                    type="button"
                    onClick={() => speak(str(data.quote)!)}
                    className="grid size-6 flex-none place-items-center rounded-full bg-white/80 text-[#78350f] hover:bg-white"
                    aria-label="朗读定位句"
                  >
                    <SpeakerHigh className="size-3.5" />
                  </button>
                </div>
              </div>
              <p className="font-serif text-[14.5px] font-medium leading-[1.6] text-[#0f172a]">
                <Quote text={str(data.quote)!}>
                  <HighlightQuoteSpans
                    text={str(data.quote)!}
                    spans={pairs.map((p) => p.source)}
                  />
                </Quote>
              </p>
              {str(data.quoteZh) && (
                <p className="mt-1 text-[12.5px] text-[#78350f]/85">
                  {str(data.quoteZh)}
                </p>
              )}
            </div>
          </>
        )}

        {/* 第 3 阶（鸢尾紫 2.5D）：推导链 & 同义转换桥 */}
        {(logicSteps.length > 0 || pairs.length > 0) && (
          <>
            <StageBridgeSvg color="#8b5cf6" />
            <div className="yz-keycap yz-tile-violet space-y-2.5 px-3.5 py-3">
              <div className="flex items-center gap-1.5">
                <span className="rounded-[6px] bg-[#7c3aed] px-2 py-0.5 text-[11px] font-bold text-white">
                  ③ 逻辑推导链
                </span>
              </div>

              {logicSteps.length > 0 && (
                <div className="grid gap-1.5 @[520px]:grid-cols-3">
                  {logicSteps.map((st, idx) => (
                    <div
                      key={idx}
                      className="rounded-[9px] bg-white/95 p-2 shadow-2xs ring-1 ring-[#ddd6fe]"
                    >
                      <span className="block text-[11.5px] font-bold text-[#6d28d9]">
                        {st.tag}
                      </span>
                      <p className="mt-0.5 text-[12px] leading-[1.45] text-[#334155]">
                        {st.detail}
                      </p>
                    </div>
                  ))}
                </div>
              )}

              {pairs.length > 0 && (
                <div className="space-y-1.5 pt-0.5">
                  {pairs.map((p, i) => (
                    <div
                      key={i}
                      className="flex flex-wrap items-center gap-2 rounded-[9px] bg-white px-3 py-1.5 text-[13px] shadow-2xs ring-1 ring-[#ddd6fe]"
                    >
                      <span className="font-serif font-medium text-[#475569]">
                        <Quote text={p.source} anchor={str(data.quote)}>
                          {p.source}
                        </Quote>
                      </span>
                      <span className="inline-flex items-center gap-1 rounded-full bg-[#ede9fe] px-2 py-0.5 text-[10.5px] font-bold text-[#6d28d9]">
                        同义改写 <ArrowRight className="size-3" weight="bold" />
                      </span>
                      <span className="font-serif font-bold text-[#059669]">
                        <Quote text={p.option}>{p.option}</Quote>
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}

        {/* 第 4 阶（SVG 双路分叉）：左路翡翠绿命中牌 vs 右路珊瑚红陷阱池 */}
        {opts.length > 0 && (
          <>
            <div className="flex justify-center py-1" aria-hidden>
              <svg width="260" height="28" viewBox="0 0 260 28" className="overflow-visible">
                <path d="M 130 0 C 130 14, 52 10, 52 25" fill="none" stroke="#10b981" strokeWidth="2.4" strokeLinecap="round" />
                <circle cx="52" cy="25" r="3" fill="#10b981" />
                <path d="M 130 0 C 130 14, 208 10, 208 25" fill="none" stroke="#f43f5e" strokeWidth="2.4" strokeLinecap="round" />
                <circle cx="208" cy="25" r="3" fill="#f43f5e" />
              </svg>
            </div>

            <div
              className={cn(
                "grid items-start gap-2.5",
                rightOpts.length > 0 && wrongOpts.length > 0 && "@[560px]:grid-cols-[0.95fr_1.15fr]",
              )}
            >
              {/* 左分叉：翡翠绿 2.5D 正确路径 */}
              {rightOpts.length > 0 && (
                <div className="space-y-2">
                  {rightOpts.map((o, i) => (
                    <div
                      key={`r-${i}`}
                      className="yz-keycap yz-tile-emerald px-3.5 py-3"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-[6px] bg-[#059669] px-2 py-0.5 text-[11.5px] font-bold text-white">
                          <Check className="size-3.5" weight="bold" />
                          正确 {o.letter}
                        </span>
                      </div>
                      {o.text && (
                        <p className="mt-1.5 font-serif text-[14.5px] font-bold leading-[1.45] text-[#064e3b]">
                          <Quote text={o.text}>{o.text}</Quote>
                        </p>
                      )}
                      {o.why && (
                        <p className="mt-1.5 text-[12.5px] font-medium leading-[1.5] text-[#065f46]">
                          {o.why}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {/* 右分叉：珊瑚红 2.5D 错项排除池 */}
              {wrongOpts.length > 0 && (
                <div className="grid gap-2">
                  {wrongOpts.map((o, k) => (
                    <div
                      key={`w-${k}`}
                      className="yz-keycap yz-tile-coral px-3 py-2"
                    >
                      <div className="flex flex-wrap items-baseline gap-1.5">
                        <span className="inline-flex shrink-0 items-center gap-0.5 rounded-[5px] bg-[#e11d48] px-1.5 py-0.5 text-[11px] font-bold text-white">
                          <X className="size-3" weight="bold" />
                          {o.letter}
                        </span>
                        {o.trap && (
                          <span className="shrink-0 rounded-[5px] bg-[#ffe4e6] px-1.5 py-0.5 text-[11px] font-bold text-[#be123c]">
                            {o.trap}
                          </span>
                        )}
                        {o.text && (
                          <span className="font-serif text-[13px] leading-[1.45] text-[#1e293b]">
                            <Quote text={o.text}>
                              <OptionTextWithFlaw text={o.text} flaw={o.flaw} />
                            </Quote>
                          </span>
                        )}
                      </div>
                      {o.why && (
                        <p className="mt-0.5 text-[11.5px] leading-[1.45] text-[#881337]/85">
                          {o.why}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </section>
  );
}

/* ==================== 3. 2.5D 篇章行文脉络树 ==================== */

type LogicNode = {
  stage?: string;
  relation?: string;
  summary?: string;
  quote?: string;
  questions?: unknown;
  core?: boolean;
};

const NODE_PALETTE = [
  { tile: "yz-tile-slate", badge: "bg-[#475569] text-white", stroke: "#64748b" },
  { tile: "yz-tile-violet", badge: "bg-[#7c3aed] text-white", stroke: "#8b5cf6" },
  { tile: "yz-tile-emerald", badge: "bg-[#059669] text-white", stroke: "#10b981" },
  { tile: "yz-tile-amber", badge: "bg-[#d97706] text-white", stroke: "#f59e0b" },
];

function PassageLogicMap({
  data,
}: {
  data: { title?: string; thesis?: string; nodes?: LogicNode[] };
}) {
  const nodes = arr<LogicNode>(data.nodes)
    .map((n) => ({
      stage: str(n?.stage),
      relation: str(n?.relation),
      summary: str(n?.summary),
      quote: str(n?.quote),
      questions: arr<unknown>(n?.questions)
        .map(str)
        .filter((x): x is string => !!x),
      core: n?.core === true,
    }))
    .filter(
      (n): n is NonNullable<typeof n> & { stage: string; summary: string } =>
        Boolean(n.stage && n.summary),
    );

  if (!nodes.length) return null;

  return (
    <section className="@container mt-2.5 overflow-hidden rounded-[16px] bg-white shadow-[var(--elev-1)]">
      <header className="border-b border-[#e2e8f0] px-4 py-2.5">
        <div className="flex items-center gap-2 text-[13.5px] font-bold text-[#0f172a]">
          <GitBranch className="size-4 flex-none text-[#2563eb]" weight="duotone" />
          <span>{str(data.title) ?? "2.5D 篇章行文脉络图"}</span>
        </div>
        {str(data.thesis) && (
          <p className="mt-1 text-[12.5px] font-medium text-[#334155]">
            <span className="mr-1.5 rounded-[5px] bg-[#2563eb] px-1.5 py-0.5 text-[10.5px] font-bold text-white">
              全文主旨
            </span>
            {str(data.thesis)}
          </p>
        )}
      </header>

      <div className="yz-stage-25d p-4">
        {nodes.map((node, idx) => {
          const pal = node.core
            ? { tile: "yz-tile-blue", badge: "bg-[#2563eb] text-white", stroke: "#3b82f6" }
            : NODE_PALETTE[idx % NODE_PALETTE.length];

          return (
            <div key={idx}>
              {idx > 0 && (
                <div className="flex items-center justify-center gap-2 py-1.5">
                  <svg width="20" height="22" viewBox="0 0 20 22" aria-hidden>
                    <line x1="10" y1="0" x2="10" y2="16" stroke={pal.stroke} strokeWidth="2.2" strokeLinecap="round" />
                    <path d="M 5 13 L 10 19 L 15 13" fill="none" stroke={pal.stroke} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                  {node.relation && (
                    <span className="rounded-full bg-white px-2.5 py-0.5 text-[11.5px] font-bold text-[#334155] shadow-2xs ring-1 ring-[#cbd5e1]">
                      {node.relation.replace(/^[▼↓]\s*/, "")}
                    </span>
                  )}
                </div>
              )}

              <div className={cn("yz-keycap px-3.5 py-3", pal.tile)}>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className={cn("rounded-[6px] px-2 py-0.5 text-[11.5px] font-bold", pal.badge)}>
                    {node.stage}
                  </span>
                  {node.core && (
                    <span className="rounded-[5px] bg-[#dbeafe] px-1.5 py-0.5 text-[11px] font-bold text-[#1d4ed8]">
                      ★ 核心立论段
                    </span>
                  )}
                  <div className="ml-auto flex flex-wrap items-center gap-1">
                    {node.questions.map((qt) => {
                      const m = qt.match(/(\d{1,3})/);
                      return (
                        <span
                          key={qt}
                          className="rounded-full bg-white px-2.5 py-0.5 text-[11px] font-bold text-[#2563eb] shadow-2xs ring-1 ring-[#93c5fd]"
                        >
                          {m ? <QLink n={Number(m[1])}>{qt}</QLink> : qt}
                        </span>
                      );
                    })}
                  </div>
                </div>
                <p className="mt-1.5 text-[13.5px] font-medium leading-[1.55] text-[#0f172a]">
                  {node.summary}
                </p>
                {node.quote && (
                  <div className="mt-1.5 flex items-start justify-between gap-2 rounded-[8px] bg-white/90 px-2.5 py-1.5 ring-1 ring-black/5">
                    <p className="font-serif text-[13px] text-[#475569]">
                      <Quote text={node.quote}>{node.quote}</Quote>
                    </p>
                    <LocatePill text={node.quote} label="定位" />
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

/* ==================== 4. 2.5D 语境词块与熟词僻义卡 ==================== */

type VocabCardItem = {
  front?: string;
  phonetic?: string;
  pos?: string;
  back?: string;
  here?: string;
  collocations?: string[];
  synonyms?: string[];
  example?: string;
  exampleZh?: string;
};

function HighlightWord({ text, word }: { text: string; word: string }) {
  const cleanWord = word.split(/\s|…/)[0] ?? "";
  const k = cleanWord ? text.toLowerCase().indexOf(cleanWord.toLowerCase()) : -1;
  if (!cleanWord || k < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, k)}
      <mark className="rounded-[4px] bg-[#fef08a] px-1 font-bold text-[#0f172a]">
        {text.slice(k, k + cleanWord.length)}
      </mark>
      {text.slice(k + cleanWord.length)}
    </>
  );
}

function SingleVocabCard({
  c,
  defaultOpen,
  paper,
}: {
  c: Required<Pick<VocabCardItem, "front">> & Omit<VocabCardItem, "front">;
  defaultOpen: boolean;
  paper?: Pick<Paper, "id" | "title">;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const plain = c.front.replace(/\s*…\s*/g, " ").trim();
  const isPhrase = /\s/.test(plain);
  const key = plain.toLowerCase();
  const saved = useLiveQuery(async () => {
    const lem = isPhrase ? key : await toLemma(plain);
    return !!(await db.vocab.get(lem));
  }, [plain, isPhrase, key]);

  const toggleVocab = async () => {
    const lem = isPhrase ? key : await toLemma(plain);
    if (saved) {
      await removeFromVocab(lem);
      return;
    }
    const hereSense = c.here ? `${c.pos ? `${c.pos} ` : ""}${c.here}` : "";
    const glossParts = [hereSense, c.back ?? ""].filter(Boolean);
    await addToVocab(
      lem,
      paper && (c.example || hereSense)
        ? { paperId: paper.id, paperTitle: paper.title, sentence: c.example ?? "", ...(hereSense ? { sense: hereSense } : {}) }
        : undefined,
      glossParts.length ? { w: plain, p: c.phonetic, t: glossParts.join("\n") } : undefined,
    );
  };

  return (
    <div className="yz-keycap yz-tile-blue overflow-hidden">
      <div className="flex items-center gap-2 px-3.5 py-2.5">
        <button
          type="button"
          onClick={() => setOpen(!open)}
          className="flex min-w-0 flex-1 items-baseline gap-2 text-left"
        >
          <span className="font-serif text-[18.5px] font-bold text-[#0f172a]">{c.front}</span>
          {c.phonetic && <span className="truncate font-mono text-[12.5px] text-[#64748b]">{c.phonetic}</span>}
          {c.pos && (
            <span className="rounded-[5px] bg-[#2563eb] px-1.5 py-px text-[10.5px] font-bold text-white">
              {c.pos}
            </span>
          )}
        </button>
        <LocatePill text={plain} anchor={c.example} label="定位" />
        <button
          type="button"
          onClick={() => speak(plain)}
          aria-label={`朗读 ${plain}`}
          className="grid size-7 flex-none place-items-center rounded-full bg-white/80 text-[#334155] hover:bg-white"
        >
          <SpeakerHigh className="size-4" />
        </button>
        <button
          type="button"
          onClick={() => void toggleVocab()}
          aria-pressed={!!saved}
          className={cn(
            "inline-flex h-7 flex-none items-center gap-1 rounded-full px-2.5 text-[12px] font-bold transition active:scale-95",
            saved
              ? "bg-[#ecfdf5] text-[#059669] ring-1 ring-[#6ee7b7]"
              : "bg-[#2563eb] text-white shadow-[0_2px_0_#1d4ed8]",
          )}
        >
          {saved ? <Check className="size-3" weight="bold" /> : <BookmarkSimple className="size-3.5" weight="bold" />}
          {saved ? "已记" : "生词本"}
        </button>
      </div>

      {open && (
        <div className="space-y-2 border-t border-[#bfdbfe]/60 bg-white/90 px-3.5 py-3 text-[13.5px] leading-[1.6]">
          {c.here && (
            <p className="text-[#0f172a]">
              <span className="mr-1.5 inline-block rounded-[5px] bg-[#fef08a] px-1.5 py-0.5 text-[11px] font-bold text-[#854d0e]">
                本句语境义
              </span>
              <span className="font-bold">{c.here}</span>
            </p>
          )}
          {c.back && <p className="text-[#334155]">{c.back}</p>}
          {!!c.collocations?.length && (
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              <span className="text-[11px] font-semibold text-[#64748b]">搭配</span>
              {c.collocations.map((x) => (
                <button
                  key={x}
                  type="button"
                  onClick={() => speak(x)}
                  className="rounded-full bg-[#f1f5f9] px-2.5 py-0.5 font-serif text-[12.5px] font-medium text-[#0f172a] hover:bg-[#e0e7ff] hover:text-[#2563eb]"
                >
                  {x}
                </button>
              ))}
            </div>
          )}
          {!!c.synonyms?.length && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-semibold text-[#64748b]">同义改写</span>
              {c.synonyms.map((x) => (
                <button
                  key={x}
                  type="button"
                  onClick={() => speak(x)}
                  className="rounded-full bg-[#ecfdf5] px-2.5 py-0.5 font-serif text-[12.5px] font-semibold text-[#059669] ring-1 ring-[#a7f3d0]"
                >
                  {x}
                </button>
              ))}
            </div>
          )}
           {c.example && (
             <div className="flex items-start justify-between gap-2 rounded-[9px] bg-[#f8fafc] px-3 py-2 ring-1 ring-[#e2e8f0]">
               <div className="min-w-0 flex-1">
                 <p className="font-serif text-[13.5px] text-[#1e293b]">
                   <Quote text={c.example}>
                     <HighlightWord text={c.example} word={c.front} />
                   </Quote>
                 </p>
                 {c.exampleZh && <p className="mt-0.5 text-[12px] text-[#64748b]">{c.exampleZh}</p>}
               </div>
               <LocatePill text={c.example} label="定位句" />
             </div>
           )}
        </div>
      )}
    </div>
  );
}

function Cards({ data, paper }: { data: { cards?: VocabCardItem[] }; paper?: Pick<Paper, "id" | "title"> }) {
  const cards = arr<VocabCardItem>(data.cards)
    .filter((c) => c && typeof c === "object" && str(c.front))
    .map((c) => ({
      front: str(c.front)!,
      phonetic: str(c.phonetic),
      pos: str(c.pos),
      back: str(c.back),
      here: str(c.here),
      example: str(c.example),
      exampleZh: str(c.exampleZh),
      collocations: arr<string>(c.collocations).filter((x) => typeof x === "string" && x.trim()),
      synonyms: arr<string>(c.synonyms).filter((x) => typeof x === "string" && x.trim()),
    }));
  if (!cards.length) return null;
  return (
    <div className="mt-2.5 space-y-2.5">
      {cards.map((c, i) => (
        <SingleVocabCard key={`${c.front}-${i}`} c={c} defaultOpen={cards.length <= 4 || i < 2} paper={paper} />
      ))}
    </div>
  );
}

/* ==================== 5. 2.5D 红笔批改升格卡 ==================== */

type DimItem = { name?: string; score?: string; note?: string };
type EditItem = { tag?: string; original?: string; revised?: string; reason?: string };
type HighlightItem = { phrase?: string; meaning?: string };

const REVIEW_KIND_LABELS: Record<string, string> = {
  writing: "写作红笔批改",
  translation: "译文红笔批改",
  speaking: "口语考官点评",
};

function WritingReviewCard({
  data,
  paper,
}: {
  data: {
    kind?: string;
    title?: string;
    score?: string;
    verdict?: string;
    dimensions?: DimItem[];
    edits?: EditItem[];
    upgraded?: string;
    highlights?: HighlightItem[];
  };
  paper?: Pick<Paper, "id" | "title">;
}) {
  const [copied, setCopied] = useState(false);
  const [savedAll, setSavedAll] = useState(false);
  const dims = arr<DimItem>(data.dimensions)
    .map((d) => ({ name: str(d?.name), score: str(d?.score), note: str(d?.note) }))
    .filter((d) => d.name && d.score);
  const edits = arr<EditItem>(data.edits)
    .map((e) => ({ tag: str(e?.tag), original: str(e?.original), revised: str(e?.revised), reason: str(e?.reason) }))
    .filter((e) => e.original && e.revised);
  const highlights = arr<HighlightItem>(data.highlights)
    .map((h) => ({ phrase: str(h?.phrase), meaning: str(h?.meaning) }))
    .filter((h): h is { phrase: string; meaning: string } => !!(h.phrase && h.meaning));
  const upgraded = str(data.upgraded);
  const score = str(data.score);
  const verdict = str(data.verdict);
  const kindLabel = str(data.title) || REVIEW_KIND_LABELS[str(data.kind) ?? "writing"] || "红笔批改";

  if (!edits.length && !upgraded && !verdict) return null;

  const copyUpgraded = async () => {
    if (!upgraded) return;
    try {
      await navigator.clipboard.writeText(upgraded);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore
    }
  };

  const saveHighlights = async () => {
    for (const h of highlights) {
      const k = h.phrase.toLowerCase().replace(/\s+/g, " ").trim();
      await addToVocab(
        k,
        paper ? { paperId: paper.id, paperTitle: paper.title, sentence: upgraded ?? "" } : undefined,
        { w: h.phrase, t: h.meaning },
      );
    }
    setSavedAll(true);
  };

  return (
    <section className="@container mt-2.5 overflow-hidden rounded-[16px] bg-white shadow-[var(--elev-1)]">
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-[#e2e8f0] px-4 py-3">
        <div className="min-w-0 flex-1 space-y-1">
          <span className="rounded-[5px] bg-[#e11d48] px-2 py-0.5 text-[11px] font-bold text-white">
            {kindLabel}
          </span>
          {verdict && <p className="pt-0.5 text-[14px] font-semibold leading-[1.5] text-[#0f172a]">{verdict}</p>}
        </div>
        {score && (
          <div className="yz-keycap yz-tile-coral flex-none px-3.5 py-1.5 text-right">
            <span className="block text-[10.5px] font-bold text-[#e11d48]">预估分档</span>
            <span className="num font-serif text-[19px] font-bold leading-tight text-[#be123c]">{score}</span>
          </div>
        )}
      </header>

      <div className="yz-stage-25d space-y-3.5 p-4">
        {dims.length > 0 && (
          <div className="grid gap-2 sm:grid-cols-2">
            {dims.map((d, i) => (
              <div key={i} className="yz-keycap yz-tile-slate px-3 py-2">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-[12.5px] font-bold text-[#0f172a]">{d.name}</span>
                  <span className="num font-serif text-[13px] font-bold text-[#2563eb]">{d.score}</span>
                </div>
                {d.note && <p className="mt-0.5 text-[11.5px] text-[#64748b]">{d.note}</p>}
              </div>
            ))}
          </div>
        )}

        {edits.length > 0 && (
          <div className="space-y-2">
            {edits.map((e, i) => (
              <div key={i} className="yz-keycap yz-tile-coral p-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  {e.tag && (
                    <span className="rounded-[5px] bg-[#e11d48] px-1.5 py-0.5 text-[10.5px] font-bold text-white">
                      {e.tag}
                    </span>
                  )}
                  <span className="font-serif text-[13.5px] text-[#881337]/75 line-through decoration-[#e11d48] decoration-2">
                    {e.original}
                  </span>
                </div>
                <div className="mt-1.5 flex items-start justify-between gap-2 rounded-[8px] bg-[#ecfdf5] px-2.5 py-1.5 ring-1 ring-[#a7f3d0]">
                  <p className="font-serif text-[14px] font-bold text-[#064e3b]">{e.revised}</p>
                  {/[A-Za-z]/.test(e.revised ?? "") && (
                    <button
                      type="button"
                      onClick={() => speak(e.revised!)}
                      aria-label="朗读修改句"
                      className="grid size-6 flex-none place-items-center rounded-full text-[#059669] hover:bg-white"
                    >
                      <SpeakerHigh className="size-3.5" />
                    </button>
                  )}
                </div>
                {e.reason && <p className="mt-1 text-[12px] text-[#475569]">{e.reason}</p>}
              </div>
            ))}
          </div>
        )}

        {upgraded && (
          <div className="yz-keycap yz-tile-emerald p-3.5">
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="rounded-[6px] bg-[#059669] px-2 py-0.5 text-[11px] font-bold text-white">
                {data.kind === "translation" ? "高分参考译文" : data.kind === "speaking" ? "高分口语示范" : "升格高分范文"}
              </span>
              <div className="flex items-center gap-1">
                {/[A-Za-z]/.test(upgraded) && (
                  <button
                    type="button"
                    onClick={() => speak(upgraded)}
                    className="inline-flex h-6 items-center gap-1 rounded-full bg-white/85 px-2 text-[11.5px] font-semibold text-[#065f46]"
                  >
                    <SpeakerHigh className="size-3.5" /> 朗读
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void copyUpgraded()}
                  className="inline-flex h-6 items-center gap-1 rounded-full bg-white/85 px-2 text-[11.5px] font-semibold text-[#065f46]"
                >
                  {copied ? <Check className="size-3.5" weight="bold" /> : <Copy className="size-3.5" />}
                  {copied ? "已复制" : "复制"}
                </button>
              </div>
            </div>
            <p className="font-serif text-[14px] font-medium leading-[1.7] whitespace-pre-line text-[#0f172a]">
              {upgraded}
            </p>
          </div>
        )}

        {highlights.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            {highlights.map((h) => (
              <button
                key={h.phrase}
                type="button"
                onClick={() => speak(h.phrase)}
                className="yz-keycap yz-tile-blue inline-flex items-baseline gap-1.5 px-2.5 py-1 text-left"
              >
                <span className="font-serif text-[13px] font-bold text-[#1d4ed8]">{h.phrase}</span>
                <span className="text-[11.5px] text-[#475569]">{h.meaning}</span>
              </button>
            ))}
            <button
              type="button"
              disabled={savedAll}
              onClick={() => void saveHighlights()}
              className="ml-auto inline-flex h-7 items-center gap-1 rounded-full bg-[#2563eb] px-3 text-[11.5px] font-bold text-white shadow-[0_2px_0_#1d4ed8] disabled:opacity-60"
            >
              {savedAll ? <Check className="size-3" weight="bold" /> : <Plus className="size-3" weight="bold" />}
              {savedAll ? "已入生词本" : "全入生词本"}
            </button>
          </div>
        )}
      </div>
    </section>
  );
}

/* ==================== 入口分发 ==================== */

export const VISUAL_TOOLS = new Set([
  "show_sentence_map",
  "show_answer_map",
  "show_logic_map",
  "show_steps",
  "show_cards",
  "show_writing_review",
]);

export function AgentVisual({
  call,
  paper,
  env,
}: {
  call: ToolCall;
  paper?: Pick<Paper, "id" | "title">;
  env?: ToolEnv;
}) {
  if (call.name === "show_sentence_map") {
    const d = parse<{ sentence?: string; translation?: string; points?: unknown; parts?: Part[] }>(call);
    return d ? <SentenceMap data={d} paper={paper} env={env} /> : null;
  }
  if (call.name === "show_steps") {
    const d = parse<{ question?: string; steps?: Step[]; answer?: string }>(call);
    return d ? <Steps data={d} /> : null;
  }
  if (call.name === "show_answer_map") {
    const d = parse<{
      question?: string;
      kind?: string;
      answer?: string;
      ask?: string;
      keywords?: unknown;
      locate?: string;
      quote?: string;
      quoteZh?: string;
      logicSteps?: LogicStep[];
      pairs?: Pair[];
      options?: Opt[];
    }>(call);
    return d ? <AnswerMap data={d} /> : null;
  }
  if (call.name === "show_logic_map") {
    const d = parse<{ title?: string; thesis?: string; nodes?: LogicNode[] }>(call);
    return d ? <PassageLogicMap data={d} /> : null;
  }
  if (call.name === "show_cards") {
    const d = parse<{ cards?: VocabCardItem[] }>(call);
    return d ? <Cards data={d} paper={paper} /> : null;
  }
  if (call.name === "show_writing_review") {
    const d = parse<{
      kind?: string;
      title?: string;
      score?: string;
      verdict?: string;
      dimensions?: DimItem[];
      edits?: EditItem[];
      upgraded?: string;
      highlights?: HighlightItem[];
    }>(call);
    return d ? <WritingReviewCard data={d} paper={paper} /> : null;
  }
  return null;
}
