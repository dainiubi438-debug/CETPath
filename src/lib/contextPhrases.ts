import { agentHeaders } from "./agent";
import { findContextPhrase, normalizePhraseKey, type ContextPhraseFile } from "./contextPhraseCore";
import { PAPER_DATA_VER, sentenceKey } from "./trans";

export { findContextPhrase, normalizePhraseKey, type ContextPhraseFile };

/*
 * 短语语境释义层：
 * - 离线预生成文件：
 *     四六级 / 考研：public/papers/phrases/<paperId>.json
 *     雅思：        public/ielts/phrases/<paperId>.json
 *   由 scripts/build_context_phrases.py 生成，格式：
 *     { id, by: "ai", version: 1, phrases: { [sentenceKey]: { [normPhrase]: "本句语境中文释义" } } }
 * - 未预生成或用户手动"选短语"时，如果已启用 AI 助教，走 /api/agent/phrase 在线兜底并缓存在本机。
 */

const fileCache = new Map<string, Promise<ContextPhraseFile | null>>();

function phrasesUrl(paperId?: string): string | null {
  if (!paperId) return null;
  if (paperId.startsWith("ielts:")) {
    const id = paperId.slice(6);
    if (!id || id.startsWith("oral-")) return null;
    return `/ielts/phrases/${encodeURIComponent(id)}.json`;
  }
  if (paperId.startsWith("article:") || paperId.startsWith("speaking-") || paperId === "listening-drill") {
    return null;
  }
  return `/papers/phrases/${encodeURIComponent(paperId)}.json`;
}

/** 按试卷加载预生成的短语语境释义层；文件不存在或网络异常返回 null，不报错 */
export function loadContextPhrases(paperId?: string): Promise<ContextPhraseFile | null> {
  const url = phrasesUrl(paperId);
  if (!url) return Promise.resolve(null);
  let p = fileCache.get(url);
  if (!p) {
    p = fetch(`${url}?v=${PAPER_DATA_VER}`)
      .then(async (r) => {
        if (!r.ok || !/json/i.test(r.headers.get("content-type") ?? "")) return null;
        const data = (await r.json()) as ContextPhraseFile;
        return data && typeof data.phrases === "object" ? data : null;
      })
      .catch(() => {
        fileCache.delete(url);
        return null;
      });
    fileCache.set(url, p);
  }
  return p;
}

// ---------- 在线语境兜底 + 本机缓存 ----------

const LS_KEY = "yz-ctx-phrases-v1";
const MAX_CACHE = 400;
let memCache: Map<string, string> | null = null;
const pending = new Map<string, Promise<string | null>>();

function getLocalCache(): Map<string, string> {
  if (memCache) return memCache;
  memCache = new Map();
  try {
    const raw = JSON.parse(localStorage.getItem(LS_KEY) || "[]") as [string, string][];
    if (Array.isArray(raw)) {
      for (const [k, v] of raw) {
        if (typeof k === "string" && typeof v === "string" && v) memCache.set(k, v);
      }
    }
  } catch {
    // 忽略损坏缓存
  }
  return memCache;
}

function saveLocalCache(key: string, zh: string) {
  const map = getLocalCache();
  map.delete(key);
  map.set(key, zh);
  while (map.size > MAX_CACHE) {
    const first = map.keys().next().value;
    if (first !== undefined) map.delete(first);
    else break;
  }
  try {
    localStorage.setItem(LS_KEY, JSON.stringify([...map.entries()]));
  } catch {
    // 存储满时仅保留内存缓存
  }
}

export function getCachedContextPhrase(sentence: string, phrase: string): string | null {
  if (!sentence.trim() || !phrase.trim()) return null;
  const key = `${sentenceKey(sentence)}|${normalizePhraseKey(phrase)}`;
  return getLocalCache().get(key) ?? null;
}

/** 实时向 /api/agent/phrase 查询短语在当前句子里的语境释义（自动去重与本机缓存） */
export function lookupContextPhraseOnline(
  phrase: string,
  sentence: string,
  hint?: string,
): Promise<string | null> {
  const norm = normalizePhraseKey(phrase);
  const sent = sentence.trim();
  if (!norm || !sent) return Promise.resolve(null);
  const key = `${sentenceKey(sent)}|${norm}`;
  const cached = getLocalCache().get(key);
  if (cached) return Promise.resolve(cached);
  let p = pending.get(key);
  if (!p) {
    p = fetch("/api/agent/phrase", {
      method: "POST",
      headers: agentHeaders(true),
      body: JSON.stringify({
        phrase: norm,
        sentence: sent.slice(0, 800),
        ...(hint ? { hint: hint.slice(0, 120) } : {}),
      }),
    })
      .then(async (r) => {
        if (!r.ok) return null;
        const d = (await r.json()) as { zh?: string };
        const zh = (d.zh ?? "").trim();
        if (!zh) return null;
        saveLocalCache(key, zh);
        return zh;
      })
      .catch(() => null)
      .finally(() => {
        pending.delete(key);
      });
    pending.set(key, p);
  }
  return p;
}
