import { coreLines, loadCore, type CoreMeaningItem, type DictEntry } from "./dict";

export interface ExamExample {
  /** 真题原句 */
  s: string;
  /** 整句中文译文 */
  z: string;
  /** 真题试卷简称，如 "2025.06 六级 第3套" */
  p: string;
  /** 该词在句中的原词形态 */
  f: string;
}

export interface QuizChoice {
  key: "1" | "2" | "3" | "4";
  text: string;
  sub?: string;
  correct: boolean;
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

type PosBucket = "v" | "n" | "adj" | "adv" | "other";

function detectPos(line: string): PosBucket {
  const m = line.trim().match(/^([a-z]{1,5})\./i);
  if (!m) return "other";
  const tag = m[1].toLowerCase();
  if (tag === "v" || tag === "vt" || tag === "vi") return "v";
  if (tag === "n") return "n";
  if (tag === "adj" || tag === "a") return "adj";
  if (tag === "adv" || tag === "ad") return "adv";
  return "other";
}

/** 提炼适合做选项的精炼核心考义（最多 2 个词性、去除冗长括号补充） */
export function compactCoreText(entry: DictEntry | null | undefined, rawMeaning?: string): string {
  const lines = entry ? coreLines(entry, 2) : (rawMeaning ? [rawMeaning] : []);
  if (!lines.length) return rawMeaning || "…";
  return lines
    .map((ln) => {
      const clean = ln
        .replace(/\[[^\]]+\]/g, "")
        .replace(/[（(][^）)]{6,}[）)]/g, "")
        .replace(/\s+/g, " ")
        .trim();
      const m = clean.match(/^([a-z]{1,5}\.\s*)(.+)$/i);
      const pos = m ? m[1] : "";
      const body = (m ? m[2] : clean)
        .split(/[,，、；;]\s*/)
        .map((x) => x.trim())
        .filter(Boolean)
        .slice(0, 3)
        .join("，");
      return body ? `${pos}${body}` : "";
    })
    .filter(Boolean)
    .slice(0, 2)
    .join("；");
}

interface PoolItem {
  w: string;
  m: string;
  pos: PosBucket;
  cjk: Set<string>;
}

let poolPromise: Promise<Record<PosBucket, PoolItem[]>> | null = null;

const GRAMMAR_PARTICLES = new Set([
  "的", "地", "得", "使", "让", "令", "于", "与", "和", "及", "或", "被", "把", "对", "向", "在", "从", "化", "性",
]);

const PROPER_OR_NOISE_RE =
  /(?:男子|女子)?名[）)]?|人名|姓氏|地名|首都|州名|省名|半岛|海峡|星期|月份|圣经|神话|星座|奥德赛|罗马|希腊|基督|伊斯兰/;

function cjkChars(s: string): Set<string> {
  const set = new Set<string>();
  for (const ch of s) {
    if (ch >= "\u4e00" && ch <= "\u9fff" && !GRAMMAR_PARTICLES.has(ch)) set.add(ch);
  }
  return set;
}

function hasCjkOverlap(a: Set<string>, b: Set<string>): boolean {
  for (const ch of a) {
    if (b.has(ch)) return true;
  }
  return false;
}

function loadDistractorPools(): Promise<Record<PosBucket, PoolItem[]>> {
  if (!poolPromise) {
    poolPromise = loadCore().then((coreMap: Record<string, CoreMeaningItem>) => {
      const buckets: Record<PosBucket, PoolItem[]> = { v: [], n: [], adj: [], adv: [], other: [] };
      for (const [w, item] of Object.entries(coreMap)) {
        if (w.length < 4 || !/^[a-z]+$/.test(w)) continue;
        const freq = item.n ?? 0;
        // 只选真题中真正高频且有区分度的核心考纲词（排除低频专有名词/音译词与超高频初中词）
        if (freq < 14 || freq > 450) continue;
        if (PROPER_OR_NOISE_RE.test(item.m || "")) continue;
        const m = compactCoreText(undefined, item.m);
        if (!m || m.length < 4 || m.length > 26) continue;
        const pos = detectPos(m);
        buckets[pos].push({ w, m, pos, cjk: cjkChars(m) });
      }
      return buckets;
    });
  }
  return poolPromise;
}

function hashSeed(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** 一阶正向测验：生成 1 个正确核心考义 + 3 个同词性、同词长梯度、无近义字重叠的高频真题干扰项 */
export async function buildMeaningChoices(word: string, entry: DictEntry, roundSalt = 0): Promise<QuizChoice[]> {
  const rightText = compactCoreText(entry);
  const rightCjk = cjkChars(rightText);
  const pos = detectPos(rightText);
  const pools = await loadDistractorPools();
  const primary = pools[pos].length >= 20 ? pools[pos] : [...pools.v, ...pools.n, ...pools.adj];

  const wLow = word.toLowerCase();
  const distractors: string[] = [];
  const usedCjk = new Set(rightCjk);
  let seed = hashSeed(`${wLow}#m#${roundSalt}`);

  for (let guard = 0; guard < 180 && distractors.length < 3; guard++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const cand = primary[seed % primary.length];
    if (!cand || cand.w === wLow) continue;
    // 前 120 次采样优先匹配相近词长梯度，使抽象学术词对应抽象干扰项、短动词对应短动词
    if (guard < 120 && Math.abs(cand.w.length - wLow.length) > 3) continue;
    // 排除与目标词同词根前缀（前 4 字母相同可能是派生词）或中文核心实义字重合的近义项，避免歧义题
    if (wLow.length >= 4 && cand.w.slice(0, 4) === wLow.slice(0, 4)) continue;
    if (hasCjkOverlap(usedCjk, cand.cjk)) continue;
    distractors.push(cand.m);
    for (const c of cand.cjk) usedCjk.add(c);
  }

  const raw = [
    { text: rightText, correct: true },
    ...distractors.map((d) => ({ text: d, correct: false })),
  ];
  // Fisher-Yates 洗牌
  let shuf = hashSeed(`${wLow}#order#${roundSalt}`);
  for (let i = raw.length - 1; i > 0; i--) {
    shuf = (Math.imul(shuf, 1664525) + 1013904223) >>> 0;
    const j = shuf % (i + 1);
    [raw[i], raw[j]] = [raw[j], raw[i]];
  }
  const keys: ("1" | "2" | "3" | "4")[] = ["1", "2", "3", "4"];
  return raw.map((r, i) => ({ key: keys[i], text: r.text, correct: r.correct }));
}

function shapeSimilarity(a: string, b: string): number {
  let score = 0;
  const minL = Math.min(a.length, b.length);
  // 首字母与前缀形近（如 deploy / delay / depict；adapt / adopt）
  let pref = 0;
  while (pref < minL && a[pref] === b[pref]) pref++;
  score += pref * 2.5;
  // 词尾形近（如 deploy / employ；allocation / dislocation）
  let suf = 0;
  while (suf < minL - pref && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  score += suf * 2.2;
  // 词长接近度
  score -= Math.abs(a.length - b.length) * 1.1;
  return score;
}

/** 二阶反向回炉测验：给核心考义 + 真题挖空原句，从 4 个形近易混同词性考纲词里精准选出原词 */
export async function buildReverseWordChoices(word: string, entry: DictEntry, roundSalt = 0): Promise<QuizChoice[]> {
  const rightText = compactCoreText(entry);
  const rightCjk = cjkChars(rightText);
  const pos = detectPos(rightText);
  const pools = await loadDistractorPools();
  const primary = pools[pos].length >= 20 ? pools[pos] : [...pools.v, ...pools.n, ...pools.adj];

  const wLow = word.toLowerCase();
  // 按形近度排序挑前 28 个候选，再按种子抽取 3 个不近义的形近干扰词（训练考场防形近混淆能力！）
  const ranked = primary
    .filter((c) => c.w !== wLow && Math.abs(c.w.length - wLow.length) <= 3 && !hasCjkOverlap(rightCjk, c.cjk))
    .map((c) => ({ item: c, sim: shapeSimilarity(wLow, c.w) }))
    .sort((a, b) => b.sim - a.sim)
    .slice(0, 28);

  const picked: PoolItem[] = [];
  let seed = hashSeed(`${wLow}#rev#${roundSalt}`);
  const poolSlice = ranked.length >= 3 ? ranked.map((r) => r.item) : primary;
  for (let guard = 0; guard < 80 && picked.length < 3; guard++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const cand = poolSlice[seed % poolSlice.length];
    if (!cand || cand.w === wLow || picked.some((p) => p.w === cand.w)) continue;
    // 防止选进同一词的英美拼写变体（如 organize / organise）
    if (Math.abs(cand.w.length - wLow.length) <= 1 && shapeSimilarity(wLow, cand.w) >= (wLow.length - 1) * 2.3 && hasCjkOverlap(rightCjk, cand.cjk)) {
      continue;
    }
    picked.push(cand);
  }

  const raw = [
    { text: entry.w || word, sub: rightText, correct: true },
    ...picked.map((p) => ({ text: p.w, sub: p.m, correct: false })),
  ];
  let shuf = hashSeed(`${wLow}#revorder#${roundSalt}`);
  for (let i = raw.length - 1; i > 0; i--) {
    shuf = (Math.imul(shuf, 1664525) + 1013904223) >>> 0;
    const j = shuf % (i + 1);
    [raw[i], raw[j]] = [raw[j], raw[i]];
  }
  const keys: ("1" | "2" | "3" | "4")[] = ["1", "2", "3", "4"];
  return raw.map((r, i) => ({ key: keys[i], text: r.text, sub: r.sub, correct: r.correct }));
}

/** 将真题例句中的目标词挖空替换为 `______` */
export function maskSentenceWord(sentence: string, word: string, surfaceForm?: string): string {
  const targets = [surfaceForm, word].filter((x): x is string => Boolean(x && x.trim()));
  for (const t of targets) {
    const esc = t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`\\b${esc}\\w*\\b`, "i");
    if (re.test(sentence)) {
      return sentence.replace(re, " ______ ");
    }
  }
  return sentence;
}
