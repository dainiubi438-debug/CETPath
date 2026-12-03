import { agentEnabled, agentHeaders } from "./agent";
import { sentenceKey } from "./trans";
import { POS_RE, type ContextSense } from "./senseMatch";

export { pickSense, type ContextSense } from "./senseMatch";

const KEY = "yz-gloss";
const cache = new Map<string, ContextSense | null>(
  (() => {
    try {
      return JSON.parse(localStorage.getItem(KEY) ?? "[]") as [string, ContextSense][];
    } catch {
      return [];
    }
  })(),
);
const pending = new Map<string, Promise<ContextSense | null>>();
const keyOf = (word: string, sentence: string) => `${word.toLowerCase()}|${sentenceKey(sentence)}`;

/** "vt. 表达" → { pos: "vt.", text: "表达" } */
export function splitSense(s: string): ContextSense {
  const m = s.match(POS_RE);
  return { pos: m?.[1].trim(), text: (m ? s.slice(m[1].length) : s).trim() };
}

export const glossCached = (word: string, sentence: string) => cache.get(keyOf(word, sentence));

/** 让 AI 看这句话给这个词一个释义（结果存在本机，最多 500 条）；没开通 AI 或出错返回 null */
export function aiGloss(word: string, sentence: string): Promise<ContextSense | null> {
  const k = keyOf(word, sentence);
  if (cache.has(k)) return Promise.resolve(cache.get(k)!);
  let p = pending.get(k);
  if (!p) {
    p = (async () => {
      let out: ContextSense | null = null;
      try {
        if (await agentEnabled()) {
          const r = await fetch("/api/agent/gloss", { method: "POST", headers: agentHeaders(true), body: JSON.stringify({ word, sentence }) });
          const d = r.ok ? ((await r.json()) as { zh?: string }) : {};
          const line = (d.zh ?? "").split("\n")[0].trim();
          const m = line.match(POS_RE);
          const text = (m ? line.slice(m[1].length) : line).trim();
          if (text) out = { pos: m?.[1].trim(), text: text.slice(0, 30), ai: true };
        }
      } catch {
        out = null;
      }
      pending.delete(k);
      cache.set(k, out);
      if (out) {
        try {
          localStorage.setItem(KEY, JSON.stringify([...cache].filter((e) => e[1]).slice(-500)));
        } catch {
          /* 存不下就只留在内存里 */
        }
      }
      return out;
    })();
    pending.set(k, p);
  }
  return p;
}
