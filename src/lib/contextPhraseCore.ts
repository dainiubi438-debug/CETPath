import { sentenceKey } from "./trans.ts";

export interface ContextPhraseFile {
  id: string;
  by: "ai" | string;
  version: number;
  phrases: Record<string, Record<string, string>>;
}

/** 短语规范键：隔开的动词短语 cut … down → cut down，统一小写与直撇号（与 scripts/build_context_phrases.py 一致） */
export function normalizePhraseKey(phrase: string): string {
  return phrase
    .replace(/\s*…\s*/g, " ")
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** 从预生成文件里查某句话里某个短语的语境释义；命中返回中文，没有返回 null */
export function findContextPhrase(
  file: ContextPhraseFile | null | undefined,
  sentence: string,
  phrase: string,
): string | null {
  if (!file || !sentence.trim() || !phrase.trim()) return null;
  const bucket = file.phrases[sentenceKey(sentence)];
  if (!bucket) return null;
  const key = normalizePhraseKey(phrase);
  if (bucket[key]) return bucket[key];
  const stripped = key.replace(/\b(one's|oneself|sb|sth)\b/g, "").replace(/\s+/g, " ").trim();
  return (stripped && bucket[stripped]) || null;
}
