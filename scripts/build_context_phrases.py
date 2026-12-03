"""短语语境释义层离线预生成工具：
  - 四六级 / 考研：public/papers/phrases/<id>.json
  - 雅思（--ielts）：public/ielts/phrases/<id>.json

格式与句子译文层（public/papers/trans/<id>.json）一致，用 trans_key() 按句子索引：
  {
    "id": "kaoyan1-2019",
    "by": "ai",
    "version": 1,
    "phrases": {
      "<sentenceKey>": {
        "run on": "靠……运转",
        "well off": "远远偏离"
      }
    }
  }

所有已生成的语境释义统一存入去重总库 data/cache/phrases/pool.json（跨卷同句同短语只生成一次）：
  { "<sentenceKey>\t<normPhrase>": { "en": "...", "phrase": "...", "zh": "..." } }

用法：
  python -I scripts/build_context_phrases.py status [id ...] [--core] [--ielts]
  python -I scripts/build_context_phrases.py todo DIR [id ...] [--core] [--ielts] [--chunk 120] [--only-multi]
  python -I scripts/build_context_phrases.py check DIR NNN
  python -I scripts/build_context_phrases.py merge DIR
  python -I scripts/build_context_phrases.py write [id ...] [--core] [--ielts]
  python -I scripts/build_context_phrases.py generate [id ...] [--core] [--ielts] [--only-multi]
      [--base-url https://api.deepseek.com/v1] [--model deepseek-chat] [--api-key ...]
      [--workers 8] [--batch 25]
      （也可直接通过环境变量 OPENAI_API_KEY / DEEPSEEK_API_KEY、OPENAI_BASE_URL、OPENAI_MODEL 配置）
"""
from __future__ import annotations

import argparse
import concurrent.futures
import html as html_lib
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from trans_key import trans_key  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
PAPERS = ROOT / "public" / "papers"
IELTS = ROOT / "public" / "ielts"
OUT_PAPERS = PAPERS / "phrases"
OUT_IELTS = IELTS / "phrases"
POOL = ROOT / "data" / "cache" / "phrases" / "pool.json"
VERSION = 1

# 21 套核心卷（考研 2019 + 最新 2026-06 / 2025-12 / 2025-06 四六级全套 + 2024-12 第1套）
CORE_IDS = [
    "kaoyan1-2019",
    "cet4-2026-06-1", "cet4-2026-06-2", "cet4-2026-06-3",
    "cet6-2026-06-1", "cet6-2026-06-2", "cet6-2026-06-3",
    "cet4-2025-12-1", "cet4-2025-12-2", "cet4-2025-12-3",
    "cet6-2025-12-1", "cet6-2025-12-2", "cet6-2025-12-3",
    "cet4-2025-06-1", "cet4-2025-06-2", "cet4-2025-06-3",
    "cet6-2025-06-1", "cet6-2025-06-2", "cet6-2025-06-3",
    "cet4-2024-12-1", "cet6-2024-12-1",
]

# 与 src/lib/phrases.ts 完全一致的规则常量
POSS = {"my", "your", "his", "her", "its", "our", "their", "one's"}
REFL = {"myself", "yourself", "himself", "herself", "itself", "ourselves", "yourselves", "themselves", "oneself"}
OBJ = {
    "me", "you", "him", "her", "it", "us", "them", "this", "that", "these", "those",
    "someone", "somebody", "something", "anyone", "anything", "everyone", "everything",
}
MAX_LEN = 6
PARTICLES = {
    "up", "down", "out", "off", "in", "on", "over", "back", "away", "around", "round",
    "through", "apart", "aside", "together", "forward", "along", "across", "about", "by",
}
BREAK = {
    "and", "but", "or", "that", "which", "who", "whom", "whose", "because", "if", "when", "while", "than", "so", "where",
    "can", "could", "will", "would", "shall", "should", "may", "might", "must",
    "from", "with", "to", "for", "of", "at", "into", "onto", "as", "like", "without", "within",
    "have", "has", "had", "is", "are", "was", "were", "be", "been", "being", "do", "does", "did",
}
MAX_GAP = 4
NO_GAP = {"be", "have", "do"}
SEPARABLE = {
    "up", "down", "out", "off", "back", "away", "over", "around", "round",
    "through", "apart", "aside", "together", "forward",
}
PARTICIPLE = re.compile(r"^[a-z]{3,}(?:ing|ed)$|^[a-z]{3,}ly$")
OBJ_WORDS = {"something", "nothing", "anything", "everything"}
TOKEN_RE = re.compile(r"[A-Za-z]+(?:['’-][A-Za-z]+)*")
CJK_RE = re.compile(r"[\u4e00-\u9fff]")

# 与 scripts/build_trans.py 对齐的指导语过滤
BOILER = [re.compile(p) for p in (
    r"questions?(?:and|to)(?:are|is)?basedon",
    r"inthissectionyouwillhear",
    r"attheendof(?:each|the)(?:newsreport|conversation|passage|recording|talk|lecture)",
    r"willbespoken(?:only)?once",
    r"afteryouhearaquestion",
    r"markthecorrespondingletter",
    r"answersheet",
    r"youshouldwriteatleast",
    r"youwillhaveminutes",
    r"forthispartyouareallowed",
    r"passagesinthissection",
    r"eachpassageisfollowedby",
    r"foreachofthemtherearefourchoices",
    r"youshoulddecideonthebestchoice",
    r"inthissectionthereisapassagewith",
    r"youarerequiredtoselectoneword",
    r"readthepassagethroughcarefully",
    r"eachchoiceinthebankisidentified",
    r"youmaynotuseanyofthewordsinthebank",
    r"youaregoingtoreadapassagewith",
    r"eachstatementcontainsinformationgivenin",
    r"identifytheparagraphfromwhich",
    r"youmaychooseaparagraphmorethanonce",
    r"eachparagraphismarkedwithaletter",
    r"answerthequestionsbymarking",
    r"translateapassagefromchineseintoenglish",
    r"pleasemarkthecorrespondingletter",
    r"youshouldwriteyouranswer",
)]


def jload(p: Path):
    return json.loads(p.read_text("utf-8"))


def jsave(p: Path, data, compact: bool = False):
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(p.suffix + ".tmp")
    if compact:
        tmp.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), "utf-8")
    else:
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), "utf-8")
    tmp.replace(p)


def normalize_phrase_key(phrase: str) -> str:
    """与 src/lib/contextPhrases.ts 的 normalizePhraseKey 一致"""
    s = re.sub(r"\s*…\s*", " ", phrase or "")
    s = s.replace("’", "'").replace("‘", "'")
    return re.sub(r"\s+", " ", s).strip().lower()


def clean_tok(t: str) -> str:
    return re.sub(r"^[^a-z']+|[^a-z']+$", "", t.lower().replace("’", "'"))


def is_boiler(sent: str) -> bool:
    sq = re.sub(r"[^a-z]", "", (sent or "").lower())
    if len(sq) < 12:
        return True
    return any(r.search(sq) for r in BOILER)


def is_multi_sense(dict_trans: str) -> bool:
    parts = [x.strip() for x in re.split(r"[，；;,/]", dict_trans or "") if x.strip()]
    return len(parts) > 1


class PhraseMatcher:
    """完全复刻 src/lib/phrases.ts 的前缀树匹配与隔开动词短语规则"""

    def __init__(self):
        self.lemma: dict[str, str] = jload(ROOT / "public" / "dict" / "lemma.json")
        self.rows: list = jload(ROOT / "public" / "dict" / "phrases.json")["p"]
        self.root: dict = {}
        for idx, row in enumerate(self.rows):
            node = self.root
            for t in row[0]:
                node = node.setdefault(t, {})
            node.setdefault("_r", []).append(idx)

    def find_at(self, tokens: list[str], at: int, max_n: int = 2) -> list[tuple[str, str]]:
        """返回点击第 at 个词时 WordCard 会展示的 [(normPhrase, dictTrans), ...]"""
        n = len(tokens)
        if at < 0 or at >= n:
            return []
        raw = [clean_tok(t) for t in tokens]
        lem = [self.lemma.get(t, t) for t in raw]

        def keys_at(k: int):
            rk = raw[k]
            ks = [lem[k], rk]
            if rk in OBJ:
                ks.append("~any")
            if rk in POSS or rk.endswith("'s"):
                ks.append("~poss")
            if rk in REFL:
                ks.append("~refl")
            return set(ks)

        def stop_at(j: int) -> bool:
            rj = raw[j]
            return (
                not rj
                or rj in BREAK
                or rj in PARTICLES
                or (bool(PARTICIPLE.match(rj)) and rj not in OBJ_WORDS)
                or bool(re.search(r"[,.;:!?]$", tokens[j]))
            )

        found: list[tuple[int, list[int], bool]] = []

        def walk(node: dict, k: int, pos: list[int], gap: bool):
            if k >= n or len(pos) >= MAX_LEN:
                return
            if raw[k]:
                for key in keys_at(k):
                    child = node.get(key)
                    if not child:
                        continue
                    p = [*pos, k]
                    rows_here = child.get("_r")
                    if rows_here and at in p:
                        for ridx in rows_here:
                            if not gap or (len(self.rows[ridx]) > 4 and self.rows[ridx][4]):
                                found.append((ridx, p, gap))
                    walk(child, k + 1, p, gap)
            if len(pos) == 1 and not gap and lem[pos[0]] not in NO_GAP and not re.search(r"[,.;:!?]$", tokens[pos[0]]):
                for g in range(1, MAX_GAP + 1):
                    if k + g >= n:
                        break
                    if stop_at(k + g - 1):
                        break
                    if raw[k + g] in SEPARABLE:
                        walk(node, k + g, pos, True)

        start = max(0, at - MAX_LEN - MAX_GAP + 1)
        for s in range(start, at + 1):
            walk(self.root, s, [], False)

        found.sort(key=lambda x: (-len(x[1]), -int(x[2]), -self.rows[x[0]][3]))
        closest: dict[tuple[int, ...], int] = {}
        for _, pos, gap in found:
            if gap:
                tail = tuple(pos[1:])
                closest[tail] = max(closest.get(tail, -1), pos[0])

        out_pos: list[list[int]] = []
        out: list[tuple[str, str]] = []
        seen: set[str] = set()
        for ridx, pos, gap in found:
            phrase = self.rows[ridx][1]
            trans = self.rows[ridx][2]
            lk = phrase.lower()
            if lk in seen:
                continue
            if gap and closest.get(tuple(pos[1:])) != pos[0]:
                continue
            if any(all(k in o for k in pos) for o in out_pos):
                continue
            seen.add(lk)
            out_pos.append(pos)
            out.append((normalize_phrase_key(phrase), trans))
            if len(out) >= max_n:
                break
        return out

    def sentence_phrases(self, sentence: str, tokens: list[str] | None = None) -> dict[str, str]:
        """收集这句话里点击任意一个词可能展示的所有短语：{normPhrase: dictTrans}"""
        toks = tokens if tokens is not None else TOKEN_RE.findall(sentence or "")
        if len(toks) < 2:
            return {}
        res: dict[str, str] = {}
        for at in range(len(toks)):
            for ph, tr in self.find_at(toks, at, 2):
                res.setdefault(ph, tr)
        return res


def load_paper_trans(pid: str) -> dict[str, str]:
    tp = PAPERS / "trans" / f"{pid}.json"
    if tp.exists():
        return jload(tp).get("sentences") or {}
    return {}


def paper_sentences_with_tokens(pid: str) -> list[tuple[str, list[str] | None]]:
    """取出四六级 / 考研试卷的卷面句子（带原始词序列，含标点用于隔开短语边界）+ 听力原文句子"""
    out: list[tuple[str, list[str] | None]] = []
    seen: set[str] = set()

    wp = PAPERS / "pdf" / f"{pid}.words.json"
    if wp.exists():
        wdoc = jload(wp)
        for pg in wdoc.get("pages") or []:
            sents = pg.get("s") or []
            by_sid: dict[int, list[str]] = {}
            for w in pg.get("w") or []:
                by_sid.setdefault(w[5], []).append(w[0])
            for sid, s in enumerate(sents):
                s = (s or "").strip()
                if not s or is_boiler(s):
                    continue
                k = trans_key(s)
                if k in seen:
                    continue
                seen.add(k)
                out.append((s, by_sid.get(sid)))

    pp = PAPERS / f"{pid}.json"
    if pp.exists():
        pdoc = jload(pp)
        for seg in (pdoc.get("audio") or {}).get("segments") or []:
            for ln in seg.get("lines") or []:
                s = (ln.get("text") or "").strip()
                if not s or is_boiler(s):
                    continue
                k = trans_key(s)
                if k in seen:
                    continue
                seen.add(k)
                out.append((s, None))

    return out


def strip_html(raw: str) -> str:
    txt = re.sub(r"<(br|p|div|li|h[1-6]|tr)[^>]*>", "\n", raw or "", flags=re.I)
    txt = re.sub(r"<[^>]+>", " ", txt)
    txt = html_lib.unescape(txt)
    return re.sub(r"[ \t]+", " ", txt)


def ielts_sentences(pid: str) -> list[tuple[str, list[str] | None]]:
    out: list[tuple[str, list[str] | None]] = []
    seen: set[str] = set()

    def add_block(text: str):
        for para in text.splitlines():
            para = para.strip()
            if not para:
                continue
            for s in re.split(r"(?<=[.!?])\s+", para):
                s = s.strip()
                if len(TOKEN_RE.findall(s)) < 4:
                    continue
                k = trans_key(s)
                if k in seen:
                    continue
                seen.add(k)
                out.append((s, None))

    pp = IELTS / "papers" / f"{pid}.json"
    if pp.exists():
        pdoc = jload(pp)
        for sec in pdoc.get("reading") or []:
            add_block(strip_html(sec.get("html") or ""))
        for sec in pdoc.get("writing") or []:
            add_block(strip_html(sec.get("html") or ""))

    ep = IELTS / "explain" / f"{pid}.json"
    if ep.exists():
        edoc = jload(ep)
        for sec in edoc.get("listening") or []:
            for ln in sec.get("transcript") or []:
                add_block(str(ln.get("t") or ""))

    return out


def catalog_ids(ielts: bool) -> list[str]:
    if ielts:
        idx = jload(IELTS / "index.json")
        return [x["id"] for x in idx.get("papers") or []]
    return [x["id"] for x in jload(PAPERS / "index.json")]


def resolve_ids(raw_ids: list[str], core: bool, ielts: bool) -> list[str]:
    if raw_ids:
        return raw_ids
    if core and not ielts:
        avail = set(catalog_ids(False))
        return [pid for pid in CORE_IDS if pid in avail]
    return catalog_ids(ielts)


def load_pool() -> dict[str, dict]:
    if POOL.exists():
        return jload(POOL)
    return {}


def save_pool(pool: dict[str, dict]):
    jsave(POOL, pool)


def collect_pairs(matcher: PhraseMatcher, pid: str, ielts: bool, only_multi: bool = False) -> list[dict]:
    sents = ielts_sentences(pid) if ielts else paper_sentences_with_tokens(pid)
    trans_map = {} if ielts else load_paper_trans(pid)
    items: list[dict] = []
    seen_k: set[str] = set()
    for sent, toks in sents:
        skey = trans_key(sent)
        hits = matcher.sentence_phrases(sent, toks)
        if not hits:
            continue
        sent_zh = trans_map.get(skey, "")
        for ph, dtr in hits.items():
            if only_multi and not is_multi_sense(dtr):
                continue
            pk = f"{skey}\t{ph}"
            if pk in seen_k:
                continue
            seen_k.add(pk)
            items.append({
                "k": pk,
                "skey": skey,
                "phrase": ph,
                "en": sent,
                "zh_sent": sent_zh,
                "dict": dtr,
            })
    return items


def validate_gloss(zh: str) -> str | None:
    if not isinstance(zh, str):
        return "不是字符串"
    zh = zh.strip()
    if not zh:
        return "空释义"
    if not CJK_RE.search(zh):
        return "不含汉字"
    if len(zh) > 32:
        return f"过长（{len(zh)} 字，上限 32）"
    if "\n" in zh or "\r" in zh:
        return "包含换行"
    return None


def cmd_status(args):
    matcher = PhraseMatcher()
    pool = load_pool()
    ids = resolve_ids(args.ids, args.core, args.ielts)
    tot = done = 0
    for pid in ids:
        items = collect_pairs(matcher, pid, args.ielts, args.only_multi)
        d = sum(1 for it in items if it["k"] in pool)
        tot += len(items)
        done += d
        print(f"{pid}\t{d}/{len(items)}")
    print(f"合计：{done}/{tot}（还差 {tot - done}）")


def cmd_todo(args):
    matcher = PhraseMatcher()
    pool = load_pool()
    ids = resolve_ids(args.ids, args.core, args.ielts)
    out_dir = Path(args.dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    todo: list[dict] = []
    seen: set[str] = set()
    for pid in ids:
        for it in collect_pairs(matcher, pid, args.ielts, args.only_multi):
            if it["k"] in pool or it["k"] in seen:
                continue
            seen.add(it["k"])
            todo.append(it)
    chunk = max(1, args.chunk)
    files = 0
    for i in range(0, len(todo), chunk):
        batch = todo[i : i + chunk]
        fp = out_dir / f"{files:03d}.in.json"
        jsave(fp, batch)
        files += 1
    print(f"写出 {files} 批共 {len(todo)} 条到 {out_dir}")


def check_batch(in_path: Path, out_path: Path) -> tuple[dict[str, dict], list[str]]:
    in_items = jload(in_path)
    by_k = {it["k"]: it for it in in_items}
    out_data = jload(out_path)
    if not isinstance(out_data, dict):
        return {}, ["输出必须是 JSON 对象 {key: zh}"]
    ok: dict[str, dict] = {}
    errs: list[str] = []
    for k, zh in out_data.items():
        if k not in by_k:
            errs.append(f"未知键 {k}")
            continue
        clean = str(zh or "").strip().strip('"\'“”‘’。；;，,：:')
        err = validate_gloss(clean)
        if err:
            errs.append(f"{k}: {err} ({zh!r})")
            continue
        it = by_k[k]
        ok[k] = {"en": it["en"], "phrase": it["phrase"], "zh": clean}
    missing = [k for k in by_k if k not in out_data]
    if missing:
        errs.append(f"漏掉 {len(missing)} 条（如 {missing[0]}）")
    return ok, errs


def cmd_check(args):
    d = Path(args.dir)
    in_p = d / f"{args.num}.in.json"
    out_p = d / f"{args.num}.out.json"
    ok, errs = check_batch(in_p, out_p)
    print(f"{args.num}: 通过 {len(ok)}，问题 {len(errs)}")
    for e in errs[:30]:
        print(" ", e)
    if errs:
        sys.exit(1)


def cmd_merge(args):
    d = Path(args.dir)
    pool = load_pool()
    added = 0
    bad_total = 0
    for out_p in sorted(d.glob("*.out.json")):
        num = out_p.name.replace(".out.json", "")
        in_p = d / f"{num}.in.json"
        if not in_p.exists():
            continue
        ok, errs = check_batch(in_p, out_p)
        for k, v in ok.items():
            pool[k] = v
        added += len(ok)
        if errs:
            bad_total += len(errs)
            print(f"{num}: 合并 {len(ok)}，问题 {len(errs)}")
            for e in errs[:10]:
                print(" ", e)
    save_pool(pool)
    print(f"已写入总库 {POOL}：本次合并 {added} 条，总库共 {len(pool)} 条（问题 {bad_total}）")


def cmd_write(args):
    matcher = PhraseMatcher()
    pool = load_pool()
    ids = resolve_ids(args.ids, args.core, args.ielts)
    out_root = OUT_IELTS if args.ielts else OUT_PAPERS
    written = 0
    for pid in ids:
        items = collect_pairs(matcher, pid, args.ielts, False)
        phrases_map: dict[str, dict[str, str]] = {}
        hit_cnt = 0
        for it in items:
            rec = pool.get(it["k"])
            if not rec or not rec.get("zh"):
                continue
            phrases_map.setdefault(it["skey"], {})[it["phrase"]] = rec["zh"]
            hit_cnt += 1
        if not phrases_map:
            continue
        doc = {"id": pid, "by": "ai", "version": VERSION, "phrases": phrases_map}
        jsave(out_root / f"{pid}.json", doc, compact=True)
        written += 1
        print(f"write {pid}: {hit_cnt}/{len(items)} 条 ({len(phrases_map)} 句)")
    print(f"共写出 {written} 个文件到 {out_root}")


def call_llm_batch(base_url: str, api_key: str, model: str, batch: list[dict]) -> dict[str, str]:
    rows = []
    for idx, it in enumerate(batch):
        line = f"{idx}\t{it['phrase']}\t{it['en']}"
        if it.get("zh_sent"):
            line += f"\t【句译】{it['zh_sent']}"
        if it.get("dict"):
            line += f"\t【词典】{it['dict'][:60]}"
        rows.append(line)
    prompt = (
        "你是英语考试（四六级/考研/雅思）教研编辑。下面每行给出一道真题里的“序号、短语、原句（以及整句参考译文和词典参考）”。\n"
        "请为每一条写出该短语**在这句话语境下**最准确、简洁的中文释义：\n"
        "1. 每条释义通常 2–12 个汉字（最多 20 字），直接贴合本句语境，不要把词典多个无关义项全抄进去；\n"
        "2. 保留必要的结构槽位词（如“把……纳入”“靠……运转”“在……方面”），不要引号、不要句号、不要解释；\n"
        "3. 只输出一个 JSON 对象，键为行首序号字符串（\"0\"、\"1\"…），值为中文释义，不要输出任何额外文字。\n\n"
        + "\n".join(rows)
    )
    payload = json.dumps({
        "model": model,
        "temperature": 0.1,
        "response_format": {"type": "json_object"},
        "messages": [{"role": "user", "content": prompt}],
    }).encode("utf-8")
    url = base_url.rstrip("/") + "/chat/completions"
    req = urllib.request.Request(
        url,
        data=payload,
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {api_key}"},
    )
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=90) as resp:
                data = json.load(resp)
            content = (data["choices"][0]["message"]["content"] or "").strip()
            m = re.search(r"\{[\s\S]*\}", content)
            parsed = json.loads(m.group(0) if m else content)
            out: dict[str, str] = {}
            for idx, it in enumerate(batch):
                val = parsed.get(str(idx))
                if isinstance(val, str):
                    clean = val.strip().strip('"\'“”‘’。；;，,：:')
                    if not validate_gloss(clean):
                        out[it["k"]] = clean
            return out
        except Exception as e:
            if attempt == 3:
                raise RuntimeError(f"批次调用失败: {e}") from e
            time.sleep(2 ** attempt)
    return {}


def cmd_generate(args):
    api_key = args.api_key or os.environ.get("OPENAI_API_KEY") or os.environ.get("DEEPSEEK_API_KEY") or ""
    if not api_key:
        sys.exit("缺少 API Key：请通过 --api-key 或环境变量 OPENAI_API_KEY / DEEPSEEK_API_KEY 提供。")
    base_url = args.base_url or os.environ.get("OPENAI_BASE_URL") or (
        "https://api.deepseek.com/v1" if os.environ.get("DEEPSEEK_API_KEY") and not os.environ.get("OPENAI_API_KEY") else "https://api.openai.com/v1"
    )
    model = args.model or os.environ.get("OPENAI_MODEL") or ("deepseek-chat" if "deepseek" in base_url else "gpt-4o-mini")

    matcher = PhraseMatcher()
    pool = load_pool()
    ids = resolve_ids(args.ids, args.core, args.ielts)
    todo: list[dict] = []
    seen: set[str] = set()
    for pid in ids:
        for it in collect_pairs(matcher, pid, args.ielts, args.only_multi):
            if it["k"] in pool or it["k"] in seen:
                continue
            seen.add(it["k"])
            todo.append(it)
    if not todo:
        print("没有待生成条目，直接写出文件…")
        return cmd_write(args)

    batches = [todo[i : i + args.batch] for i in range(0, len(todo), args.batch)]
    print(f"准备生成 {len(todo)} 条（{len(batches)} 批，并发 {args.workers}，模型 {model}）…")
    lock = threading.Lock()
    done_cnt = 0
    done_batches = 0

    def run_one(b: list[dict]):
        nonlocal done_cnt, done_batches
        res = call_llm_batch(base_url, api_key, model, b)
        with lock:
            for it in b:
                if it["k"] in res:
                    pool[it["k"]] = {"en": it["en"], "phrase": it["phrase"], "zh": res[it["k"]]}
            done_cnt += len(res)
            done_batches += 1
            if done_batches % 5 == 0 or done_batches == len(batches):
                save_pool(pool)
                print(f"进度：{done_batches}/{len(batches)} 批，累计写入 {done_cnt}/{len(todo)} 条", flush=True)

    with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as ex:
        futs = [ex.submit(run_one, b) for b in batches]
        for fut in concurrent.futures.as_completed(futs):
            fut.result()

    save_pool(pool)
    cmd_write(args)


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(description="短语语境释义离线预生成工具")
    sub = ap.add_subparsers(dest="cmd", required=True)

    for name in ("status", "write"):
        p = sub.add_parser(name)
        p.add_argument("ids", nargs="*")
        p.add_argument("--core", action="store_true", help="21 套核心卷（考研2019 + 近期四六级）")
        p.add_argument("--ielts", action="store_true", help="处理雅思题库")
        if name == "status":
            p.add_argument("--only-multi", action="store_true", help="仅统计词典多义短语")

    p_todo = sub.add_parser("todo")
    p_todo.add_argument("dir")
    p_todo.add_argument("ids", nargs="*")
    p_todo.add_argument("--core", action="store_true")
    p_todo.add_argument("--ielts", action="store_true")
    p_todo.add_argument("--chunk", type=int, default=120)
    p_todo.add_argument("--only-multi", action="store_true")

    p_chk = sub.add_parser("check")
    p_chk.add_argument("dir")
    p_chk.add_argument("num")

    p_mrg = sub.add_parser("merge")
    p_mrg.add_argument("dir")

    p_gen = sub.add_parser("generate")
    p_gen.add_argument("ids", nargs="*")
    p_gen.add_argument("--core", action="store_true")
    p_gen.add_argument("--ielts", action="store_true")
    p_gen.add_argument("--only-multi", action="store_true")
    p_gen.add_argument("--base-url", default="")
    p_gen.add_argument("--model", default="")
    p_gen.add_argument("--api-key", default="")
    p_gen.add_argument("--workers", type=int, default=8)
    p_gen.add_argument("--batch", type=int, default=25)

    args = ap.parse_args()
    {"status": cmd_status, "todo": cmd_todo, "check": cmd_check, "merge": cmd_merge, "write": cmd_write, "generate": cmd_generate}[args.cmd](args)


if __name__ == "__main__":
    main()
