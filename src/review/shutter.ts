import { db, dayKey } from "@/lib/db";
import type { DictEntry } from "@/lib/dict";
import { buildQueue, State, type QueueItem } from "@/lib/learning";
import { getSettings, setSetting, type Settings } from "@/lib/settings";

/*
 * 瞬猜词尺（ShutterVocab）的规则：一页 15 个词，遮住中文一路往下滑。
 * 每个词每天只有第一遍的结果记进 FSRS（秒懂=认识，假熟=模糊，揭开=不认识），同页后面几遍只是当场重刷。
 */
export const PAGE_SIZE = 15;
export const FAST_MS = 1200; // 1.2 秒内滑过算秒懂
export const SLOW_MS = 2000; // 1.2–2 秒算假熟；停到 2 秒自动揭开
export const HOLD_MS = 600; // 手指在一行上停住 0.6 秒揭开中文
const DAY = 86_400_000;

/** 开始用的前 3 天每天最多 60 个新词，之后按设置 */
export function shutterQuota(s: Pick<Settings, "shutterDailyNew" | "shutterSince">, today = dayKey()) {
  const since = s.shutterSince ?? today;
  const days = Math.round((Date.parse(today) - Date.parse(since)) / DAY);
  return days < 3 ? Math.min(60, s.shutterDailyNew) : s.shutterDailyNew;
}

/** 今天的词：FSRS 到期的复习词 + 新词，再补上 7 / 14 天前揭开过中文、还没到期的易忘词 */
export async function buildShutterQueue(extraNew = 0): Promise<QueueItem[]> {
  const s = await getSettings();
  if (!s.shutterSince) await setSetting("shutterSince", dayKey());
  const queue = await buildQueue(extraNew, shutterQuota(s));
  const fragile = await fragileExtra(new Set(queue.map((q) => q.word)));
  // 易忘词插在复习词后面、新词前面
  const firstNew = queue.findIndex((q) => q.isNew);
  const at = firstNew < 0 ? queue.length : firstNew;
  return [...queue.slice(0, at), ...fragile, ...queue.slice(at)];
}

/** 还没到期、但揭开过中文的老词，在上次复习后约 7 / 14 天补刷一次 */
export async function fragileExtra(exclude = new Set<string>()): Promise<QueueItem[]> {
  const now = Date.now();
  const back = (c: { last_review?: number }) => (c.last_review ? (now - c.last_review) / DAY : -1);
  return (await db.cards.toArray())
    .filter((c) => c.state !== State.New && (c.fragility ?? 0) > 0 && c.due > now && !exclude.has(c.word))
    .filter((c) => {
      const d = back(c);
      return (d >= 6 && d < 8) || (d >= 13 && d < 15);
    })
    .sort((a, b) => (b.fragility ?? 0) - (a.fragility ?? 0))
    .slice(0, PAGE_SIZE)
    .map((c): QueueItem => ({
      word: c.word,
      origin: c.origin,
      bookId: c.bookId,
      isNew: false,
    }));
}

export async function addFragility(word: string) {
  const c = await db.cards.get(word);
  if (c) await db.cards.update(word, { fragility: (c.fragility ?? 0) + 1 });
}

const POS_RE = /^(vt|vi|v|n|adj|a|adv|ad|prep|conj|pron|num|art|int|interj|aux|abbr)\.\s*/i;
export type PosTone = "v" | "n" | "adj" | "adv" | "other";

/** 第一个义项的词性 */
export function posOf(e: DictEntry | null | undefined): { label: string; tone: PosTone } | null {
  const m = e?.t.split("\n")[0]?.match(POS_RE);
  if (!m) return null;
  const p = m[1].toLowerCase();
  if (p === "v" || p === "vt" || p === "vi" || p === "aux") return { label: "v.", tone: "v" };
  if (p === "n") return { label: "n.", tone: "n" };
  if (p === "adj" || p === "a") return { label: "adj.", tone: "adj" };
  if (p === "adv" || p === "ad") return { label: "adv.", tone: "adv" };
  return { label: `${p}.`, tone: "other" };
}

/** 只留一个最核心的中文义：自己写的释义优先，其次词典第一个义项的第一个词 */
export function coreMeaning(e: DictEntry | null | undefined, own?: string) {
  const pick = (t: string) =>
    t
      .replace(POS_RE, "")
      .replace(/[（(][^）)]*[）)]/g, "")
      .replace(/\[[^\]]*\]/g, "")
      .split(/[，,；;、]\s*/)
      .map((x) => x.trim())
      .find(Boolean) ?? "";
  if (own?.trim()) return pick(own.trim()) || own.trim();
  if (!e) return "";
  for (const line of e.t.split("\n")) {
    const m = pick(line);
    if (m) return m;
  }
  return "";
}

/** 第 2、3 个意思（揭开后小字显示，单义冷启动期不显示） */
export function moreMeanings(e: DictEntry | null | undefined, core: string) {
  if (!e) return [];
  const all = e.t
    .split("\n")
    .flatMap((l) => l.replace(POS_RE, "").split(/[，,；;]\s*/))
    .map((x) => x.replace(/[（(][^）)]*[）)]/g, "").trim())
    .filter((x) => x && x !== core);
  return [...new Set(all)].slice(0, 2);
}

/** Fisher-Yates 洗牌，并保证上一遍最后 2 个词不排在这一遍前 2 个 */
export function shuffleAvoid<T>(list: T[], tail: T[], rand = Math.random): T[] {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  if (a.length <= 2) return a;
  const bad = new Set(tail);
  for (let i = 0; i < 2; i++) {
    if (!bad.has(a[i])) continue;
    const j = a.findIndex((x, k) => k >= 2 && !bad.has(x));
    if (j >= 0) [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
