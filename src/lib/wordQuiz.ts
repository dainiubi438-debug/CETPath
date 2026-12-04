export interface ExamExample {
  /** 真题原句 */
  s: string;
  /** 整句中文译文 */
  z: string;
  /** 真题试卷简称，如 "2025年6月六级真题(第3套)" */
  p: string;
  /** 该词在句中的原词形态 */
  f: string;
}

const exShardCache = new Map<string, Promise<Record<string, ExamExample>>>();

function letterShard(word: string): string {
  const c = word.trim().toLowerCase()[0] ?? "_";
  return c >= "a" && c <= "z" ? c : "_";
}

/** 按首字母分片按需加载真题精选例句（约 35KB gzip/片） */
export async function getExamExample(word: string): Promise<ExamExample | null> {
  const key = word.trim().toLowerCase();
  if (!key) return null;
  const s = letterShard(key);
  let p = exShardCache.get(s);
  if (!p) {
    p = fetch(`/dict/examples/${s}.json`)
      .then((r) => (r.ok ? (r.json() as Promise<Record<string, ExamExample>>) : {}))
      .catch(() => {
        exShardCache.delete(s);
        return {};
      });
    exShardCache.set(s, p);
  }
  const map = await p;
  return map[key] ?? null;
}
