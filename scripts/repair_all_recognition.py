"""全库 155 套真题卷面识别深度修复流水线（漏词、乱码 OCR、断字切分、缩写/误识句号早断、页脚二维码噪点、连字符断行）。

阶段：
1. 对 30 页底层文字层彻底损坏或双层重影的扫描页（如 cet4-2026-06-1 全卷、cet4-2016-06-3 全卷、8 页双层叠影作文页等），
   并行调用本地 PP-OCRv4 (`cet_ocr.ocr_page`) 重新识别可见像素；
2. 对 9 套内嵌字体字距散裂卷（cet4-2015-*、cet6-2016-* 等，`pati ents w i th`），用升级版 `pdf_words.Extractor`
   按字符坐标与词典动态规划重组完整单词；
3. 对全库 155 套 `.words.json` 逐页执行无损清洗与句子重建（非重排页 100% 保留已校准像素框）：
   - 先 1:1 还原词与标点项，再做去倾斜（Deskew）分行；
   - 清除页眉页脚水印与二维码乱码碎片（`~jijRflL` 等），去除假粗体叠字；
   - 合并被弯引号/误识字符拆断的缩略词与所有格（`doesn`+`t` -> `doesn't`、`government5`+`s` -> `government's`、`don?t` -> `don't`）；
   - 修正高频确定性 OCR 错字（`fbr`->`for`、`thafs`->`that's`、`ifs`->`it's`、`California^`->`California's`、英文破折号误识 `一`->`—` 等）；
   - 升级句界切分：扩展缩写词表 + **句号后紧跟小写英文词绝不早断** + 跨行连字符断词在句文本中无损拼合（`caref-`+`ully` -> `carefully`）；
4. 对第 1、2 阶段重建过词框的试卷调用 `paper_word_align.process_paper` 将词框紧贴 216dpi 墨迹；
5. 同步校准 `public/papers/explain/*.json` 的 `locate.words` 区间，并收集：
   - 所有修复后新句、带考纲中文括号注音/释义的英文长句、以及**跨页拼接完整句**的待补译清单，供一键补齐 `trans/*.json`。
"""
from __future__ import annotations

import json
import os
import re
import statistics
import sys
from collections import Counter
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

for _env in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS"):
    os.environ.setdefault(_env, "1")

import fitz  # noqa: E402

sys.stdout.reconfigure(encoding="utf-8")

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import build_trans as BT  # noqa: E402
import cet_ocr  # noqa: E402
import paper_word_align as PWA  # noqa: E402
import pdf_words as PW  # noqa: E402
import structure_explanations as SE  # noqa: E402
from trans_key import trans_key  # noqa: E402

PAPERS_DIR = ROOT / "public" / "papers"
PDF_DIR = PAPERS_DIR / "pdf"
TRANS_DIR = PAPERS_DIR / "trans"
EXPLAIN_DIR = PAPERS_DIR / "explain"
POOL_PATH = ROOT / "data" / "cache" / "trans" / "pool.json"
JOBS_OUT = ROOT / "data" / "cache" / "trans" / "fixed_jobs.jsonl"
DONE_OUT = ROOT / "data" / "cache" / "trans" / "fixed_out.jsonl"
OCR_CACHE_DIR = ROOT / "data" / "cache" / "repair-ocr"

# 阶段 1：文字层含大量乱码汉字或双层叠影，需用本地 PP-OCRv4 重识的 (paper_id, 1-based page_numbers)
OCR_REBUILD_PAGES: dict[str, list[int]] = {
    "cet4-2026-06-1": [1, 2, 3, 4, 5, 6, 7, 8],
    "cet4-2016-06-3": [1, 2, 3, 4, 5, 6, 7, 8],
    "cet4-2017-06-1": [1],
    "cet4-2017-06-2": [1],
    "cet4-2018-12-3": [4],
    "cet4-2019-12-3": [9],
    "cet6-2016-06-2": [4, 5, 7, 12],
    "cet6-2017-12-3": [11],
    "cet6-2018-06-2": [12],
    "cet6-2018-12-1": [12],
    "cet6-2018-12-2": [12],
    "cet6-2019-06-2": [12],
    "cet6-2021-12-3": [1, 6, 7, 8],
}

# 阶段 2：内嵌字体字距散裂（pati ents w i th），用 pdf_words.Extractor 重组词框的 (paper_id, 1-based page_numbers | None=全卷)
KERNING_REBUILD_PAGES: dict[str, list[int] | None] = {
    "cet4-2015-06-1": None,
    "cet4-2015-06-2": None,
    "cet4-2015-12-1": None,
    "cet4-2015-12-2": None,
    "cet6-2016-06-1": None,
    "cet6-2016-06-2": [2, 3],
    "cet6-2016-06-3": [2, 3],
}

TOKEN_RE = re.compile(r"[A-Za-z][A-Za-z'’]*(?:-[A-Za-z]+)*")
OPTION_RE = re.compile(r"(?<![A-Za-z])[A-O]\)")
SENT_END_RE = re.compile(r"[.?!。？！][”\"’')）\]]*$")
ABBR_RE = re.compile(
    r"^(?:\d+\.|Mr\.|Mrs\.|Ms\.|Dr\.|Prof\.|St\.|Jr\.|Sr\.|vs\.|etc\.|e\.g\.|i\.e\.|U\.S\.|U\.K\.|"
    r"Ph\.D\.|M\.A\.|B\.A\.|B\.S\.|M\.S\.|a\.m\.|p\.m\.|Inc\.|Co\.|Ltd\.|Corp\.|Fig\.|No\.|Nos\.|Vol\.|"
    r"p\.|pp\.|al\.|Jan\.|Feb\.|Mar\.|Apr\.|Jun\.|Jul\.|Aug\.|Sept\.|Sep\.|Oct\.|Nov\.|Dec\.|[A-Z]\.)$",
    re.I,
)
NEW_BLOCK_HEAD_RE = re.compile(
    r"^(?:Section\s+[A-D1-4]|Passage\s+(?:One|Two|Three|1|2|3)|Part\s+[I1VX]+|Directions\s*:|Questions?\s+\d+|\d{1,2}\s*[.．)、]|[A-O]\s*[)）](?![,，]))",
    re.I,
)

WATERMARK_PATTERNS = [
    re.compile(r"(?:^|\s)\d{1,3}\s*[•·・]\s*20\d{2}\s*年.*?(?:真题|试卷).*?(?:[•·・]|$)"),
    re.compile(r"20\d{2}\s*年\s*\d{1,2}\s*月.*?(?:真题|试卷).*?(?:第\s*\d+\s*页\s*[,，]?\s*共\s*[\d\s]+\s*页(?:\s*b\s*y\s*[:：]?\s*新一文化)?|第\s*\d+\s*套)"),
    re.compile(r"年\s*\d{1,2}\s*月.*?(?:四级|六级).*?共\s*[\d\s]+\s*页\s*20\d{2}"),
    re.compile(r"第\s*\d+\s*页\s*[,，]?\s*共\s*[\d\s]+\s*(?:页|\b)(?:\s*b\s*y\s*[:：]?\s*新一文化)?"),
    re.compile(r"(?:0\s*页\s*)?\bb\s*y\s*[:：]?\s*新一文化"),
    re.compile(r"(?:^|\s)0\s*页\s*b\s*y\b"),
    re.compile(r"页\s*by\s*:.*"),
]

NEG_BASES = {
    "don", "doesn", "didn", "isn", "aren", "wasn", "weren", "won",
    "wouldn", "couldn", "shouldn", "can", "haven", "hasn", "hadn", "needn", "mustn",
}
PRON_RE_BASES = {"we", "they", "you"}
PRON_S_BASES = {"it", "that", "what", "there", "here", "who", "he", "she", "let", "one", "where", "how", "everyone", "someone", "nobody", "everything", "nothing", "something"}
COMPOUND_PREFIXES = {
    "self", "non", "well", "high", "low", "long", "short", "full", "part", "real",
    "all", "co", "re", "pre", "post", "anti", "multi", "over", "under", "cross",
    "mid", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
    "one", "half", "ill", "far", "off", "on", "in", "out", "up", "down", "open",
    "free", "state", "world", "life", "time", "work", "user", "cost", "risk", "decision",
}

WORD_TYPO_MAP = {
    "thafs": "that's",
    "Thafs": "That's",
    "whafs": "what's",
    "Whafs": "What's",
    "lefs": "let's",
    "Lefs": "Let's",
    "thafd": "that'd",
    "agenfs": "agent's",
    "fbr": "for",
    "Fbr": "For",
    "fbcus": "focus",
    "Fbcus": "Focus",
    "govemment": "government",
    "Govemment": "Government",
    "govemnment": "government",
    "conswnption": "consumption",
    "yvith": "with",
    "clwices": "choices",
    "clwose": "choose",
    "singk": "single",
    "oruy": "only",
    "HUITicane": "Hurricane",
    "aflluent": "affluent",
    "inst~bility": "instability",
    "politic~ans": "politicians",
    "Peopl~": "People",
    "peopl~": "people",
    "Dir~ctions": "Directions",
    "half^sized": "half-sized",
    "self^driving": "self-driving",
    "self^guiding": "self-guiding",
}


def is_qr_garbage_token(tok: str) -> bool:
    """扫描件页尾二维码/印章被误识出的 `~jijRflL`、`agA•filMfflBWoiilF` 等噪点串"""
    if tok in WORD_TYPO_MAP:
        return False
    if "~" in tok or "•" in tok:
        clean = re.sub(r"[^A-Za-z]", "", tok)
        if len(clean) <= 3:
            return True
        if tok not in WORD_TYPO_MAP and (tok.count("~") >= 1 or tok.count("•") >= 1):
            # 允许诸如 adapt~ -> adapt 的真实词在后面修，排除大小写乱跳的二维码串
            cand = tok.replace("~", "").replace("•", "")
            if len(re.findall(r"[a-z][A-Z]|[A-Z]{2,}[a-z]{2,}[A-Z]", cand)) >= 1 or "ffl" in cand or "jij" in cand or "Jlt" in cand or len(cand) <= 4:
                return True
    return False


def clean_line_str(s: str) -> str:
    for pat in WATERMARK_PATTERNS:
        s = pat.sub(" ", s)
    # 英文语境中把 PP-OCRv4 误识为汉字 "一" 的破折号还原为 " — "
    s = re.sub(r"(?<=[A-Za-z0-9\"'”’),\s])一(?=\s*[A-Za-z0-9\"'“‘(])", " — ", s)
    s = re.sub(r"(?<=[A-Za-z])一(?=[A-Za-z\"'“‘])", " — ", s)
    # 弯单引号/重音符在字母间统一成标准撇号
    s = re.sub(r"(?<=[A-Za-z])[‘`´′](?=[A-Za-z])", "'", s)
    # 误识成 5 / ? / ^ 的撇号与连字符
    s = re.sub(
        r"\b(don|doesn|didn|isn|aren|wasn|weren|won|wouldn|couldn|shouldn|can|haven|hasn|hadn|needn|mustn)[5?^]t\b",
        r"\1't",
        s,
        flags=re.I,
    )
    s = re.sub(
        r"\b(it|that|what|there|here|who|he|she|let|one|where|how)[5?^]s\b",
        r"\1's",
        s,
        flags=re.I,
    )
    s = re.sub(r"\b(we|they|you)[5?^](re|ve|ll|d)\b", r"\1'\2", s, flags=re.I)
    s = re.sub(r"\b(I)[5?^](m|ve|ll|d)\b", r"\1'\2", s)
    s = re.sub(r"\b([A-Za-z]{2,})[5?^]s\b", r"\1's", s)
    s = re.sub(r"\b([A-Za-z]{3,}s)[5?](?=\s+[a-z])", r"\1'", s)
    s = re.sub(r"\b([A-Za-z]{3,}s)5(?=\s|[.,;:?!)\"”’]|$)", r"\1'", s)
    s = re.sub(r"\b(California|SimpliSafe)\^(?=\s|[A-Z])", r"\1's", s)
    s = re.sub(r"\b(half|self|well|full|part|high|low|long|short)\^([a-z]{2,})\b", r"\1-\2", s, flags=re.I)
    s = re.sub(r"\bustatus\s+symbol", '"status symbol', s)
    s = re.sub(r"\bu\s+alternativew\b", '"alternative"', s)
    return s


def fix_word_typo(word: str, next_word: str = "") -> str:
    if word in WORD_TYPO_MAP:
        return WORD_TYPO_MAP[word]
    if word == "ifs" and next_word.lower() != "and":
        return "it's"
    if word == "Ifs" and next_word.lower() != "and":
        return "It's"
    if word.endswith("~") and len(word) >= 5 and word[:-1].isalpha():
        return word[:-1]
    return word


def fix_item_token(item: dict, next_item: dict | None, vocab: dict):
    """对单个 raw_item 做错字修复"""
    txt = item["text"]
    nxt_txt = next_item["text"] if next_item else ""
    nxt_w = TOKEN_RE.search(nxt_txt).group(0) if nxt_txt and TOKEN_RE.search(nxt_txt) else ""

    # 整串级修复
    new_txt = clean_line_str(txt)
    for k, v in WORD_TYPO_MAP.items():
        if k in new_txt:
            new_txt = re.sub(rf"\b{re.escape(k)}\b", v, new_txt)
    if re.search(r"\b[Ii]fs\b", new_txt) and nxt_w.lower() != "and":
        new_txt = re.sub(r"\bifs\b", "it's", new_txt)
        new_txt = re.sub(r"\bIfs\b", "It's", new_txt)
    if new_txt != txt:
        item["text"] = new_txt
        # 若该项恰好对应 1 个词（或从 2 个裂片变成 1 个完整带撇号词），同步更新 subs
        matches = list(TOKEN_RE.finditer(OPTION_RE.sub(lambda m: " " * len(m.group()), new_txt)))
        if len(matches) == 1 and len(item["subs"]) >= 1:
            x0 = min(s[1] for s in item["subs"])
            y0 = min(s[2] for s in item["subs"])
            x1 = max(s[3] for s in item["subs"])
            y1 = max(s[4] for s in item["subs"])
            item["subs"] = [[matches[0].group(0), x0, y0, x1, y1]]
        elif len(matches) == len(item["subs"]):
            for idx, m in enumerate(matches):
                item["subs"][idx][0] = m.group(0)


def merge_line_items(line: list[dict], vocab: dict) -> list[dict]:
    """行内：1) 去除二维码乱码与叠字重影；2) 合并断开的缩略词（doesn + t -> doesn't, it' + s -> it's）"""
    # 1. 过滤二维码乱码项与纯水印残片
    cleaned: list[dict] = []
    for it in line:
        t = clean_line_str(it["text"]).strip()
        if not t:
            continue
        if is_qr_garbage_token(t):
            continue
        if re.search(r"[\u4e00-\u9fff•·・]", t) and not re.search(r"[A-Za-z0-9]", t):
            # 保留正文括号里的官方超纲词中文释义，如 "(联盟)"、"（坚持不懈）"，但丢弃无括号页脚残字
            if not re.search(r"[（(].*[\u4e00-\u9fff]|[\u4e00-\u9fff].*[)）]", t):
                continue
        it["text"] = t
        # 去除假粗体叠字（与前一个词同文本且横纵高度重叠）
        if cleaned and it["subs"] and cleaned[-1]["subs"]:
            a, b = cleaned[-1], it
            if a["subs"][0][0].lower() == b["subs"][0][0].lower() and len(a["subs"]) == 1 and len(b["subs"]) == 1:
                ov_x = min(a["x1"], b["x1"]) - max(a["x0"], b["x0"])
                ov_y = min(a["y1"], b["y1"]) - max(a["y0"], b["y0"])
                if ov_x > 0.55 * max(1.0, min(a["x1"] - a["x0"], b["x1"] - b["x0"])) and ov_y > 0.55 * max(1.0, min(a["y1"] - a["y0"], b["y1"] - b["y0"])):
                    continue
        cleaned.append(it)

    # 2. 合并同行紧邻的断裂缩略词（如 ["doesn'", "t"] / ["doesn", "t"] / ["we", "'re"]）
    merged: list[dict] = []
    i = 0
    while i < len(cleaned):
        cur = cleaned[i]
        if i + 1 < len(cleaned) and len(cur["subs"]) == 1 and len(cleaned[i + 1]["subs"]) == 1:
            nxt = cleaned[i + 1]
            gap = nxt["x0"] - cur["x1"]
            w1 = cur["subs"][0][0]
            w2 = nxt["subs"][0][0]
            t1 = cur["text"]
            t2 = nxt["text"]
            joined_word = None
            if gap < 9.0:
                l1, l2 = w1.lower().strip("'’"), w2.lower().strip("'’")
                has_apos_bridge = t1.endswith(("'", "’", "‘", "`", "5", "?", "^")) or t2.startswith(("'", "’", "‘", "`"))
                if l2 == "t" and l1 in NEG_BASES and re.fullmatch(r"[A-Za-z'’`‘5?^]+", t1):
                    joined_word = f"{w1.strip(chr(39) + '’')}'t"
                elif l2 in ("re", "ve", "ll", "d") and (l1 in PRON_RE_BASES or l1 == "i" or has_apos_bridge) and re.fullmatch(r"[A-Za-z'’`‘5?^]+", t1):
                    joined_word = f"{w1.strip(chr(39) + '’')}'{l2}"
                elif l2 == "m" and w1 == "I" and re.fullmatch(r"I['’`‘5?^]?", t1):
                    joined_word = "I'm"
                elif l2 == "s" and (l1 in PRON_S_BASES or has_apos_bridge) and re.fullmatch(r"[A-Za-z'’`‘5?^]+", t1):
                    joined_word = f"{w1.strip(chr(39) + '’')}'s"
            if joined_word:
                suffix_punct = re.sub(r"^[A-Za-z'’`‘]+", "", t2)
                prefix_punct = re.sub(r"[A-Za-z'’`‘5?^]+$", "", t1)
                x0 = min(cur["x0"], nxt["x0"])
                y0 = min(cur["y0"], nxt["y0"])
                x1 = max(cur["x1"], nxt["x1"])
                y1 = max(cur["y1"], nxt["y1"])
                merged.append({
                    "text": f"{prefix_punct}{joined_word}{suffix_punct}",
                    "x0": x0,
                    "y0": y0,
                    "x1": x1,
                    "y1": y1,
                    "subs": [[joined_word, x0, y0, x1, y1]],
                })
                i += 2
                continue
        merged.append(cur)
        i += 1

    # 3. 逐项修复单字错识
    for k, it in enumerate(merged):
        fix_item_token(it, merged[k + 1] if k + 1 < len(merged) else None, vocab)

    return merged


def first_alpha_char(txt: str) -> str:
    """取 token 去除前导引号/括号后的首个字符，用于判断句号后是否紧跟小写字母"""
    s = txt.lstrip()
    if not s:
        return ""
    return s[0]


def assemble_from_raw_items(raw_items: list[dict], width: float, height: float, vocab: dict) -> dict:
    if not raw_items:
        return {"width": width, "height": height, "w": [], "s": []}
    word_items = [it for it in raw_items if it["subs"]]
    if not word_items:
        return {"width": width, "height": height, "w": [], "s": []}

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
            cleaned_ln = merge_line_items(sorted(cur_line, key=lambda u: u["x0"]), vocab)
            if cleaned_ln:
                for u in cleaned_ln:
                    u["yc"] = (u["y0"] + u["y1"]) / 2 - slope * ((u["x0"] + u["x1"]) / 2)
                lines.append(cleaned_ln)
            cur_line = []
        cur_line.append(it)
        cur_yc = statistics.median(u["yc"] for u in cur_line)
    if cur_line:
        cleaned_ln = merge_line_items(sorted(cur_line, key=lambda u: u["x0"]), vocab)
        if cleaned_ln:
            for u in cleaned_ln:
                u["yc"] = (u["y0"] + u["y1"]) / 2 - slope * ((u["x0"] + u["x1"]) / 2)
            lines.append(cleaned_ln)

    # 过滤整行就是页眉页脚水印（如 `0 页 b y :新一文化`）的残行
    lines = [
        ln for ln in lines
        if not re.fullmatch(r"[\d\s页共套by:：新一文化•·・]+", " ".join(u["text"] for u in ln).strip(), re.I)
    ]
    if not lines:
        return {"width": width, "height": height, "w": [], "s": []}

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

    wide_segs = [sg for sg in segments if sg["x1"] - sg["x0"] > width * 0.5]
    body_x0 = statistics.quantiles([sg["x0"] for sg in wide_segs], n=10)[1] if len(wide_segs) >= 6 else min(sg["x0"] for sg in segments)
    body_x1 = statistics.quantiles([sg["x1"] for sg in wide_segs], n=10)[8] if len(wide_segs) >= 6 else max(sg["x1"] for sg in segments)
    line_steps = [
        segments[i + 1]["yc"] - segments[i]["yc"]
        for i in range(len(segments) - 1)
        if 0.6 * med_h < segments[i + 1]["yc"] - segments[i]["yc"] < 2.5 * med_h
    ]
    med_step = statistics.median(line_steps) if line_steps else med_h * 1.35

    def seg_breaks_before(si: int) -> bool:
        if si <= 0:
            return False
        sg = segments[si]
        prev_sg = segments[si - 1]
        first_txt = sg["tokens"][0]["text"].lstrip()
        prev_last_txt = prev_sg["tokens"][-1]["text"].rstrip()
        dy = sg["yc"] - prev_sg["yc"]
        is_head_break = bool(NEW_BLOCK_HEAD_RE.match(first_txt))
        if is_head_break:
            return True
        first_ch = first_alpha_char(first_txt)
        starts_lower = bool(first_ch and "a" <= first_ch <= "z")
        prev_ends_sent = bool(SENT_END_RE.search(prev_last_txt))
        # 若上一行未以句末标点结束且本行以小写词开头（如 1.8 倍行距的双倍行距阅读正文换行），只有遇到超大空白隔段（> 3.2 倍字高）才强行断开
        if not prev_ends_sent and starts_lower:
            return dy > 3.2 * med_h
        is_gap_break = dy > max(1.85 * med_step, 2.35 * med_h)
        is_para_indent = (
            dy > 0.6 * med_h
            and sg["x0"] - body_x0 >= 12.0
            and prev_sg["x1"] < body_x1 - 24.0
            and bool(re.match(r"^[A-Z“\"'\[([0-9]", first_txt))
        )
        return is_gap_break or is_para_indent

    new_w: list[list] = []
    new_s: list[str] = []
    cur_toks: list[str] = []
    cur_has_words = False

    def flush_sent():
        nonlocal cur_has_words
        if cur_toks and cur_has_words:
            new_s.append(" ".join(cur_toks))
            cur_toks.clear()
            cur_has_words = False

    for si, sg in enumerate(segments):
        if cur_toks and cur_has_words and seg_breaks_before(si):
            flush_sent()

        # 跨行连字符断词拼合：若上一行末尾以 `字母-` 结尾，且本行首以小写字母开头，拼回完整单词写入句子文本（词框仍保留两处）
        if cur_toks and sg["tokens"]:
            prev_last = cur_toks[-1]
            first_tok_txt = sg["tokens"][0]["text"]
            m_prev = re.search(r"([A-Za-z]{2,})-$", prev_last)
            m_next = re.match(r"^([a-z]{2,})(.*)$", first_tok_txt)
            if m_prev and m_next:
                p1, p2, rest = m_prev.group(1), m_next.group(1), m_next.group(2)
                joined_plain = f"{p1}{p2}"
                if p1.lower() not in COMPOUND_PREFIXES and PW.known(joined_plain, vocab):
                    cur_toks[-1] = prev_last[: m_prev.start(1)] + joined_plain + rest
                else:
                    cur_toks[-1] = prev_last + first_tok_txt
                sid_now = len(new_s)
                if sg["tokens"][0]["subs"]:
                    cur_has_words = True
                for sub in sg["tokens"][0]["subs"]:
                    new_w.append([sub[0], round(sub[1], 1), round(sub[2], 1), round(sub[3], 1), round(sub[4], 1), sid_now])
                last_piece = cur_toks[-1].split()[-1] if cur_toks[-1].split() else cur_toks[-1]
                # 检查拼合后是否句末
                next_tok_txt = sg["tokens"][1]["text"] if len(sg["tokens"]) > 1 else (segments[si + 1]["tokens"][0]["text"] if si + 1 < len(segments) and not seg_breaks_before(si + 1) else "")
                nxt_ch = first_alpha_char(next_tok_txt)
                is_lower_cont = bool(nxt_ch and "a" <= nxt_ch <= "z" and not next_tok_txt.lstrip().startswith(("e.g.", "i.e.")))
                if cur_has_words and SENT_END_RE.search(last_piece) and not ABBR_RE.match(last_piece) and not (last_piece.endswith(".") and is_lower_cont):
                    flush_sent()
                start_ti = 1
            else:
                start_ti = 0
        else:
            start_ti = 0

        for ti in range(start_ti, len(sg["tokens"])):
            tok = sg["tokens"][ti]
            txt = tok["text"]
            if ti > 0 and cur_toks and cur_has_words and re.match(r"^[A-O]\)(?![,，])", txt):
                flush_sent()
            sid_now = len(new_s)
            cur_toks.append(txt)
            if tok["subs"]:
                cur_has_words = True
            for sub in tok["subs"]:
                new_w.append([sub[0], round(sub[1], 1), round(sub[2], 1), round(sub[3], 1), round(sub[4], 1), sid_now])

            last_piece = txt.split()[-1] if txt.split() else txt
            if cur_has_words and SENT_END_RE.search(last_piece) and not ABBR_RE.match(last_piece):
                next_tok_txt = (
                    sg["tokens"][ti + 1]["text"]
                    if ti + 1 < len(sg["tokens"])
                    else (segments[si + 1]["tokens"][0]["text"] if si + 1 < len(segments) and not seg_breaks_before(si + 1) else "")
                )
                nxt_ch = first_alpha_char(next_tok_txt)
                # 英文正式句子绝不会以小写单词开头：句末标点后若同一句群紧跟小写单词（如逗号误识为句号 `. it requires`、引号对话 `"..." he said.`、缩写 `Ph.D. candidates`），保持同句不断开
                is_lower_cont = bool(nxt_ch and "a" <= nxt_ch <= "z" and not next_tok_txt.lstrip().startswith(("e.g.", "i.e.")))
                if is_lower_cont:
                    if last_piece.endswith(".") and not re.search(r"\.[A-Za-z]\.$|^(?:a|p)\.m\.$", last_piece, re.I) and re.search(r"[a-z]{2,}\.$", last_piece):
                        cur_toks[-1] = cur_toks[-1][:-1] + ","
                else:
                    flush_sent()

    if cur_toks:
        if cur_has_words:
            new_s.append(" ".join(cur_toks))
        elif new_s:
            new_s[-1] += " " + " ".join(cur_toks)

    return {"width": width, "height": height, "w": new_w, "s": new_s}


def reconstruct_existing_page(page_obj: dict, pdf_page, vocab: dict) -> dict:
    ws = page_obj["w"]
    old_ss = page_obj["s"]
    if len(ws) < 2:
        return page_obj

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

    raw_items: list[dict] = []
    for sid, s_text in enumerate(old_ss):
        sub_queue = list(by_sid.get(sid, []))
        if not sub_queue:
            continue
        pending_prefix: list[str] = []
        for raw_tok in s_text.split():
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
                    "subs": [list(t[:5]) for t in taken],
                })
            else:
                if raw_tok in pdf_num_boxes and pdf_num_boxes[raw_tok]:
                    bx0, by0, bx1, by1 = pdf_num_boxes[raw_tok].pop(0)
                    raw_items.append({"text": raw_tok, "x0": bx0, "y0": by0, "x1": bx1, "y1": by1, "subs": []})
                elif raw_items and re.fullmatch(r"[.,;:?!'”\"’)\]-]+", raw_tok):
                    raw_items[-1]["text"] += raw_tok
                else:
                    pending_prefix.append(raw_tok)
        if pending_prefix and raw_items:
            raw_items[-1]["text"] += " " + " ".join(pending_prefix)
        for rem in sub_queue:
            raw_items.append({"text": rem[0], "x0": rem[1], "y0": rem[2], "x1": rem[3], "y1": rem[4], "subs": [list(rem[:5])]})

    return assemble_from_raw_items(raw_items, page_obj["width"], page_obj["height"], vocab)


def _ocr_worker(args: tuple[str, int]) -> tuple[str, int, list[dict]]:
    pid, pg_no = args
    OCR_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    cf = OCR_CACHE_DIR / f"{pid}_p{pg_no}.json"
    if cf.exists():
        return pid, pg_no, json.loads(cf.read_text("utf-8"))
    doc = fitz.open(PDF_DIR / f"{pid}.pdf")
    lines = cet_ocr.ocr_page(doc[pg_no - 1])
    doc.close()
    cf.write_text(json.dumps(lines, ensure_ascii=False), "utf-8")
    return pid, pg_no, lines


def build_page_from_ocr_lines(lines: list[dict], width: float, height: float, vocab: dict) -> dict:
    raw_items: list[dict] = []
    for ln in lines:
        txt = clean_line_str(ln["text"])
        n = max(len(txt), 1)
        x0, y0, x1, y1 = ln["x0"], ln["y0"], ln["x1"], ln["y1"]
        for m in re.finditer(r"\S+", txt):
            tok_str = m.group(0)
            tx0 = x0 + (x1 - x0) * m.start() / n
            tx1 = x0 + (x1 - x0) * m.end() / n
            masked = OPTION_RE.sub(lambda mm: " " * len(mm.group()), tok_str)
            subs = []
            for wm in TOKEN_RE.finditer(masked):
                wx0 = tx0 + (tx1 - tx0) * wm.start() / max(len(tok_str), 1)
                wx1 = tx0 + (tx1 - tx0) * wm.end() / max(len(tok_str), 1)
                subs.append([wm.group(0), wx0, y0, wx1, y1])
            raw_items.append({"text": tok_str, "x0": tx0, "y0": y0, "x1": tx1, "y1": y1, "subs": subs})
    return assemble_from_raw_items(raw_items, width, height, vocab)


def build_page_from_extractor(ex: PW.Extractor, pdf_page, width: float, height: float, vocab: dict) -> dict:
    raw_items: list[dict] = []
    for tokens in ex.lines(pdf_page):
        if not tokens:
            continue
        # 将紧贴在单词前后的开闭标点并入同一个 space-separated 词项，便于句末标点识别和括号注音保留
        grouped: list[dict] = []
        for t in tokens:
            if not grouped:
                grouped.append({
                    "text": t["t"],
                    "x0": t["x0"],
                    "y0": t["y0"],
                    "x1": t["x1"],
                    "y1": t["y1"],
                    "subs": [[t["t"], t["x0"], t["y0"], t["x1"], t["y1"]]] if t["word"] else [],
                })
                continue
            prev = grouped[-1]
            # 无空格紧贴（标点如 `,` `.` `)` `(` `"` 或括号里的汉字）并入前一项（除非当前是独立新词且 sp=True）
            if not t["sp"] and (not t["word"] or not prev["subs"] and prev["text"] in PW.OPEN):
                prev["text"] += t["t"]
                prev["x1"] = max(prev["x1"], t["x1"])
                prev["y0"] = min(prev["y0"], t["y0"])
                prev["y1"] = max(prev["y1"], t["y1"])
                if t["word"]:
                    prev["subs"].append([t["t"], t["x0"], t["y0"], t["x1"], t["y1"]])
            elif t["t"] in PW.CLOSE:
                prev["text"] += t["t"]
                prev["x1"] = max(prev["x1"], t["x1"])
            else:
                grouped.append({
                    "text": t["t"],
                    "x0": t["x0"],
                    "y0": t["y0"],
                    "x1": t["x1"],
                    "y1": t["y1"],
                    "subs": [[t["t"], t["x0"], t["y0"], t["x1"], t["y1"]]] if t["word"] else [],
                })
        raw_items.extend(grouped)
    return assemble_from_raw_items(raw_items, width, height, vocab)


def should_translate_sentence(s: str) -> bool:
    sq = BT.HEADER.sub("", BT.squash(s))
    en_ws = BT.en_words(s)
    if len(en_ws) < 4 or any(p.search(sq) for p in BT.BOILER):
        return False
    # 允许句中带少量官方考纲中文括号释义（如 `taboo(禁忌)`），但过滤纯中文翻译题面与说明
    cjk_chars = len(BT.CJK.findall(s))
    if cjk_chars > 0:
        alpha_chars = sum(len(w) for w in en_ws)
        if cjk_chars > 12 or alpha_chars < cjk_chars * 3:
            return False
    return True


def is_cross_page_pair(prev_s: str, next_s: str) -> bool:
    a = prev_s.strip()
    b = next_s.strip()
    if not a or not b:
        return False
    if SENT_END_RE.search(a) and not ABBR_RE.match(a.split()[-1]):
        return False
    if NEW_BLOCK_HEAD_RE.match(b):
        return False
    # 排除题末选项或纯标题
    if len(BT.en_words(a)) < 1 or len(BT.en_words(b)) < 1:
        return False
    ch = first_alpha_char(b)
    if ch and "a" <= ch <= "z":
        return True
    # 上页以介词/冠词/连词/系动词/逗号破折号结尾，下页也是正文延续
    last_w = a.split()[-1].lower().rstrip(",;—-")
    if a.endswith((",", "—", "-")) or last_w in {
        "the", "a", "an", "to", "of", "in", "on", "for", "with", "by", "from", "as", "at",
        "into", "between", "through", "about", "over", "after", "before", "under", "without",
        "and", "or", "but", "that", "which", "who", "whose", "where", "when", "while", "because",
        "if", "unless", "although", "though", "than", "is", "are", "was", "were", "be", "been",
        "has", "have", "had", "can", "could", "will", "would", "should", "may", "might", "must",
        "their", "his", "her", "its", "our", "your", "this", "these", "those", "such", "more", "most",
    }:
        return True
    return False


def cmd_apply():
    vocab = PW.load_vocab()
    pool = json.loads(POOL_PATH.read_text("utf-8")) if POOL_PATH.exists() else {}

    # 1. 并行执行 30 页损坏页 OCR
    ocr_tasks = [(pid, pg_no) for pid, pgs in OCR_REBUILD_PAGES.items() for pg_no in pgs]
    ocr_results: dict[tuple[str, int], list[dict]] = {}
    print(f"[1/5] 正在并行重识 {len(ocr_tasks)} 页底层乱码/叠影扫描页...")
    with ProcessPoolExecutor(max_workers=min(6, os.cpu_count() or 4)) as pool_exec:
        for pid, pg_no, lines in pool_exec.map(_ocr_worker, ocr_tasks):
            ocr_results[(pid, pg_no)] = lines
    print(f"      完成 {len(ocr_results)} 页本地 PP-OCRv4 识别。")

    # 2 & 3. 遍历全部 155 套试卷重建/清洗
    print("[2/5] 正在重组字距散裂卷并清洗全库 155 套试卷...")
    align_needed_pids: set[str] = set()
    changed_papers = 0
    changed_pages = 0
    inherited_trans = 0
    updated_explains = 0
    need_jobs: dict[str, str] = {}

    for wf in sorted(PDF_DIR.glob("*.words.json")):
        pid = wf.name[: -len(".words.json")]
        wdata = json.loads(wf.read_text("utf-8"))
        pdf_p = PDF_DIR / f"{pid}.pdf"
        doc = fitz.open(pdf_p) if pdf_p.exists() else None

        tp = TRANS_DIR / f"{pid}.json"
        tobj = json.loads(tp.read_text("utf-8")) if tp.exists() else None
        tsents = tobj["sentences"] if tobj else {}

        ex = None
        if pid in KERNING_REBUILD_PAGES and doc is not None:
            k_pgs = KERNING_REBUILD_PAGES[pid]
            cal_pages = [doc[i] for i in range(len(doc)) if (k_pgs is None or (i + 1) in k_pgs)]
            ex = PW.Extractor(doc, vocab)
            ex.calibrate(cal_pages)

        paper_changed_pages: set[int] = set()
        old_bags_by_page: dict[int, list[tuple[Counter, str]]] = {}

        for pi, pg in enumerate(wdata["pages"]):
            pg_no = pi + 1
            old_bags = []
            for os_txt in pg["s"]:
                ok = trans_key(os_txt)
                zh = tsents.get(ok) or (pool.get(ok, {}).get("zh") if isinstance(pool.get(ok), dict) else pool.get(ok))
                if zh:
                    bag = Counter(w.lower() for w in TOKEN_RE.findall(os_txt))
                    if len(bag) >= 3:
                        old_bags.append((bag, zh))

            pdf_page = doc[pi] if doc and pi < len(doc) else None
            if (pid, pg_no) in ocr_results:
                new_pg = build_page_from_ocr_lines(ocr_results[(pid, pg_no)], pg["width"], pg["height"], vocab)
                align_needed_pids.add(pid)
            elif ex is not None and (KERNING_REBUILD_PAGES[pid] is None or pg_no in KERNING_REBUILD_PAGES[pid]):
                new_pg = build_page_from_extractor(ex, pdf_page, pg["width"], pg["height"], vocab)
                align_needed_pids.add(pid)
            else:
                new_pg = reconstruct_existing_page(pg, pdf_page, vocab)

            if new_pg["w"] != pg["w"] or new_pg["s"] != pg["s"]:
                wdata["pages"][pi] = new_pg
                paper_changed_pages.add(pg_no)
                old_bags_by_page[pi] = old_bags
                changed_pages += 1

        if doc:
            doc.close()

        if paper_changed_pages:
            changed_papers += 1
            wf.write_text(json.dumps(wdata, ensure_ascii=False, separators=(",", ":")), "utf-8")

        # 同步收集该卷所有应有译文的句子（含官方括号注音句 + 跨页拼接完整句）
        if tobj is not None:
            t_changed = False
            candidate_sents: list[tuple[int, str]] = []
            pages_list = wdata["pages"]
            for pi0, pg0 in enumerate(pages_list):
                for s0 in pg0["s"]:
                    candidate_sents.append((pi0, s0))
                # 跨页句拼接译文预备
                if pi0 + 1 < len(pages_list) and pg0["s"] and pages_list[pi0 + 1]["s"]:
                    tail_s = pg0["s"][-1]
                    head_s = pages_list[pi0 + 1]["s"][0]
                    if is_cross_page_pair(tail_s, head_s):
                        if tail_s.endswith("-"):
                            m1 = re.search(r"([A-Za-z]{2,})-$", tail_s)
                            m2 = re.match(r"^([a-z]{2,})(.*)$", head_s)
                            if m1 and m2 and m1.group(1).lower() not in COMPOUND_PREFIXES and PW.known(m1.group(1) + m2.group(1), vocab):
                                stitched = tail_s[: m1.start(1)] + m1.group(1) + m2.group(1) + m2.group(2)
                            else:
                                stitched = tail_s + head_s
                        else:
                            stitched = f"{tail_s} {head_s}"
                        candidate_sents.append((pi0, stitched))

            for pi0, ns_txt in candidate_sents:
                if not should_translate_sentence(ns_txt):
                    continue
                nk = trans_key(ns_txt)
                if nk in tsents:
                    continue
                if nk in pool:
                    p_val = pool[nk]
                    tsents[nk] = p_val["zh"] if isinstance(p_val, dict) else p_val
                    t_changed = True
                    continue
                old_bags = old_bags_by_page.get(pi0, [])
                if old_bags:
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
                        continue
                need_jobs[nk] = ns_txt

            if t_changed:
                tp.write_text(json.dumps(tobj, ensure_ascii=False, separators=(",", ":")), "utf-8")

    # 4. 对重识/重组词框的试卷运行 216dpi 墨迹像素对齐
    print(f"[3/5] 正在对 {len(align_needed_pids)} 套重建词框试卷执行 216dpi 墨迹精对齐...")
    with ProcessPoolExecutor(max_workers=min(6, os.cpu_count() or 4)) as pool_exec:
        for pid, did_change, p_chg, s_app, w_chg, _ in pool_exec.map(PWA.process_paper, [(p, True) for p in sorted(align_needed_pids)]):
            if did_change:
                print(f"      对齐 {pid}: {p_chg} 页, {w_chg} 词贴合墨迹")

    # 5. 全量重校准 explain/<id>.json 的 locate.words 区间
    print("[4/5] 正在同步校准全库 explain/*.json 原文引用词序号...")
    for ep in sorted(EXPLAIN_DIR.glob("*.json")):
        pid = ep.stem
        wf = PDF_DIR / f"{pid}.words.json"
        if not wf.exists():
            continue
        wdata = json.loads(wf.read_text("utf-8"))
        edata = json.loads(ep.read_text("utf-8"))
        e_changed = False
        for q in (edata.get("questions") or {}).values():
            fl = q.get("fields") or {}
            loc = fl.get("locate") or {}
            quote = loc.get("quote")
            pg_no = loc.get("page")
            if quote and (loc.get("words") or pg_no is not None):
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
        f"[5/5] ✅ 深度修复完成：{changed_papers} 套试卷（{changed_pages} 页）更新；"
        f"自动继承句译 {inherited_trans} 条；校准解析定位 {updated_explains} 套；"
        f"待补译新句/括号注音句/跨页句共 {len(need_jobs)} 条 → {JOBS_OUT}"
    )


def cmd_merge_trans():
    if not DONE_OUT.exists():
        sys.exit(f"找不到 {DONE_OUT}")
    vocab = PW.load_vocab()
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
        pages_list = wdata["pages"]
        for pi0, pg in enumerate(pages_list):
            sents_to_check = list(pg["s"])
            if pi0 + 1 < len(pages_list) and pg["s"] and pages_list[pi0 + 1]["s"]:
                tail_s, head_s = pg["s"][-1], pages_list[pi0 + 1]["s"][0]
                if is_cross_page_pair(tail_s, head_s):
                    if tail_s.endswith("-"):
                        m1 = re.search(r"([A-Za-z]{2,})-$", tail_s)
                        m2 = re.match(r"^([a-z]{2,})(.*)$", head_s)
                        if m1 and m2 and m1.group(1).lower() not in COMPOUND_PREFIXES and PW.known(m1.group(1) + m2.group(1), vocab):
                            sents_to_check.append(tail_s[: m1.start(1)] + m1.group(1) + m2.group(1) + m2.group(2))
                        else:
                            sents_to_check.append(tail_s + head_s)
                    else:
                        sents_to_check.append(f"{tail_s} {head_s}")
            for s in sents_to_check:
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
