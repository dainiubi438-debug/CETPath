/**
 * 工具调用历史的适配层：纯函数，单测在 toolCalls.test.mjs。
 *
 * 规则一 · 原样保留：接口在 tool_calls 上给的扩展字段（OpenAI 规范之外的字段，例如校验用的签名）整条留好，
 *        回放时原样发回给同一个接口。丢掉它们，会让部分接口在工具调用后的下一轮直接拒绝整段历史。
 * 规则二 · 修掉不合法：工具结果必须紧跟在带对应 tool_calls 的助手消息后面；孤儿工具结果、没人应答的
 *        tool_calls 都不发（接口会拒）。
 * 规则三 · 按需从严：接口因为历史里缺签名拒绝过，就记住这个模型要校验，之后把没签名的工具轮整轮不发。
 *        不校验签名的接口完全不受影响。
 */

export type ToolExt = { from: string; fields: Record<string, unknown> };
export type OutCall = { id: string; type: "function"; function: { name: string; arguments: string } };
export type Turn = { role: string; content: string; tool_calls?: OutCall[]; tool_call_id?: string };
export type Opts = { strict: boolean; from: string };

/** 接口身份：扩展字段只回放给当初给出它们的那个接口 */
export const providerKey = (baseUrl?: string | null, model?: string | null) => `${String(baseUrl ?? "").trim().replace(/\/+$/, "")}|${String(model ?? "").trim()}`;

const STD = new Set(["id", "type", "function", "index"]);

/** 上游返回的一条 tool_call 里，标准字段之外的部分，原样留好 */
export function pickExt(tc: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!tc || typeof tc !== "object") return out;
  for (const [k, v] of Object.entries(tc as Record<string, unknown>)) if (!STD.has(k) && v !== undefined) out[k] = v;
  return out;
}

/** 扩展字段里有没有签名类字段（按字段名找，不绑厂商） */
export function hasSig(v: unknown, depth = 0): boolean {
  if (!v || typeof v !== "object" || depth > 4) return false;
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (/signature/i.test(k)) return true;
    if (hasSig(x, depth + 1)) return true;
  }
  return false;
}

/** 接口的报错是不是"历史里缺签名"这类拒绝 */
export const looksLikeSignatureError = (msg: string) => /signature/i.test(msg);

/** 存下来的工具调用 → OpenAI 兼容格式：扩展字段原样回放；strict 时没签名的不发（发了会被拒） */
export function buildCalls(stored: unknown, opts: Opts): OutCall[] {
  const out: OutCall[] = [];
  for (const c of Array.isArray(stored) ? (stored as Record<string, unknown>[]) : []) {
    if (!c || typeof c.id !== "string" || typeof c.name !== "string") continue;
    const ext = c.ext as ToolExt | undefined;
    const fields = ext && ext.from === opts.from && ext.fields && typeof ext.fields === "object" ? ext.fields : undefined;
    if (opts.strict && !hasSig(fields)) continue;
    // 标准字段放在后面：扩展字段里同名的键不能把它们盖掉
    out.push({ ...(fields ?? {}), id: c.id, type: "function" as const, function: { name: c.name, arguments: String(c.args || "{}").slice(0, 6000) } });
  }
  return out;
}

/**
 * 历史消息 → 发给模型的 turns。
 * - 扩展字段原样回放（规则一）；strict 时没签名的工具轮整轮不发，只留助教的文字回答（规则三）
 * - 孤儿工具结果、没人应答的 tool_calls 不发（规则二）
 */
export function buildTurns(msgs: unknown, opts: Opts): Turn[] {
  const raw: Turn[] = [];
  for (const m of Array.isArray(msgs) ? (msgs as Record<string, unknown>[]) : []) {
    if (!m || typeof m.content !== "string") continue;
    if (m.role === "user") raw.push({ role: "user", content: m.content.slice(0, 4000) });
    else if (m.role === "assistant") {
      const calls = buildCalls(m.tool_calls, opts);
      const content = m.content.slice(0, 4000);
      if (!calls.length && !content.trim()) continue; // 工具调用被丢光又没文字：这轮没内容
      raw.push({ role: "assistant", content, ...(calls.length ? { tool_calls: calls } : {}) });
    } else if (m.role === "tool" && typeof m.tool_call_id === "string") raw.push({ role: "tool", tool_call_id: m.tool_call_id, content: m.content.slice(0, 4000) });
  }
  while (raw.length && raw[0].role !== "user") raw.shift();
  const answered = new Set<string>();
  for (const t of raw) if (t.role === "tool" && t.tool_call_id) answered.add(t.tool_call_id);
  const seen = new Set<string>(); // 已经发出去的 tool_call id
  const kept: Turn[] = [];
  const orphans: { at: number; content: string }[] = [];
  let lastKept = -1;
  raw.forEach((t, i) => {
    if (t.role === "assistant") {
      const calls = (t.tool_calls ?? []).filter((c) => answered.has(c.id));
      for (const c of calls) seen.add(c.id);
      if (!calls.length && !t.content.trim()) return;
      kept.push(calls.length ? { ...t, tool_calls: calls } : { role: "assistant", content: t.content });
      lastKept = i;
    } else if (t.role === "tool") {
      if (t.tool_call_id && seen.has(t.tool_call_id)) {
        kept.push(t);
        lastKept = i;
      } else orphans.push({ at: i, content: t.content });
    } else {
      kept.push(t);
      lastKept = i;
    }
  });
  // 末尾的工具结果全被丢了，而最后一条停在助手消息上：改成一条普通提问，模型还能接着答，而不是报"没有问题"
  const last = kept[kept.length - 1];
  const tail = orphans.filter((o) => o.at > lastKept);
  if (tail.length && (!last || (last.role !== "user" && last.role !== "tool"))) {
    kept.push({ role: "user", content: "（工具已执行，结果如下，请据此继续回答）\n" + tail.map((o) => o.content).join("\n\n").slice(0, 4000) });
  }
  return kept;
}
