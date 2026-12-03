/*
 * 查词卡的「本句义」：拿整句译文去对词典义项。不引用别的模块，Node 能直接跑单测（src/lib/senseMatch.test.mjs）。
 */
/** 这个词在这句话里的意思：pos 是词性（可能没有），ai 表示是模型给的 */
export interface ContextSense {
  pos?: string;
  text: string;
  ai?: boolean;
}

export const POS_RE = /^((?:[a-z]+\.\s*(?:&|\/|,)?\s*)+)/i;
const clean = (s: string) =>
  s
    .replace(/[（(][^）)]*[）)]/g, "")
    .replace(/[[【<〈][^\]】>〉]*[\]】>〉]/g, "")
    .replace(/[…~～\s]/g, "")
    .trim();

/** 词典义项里在整句译文中出现的那条（取最长的）；对不上返回 null */
export function pickSense(lines: string[], zh: string): ContextSense | null {
  if (!zh) return null;
  let best: { pos?: string; text: string; core: string; score: number } | null = null;
  const hits: string[] = [];
  for (const raw of lines) {
    const line = raw.replace(/\\r/g, "").trim();
    const m = line.match(POS_RE);
    const pos = m ? m[1].trim().replace(/\s+/g, " ") : undefined;
    for (const part of line.slice(m ? m[1].length : 0).split(/[,，;；]/)) {
      const core = clean(part);
      if (!/[\u4e00-\u9fff]/.test(core)) continue;
      const keys = [core, core.replace(/[的地]$/, ""), core.replace(/^(使|被|把|对)/, "")].filter((k) => k.length >= 2);
      let score = 0;
      for (const k of keys) if (zh.includes(k)) score = Math.max(score, k.length * 10);
      if (!score && core.length >= 3) {
        // 长义项没有原样出现：数它有几个两字片段出现在译文里，至少两个才算
        let n = 0;
        for (let i = 0; i + 2 <= core.length; i++) if (zh.includes(core.slice(i, i + 2))) n++;
        if (n >= 2) score = n * 3;
      }
      if (!score) continue;
      hits.push(core);
      if (!best || score > best.score) best = { pos, text: part.trim().replace(/\\r/g, ""), core, score };
    }
  }
  // 译文里同时对上两个不相干的义项（比如一句里既有"银行"又有"河岸"）：说不准是哪个，交给 AI
  if (best && hits.some((h) => !best!.core.includes(h) && !h.includes(best!.core))) return null;
  return best ? { pos: best.pos, text: best.text } : null;
}

