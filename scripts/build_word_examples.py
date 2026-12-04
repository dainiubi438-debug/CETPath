"""从全库 155 套真题原句与预译层构建高价值「真题精选例句分片库」(`public/dict/examples/<a-z>.json`)。

让词书里的每一个四六级/考研/雅思核心词，即使学习者还没在卷面上手动收藏过，背单词时也自带一句地道真题原句 + 中文译文，
同时支撑「二阶反向真题挖空回填（Cloze Recall）」。
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
from trans_key import trans_key  # noqa: E402

PAPERS_DIR = ROOT / "public" / "papers"
PDF_DIR = PAPERS_DIR / "pdf"
TRANS_DIR = PAPERS_DIR / "trans"
CORE_PATH = ROOT / "public" / "dict" / "core.json"
LEMMA_PATH = ROOT / "public" / "dict" / "lemma.json"
OUT_DIR = ROOT / "public" / "dict" / "examples"

WORD_RE = re.compile(r"[A-Za-z][A-Za-z'-]*")
SKIP_HEAD_RE = re.compile(
    r"^(?:Directions|Section\s+[A-D]|Part\s+[I1VX]|Questions?\s+\d|[A-O]\)|\[\s*[A-O]\s*\]|\d{1,2}\s*[.．)])",
    re.I,
)
BOILER_SUB_RE = re.compile(
    r"Answer Sheet|corresponding letter|single line through the centre|listening comprehension|you will hear|passage is followed",
    re.I,
)


def short_paper_title(item: dict) -> str:
    y = item.get("year", "")
    m = item.get("month")
    st = item.get("set")
    exam_map = {
        "cet4": "四级",
        "cet6": "六级",
        "kaoyan1": "考研英一",
        "kaoyan2": "考研英二",
    }
    en = exam_map.get(item.get("exam", ""), item.get("title", ""))
    parts = [f"{y}" + (f".{m:02d}" if m else ""), en]
    if st:
        parts.append(f"第{st}套")
    return " ".join(p for p in parts if p)


def score_sentence(s: str, zh: str, year: int) -> float:
    ws = WORD_RE.findall(s)
    n = len(ws)
    # 理想背词例句长度：11–22 词，一眼扫完且语境充沛
    len_penalty = abs(n - 16) * 1.2
    year_bonus = max(0, year - 2015) * 0.6
    zh_ok = 2.0 if 8 <= len(zh) <= 65 else -4.0
    punct_pen = -3.0 if ("_" in s or "___" in s or "（" in s or "(" in s) else 0.0
    return 30.0 - len_penalty + year_bonus + zh_ok + punct_pen


def main():
    core: dict = json.loads(CORE_PATH.read_text("utf-8"))
    lemma_map: dict[str, str] = json.loads(LEMMA_PATH.read_text("utf-8"))
    target_words = set(core.keys())

    idx_path = PAPERS_DIR / "index.json"
    idx_items = json.loads(idx_path.read_text("utf-8")) if idx_path.exists() else []
    meta_by_id = {it["id"]: (short_paper_title(it), int(it.get("year") or 2020)) for it in idx_items}

    # word -> (best_score, {s, z, p, f})
    best: dict[str, tuple[float, dict]] = {}

    for wf in sorted(PDF_DIR.glob("*.words.json")):
        pid = wf.name[: -len(".words.json")]
        tp = TRANS_DIR / f"{pid}.json"
        if not tp.exists():
            continue
        tsents = json.loads(tp.read_text("utf-8")).get("sentences") or {}
        if not tsents:
            continue
        p_label, year = meta_by_id.get(pid, (pid, 2020))
        wdata = json.loads(wf.read_text("utf-8"))
        cand_sentences: list[str] = [s for pg in wdata["pages"] for s in pg["s"]]
        pj = PAPERS_DIR / f"{pid}.json"
        if pj.exists():
            pdata = json.loads(pj.read_text("utf-8"))
            for seg in (pdata.get("audio") or {}).get("segments") or []:
                for ln in seg.get("lines") or []:
                    if ln.get("text"):
                        cand_sentences.append(ln["text"])

        for raw_s in cand_sentences:
                s = raw_s.strip()
                if len(s) < 28 or len(s) > 240:
                    continue
                if not s.endswith((".", "!", "?")):
                    continue
                if SKIP_HEAD_RE.match(s) or BOILER_SUB_RE.search(s):
                    continue
                if re.search(r"[\u4e00-\u9fff]", s):
                    continue
                ws = WORD_RE.findall(s)
                if not (7 <= len(ws) <= 34):
                    continue
                zh = tsents.get(trans_key(s))
                if not zh or len(zh) < 6:
                    continue
                sc = score_sentence(s, zh, year)
                seen_in_s = set()
                for tok in ws:
                    low = tok.lower().strip("'-")
                    if len(low) < 3:
                        continue
                    cands = [low]
                    lem = lemma_map.get(low)
                    if lem and lem != low:
                        cands.append(lem)
                    for cw in cands:
                        if cw in target_words and cw not in seen_in_s:
                            seen_in_s.add(cw)
                            prev = best.get(cw)
                            # 原形直接命中略优于变形命中
                            w_sc = sc + (1.5 if cw == low else 0.0)
                            if prev is None or w_sc > prev[0]:
                                best[cw] = (w_sc, {"s": s, "z": zh, "p": p_label, "f": tok})

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    shards: dict[str, dict[str, dict]] = {}
    for w, (_, rec) in sorted(best.items()):
        ch = w[0] if "a" <= w[0] <= "z" else "_"
        shards.setdefault(ch, {})[w] = rec

    total_bytes = 0
    for ch, mp in sorted(shards.items()):
        fp = OUT_DIR / f"{ch}.json"
        txt = json.dumps(mp, ensure_ascii=False, separators=(",", ":"))
        fp.write_text(txt, "utf-8")
        total_bytes += len(txt.encode("utf-8"))

    print(
        f"✅ 已从 155 套真题构建 {len(best)}/{len(target_words)} 个核心词的精选真题例句库 → {OUT_DIR} "
        f"（共 {len(shards)} 个分片，总计 {total_bytes / 1024:.1f} KB）"
    )


if __name__ == "__main__":
    main()
