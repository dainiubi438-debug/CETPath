"""从全站真实真题语料提炼每个单词的「真题高频核心释义」与「真题出现套数」→ public/dict/core.json
同时将已有的 data/cache/gloss/pool.jsonl 导出为 public/papers/gloss/<id>.json。

语料来源（全部来自本站真实试卷）：
1. 题目精析词表（权重 ×4.5）：public/papers/explain/*.json 的 fields.vocab + fields.vocabDropped（含熟词僻义！）+ 单一词 fields.phrases
2. AI 逐句消歧词义（权重 ×2.5）：data/cache/gloss/pool.jsonl（多义词在真题原句中的精确义项）
3. 真题全文句译对齐（权重 ×1.0）：public/papers/trans/*.json + pdf/*.words.json + *.json 听力原文（20 万+ 次真题语境对义）
4. 真题卷面全量词频统计：统计每个原形词在多少套真题（四级/六级/考研/雅思）中真实出现过（n = 套数）
"""
import json
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
from trans_key import trans_key  # noqa: E402

DICT_DIR = ROOT / "public" / "dict"
PAPERS_DIR = ROOT / "public" / "papers"
IELTS_DIR = ROOT / "public" / "ielts"
POOL_PATH = ROOT / "data" / "cache" / "gloss" / "pool.jsonl"
GLOSS_OUT = PAPERS_DIR / "gloss"
CORE_OUT = DICT_DIR / "core.json"

WORD_RE = re.compile(r"[A-Za-z]+(?:['’-][A-Za-z]+)*")
CJK_RE = re.compile(r"[\u4e00-\u9fff]")
POS_RE = re.compile(r"^((?:[a-z]+\.\s*(?:&|/|,)?\s*)+)", re.I)

# 句译匹配前先抹掉固定高频虚化短语，防止 "of course -> 当然" 污染 course 等实词
IDIOM_MASK_RE = re.compile(
    r"\b(?:of\s+course|as\s+a\s+matter\s+of\s+fact|in\s+fact|at\s+least|at\s+most|at\s+all|"
    r"as\s+well(?:\s+as)?|no\s+longer|each\s+other|one\s+another|right\s+now|just\s+now|"
    r"in\s+spite\s+of|on\s+the\s+other\s+hand|for\s+instance|for\s+example|so\s+far)\b",
    re.I,
)

STOP = set(
    "the a an and or but nor of to in on at for with by from as is are was were be been being am "
    "it its this that these those he she they we you i his her their our your my me him them us "
    "not no do does did have has had will would can could should may might must shall than what "
    "which who whom whose when where why how up out off about into over down away back through upon "
    "one two three four five six seven eight nine ten first second third many much more most some any "
    "each every other another such very also just only even still too well how now then here there".split()
)


def norm_pos(p: str) -> str:
    if not p:
        return ""
    p = p.strip().lower().replace(" ", "")
    p = re.sub(r"(?<![a-z])a\.", "adj.", p)
    # 合并 vt.&vi. -> v. 让核心释义标签更干脆
    if p in ("vt.&vi.", "vi.&vt."):
        return "v."
    return p


def pos_family(p: str) -> str:
    if p in ("v.", "vt.", "vi."):
        return "v"
    if p.startswith("n"):
        return "n"
    if p.startswith("adj"):
        return "adj"
    if p.startswith("adv"):
        return "adv"
    return p


def clean_sense(s: str) -> str:
    s = s.replace("\\r", "").strip()
    s = re.sub(r"\[[^\]]{1,8}\]", "", s)
    s = re.sub(r"<[^>]{1,8}>", "", s)
    s = re.sub(r"（[^）]{5,}）|\([^)]{5,}\)", "", s)
    s = re.sub(r"[（(][^）)]*(?:复数|过去|分词|三单|比较级|最高级|缩写|人名|地名|等于|=)[^）)]*[）)]", "", s)
    s = re.sub(r"^(?:指|表示)(?=.{2,})", "", s)
    s = re.sub(r"\s+", " ", s).strip(" ，,;；:：·")
    return s


def core_chars(s: str) -> str:
    s = re.sub(r"[（(][^）)]*[）)]", "", s)
    s = re.sub(r"[\[【<〈][^\]】>〉]*[\]】>〉]", "", s)
    return re.sub(r"[…~～\s.,，;；/·]", "", s).strip()


def load_dictionary():
    lemma = json.loads((DICT_DIR / "lemma.json").read_text("utf-8"))
    shards = {}
    for fp in sorted((DICT_DIR / "shards").glob("*.json")):
        data = json.loads(fp.read_text("utf-8"))
        for k, v in data.items():
            shards[k] = v
    book_words = set()
    for bp in sorted((DICT_DIR / "books").glob("*.json")):
        for e in json.loads(bp.read_text("utf-8")):
            if isinstance(e, dict) and "w" in e:
                book_words.add(e["w"].lower())
    return shards, lemma, book_words


def resolve_targets(raw: str, shards: dict, lemma: dict, book_words: set) -> list[str]:
    w = raw.lower().replace("’", "'").strip("'-")
    if not w or len(w) < 2:
        return []
    base = lemma.get(w, w)
    targets = []
    if base in shards:
        targets.append(base)
    elif w in shards:
        targets.append(w)
    else:
        for cand in (
            w[:-3] + "y" if w.endswith("ies") else "",
            w[:-2] if w.endswith("es") else "",
            w[:-1] if w.endswith("s") else "",
            w[:-3] + "y" if w.endswith("ied") else "",
            w[:-2] if w.endswith("ed") else "",
            w[:-1] if w.endswith("ed") else "",
            w[:-3] if w.endswith("ing") else "",
            w[:-3] + "e" if w.endswith("ing") else "",
        ):
            if cand and len(cand) >= 2 and cand in shards:
                targets.append(cand)
                break
    if w != base and w in shards:
        wt = shards[w].get("t", "")
        # 若派生词本身是考纲独立词条（如 accounting 会计、promising 有前途的、advanced 高级的），只归入它自己，不把“会计”污染回原形 account
        is_lexicalized = w in book_words and not re.search(r"的(?:复数|过去式|过去分词|现在分词|第三人称)", wt.split("\n")[0])
        if is_lexicalized:
            return [w]
        if not re.search(r"的(?:复数|过去|现在分词|第三人称)", wt):
            if w not in targets:
                targets.append(w)
    return targets


def parse_dict_senses(entry: dict) -> list[tuple[str, str, str]]:
    out = []
    for raw_line in entry.get("t", "").split("\n"):
        line = raw_line.replace("\\r", "").strip()
        if not line or line.startswith(("[计]", "[化]", "[医]", "[机]", "[电]", "abbr.")):
            continue
        m = POS_RE.match(line)
        pos = norm_pos(m.group(1)) if m else ""
        body = line[m.end(1) if m else 0 :].strip()
        if re.search(r"人名|地名|的(?:复数|过去式|过去分词|现在分词|第三人称单数)", body) and len(body) < 28:
            if not CJK_RE.search(re.sub(r"人名|地名|的(?:复数|过去式|过去分词|现在分词|第三人称单数).*", "", body)):
                continue
        for part in re.split(r"[,，;；]", body):
            disp = clean_sense(part)
            cc = core_chars(disp)
            if not CJK_RE.search(cc) or len(cc) > 12:
                continue
            out.append((pos, disp, cc))
    return out


def infer_pos(raw_word: str, word_key: str, body: str, dict_senses: list[tuple[str, str, str]]) -> str:
    pos_list = [p for p, _, _ in dict_senses if p]
    fams = {pos_family(p) for p in pos_list}
    rw = raw_word.lower()
    if body.endswith("的"):
        return "adj." if "adj" in fams or rw.endswith(("ed", "ing", "al", "ive", "ous", "ic", "able", "ible", "ful", "less")) else ""
    if body.endswith("地") and ("adv" in fams or rw.endswith("ly")):
        return "adv."
    if len(set(pos_list)) == 1:
        return pos_list[0]
    if rw != word_key:
        if rw.endswith(("ed", "ing")) and "v" in fams:
            for p in pos_list:
                if pos_family(p) == "v":
                    return p
        if rw.endswith(("s", "es", "ies")) and "n" in fams and "v" not in fams:
            return "n."
    # 常见动词中文特征：2字动作词或带 使/让/对/向/把/予/于
    if "v" in fams and (
        body.startswith(("使", "让", "把", "被", "加以", "进行"))
        or body in ("解决", "应对", "处理", "应付", "探讨", "阐述", "发表", "提倡", "主张", "赞同", "认同", "归因于", "致力于", "妥协", "损害", "危及", "促进", "推动", "培养", "塑造", "缓解", "抑制", "削弱", "忽视", "破坏", "取代", "维持")
    ):
        for p in pos_list:
            if pos_family(p) == "v":
                return p
    if "n" in fams and (
        body.endswith(("学", "科", "者", "员", "家", "性", "度", "率", "量", "力", "权", "费", "金", "物", "品", "体", "系", "制", "法", "观", "论", "感", "症"))
        or body in ("学科", "对象", "实验对象", "受试者", "课题", "议题", "住址", "地址", "演讲", "演说", "工厂", "罚款", "术语", "学期", "条款", "产量", "收益", "纪律")
    ):
        return "n."
    return pos_list[0] if pos_list else ""


def match_pos_from_dict(raw_word: str, word_key: str, zh_sense: str, dict_senses: list[tuple[str, str, str]]) -> tuple[str, str]:
    m = POS_RE.match(zh_sense)
    given_pos = norm_pos(m.group(1)) if m else ""
    body = clean_sense(zh_sense[m.end(1) if m else 0 :])
    cc = core_chars(body)
    if not cc or not CJK_RE.search(cc):
        return "", ""
    for d_pos, d_disp, d_cc in dict_senses:
        if cc == d_cc:
            return (given_pos or d_pos), d_disp
    for d_pos, d_disp, d_cc in dict_senses:
        if len(cc) >= 2 and len(d_cc) >= 2 and (cc in d_cc or d_cc in cc):
            pick_disp = body if len(cc) <= len(d_cc) else d_disp
            return (given_pos or d_pos), pick_disp
    pos = given_pos or infer_pos(raw_word, word_key, body, dict_senses)
    return pos, body


def pick_sense_from_trans(dict_senses: list[tuple[str, str, str]], zh: str):
    if not zh or not dict_senses:
        return None
    best = None
    hits = []
    for pos, disp, core in dict_senses:
        if not core:
            continue
        keys = [k for k in (core, re.sub(r"[的地]$", "", core), re.sub(r"^(使|被|把|对|向)", "", core)) if len(k) >= 2]
        score = 0
        for k in keys:
            if k in zh:
                score = max(score, len(k) * 10)
        if not score and len(core) >= 3:
            n = sum(1 for i in range(len(core) - 1) if core[i : i + 2] in zh)
            if n >= 2:
                score = n * 3
        if not score:
            continue
        hits.append(core)
        if not best or score > best[2]:
            best = (pos, disp, score, core)
    if best and any(best[3] not in h and h not in best[3] for h in hits):
        return None
    return (best[0], best[1]) if best else None


def is_redundant_sense(cand_disp: str, selected: list[str]) -> bool:
    c = core_chars(cand_disp)
    c_stem = re.sub(r"[的地者员人品性度化]$", "", c)
    for ex in selected:
        e = core_chars(ex)
        if c == e or c in e or e in c:
            return True
        e_stem = re.sub(r"[的地者员人品性度化]$", "", e)
        if len(c_stem) >= 2 and c_stem == e_stem:
            return True
    return False


def main():
    print("1. 加载词典与词形表...")
    shards, lemma, book_words = load_dictionary()
    dict_senses_cache = {k: parse_dict_senses(e) for k, e in shards.items()}

    paper_sets: dict[str, set[str]] = defaultdict(set)
    sense_weights: dict[str, Counter[tuple[str, str]]] = defaultdict(Counter)

    def add_sense_hit(raw_word: str, word_key: str, raw_zh: str, weight: float):
        ds = dict_senses_cache.get(word_key, [])
        fams = {pos_family(p) for p, _, _ in ds if p}
        m = POS_RE.match(raw_zh)
        prefix_pos = norm_pos(m.group(1)) if m else ""
        rest = raw_zh[m.end(1) if m else 0 :]
        parts = [p.strip() for p in re.split(r"[,，;；/、]", rest) if p.strip()]
        for idx, p in enumerate(parts[:2]):
            # 变形分词（如 compromised -> 受损的、engaged -> 投入的）不要污染原形动词词条
            if raw_word.lower() != word_key and p.endswith("的") and "adj" not in fams:
                continue
            pos, disp = match_pos_from_dict(raw_word, word_key, f"{prefix_pos} {p}".strip() if prefix_pos else p, ds)
            cc = core_chars(disp)
            if not disp or not cc or len(cc) > 10:
                continue
            if cc in ("一个", "一种", "某物", "某人", "人名", "地名"):
                continue
            sense_weights[word_key][(pos, disp)] += weight * (1.0 if idx == 0 else 0.6)

    print("2. 扫描全站四六级、考研与雅思真题语料及句译层...")
    paper_sentences: dict[str, dict[str, str]] = defaultdict(dict)

    idx_path = PAPERS_DIR / "index.json"
    papers_idx = json.loads(idx_path.read_text("utf-8")) if idx_path.exists() else []
    for item in papers_idx:
        pid = item["id"]
        wp = PAPERS_DIR / "pdf" / f"{pid}.words.json"
        if wp.exists():
            wdata = json.loads(wp.read_text("utf-8"))
            for page in wdata.get("pages", []):
                for w_item in page.get("w", []):
                    for tk in WORD_RE.findall(w_item[0]):
                        for tgt in resolve_targets(tk, shards, lemma, book_words):
                            paper_sets[tgt].add(pid)
                for sent in page.get("s", []):
                    st = sent[0] if isinstance(sent, list) else (sent.get("t", "") if isinstance(sent, dict) else str(sent))
                    if st and len(st) > 12:
                        paper_sentences[pid][trans_key(st)] = st

        pp = PAPERS_DIR / f"{pid}.json"
        if pp.exists():
            pdata = json.loads(pp.read_text("utf-8"))
            for seg in (pdata.get("audio") or {}).get("segments", []):
                for ln in seg.get("lines", []):
                    txt = ln.get("text", "")
                    if txt:
                        paper_sentences[pid][trans_key(txt)] = txt
                        for tk in WORD_RE.findall(txt):
                            for tgt in resolve_targets(tk, shards, lemma, book_words):
                                paper_sets[tgt].add(pid)
            for sec in pdata.get("sections", []):
                for grp in sec.get("groups", []):
                    for field_txt in [grp.get("passage", ""), grp.get("prompt", "")]:
                        if isinstance(field_txt, str) and field_txt:
                            for tk in WORD_RE.findall(field_txt):
                                for tgt in resolve_targets(tk, shards, lemma, book_words):
                                    paper_sets[tgt].add(pid)
                    for q in grp.get("questions", []):
                        for qtxt in [q.get("stem", ""), *(q.get("options") or [])]:
                            if isinstance(qtxt, str) and qtxt:
                                for tk in WORD_RE.findall(qtxt):
                                    for tgt in resolve_targets(tk, shards, lemma, book_words):
                                        paper_sets[tgt].add(pid)

    for ip in sorted(IELTS_DIR.rglob("*.json")) if IELTS_DIR.exists() else []:
        try:
            raw_txt = ip.read_text("utf-8")
            ipid = f"ielts:{ip.stem}"
            for tk in WORD_RE.findall(raw_txt):
                if len(tk) >= 3:
                    for tgt in resolve_targets(tk, shards, lemma, book_words):
                        paper_sets[tgt].add(ipid)
        except Exception:
            pass

    print(f"   已统计真题词频覆盖 {len(paper_sets)} 个词典词条。")

    # ---------- 3. 来源一（权重 4.5）：155 套真题题目精析词表（含 vocabDropped 里的熟词僻义！） ----------
    explain_hits = 0
    for ep in sorted((PAPERS_DIR / "explain").glob("*.json")):
        pid = ep.stem
        edata = json.loads(ep.read_text("utf-8"))
        for q in (edata.get("questions") or {}).values():
            fl = q.get("fields") or {}
            # vocab + vocabDropped 全收！vocabDropped 里恰恰装着 address=解决、subject=受试者 等高频熟词僻义
            for v in [*(fl.get("vocab") or []), *(fl.get("vocabDropped") or [])]:
                w = (v.get("w") or "").strip()
                zh = (v.get("zh") or "").strip()
                if w and zh and " " not in w:
                    for tgt in resolve_targets(w, shards, lemma, book_words):
                        paper_sets[tgt].add(pid)
                        add_sense_hit(w, tgt, zh, 4.5)
                        explain_hits += 1
            for ph in fl.get("phrases") or []:
                en = (ph.get("en") or "").strip()
                zh = (ph.get("zh") or "").strip()
                if en and zh and " " not in en and "-" not in en:
                    for tgt in resolve_targets(en, shards, lemma, book_words):
                        paper_sets[tgt].add(pid)
                        add_sense_hit(en, tgt, zh, 4.0)
                        explain_hits += 1
            loc = fl.get("locate") or {}
            quote = IDIOM_MASK_RE.sub(" ", loc.get("quote") or "")
            qtrans = fl.get("translation") or ""
            if quote and qtrans:
                seen_in_q = set()
                for tk in WORD_RE.findall(quote):
                    if tk.lower() in STOP:
                        continue
                    for tgt in resolve_targets(tk, shards, lemma, book_words):
                        if tgt in seen_in_q:
                            continue
                        seen_in_q.add(tgt)
                        picked = pick_sense_from_trans(dict_senses_cache.get(tgt, []), qtrans)
                        if picked:
                            sense_weights[tgt][picked] += 1.5
    print(f"   已聚合题目解析核心词义（含熟词僻义） {explain_hits} 条。")

    # ---------- 4. 来源二（权重 2.5）：AI 逐句消歧池 pool.jsonl ----------
    pool_map: dict[str, dict[str, str]] = {}
    pool_hits = 0
    if POOL_PATH.exists():
        for line in POOL_PATH.read_text("utf-8").splitlines():
            if not line.strip():
                continue
            try:
                obj = json.loads(line)
                k = obj["k"]
                g = obj["g"]
                pool_map.setdefault(k, {}).update(g)
                for w, zh in g.items():
                    for tgt in resolve_targets(w, shards, lemma, book_words):
                        add_sense_hit(w, tgt, zh, 2.5)
                        pool_hits += 1
            except Exception:
                continue
    print(f"   已聚合 AI 语境消歧词义 {pool_hits} 条（覆盖 {len(pool_map)} 句）。")

    if pool_map:
        GLOSS_OUT.mkdir(parents=True, exist_ok=True)
        written_gloss = 0
        for pid, s_map in paper_sentences.items():
            matched_sents = {k: pool_map[k] for k in s_map if k in pool_map and pool_map[k]}
            if matched_sents:
                (GLOSS_OUT / f"{pid}.json").write_text(
                    json.dumps({"id": pid, "by": "ai", "version": 1, "sentences": matched_sents}, ensure_ascii=False, separators=(",", ":")),
                    "utf-8",
                )
                written_gloss += 1
        print(f"   已导出预计算本句义文件 {written_gloss} 套至 public/papers/gloss/。")

    # ---------- 5. 来源三（权重 1.0）：137 套真题全文句译层 trans/*.json ----------
    trans_hits = 0
    for tp in sorted((PAPERS_DIR / "trans").glob("*.json")):
        pid = tp.stem
        s_en_map = paper_sentences.get(pid)
        if not s_en_map:
            continue
        tdata = json.loads(tp.read_text("utf-8")).get("sentences") or {}
        for k, zh in tdata.items():
            raw_en = s_en_map.get(k)
            if not raw_en or not zh:
                continue
            en = IDIOM_MASK_RE.sub(" ", raw_en)
            seen_w = set()
            for tk in WORD_RE.findall(en):
                if tk.lower() in STOP or len(tk) < 3:
                    continue
                for tgt in resolve_targets(tk, shards, lemma, book_words):
                    if tgt in seen_w:
                        continue
                    seen_w.add(tgt)
                    ds = dict_senses_cache.get(tgt)
                    if not ds:
                        continue
                    picked = pick_sense_from_trans(ds, zh)
                    if picked:
                        sense_weights[tgt][picked] += 1.0
                        trans_hits += 1
    print(f"   已从真题全文句译层匹配语境义 {trans_hits} 次。")

    # ---------- 6. 合成精炼干净的「真题核心释义」 ----------
    core_out = {}
    for word_key, e in shards.items():
        n_papers = len(paper_sets.get(word_key, ()))
        weights = sense_weights.get(word_key)
        ds = dict_senses_cache.get(word_key, [])

        if not weights and n_papers == 0:
            continue

        # 把同词性大类（如 vt. 和 v.，或空词性与第一主词性）归并，避免出现 "v. 下降；vt. 减少" 或 "学科；n. 纪律"
        fam_label: dict[str, str] = {}
        chosen_by_fam: dict[str, list[str]] = defaultdict(list)
        fam_top_score: dict[str, float] = defaultdict(float)
        all_selected: list[str] = []

        if weights:
            ranked = weights.most_common()
            top_score = ranked[0][1]
            default_pos = next((p for (p, _), _ in ranked if p), next((p for p, _, _ in ds if p), ""))
            for (pos, disp), sc in ranked:
                if sc < top_score * 0.12 and sc < 3.5:
                    continue
                if is_redundant_sense(disp, all_selected):
                    continue
                eff_pos = pos or default_pos
                fam = pos_family(eff_pos)
                if len(chosen_by_fam) >= 2 and fam not in chosen_by_fam:
                    continue
                if len(chosen_by_fam[fam]) >= 2:
                    continue
                if fam not in fam_label:
                    fam_label[fam] = eff_pos
                elif fam == "v" and fam_label[fam] != eff_pos:
                    fam_label[fam] = "v."
                chosen_by_fam[fam].append(disp)
                fam_top_score[fam] = max(fam_top_score[fam], sc)
                all_selected.append(disp)
                if len(all_selected) >= 4:
                    break

        if not all_selected and (n_papers >= 2 or (word_key in book_words and n_papers >= 1)) and ds:
            for pos, disp, _ in ds:
                if is_redundant_sense(disp, all_selected):
                    continue
                fam = pos_family(pos)
                if len(chosen_by_fam) >= 2 and fam not in chosen_by_fam:
                    continue
                if len(chosen_by_fam[fam]) >= 2:
                    continue
                if fam not in fam_label:
                    fam_label[fam] = pos
                chosen_by_fam[fam].append(disp)
                fam_top_score[fam] = max(fam_top_score[fam], 1.0)
                all_selected.append(disp)
                if len(all_selected) >= 3:
                    break

        if not all_selected:
            continue

        ordered_fams = sorted(chosen_by_fam.keys(), key=lambda f: -fam_top_score[f])
        segs = []
        for f in ordered_fams:
            lbl = fam_label.get(f, "")
            joined = "，".join(chosen_by_fam[f])
            segs.append(f"{lbl} {joined}".strip() if lbl else joined)
        meaning_str = "；".join(segs)

        rec: dict[str, object] = {"m": meaning_str}
        if n_papers > 0:
            rec["n"] = n_papers
        core_out[word_key] = rec

    CORE_OUT.write_text(json.dumps(core_out, ensure_ascii=False, separators=(",", ":")), "utf-8")
    (ROOT / "public" / "dict-core.json").write_text(
        json.dumps(core_out, ensure_ascii=False, separators=(",", ":")), "utf-8"
    )
    size_kb = CORE_OUT.stat().st_size / 1024
    print(f"\n✅ 已写出 {CORE_OUT}：共 {len(core_out)} 个真题核心词条（{size_kb:.1f} KB）")

    sample_words = [
        "account", "address", "novel", "subject", "decline", "survey",
        "compromise", "subscribe", "yield", "critical", "discipline",
        "faculty", "issue", "plant", "fine", "course", "engage", "promote",
    ]
    print("\n--- 典型真题多义词抽检 ---")
    for sw in sample_words:
        print(f"  {sw:12s} -> {core_out.get(sw)}")


if __name__ == "__main__":
    main()
