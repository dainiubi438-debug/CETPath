"""修复全站试卷 `.words.json` 因扫描件轻微倾斜 + `round(y0/3)` 硬分桶导致的行内词序颠倒、跨段吞句与漏词高亮问题。

核心保证：
1. 100% 保留 `paper_word_align.py` 已校准的每个单词像素级 `[x0, y0, x1, y1]` 框；
2. 自动估算每页倾斜斜率 `dy/dx` 做去倾斜（Deskew）行聚类，行内严格按 `x0` 从左到右排列；
3. 同时识别句末标点（`. ? !`）与版面段落边界（段首缩进 + 上段提前收尾、大行距分段、题号/小节标题/选项起始），绝不跨段吞入上一段末尾；
4. 自动同步更新受影响页面的：
   - `public/papers/explain/*.json` 中的 `locate.words` 词序号区间；
   - `public/papers/trans/*.json` 与 `data/cache/trans/pool.json`（同词包重排句自动继承原译文，拆开的新句导出待补译清单并可一键合并）。

用法：
  python -I scripts/fix_paper_sentences.py apply          修复 words.json、explain、继承已有译文，并写出待补译 jobs
  python -I scripts/fix_paper_sentences.py merge-trans    将 data/cache/trans/fixed_out.jsonl 合并回 pool.json 与 trans/*.json
"""
import json
import re
import statistics
import sys
from collections import Counter
from pathlib import Path
import fitz

sys.stdout.reconfigure(encoding="utf-8")

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
from trans_key import trans_key  # noqa: E402
import build_trans as BT  # noqa: E402
import structure_explanations as SE  # noqa: E402

PAPERS_DIR = ROOT / "public" / "papers"
PDF_DIR = PAPERS_DIR / "pdf"
TRANS_DIR = PAPERS_DIR / "trans"
EXPLAIN_DIR = PAPERS_DIR / "explain"
PHRASES_DIR = PAPERS_DIR / "phrases"
GLOSS_DIR = PAPERS_DIR / "gloss"
POOL_PATH = ROOT / "data" / "cache" / "trans" / "pool.json"
JOBS_OUT = ROOT / "data" / "cache" / "trans" / "fixed_jobs.jsonl"
DONE_OUT = ROOT / "data" / "cache" / "trans" / "fixed_out.jsonl"

TOKEN_RE = re.compile(r"[A-Za-z][A-Za-z'’]*(?:-[A-Za-z]+)*")
OPTION_RE = re.compile(r"(?<![A-Za-z])[A-O]\)")
SENT_END_RE = re.compile(r"[.?!。？！][”\"’')）\]]*$")
ABBR_RE = re.compile(
    r"^(?:\d+\.|Mr\.|Mrs\.|Ms\.|Dr\.|Prof\.|St\.|Jr\.|Sr\.|vs\.|etc\.|e\.g\.|i\.e\.|U\.S\.|U\.K\.|[A-Z]\.)$",
    re.I,
)
NEW_BLOCK_HEAD_RE = re.compile(
    r"^(?:Section\s+[A-D1-4]|Passage\s+(?:One|Two|Three|1|2|3)|Part\s+[I1VX]+|Directions\s*:|Questions?\s+\d+|\d{1,2}\s*[.．)、]|[A-O]\s*[)）](?![,，]))",
    re.I,
)
FOOTER_NOISE_RE = re.compile(r"(?:^|\s)\d{1,3}\s*[•·・]\s*20\d{2}\s*年.*?(?:真题|试卷).*?(?:[•·・]|$)")


def is_cjk_noise(tok: str) -> bool:
    return bool(re.search(r"[\u4e00-\u9fff•·・]", tok)) and not bool(re.search(r"[A-Za-z]", tok))


def page_has_inversions(ws: list) -> bool:
    for i in range(len(ws) - 1):
        a, b = ws[i], ws[i + 1]
        ov = min(a[4], b[4]) - max(a[2], b[2])
        ha, hb = max(1.0, a[4] - a[2]), max(1.0, b[4] - b[2])
        if ov > 0.55 * min(ha, hb) and a[1] > b[3] + 5.0:
            return True
    return False


def reconstruct_page(page_obj: dict, pdf_page=None) -> dict:
    ws = page_obj["w"]
    old_ss = page_obj["s"]
    if len(ws) < 2:
        return page_obj

    # 仅提取纯题号（如 "38."、"41."）在 PDF 中的真实坐标，避免它因无字母而挂错行
    pdf_num_boxes: dict[str, list[tuple[float, float, float, float]]] = {}
    if pdf_page is not None:
        try:
            for x0, y0, x1, y1, txt, *_ in pdf_page.get_text("words"):
                st = txt.strip()
                if re.fullmatch(r"\d{1,2}[.．)]", st):
                    pdf_num_boxes.setdefault(st, []).append((x0, y0, x1, y1))
        except Exception:
            pass

    by_sid: dict[int, list[list]] = {}
    for w in ws:
        by_sid.setdefault(w[5], []).append(w)

    raw_items = []
    for sid, s_text in enumerate(old_ss):
        sub_queue = list(by_sid.get(sid, []))
        if not sub_queue:
            continue
        cleaned_s = FOOTER_NOISE_RE.sub(" ", s_text)
        pending_prefix = []
        for raw_tok in cleaned_s.split():
            masked = OPTION_RE.sub(lambda m: " " * len(m.group()), raw_tok)
            matches = list(TOKEN_RE.finditer(masked))
            k = len(matches)
            if k > 0 and len(sub_queue) >= k:
                taken = [sub_queue.pop(0) for _ in range(k)]
                x0 = min(t[1] for t in taken)
                y0 = min(t[2] for t in taken)
                x1 = max(t[3] for t in taken)
                y1 = max(t[4] for t in taken)
                tok_str = (" ".join(pending_prefix) + " " + raw_tok).strip() if pending_prefix else raw_tok
                pending_prefix.clear()
                raw_items.append({
                    "text": tok_str,
                    "x0": x0,
                    "y0": y0,
                    "x1": x1,
                    "y1": y1,
                    "subs": [t[:5] for t in taken],
                })
            else:
                if raw_tok in pdf_num_boxes and pdf_num_boxes[raw_tok]:
                    bx0, by0, bx1, by1 = pdf_num_boxes[raw_tok].pop(0)
                    raw_items.append({
                        "text": raw_tok,
                        "x0": bx0,
                        "y0": by0,
                        "x1": bx1,
                        "y1": by1,
                        "subs": [],
                    })
                elif raw_items and re.fullmatch(r"[.,;:?!'”\"’)\]-]+", raw_tok):
                    raw_items[-1]["text"] += raw_tok
                elif not is_cjk_noise(raw_tok):
                    pending_prefix.append(raw_tok)
        if pending_prefix and raw_items:
            raw_items[-1]["text"] += " " + " ".join(pending_prefix)
        for rem in sub_queue:
            raw_items.append({
                "text": rem[0],
                "x0": rem[1],
                "y0": rem[2],
                "x1": rem[3],
                "y1": rem[4],
                "subs": [rem[:5]],
            })

    if not raw_items:
        return page_obj

    word_items = [it for it in raw_items if it["subs"]]
    if not word_items:
        return page_obj
    med_h = statistics.median(max(1.0, it["y1"] - it["y0"]) for it in word_items)

    # 估算页面倾斜斜率 dy/dx
    slopes = []
    by_x = sorted(word_items, key=lambda it: it["x0"])
    for i, a in enumerate(by_x):
        cya = (a["y0"] + a["y1"]) / 2
        cxa = (a["x0"] + a["x1"]) / 2
        ha = max(1.0, a["y1"] - a["y0"])
        best_b = None
        for j in range(i + 1, len(by_x)):
            b = by_x[j]
            gap_x = b["x0"] - a["x1"]
            if gap_x > 22.0:
                break
            if gap_x < 0.5:
                continue
            ov = min(a["y1"], b["y1"]) - max(a["y0"], b["y0"])
            hb = max(1.0, b["y1"] - b["y0"])
            if ov > 0.58 * min(ha, hb):
                best_b = b
                break
        if best_b is not None:
            cyb = (best_b["y0"] + best_b["y1"]) / 2
            cxb = (best_b["x0"] + best_b["x1"]) / 2
            dx = cxb - cxa
            if dx > 6.0:
                s = (cyb - cya) / dx
                if -0.08 <= s <= 0.08:
                    slopes.append(s)

    slope = statistics.median(slopes) if len(slopes) >= 8 else 0.0

    for it in raw_items:
        cx = (it["x0"] + it["x1"]) / 2
        cy = (it["y0"] + it["y1"]) / 2
        it["yc"] = cy - slope * cx

    raw_items.sort(key=lambda it: (it["yc"], it["x0"]))
    lines: list[list[dict]] = []
    cur_line: list[dict] = []
    cur_yc = 0.0
    for it in raw_items:
        if cur_line and abs(it["yc"] - cur_yc) > 0.45 * med_h:
            lines.append(sorted(cur_line, key=lambda u: u["x0"]))
            cur_line = []
        cur_line.append(it)
        cur_yc = statistics.median(u["yc"] for u in cur_line)
    if cur_line:
        lines.append(sorted(cur_line, key=lambda u: u["x0"]))

    segments: list[dict] = []
    for ln in lines:
        cur_seg = [ln[0]]
        for tok in ln[1:]:
            gap = tok["x0"] - cur_seg[-1]["x1"]
            if gap > 26.0 and re.match(r"^(?:[A-O]\s*[)）](?![,，])|\d{1,2}\s*[.．)])", tok["text"]):
                segments.append({
                    "tokens": cur_seg,
                    "x0": cur_seg[0]["x0"],
                    "x1": cur_seg[-1]["x1"],
                    "yc": statistics.median(u["yc"] for u in cur_seg),
                })
                cur_seg = [tok]
            else:
                cur_seg.append(tok)
        segments.append({
            "tokens": cur_seg,
            "x0": cur_seg[0]["x0"],
            "x1": cur_seg[-1]["x1"],
            "yc": statistics.median(u["yc"] for u in cur_seg),
        })

    wide_segs = [sg for sg in segments if sg["x1"] - sg["x0"] > page_obj["width"] * 0.5]
    body_x0 = statistics.quantiles([sg["x0"] for sg in wide_segs], n=10)[1] if len(wide_segs) >= 6 else min(sg["x0"] for sg in segments)
    body_x1 = statistics.quantiles([sg["x1"] for sg in wide_segs], n=10)[8] if len(wide_segs) >= 6 else max(sg["x1"] for sg in segments)
    line_steps = [
        segments[i + 1]["yc"] - segments[i]["yc"]
        for i in range(len(segments) - 1)
        if 0.6 * med_h < segments[i + 1]["yc"] - segments[i]["yc"] < 2.5 * med_h
    ]
    med_step = statistics.median(line_steps) if line_steps else med_h * 1.35

    new_w = []
    new_s = []
    cur_toks: list[str] = []
    cur_has_words = False

    def flush_sent():
        nonlocal cur_has_words
        if cur_toks and cur_has_words:
            new_s.append(" ".join(cur_toks))
            cur_toks.clear()
            cur_has_words = False

    for si, sg in enumerate(segments):
        first_txt = sg["tokens"][0]["text"].lstrip()
        if cur_toks and cur_has_words and si > 0:
            prev_sg = segments[si - 1]
            dy = sg["yc"] - prev_sg["yc"]
            is_gap_break = dy > 1.55 * med_step
            is_head_break = bool(NEW_BLOCK_HEAD_RE.match(first_txt))
            is_para_indent = (
                dy > 0.6 * med_h
                and sg["x0"] - body_x0 >= 12.0
                and prev_sg["x1"] < body_x1 - 24.0
                and bool(re.match(r"^[A-Z“\"'\[([0-9]", first_txt))
            )
            if is_gap_break or is_head_break or is_para_indent:
                flush_sent()

        for ti, tok in enumerate(sg["tokens"]):
            txt = tok["text"]
            if ti > 0 and cur_toks and cur_has_words and re.match(r"^[A-O]\)(?![,，])", txt):
                flush_sent()
            sid_now = len(new_s)
            cur_toks.append(txt)
            if tok["subs"]:
                cur_has_words = True
            for sub in tok["subs"]:
                new_w.append([sub[0], sub[1], sub[2], sub[3], sub[4], sid_now])
            last_piece = txt.split()[-1] if txt.split() else txt
            if cur_has_words and SENT_END_RE.search(last_piece) and not ABBR_RE.match(last_piece):
                flush_sent()

    if cur_toks:
        if cur_has_words:
            new_s.append(" ".join(cur_toks))
        elif new_s:
            new_s[-1] += " " + " ".join(cur_toks)

    return {
        "width": page_obj["width"],
        "height": page_obj["height"],
        "w": new_w,
        "s": new_s,
    }


def cmd_apply():
    pool = json.loads(POOL_PATH.read_text("utf-8")) if POOL_PATH.exists() else {}
    repaired_papers = 0
    repaired_pages = 0
    inherited_trans = 0
    updated_explains = 0
    need_jobs: dict[str, str] = {}

    for wf in sorted(PDF_DIR.glob("*.words.json")):
        pid = wf.name[:-len(".words.json")]
        wdata = json.loads(wf.read_text("utf-8"))
        pdf_p = PDF_DIR / f"{pid}.pdf"
        doc = fitz.open(pdf_p) if pdf_p.exists() else None
        tp = TRANS_DIR / f"{pid}.json"
        tobj = json.loads(tp.read_text("utf-8")) if tp.exists() else None
        tsents = tobj["sentences"] if tobj else {}

        changed_pages_set = set()
        old_bags_by_page = {}

        for pi, pg in enumerate(wdata["pages"]):
            if not page_has_inversions(pg["w"]):
                continue
            old_bags = []
            for os_txt in pg["s"]:
                ok = trans_key(os_txt)
                zh = tsents.get(ok) or (pool.get(ok, {}).get("zh") if isinstance(pool.get(ok), dict) else pool.get(ok))
                if zh:
                    bag = Counter(w.lower() for w in TOKEN_RE.findall(os_txt))
                    if len(bag) >= 3:
                        old_bags.append((bag, zh))
            old_bags_by_page[pi] = old_bags

            fixed_pg = reconstruct_page(pg, doc[pi] if doc and pi < len(doc) else None)
            wdata["pages"][pi] = fixed_pg
            changed_pages_set.add(pi + 1)
            repaired_pages += 1

        if doc:
            doc.close()

        if not changed_pages_set:
            continue

        repaired_papers += 1
        wf.write_text(json.dumps(wdata, ensure_ascii=False, separators=(",", ":")), "utf-8")

        # 1) 同步修复该卷 trans/<id>.json 与 pool.json，并收集拆开后需补译的正语句
        if tobj is not None:
            t_changed = False
            for pi0, old_bags in old_bags_by_page.items():
                for ns_txt in wdata["pages"][pi0]["s"]:
                    sq = BT.HEADER.sub("", BT.squash(ns_txt))
                    if len(BT.en_words(ns_txt)) < 4 or any(p.search(sq) for p in BT.BOILER):
                        continue
                    if BT.CJK.search(ns_txt):
                        continue
                    nk = trans_key(ns_txt)
                    if nk in tsents:
                        continue
                    if nk in pool:
                        p_val = pool[nk]
                        tsents[nk] = p_val["zh"] if isinstance(p_val, dict) else p_val
                        t_changed = True
                        continue
                    nbag = Counter(w.lower() for w in TOKEN_RE.findall(ns_txt))
                    matched_zh = None
                    for obag, ozh in old_bags:
                        inter = sum((nbag & obag).values())
                        union = sum((nbag | obag).values())
                        if union and inter / union >= 0.88 and ozh.count("。") <= 1:
                            matched_zh = ozh
                            break
                    if matched_zh:
                        tsents[nk] = matched_zh
                        pool[nk] = {"en": ns_txt, "zh": matched_zh}
                        inherited_trans += 1
                        t_changed = True
                    else:
                        need_jobs[nk] = ns_txt
            if t_changed:
                tp.write_text(json.dumps(tobj, ensure_ascii=False, separators=(",", ":")), "utf-8")

        # 2) 同步重定位 explain/<id>.json 中落在修复页上的 locate.words 区间
        ep = EXPLAIN_DIR / f"{pid}.json"
        if ep.exists():
            edata = json.loads(ep.read_text("utf-8"))
            e_changed = False
            for q in (edata.get("questions") or {}).values():
                fl = q.get("fields") or {}
                loc = fl.get("locate") or {}
                quote = loc.get("quote")
                pg_no = loc.get("page")
                if quote and loc.get("words") and (pg_no in changed_pages_set or pg_no is None):
                    hit = SE.find_quote_on_pages(quote, wdata["pages"], hint_pages={pg_no} if pg_no else None)
                    if not hit:
                        hit = SE.find_quote_on_pages(quote, wdata["pages"])
                    if hit:
                        new_pg, new_rng, _ = hit
                        if loc.get("page") != new_pg or loc.get("words") != new_rng:
                            loc["page"] = new_pg
                            loc["words"] = new_rng
                            e_changed = True
            if e_changed:
                ep.write_text(json.dumps(edata, ensure_ascii=False, indent=1) + "\n", "utf-8")
                updated_explains += 1

    POOL_PATH.parent.mkdir(parents=True, exist_ok=True)
    POOL_PATH.write_text(json.dumps(pool, ensure_ascii=False, separators=(",", ":")), "utf-8")

    with open(JOBS_OUT, "w", encoding="utf-8") as f:
        for nk, ns_txt in need_jobs.items():
            f.write(json.dumps({"k": nk, "en": ns_txt}, ensure_ascii=False) + "\n")

    print(
        f"✅ 已修复 {repaired_papers} 套试卷（{repaired_pages} 页）的词序与句子切分；"
        f"自动继承重排句译 {inherited_trans} 条；同步校准解析定位 {updated_explains} 套；"
        f"导出待补译拆分句 {len(need_jobs)} 条 → {JOBS_OUT}"
    )


def cmd_merge_trans():
    if not DONE_OUT.exists():
        sys.exit(f"找不到 {DONE_OUT}")
    pool = json.loads(POOL_PATH.read_text("utf-8")) if POOL_PATH.exists() else {}
    new_map = {}
    for line in DONE_OUT.read_text("utf-8").splitlines():
        if not line.strip():
            continue
        obj = json.loads(line)
        k, en, zh = obj["k"], obj["en"], obj["zh"].strip()
        if zh:
            pool[k] = {"en": en, "zh": zh}
            new_map[k] = zh

    POOL_PATH.write_text(json.dumps(pool, ensure_ascii=False, separators=(",", ":")), "utf-8")

    updated_files = 0
    added_entries = 0
    for tp in sorted(TRANS_DIR.glob("*.json")):
        pid = tp.stem
        wf = PDF_DIR / f"{pid}.words.json"
        if not wf.exists():
            continue
        wdata = json.loads(wf.read_text("utf-8"))
        tobj = json.loads(tp.read_text("utf-8"))
        tsents = tobj["sentences"]
        changed = False
        for pg in wdata["pages"]:
            for s in pg["s"]:
                k = trans_key(s)
                if k not in tsents and k in pool:
                    p_val = pool[k]
                    tsents[k] = p_val["zh"] if isinstance(p_val, dict) else p_val
                    added_entries += 1
                    changed = True
        if changed:
            tp.write_text(json.dumps(tobj, ensure_ascii=False, separators=(",", ":")), "utf-8")
            updated_files += 1

    print(f"✅ 已合并补译 {len(new_map)} 条，更新 {updated_files} 套 trans/<id>.json（新增命中 {added_entries} 处）！")


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else "apply"
    if mode == "apply":
        cmd_apply()
    elif mode == "merge-trans":
        cmd_merge_trans()
    else:
        sys.exit(f"未知命令：{mode}")
