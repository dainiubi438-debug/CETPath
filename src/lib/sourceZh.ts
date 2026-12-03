import { db, type VocabSource } from "./db";
import { findTrans, loadTrans } from "./trans";
import { agentEnabled, agentHeaders } from "./agent";

const pending = new Map<string, Promise<string | null>>();

async function translate(sentence: string): Promise<string | null> {
  const r = await fetch("/api/agent/sent", {
    method: "POST",
    headers: agentHeaders(true),
    body: JSON.stringify({ sentence }),
  });
  if (!r.ok) return null;
  const d = (await r.json()) as { zh?: string };
  return d.zh?.trim() || null;
}

const AI_KEY = "yz-ai-sent";
const aiCache = new Map<string, string | null>(
  (() => {
    try {
      return JSON.parse(localStorage.getItem(AI_KEY) ?? "[]") as [string, string][];
    } catch {
      return [];
    }
  })(),
);
const aiPending = new Map<string, Promise<string | null>>();

/** 已经问过 AI 的一句：译文；问过但没有是 null；没问过是 undefined */
export const aiTransCached = (sentence: string) => aiCache.get(sentence);

/** 卷子译文层里没有的一句：让 AI 现场翻，翻好的存在本机（最多 300 句） */
export function aiTrans(sentence: string): Promise<string | null> {
  if (aiCache.has(sentence)) return Promise.resolve(aiCache.get(sentence)!);
  let p = aiPending.get(sentence);
  if (!p) {
    p = (async () => {
      const zh = (await agentEnabled()) ? await translate(sentence).catch(() => null) : null;
      aiCache.set(sentence, zh);
      aiPending.delete(sentence);
      if (zh) {
        const saved = [...aiCache].filter((e): e is [string, string] => !!e[1]).slice(-300);
        try {
          localStorage.setItem(AI_KEY, JSON.stringify(saved));
        } catch {
          /* 存不下就只留在内存里 */
        }
      }
      return zh;
    })();
    aiPending.set(sentence, p);
  }
  return p;
}

/** 生词出处句的译文：先找这套卷的译文层，没有再让模型翻一句，翻好的存进生词本，下次直接用 */
export function sourceZh(s: VocabSource): Promise<string | null> {
  if (s.zh) return Promise.resolve(s.zh);
  const key = `${s.paperId}|${s.sentence}`;
  let p = pending.get(key);
  if (!p) {
    p = (async () => {
      const local = findTrans(await loadTrans(s.paperId), s.sentence);
      if (local) return local;
      if (!(await agentEnabled())) return null;
      const zh = await translate(s.sentence);
      // 同一句可能是好几个生词的出处：都存上
      const same = (x: VocabSource) => x.paperId === s.paperId && x.sentence === s.sentence;
      if (zh)
        await db.vocab
          .filter((it) => it.sources.some((x) => same(x) && !x.zh))
          .modify((it) => {
            it.sources = it.sources.map((x) => (same(x) ? { ...x, zh } : x));
          });
      return zh;
    })();
    p.then(
      (zh) => zh || pending.delete(key),
      () => pending.delete(key),
    );
    pending.set(key, p);
  }
  return p;
}
