"""批量导入考研英语真题：只取题目、选项和选择题答案，不带第三方解析、参考译文和范文。

来源，放在 data/raw/kaoyan/：
  lz/<exam>-<年份>.json、lz/assets/*.jpg  GitHub LIziak112/structured-kaoyan-english 的结构化题目（题目数据声明可自由使用）
  pdf/kaoyan1-<年份>.pdf                  GitHub Destinnnnn/kaoyan-english-1-2005-2026 转载的英语一原卷
英语一用原卷 PDF；英语二没有原卷 PDF，按题目排成 A4 卷面（数字原卷）。
输出 public/papers/<exam>-<年份>.json 和 public/papers/pdf/<exam>-<年份>.pdf / .words.json，之后运行 npm run check:papers
依赖：pip install pymupdf
用法：python3 scripts/import_kaoyan_lz.py kaoyan1 2005-2025      （2019 年英一已有带解析的版本，默认跳过，要覆盖加 --force）
"""

import html
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

import fitz

sys.path.insert(0, str(Path(__file__).resolve().parent))
from import_kaoyan import TOKEN  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data/raw/kaoyan"
OUT = ROOT / "public/papers"
CHROME = (
    shutil.which("google-chrome")
    or shutil.which("chromium")
    or shutil.which("chrome")
    or next(
        (
            p
            for p in [
                r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            ]
            if Path(p).exists()
        ),
        "google-chrome",
    )
)
WATERMARK = re.compile(r"公众号|微信|淘宝|掌柜|旺旺|QQ")
NAMES = {"kaoyan1": "英语（一）", "kaoyan2": "英语（二）"}
DIGIT = str.maketrans({"l": "1", "I": "1", "|": "1", "O": "0", "o": "0"})


def clean_text(t):
    return re.sub(r"[ \t]*\n[ \t]*", " ", t or "").strip()


def plain(t):
    """去掉 <u> 等标记，换行并成空格"""
    return clean_text(re.sub(r"</?u>", "", t or ""))


# ---------- 卷面 PDF ----------

# 这几份扫描件自带的 OCR 文字层坐标颠倒、错字多，丢掉后用 tesseract 重新识别
OCR_REDO = {"kaoyan1-2021"}


def reocr(doc, dst):
    tmp = ROOT / "data/cache/kaoyan/ocr"
    tmp.mkdir(parents=True, exist_ok=True)
    if shutil.which("tesseract"):
        out = fitz.open()
        for p in doc:
            img = tmp / f"{dst.stem}-{p.number}.jpg"
            p.get_pixmap(dpi=200, colorspace=fitz.csGRAY).save(img, jpg_quality=75)
            subprocess.run(["tesseract", str(img), str(img.with_suffix("")), "--dpi", "200", "-l", "eng", "pdf"], check=True, capture_output=True)
            out.insert_pdf(fitz.open(img.with_suffix(".pdf")))
        return out
    from rapidocr_onnxruntime import RapidOCR

    engine = RapidOCR()
    out = fitz.open()
    scale = 200.0 / 72.0
    for p in doc:
        # 先把带旋转的扫描页展平渲染成正向灰度图，再叠加隐形英文文字层供 page_words / locate 使用
        rot = p.rotation
        pix = p.get_pixmap(dpi=200, colorspace=fitz.csGRAY)
        img = tmp / f"{dst.stem}-{p.number}.jpg"
        pix.save(img, jpg_quality=78)
        pw, ph = pix.width / scale, pix.height / scale
        np_ = out.new_page(width=pw, height=ph)
        np_.insert_image(np_.rect, filename=str(img))
        res, _ = engine(str(img))
        for box, txt, _score in res or []:
            if not txt or not txt.strip():
                continue
            xs = [pt[0] / scale for pt in box]
            ys = [pt[1] / scale for pt in box]
            x0, y0, x1, y1 = min(xs), min(ys), max(xs), max(ys)
            norm_txt = re.sub(r"^([(（]?[0-9lIO|]{1,2}[)）]?[.．、])\s*(?=\S)", r"\1 ", txt.strip())
            norm_txt = re.sub(r"([(（][0-9lIO|]{1,2}[)）])(?=\S)", r"\1 ", norm_txt)
            tokens = norm_txt.split()
            if not tokens:
                continue
            tot_c = sum(len(t) for t in tokens) + max(0, len(tokens) - 1)
            cur_x = x0
            fsz = max(6.0, min(14.0, (y1 - y0) * 0.82))
            for tok in tokens:
                tw = (x1 - x0) * (len(tok) / max(1, tot_c))
                np_.insert_text((cur_x, y1 - (y1 - y0) * 0.16), tok + " ", fontsize=fsz, fontname="Times-Roman", render_mode=3)
                cur_x += tw + (x1 - x0) * (1.0 / max(1, tot_c))
    return out


def clean_pdf(src, dst):
    """整行盖掉转载者加的公众号、网店水印"""
    doc = fitz.open(src)
    hits = 0
    for page in doc:
        for b in page.get_text("dict")["blocks"]:
            for ln in b.get("lines", []):
                t = "".join(sp["text"] for sp in ln["spans"])
                if WATERMARK.search(t) and re.search(r"[\u4e00-\u9fff]", t):
                    y0, y1 = ln["bbox"][1], ln["bbox"][3]
                    page.add_redact_annot(fitz.Rect(0, y0 - 2, page.rect.width, y1 + 2), fill=(1, 1, 1))
                    hits += 1
        page.apply_redactions(images=fitz.PDF_REDACT_IMAGE_PIXELS)
    if Path(dst).stem in OCR_REDO:
        doc = reocr(doc, Path(dst))
    if any(p.rotation for p in doc):
        # 扫描件有的页带 /Rotate，文字层坐标没转过来：把旋转烧进页面
        flat = fitz.open()
        for p in doc:
            np_ = flat.new_page(width=p.rect.width, height=p.rect.height)
            np_.show_pdf_page(np_.rect, doc, p.number, rotate=-p.rotation)
        doc = flat
    doc.save(dst, garbage=4, deflate=True)
    return fitz.open(dst), hits


def typeset_pdf(paper_html, dst):
    """用无头 Chrome 把题面 HTML 排成 A4 卷面，再印页码"""
    css = """
    @page {size: A4; margin: 18mm 20mm 20mm 20mm;}
    body {font-family: "Times New Roman", "Liberation Serif", "Noto Serif CJK SC", serif; font-size: 11pt; line-height: 1.5;}
    h1 {font-family: "Noto Serif CJK SC", serif; font-size: 15pt; text-align: center; margin: 0 0 8pt 0;}
    h2 {font-size: 13pt; text-align: center; margin: 14pt 0 4pt 0;}
    h3 {font-size: 11.5pt; margin: 10pt 0 2pt 0; break-after: avoid;}
    p {margin: 0 0 4pt 0; text-align: justify;}
    .dir {font-style: italic;}
    .q {margin: 6pt 0 1pt 0; break-after: avoid;}
    .o {margin: 0 0 0 18pt;}
    img {width: 380pt;}
    """
    tmp = ROOT / "data/cache/kaoyan"
    tmp.mkdir(parents=True, exist_ok=True)
    page = tmp / f"{dst.stem}.html"
    page.write_text(f"<!doctype html><meta charset='utf-8'><style>{css}</style>{paper_html}", "utf-8")
    subprocess.run([CHROME, "--headless", "--disable-gpu", "--no-pdf-header-footer", f"--print-to-pdf={dst}", page.as_uri()],
                   check=True, capture_output=True)
    doc = fitz.open(dst)
    for i, pg in enumerate(doc):
        pg.insert_text((pg.rect.width / 2 - 10, pg.rect.height - 28), f"- {i + 1} -", fontsize=9, fontname="Times-Roman")
    doc.saveIncr()
    return doc


def digital_html(exam, year, src, sections):
    """英语二的题面：题号写成行首的 "21."，完形空位写成 __1__，方便定位"""
    e = html.escape
    out = [f"<h1>{year} 年全国硕士研究生招生考试{NAMES[exam]}试题</h1>"]
    flat = iter([(s, g) for s in sections for g in s["groups"]])
    for raw in src["sections"]:
        title = raw["title"].split(" — ")
        if f"<h2>{e(title[0])}</h2>" not in out:
            out.append(f"<h2>{e(title[0])}</h2>")
        if len(title) > 1:
            out.append(f"<h3>{e(title[1])}</h3>")
        if raw.get("instructions"):
            out.append(f"<p class='dir'><b>Directions:</b> {e(clean_text(raw['instructions']))}</p>")
        for rg in raw["groups"]:
            s, g = next(flat)
            if g.get("title") and s["kind"] != "writing":
                out.append(f"<h3>{e(g['title'])}</h3>")
            for para in rg.get("passage") or []:
                t = e(plain(para))
                if s["kind"] == "cloze":
                    t = re.sub(r"\{\{(\d+)\}\}", r"<u>__\1__</u>", t)
                elif re.fullmatch(r"\{\{(\d+)\}\}", t):
                    t = re.sub(r"\{\{(\d+)\}\}", r"<b>\1.</b> ____________", t)
                out.append(f"<p>{t}</p>")
            for q, rq in zip(g["questions"], rg["questions"]):
                n = q["number"]
                if s["kind"] == "cloze":
                    opts = "  ".join(f"[{o['key']}] {e(o['text'])}" for o in q["options"])
                    out.append(f"<p class='q'>{n}. {opts}</p>")
                elif s["kind"] == "order":
                    if rq.get("stem"):
                        out.append(f"<p class='q'>{n}. {e(plain(rq['stem']))}</p>")
                elif s["kind"] == "translation":
                    out.insert(len(out) - len(rg.get("passage") or []), f"<p class='q'><b>{n}.</b></p>")
                elif s["kind"] == "writing":
                    stem = e(re.sub(r"^\s*\d+\s*\.?\s*", "", rq.get("stem", ""))).replace("\n", "<br/>")
                    out.append(f"<p class='q'>{n}. <b>Directions:</b><br/>{stem}</p>")
                    for im in rg.get("images") or []:
                        out.append(f"<p><img src='{(RAW / 'lz' / im).as_uri()}'/></p>")
                else:
                    out.append(f"<p class='q'>{n}. {e(q.get('stem', ''))}</p>")
                    for o in q.get("options", []):
                        out.append(f"<p class='o'>[{o['key']}] {e(o['text'])}</p>")
            if s["kind"] == "order" and not any("{{" in x for x in rg.get("passage") or []) and not any(q.get("stem") for q in rg["questions"]):
                out.append("<p class='q'>" + "&emsp;&emsp;".join(f"{q['number']}. ________" for q in g["questions"]) + "</p>")
            if s["kind"] == "order" and rg.get("options"):
                for k, v in rg["options"].items():
                    out.append(f"<p class='o'>[{k}] {e(plain(v))}</p>")
    return "\n".join(out)


# ---------- 定位题号 ----------

def line_words(page, flip=False):
    """一页的词，按行排好：同一行的 y 中线相差不到半个字高。扫描件 OCR 层的块顺序不可靠，不用它"""
    h = page.rect.height
    ws = [(w[0], h - w[3], w[2], h - w[1], w[4]) if flip else w[:5] for w in page.get_text("words")]
    lines = []
    for w in sorted(ws, key=lambda w: (w[1] + w[3]) / 2):
        yc, hh = (w[1] + w[3]) / 2, w[3] - w[1]
        if lines and abs(yc - lines[-1][0]) < max(hh, 4) * 0.5:
            lines[-1][1].append(w)
        else:
            lines.append([yc, [w]])
    return [sorted(lw, key=lambda w: w[0]) for _, lw in lines]


def page_words(page, flip=False):
    """和 import_kaoyan.page_words 一样的输出，只是按 line_words 的顺序取词"""
    words, sentences, cur = [], [], []
    for line in line_words(page, flip):
        for x0, y0, x1, y1, text in line:
            cur.append(text)
            masked = re.sub(r"\[[A-G]\]", lambda m: " " * len(m.group()), text)
            for m in TOKEN.finditer(masked):
                a = x0 + (x1 - x0) * m.start() / len(text)
                b = x0 + (x1 - x0) * m.end() / len(text)
                words.append([m.group(), round(a, 1), round(y0, 1), round(b, 1), round(y1, 1), len(sentences)])
            if re.search(r"[.?!][”\"’)]?$", text) and not re.fullmatch(r"\d+\.|Mr\.|Dr\.|U\.S\.", text):
                sentences.append(" ".join(cur))
                cur = []
    if cur:
        sentences.append(" ".join(cur))
    return {"width": round(page.rect.width, 1), "height": round(page.rect.height, 1), "w": words, "s": sentences}


def all_words(doc, flip=False):
    out = []
    for pi, page in enumerate(doc):
        for li, line in enumerate(line_words(page, flip)):
            for wn, w in enumerate(line):
                out.append((pi + 1, w[:4], w[4], (pi, li), wn))
    return out


def num_of(t):
    t = t.translate(DIGIT).strip("_()（）.．、,，:;")
    return int(t) if t.isdigit() else None


def locate(doc, groups, flip=False):
    """按题号顺序在卷面上找题号：先找行首的 "21." "(46)" 这类，找不到再找任意位置的题号，
    再找不到就用题干开头几个词。每题都在上一题之后找"""
    words = all_words(doc, flip)
    line_start = {}
    for i, w in enumerate(words):
        line_start.setdefault(w[3], i)
    pos, blanks = {}, {}
    cur = 0

    def find(n, i0, head_only, strict):
        for i in range(i0, len(words)):
            pg, box, t, line, wn = words[i]
            if head_only and line_start[line] != i:
                continue
            m = re.match(r"^[(（]?([0-9lIO|]{1,2})[)）]?[.．、,，)）]?(\[?[A-D]\]?.*)?$", t)
            if strict and not m:
                continue
            nxt = words[i + 1][2] if i + 1 < len(words) and words[i + 1][3] == line else ""
            if re.search(r"[-–—~]$", t) or re.match(r"[-–—~]", nxt):
                continue  # 说明里的 "Questions 41-45"
            core = m.group(1) if m else t
            if num_of(core) == n:
                cut = box[2] if not (m and m.group(2)) else box[0] + (box[2] - box[0]) * (len(t) - len(m.group(2))) / len(t)
                return i, (pg, [round(box[0], 1), round(box[1], 1), round(cut, 1), round(box[3], 1)])
            # "5 1." 被 OCR 拆成两个词
            if i + 1 < len(words) and words[i + 1][3] == line and t.isdigit() and num_of(t + words[i + 1][2]) == n:
                b2 = words[i + 1][1]
                return i + 1, (pg, [round(box[0], 1), round(box[1], 1), round(b2[2], 1), round(box[3], 1)])
        return None

    def find_text(stem, i0):
        toks = re.findall(r"[A-Za-z']+", stem)[:4]
        if len(toks) < 2:
            return None
        for i in range(i0, len(words) - len(toks)):
            if all(re.sub(r"[^A-Za-z']", "", words[i + k][2]).lower() == toks[k].lower() for k in range(len(toks))):
                pg, box = words[i][0], words[i][1]
                return i, (pg, [round(box[0] - 16, 1), round(box[1], 1), round(box[0] - 2, 1), round(box[3], 1)])
        return None

    def is_opt(i):
        t = words[i][2]
        nxt = words[i + 1][2] if i + 1 < len(words) and words[i + 1][3] == words[i][3] else ""
        return bool(re.search(r"\[?A\]|^A[.)]", t + " " + nxt))

    for kind, qs in groups:
        # 新题型、英一翻译从 "Part B" / "Part C" 标题行之后找，免得认到上一部分文章里的数字
        part = {"order": "B", "translation": "C"}.get(kind)
        if part:
            k = next((i for i in range(cur, len(words)) if line_start[words[i][3]] == i
                      and re.match(rf"^Part\s*{part}\b", " ".join(w[2] for w in words[i:i + 3] if w[3] == words[i][3]))), None)
            if k is not None:
                cur = k
        if kind == "cloze":
            # 选项从行首的 "1. [A]" 开始；空位只在这之前、文章里找
            opt = next((i for i in range(cur, len(words)) if line_start[words[i][3]] == i and num_of(words[i][2]) == qs[0]["number"] and is_opt(i)), None)
            j = cur
            for q in qs:
                for i in range(j, opt or len(words)):
                    t = words[i][2]
                    if num_of(t) == q["number"] and ("_" in t or re.fullmatch(r"[0-9lIO]{1,2}", t)):
                        pg, box = words[i][0], words[i][1]
                        blanks[q["number"]] = (pg, [round(v, 1) for v in box])
                        j = i + 1
                        break
            if opt is not None:
                cur = opt
        for q in qs:
            n = q["number"]
            hit = None
            first = re.findall(r"[A-Za-z']+", q.get("stem") or "")[:1]
            if first and kind == "reading":
                # 行首题号后面紧跟题干第一个词，才是这道题（防止文章里以数字开头的段落）
                i = cur
                while (h := find(n, i, True, True)):
                    k = h[0] + 1
                    if k < len(words) and re.sub(r"[^A-Za-z']", "", words[k][2]).lower() == first[0].lower():
                        hit = h
                        break
                    i = h[0] + 1
            hit = hit or find(n, cur, True, True) or find(n, cur, False, True)
            if not hit and q.get("stem"):
                hit = find_text(q["stem"], cur)
            if hit:
                cur = hit[0] + 1
                pos[n] = hit[1]
        if kind == "order" and any(q["number"] not in pos for q in qs):
            # 新题型的题号印在图片方框里、文字层没有：排在说明里 "41-45" 那行下面
            span = re.compile(rf"{qs[0]['number']}\s*[-–—~]\s*{qs[-1]['number']}")
            lines = {}
            for w in words:
                lines.setdefault(w[3], []).append(w)
            at = next((ws[-1] for ws in lines.values() if span.search(" ".join(w[2] for w in ws))), None)
            if at:
                pg, box = at[0], at[1]
                for i, q in enumerate(qs):
                    if q["number"] not in pos:
                        x = 60 + 34 * i
                        pos[q["number"]] = (pg, [x, round(box[3] + 6, 1), x + 14, round(box[3] + 18, 1)])
    return pos, blanks


def heading_anchor(words, page, y, floor=(0, 0)):
    """部分的起点：第一道题往上最近的 "Part X" / "Section X" 标题行；紧挨着上面还有 Section 标题就用它。
    专项训练从这里截取原卷，文章和说明才不会被切掉"""
    lines = {}
    for w in words:
        lines.setdefault(w[3], []).append(w)
    above = [ws for ws in lines.values() if floor < (ws[0][0], ws[0][1][1]) < (page, y - 1)]
    above.sort(key=lambda ws: (ws[0][0], ws[0][1][1]))
    head = lambda ws: re.match(r"^(Section\b|Part\s*[A-C]\b)", " ".join(w[2] for w in ws))
    for i in range(len(above) - 1, -1, -1):
        if head(above[i]):
            for j in range(i - 1, max(i - 5, -1), -1):
                if re.match(r"^Section\b", " ".join(w[2] for w in above[j])):
                    i = j
                    break
            ws = above[i]
            return {"page": ws[0][0], "box": [round(min(w[1][0] for w in ws), 1), round(min(w[1][1] for w in ws), 1),
                                               round(max(w[1][2] for w in ws), 1), round(max(w[1][3] for w in ws), 1)]}
    return None


# ---------- 题目数据 ----------

PART_B = {"gap_fill", "ordering", "heading_matching", "matching"}


def to_sections(exam, src):
    """LIziak 的结构 → CETPath 的 sections；只留题目、选项和选择题答案"""
    secs = []
    for raw in src["sections"]:
        title = raw["title"].split(" — ")
        m = re.match(r"(Section [IV]+)\s+(.*)", title[0])
        part, name = (m.group(1), m.group(2)) if m else (title[0], "")
        sub = title[1] if len(title) > 1 else None
        gtypes = [g.get("type") or "reading" for g in raw["groups"]]
        if gtypes[0] == "cloze":
            kind = "cloze"
        elif gtypes[0] in PART_B:
            kind = "order"
        elif gtypes[0].startswith("translation"):
            kind = "translation"
        elif gtypes[0] == "writing":
            kind = "writing"
        else:
            kind = "reading"
        if kind == "writing" and secs and secs[-1]["kind"] == "writing":
            sec = secs[-1]
        else:
            sid = {"cloze": "s1", "reading": "s2", "order": "s2b", "translation": "s2c" if exam == "kaoyan1" else "s3", "writing": "s3" if exam == "kaoyan1" else "s4"}[kind]
            sec = {"id": sid, "part": part, "title": name, **({"subtitle": sub} if sub and kind != "writing" else {}), "kind": kind}
            if raw.get("instructions"):
                sec["directions"] = clean_text(re.sub(r"^(Part [ABC]\s*)?Directions\s*[:;：]?\s*", "", raw["instructions"].strip()))
            sec["groups"] = []
            secs.append(sec)
        for gi, g in enumerate(raw["groups"]):
            gid = {"cloze": "s1g1", "reading": f"t{len(sec['groups']) + 1}", "order": "pb", "translation": "pc", "writing": f"w{len(sec['groups']) + 1}"}[kind]
            grp = {"id": gid}
            if kind == "writing":
                grp["title"] = sub or f"Part {'AB'[len(sec['groups'])]}"
            elif g.get("title"):
                grp["title"] = g["title"]
            elif kind == "reading":
                grp["title"] = f"Text {len(sec['groups']) + 1}"
            paras = [clean_text(p) for p in g.get("passage") or []]
            if kind == "translation":
                k = iter(q["number"] for q in g["questions"])
                fixed = []
                for p in paras:
                    p = re.sub(r"\(\s*\d+\s*\)\s*(?=<u>)", "", p)
                    p = re.sub(r"<u>(.*?)</u>", lambda mm: f"[[{next(k, '?')}|{mm.group(1).strip()}]]", p)
                    fixed.append(p)
                paras = fixed
            else:
                paras = [plain(p) for p in paras]
            if paras:
                grp["passage"] = {"paragraphs": paras}
            if kind == "order":
                grp["sequence"] = [str(q["number"]) for q in g["questions"]]
            qs = []
            for q in g["questions"]:
                n = int(q["number"])
                item = {"id": f"q{n}", "number": n}
                stem = q.get("stem")
                if kind == "writing" and stem:
                    stem = re.sub(r"^\s*\d+\s*[.,，]?\s*(Directions\s*[:;：]\s*)?", "", stem).strip()
                if stem:
                    item["stem"] = plain(stem) if kind != "writing" else stem
                if kind == "writing":
                    item["label"] = "作文"
                if kind == "translation":
                    item["label"] = "翻译"
                opts = q.get("options") or (g.get("options") if kind == "order" else None)
                if not opts and kind == "order" and all(str(x.get("answer", "")).strip() in ("T", "F") for x in g["questions"]):
                    opts = {"T": "True", "F": "False"}  # 判断正误题：T / F 只写在说明里
                if opts:
                    item["options"] = [{"key": k2, "text": "" if kind == "order" else plain(v)} for k2, v in opts.items()]
                    item["answer"] = str(q.get("answer", "")).strip()[:1]
                qs.append(item)
            grp["questions"] = qs
            sec["groups"].append(grp)
    return secs


def build(exam, year, force=False):
    pid = f"{exam}-{year}"
    if pid == "kaoyan1-2019" and not force:
        print(pid, "已有带解析的版本，跳过")
        return
    src = json.loads((RAW / f"lz/{pid}.json").read_text("utf-8"))
    sections = to_sections(exam, src)
    pdf_dir = OUT / "pdf"
    pdf_dir.mkdir(parents=True, exist_ok=True)
    if exam == "kaoyan1":
        doc, wm = clean_pdf(RAW / f"pdf/{pid}.pdf", pdf_dir / f"{pid}.pdf")
        note = "原卷 PDF 来自网络转载，已去掉水印；题目和答案来自 structured-kaoyan-english，不含第三方解析。"
    else:
        doc, wm = typeset_pdf(digital_html(exam, year, src, sections), pdf_dir / f"{pid}.pdf"), 0
        note = "没有原卷 PDF，按真题题面排成的数字原卷；题目和答案来自 structured-kaoyan-english，不含第三方解析。"
    flip = False
    pages = [page_words(p, flip) for p in doc]
    (pdf_dir / f"{pid}.words.json").write_text(json.dumps({"pages": pages}, ensure_ascii=False, separators=(",", ":")), "utf-8")

    groups = [(s["kind"], [q for g in s["groups"] for q in g["questions"]]) for s in sections]
    pos, blanks = locate(doc, groups, flip)
    words = all_words(doc, flip)
    missing = []
    floor = (0, 0)
    for s in sections:
        for g in s["groups"]:
            for q in g["questions"]:
                if q["number"] in pos:
                    q["page"], q["box"] = pos[q["number"]][0], pos[q["number"]][1]
                else:
                    missing.append(q["number"])
                if s["kind"] == "cloze" and q["number"] in blanks:
                    q["blank"] = {"page": blanks[q["number"]][0], "box": blanks[q["number"]][1]}
        first = next((q for g in s["groups"] for q in g["questions"] if q.get("page")), None)
        if first:
            s["anchor"] = heading_anchor(words, first["page"], first["box"][1], floor) or {"page": first["page"], "box": first["box"]}
        placed = [q for g in s["groups"] for q in g["questions"] if q.get("page")]
        if placed:
            floor = (placed[-1]["page"], placed[-1]["box"][1])
    paper = {
        "id": pid,
        "exam": exam,
        "year": year,
        "title": f"{year} 年考研{NAMES[exam]}",
        "heading": f"{year} 年全国硕士研究生招生考试{NAMES[exam]}试题",
        "label": "真题",
        "note": note,
        "pdf": {"src": f"/papers/pdf/{pid}.pdf", "words": f"/papers/pdf/{pid}.words.json"},
        "durationMinutes": 180,
        "sections": sections,
    }
    (OUT / f"{pid}.json").write_text(json.dumps(paper, ensure_ascii=False, indent=1), "utf-8")
    nq = sum(len(g["questions"]) for s in sections for g in s["groups"])
    print(pid, f"{nq} 题", f"{len(doc)} 页", f"水印 {wm} 处", f"空位 {len(blanks)}", "未定位", missing or "无")


if __name__ == "__main__":
    exam, span = sys.argv[1], sys.argv[2]
    a, _, b = span.partition("-")
    for y in range(int(a), int(b or a) + 1):
        build(exam, y, force="--force" in sys.argv)
