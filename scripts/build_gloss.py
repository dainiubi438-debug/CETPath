"""查词卡「本句义」数据 public/papers/gloss/<id>.json：卷面和听力原文每句里多义实词在这句里的意思。

前端先查这个文件，再拿整句译文对词典义项（src/lib/senseMatch.ts），都没有才现场问 AI。所以这里只收
"本地对不上"的词：多义（词典里不止一个中文义项）、不是虚词、整句译文里对不上唯一义项。
所有结果先进总库 data/cache/gloss/pool.jsonl（每行 {"k": 句子键, "g": {词: "词性 释义"}}），同一句只问一次。可以反复跑。

  python3 -I scripts/build_gloss.py todo [id ...]                列出还缺的句子 → data/cache/gloss/jobs.jsonl
  python3 -I scripts/build_gloss.py run JOBS POOL [--workers 6] [--batch 12] [--limit N] [--config agent.json]
        调模型（OpenAI 兼容接口，配置同 AI 助教后台），结果追加进 POOL；只用标准库，可以直接在服务器上跑
  python3 -I scripts/build_gloss.py write [id ...]               按总库写出 gloss/<id>.json

文件格式：{"id", "by": "ai", "version": 1, "sentences": {句子键: {词(小写原形): "vt. 表达"}}}
"""
import argparse
import json
import re
import sys
import threading
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PAPERS = ROOT / "public" / "papers"
DICT = ROOT / "public" / "dict"
OUT = PAPERS / "gloss"
CACHE = ROOT / "data" / "cache" / "gloss"
POOL = CACHE / "pool.jsonl"
JOBS = CACHE / "jobs.jsonl"
VERSION = 1

WORD = re.compile(r"[A-Za-z]+(?:['’-][A-Za-z]+)*")
CJK = re.compile(r"[\u4e00-\u9fff]")
# WordCard.tsx 的 FUNCTION_WORDS（卡片上不显示本句义）再加上助动词和情态动词：它们多半是助动词，作实义词时卡片现场问 AI
STOP = set(
    "the a an and or but nor of to in on at for with by from as is are was were be been being am it its this that these those "
    "he she they we you i his her their our your my me him them us not no do does did have has had will would can could "
    "should may might must shall than what which who whom whose when where why how up out off about into over down away back through upon".split()
)
Q_HEAD = re.compile(r"^\s*(?:Question\s*|Q\s*)?\d{1,2}\s*[.．:：;；、]\s*|^\s*Question\s*\d{1,2}\s+", re.I)
POS_RE = re.compile(r"^((?:[a-z]+\.\s*(?:&|/|,)?\s*)+)", re.I)


def norm_word(w):
    return re.sub(r"[^a-z'’-]", "", w.lower())


# ---------- 本地能不能对上（和 src/lib/senseMatch.ts 的 pickSense 同一个算法） ----------
def _clean(s):
    s = re.sub(r"[（(][^）)]*[）)]", "", s)
    s = re.sub(r"[\[【<〈][^\]】>〉]*[\]】>〉]", "", s)
    return re.sub(r"[…~～\s]", "", s).strip()


def local_pick(lines, zh):
    if not zh:
        return None
    best, hits = None, []
    for raw in lines:
        line = raw.replace("\\r", "").strip()
        m = POS_RE.match(line)
        for part in re.split(r"[,，;；]", line[m.end(1) if m else 0 :]):
            core = _clean(part)
            if not CJK.search(core):
                continue
            keys = [k for k in (core, re.sub(r"[的地]$", "", core), re.sub(r"^(使|被|把|对)", "", core)) if len(k) >= 2]
            score = max([len(k) * 10 for k in keys if k in zh] + [0])
            if not score and len(core) >= 3:
                n = sum(1 for i in range(len(core) - 1) if core[i : i + 2] in zh)
                if n >= 2:
                    score = n * 3
            if not score:
                continue
            hits.append(core)
            if not best or score > best[1]:
                best = (core, score)
    if best and any(best[0] not in h and h not in best[0] for h in hits):
        return None
    return best


class Dict:
    def __init__(self):
        self.lemma = json.loads((DICT / "lemma.json").read_text("utf-8"))
        self.shards = {}

    def entry(self, w):
        k = w[:1]
        if k not in self.shards:
            p = DICT / "shards" / f"{k}.json"
            self.shards[k] = json.loads(p.read_text("utf-8")) if p.exists() else {}
        return self.shards[k].get(w)

    def lines(self, w):
        e = self.entry(self.lemma.get(w, w)) or self.entry(w)
        return [l for l in e["t"].split("\n") if l] if e else None


def candidates(d, sentence, zh):
    """这句里要问 AI 的词（小写原形，去重、按出现顺序）"""
    out = []
    if CJK.search(sentence):  # 扫描卷子 OCR 出来夹着汉字的乱码句
        return out
    for raw in WORD.findall(sentence):
        w = norm_word(raw)
        if (len(w) < 3 and w not in ("go", "so")) or w in STOP or w in out:  # 两个字母的多是 OCR 断开的词（posi·ti·on）
            continue
        lines = d.lines(w)
        if not lines:
            continue
        senses = [x for x in re.split(r"[,，;；\n]", "\n".join(lines)) if CJK.search(x)]
        if len(senses) < 2 or local_pick(lines, zh):
            continue
        out.append(w)
    return out


def load_pool(path=POOL):
    pool = {}
    if Path(path).exists():
        for line in Path(path).read_text("utf-8").splitlines():
            try:
                x = json.loads(line)
                pool.setdefault(x["k"], {}).update(x["g"])
            except (ValueError, KeyError):
                continue
    return pool


def _T():
    """build_trans 的列句子函数。乱码检测会加载 align_transcripts，要 PyMuPDF、numpy、OpenCV：pip install pymupdf numpy opencv-python-headless"""
    sys.path.insert(0, str(ROOT / "scripts"))
    import build_trans as T

    return T


def paper_jobs(pid, d):
    T = _T()

    tp = PAPERS / "trans" / f"{pid}.json"
    trans = json.loads(tp.read_text("utf-8"))["sentences"] if tp.exists() else {}
    return [(k, s, candidates(d, s, trans.get(k, ""))) for k, s in T.paper_sentences(pid)]


def ids_of(args):
    return args.ids or _T().catalog_ids()


def cmd_todo(args):
    d, pool = Dict(), load_pool()
    seen, n_words = set(), 0
    CACHE.mkdir(parents=True, exist_ok=True)
    with open(JOBS, "w", encoding="utf-8") as f:
        for pid in ids_of(args):
            for k, s, ws in paper_jobs(pid, d):
                ws = [w for w in ws if w not in pool.get(k, {})]
                if not ws or k in seen:
                    continue
                seen.add(k)
                n_words += len(ws)
                f.write(json.dumps({"k": k, "s": s, "w": ws}, ensure_ascii=False) + "\n")
    print(f"{len(seen)} 句、{n_words} 个词要问 → {JOBS}")


# ---------- 调模型 ----------
PROMPT = (
    "下面是英语考试原文里的句子，每句后面列了几个单词。给出每个单词在这句话里的意思。\n"
    "只输出一个 JSON 对象，不要别的字：{\"句子编号\": {\"单词\": \"词性缩写 中文释义\"}}。\n"
    "释义要贴合这句的语境，不超过 10 个字；单词用给出的原样做键；词性用 n. v. vt. vi. adj. adv. prep. conj. 这类缩写。\n\n"
)


def ask(cfg, batch):
    text = PROMPT + "\n".join(f"{i + 1}. {j['s']}\n   单词：{', '.join(j['w'])}" for i, j in enumerate(batch))
    body = {"model": cfg["model"], "messages": [{"role": "user", "content": text}], "max_tokens": 6000, "temperature": 0}
    if "deepseek" in cfg["model"].lower():
        body["thinking"] = {"type": "disabled"}
    req = urllib.request.Request(cfg["base_url"].rstrip("/") + "/chat/completions", data=json.dumps(body).encode(), method="POST")
    req.add_header("Content-Type", "application/json")
    req.add_header("Authorization", f"Bearer {cfg.get('api_key', '')}")
    req.add_header("User-Agent", "yingyu-agent/1.0")
    with urllib.request.urlopen(req, timeout=180) as r:
        d = json.load(r)
    content = d["choices"][0]["message"]["content"] or ""
    m = re.search(r"\{.*\}", content, re.S)
    data = json.loads(m.group(0)) if m else {}
    out = []
    for i, j in enumerate(batch):
        got = data.get(str(i + 1)) or {}
        want = set(j["w"])
        g = {}
        for w, v in got.items():
            w, v = norm_word(str(w)), str(v).strip()
            if w in want and CJK.search(v) and len(v) <= 30:
                g[w] = v
        out.append({"k": j["k"], "g": g})
    return out, d.get("usage") or {}


def cmd_run(args):
    cfg = json.loads(Path(args.config).read_text("utf-8"))
    done = load_pool(args.pool)
    jobs = [json.loads(l) for l in Path(args.jobs).read_text("utf-8").splitlines() if l.strip()]
    for j in jobs:
        j["w"] = [w for w in j["w"] if w not in done.get(j["k"], {})]
    jobs = [j for j in jobs if j["w"]][: args.limit or None]
    batches = [jobs[i : i + args.batch] for i in range(0, len(jobs), args.batch)]
    lock, stat = threading.Lock(), {"ok": 0, "fail": 0, "in": 0, "out": 0, "words": 0}
    t0 = time.time()

    def work(b):
        for attempt in range(3):
            try:
                res, u = ask(cfg, b)
                break
            except Exception as e:  # noqa: BLE001
                if attempt == 2:
                    with lock:
                        stat["fail"] += 1
                    print("失败", type(e).__name__, str(e)[:120], flush=True)
                    return
                time.sleep(5 * (attempt + 1))
        with lock:
            with open(args.pool, "a", encoding="utf-8") as f:
                for x in res:
                    if x["g"]:
                        f.write(json.dumps(x, ensure_ascii=False) + "\n")
            stat["ok"] += 1
            stat["in"] += int(u.get("prompt_tokens") or 0)
            stat["out"] += int(u.get("completion_tokens") or 0)
            stat["words"] += sum(len(x["g"]) for x in res)
            if stat["ok"] % 10 == 0:
                print(f"{stat['ok']}/{len(batches)} 批 {stat['words']} 词 tokens {stat['in']}+{stat['out']} {time.time() - t0:.0f}s", flush=True)

    with ThreadPoolExecutor(args.workers) as ex:
        list(ex.map(work, batches))
    print("完成", stat, f"{time.time() - t0:.0f}s", flush=True)


def cmd_write(args):
    pool = load_pool()
    T = _T()

    OUT.mkdir(parents=True, exist_ok=True)
    n = 0
    for pid in ids_of(args):
        sents = {}
        for k, text in T.paper_sentences(pid):
            if pool.get(k):
                sents[k] = pool[k]
                # 听力题干在界面上去掉了题号（ListeningBar 的 Q_HEAD），去掉题号的句子也要查得到
                stem = Q_HEAD.sub("", text, count=1).strip()
                if stem != text.strip():
                    sents.setdefault(T.trans_key(stem), pool[k])
        if not sents:
            continue
        (OUT / f"{pid}.json").write_text(json.dumps({"id": pid, "by": "ai", "version": VERSION, "sentences": sents}, ensure_ascii=False, separators=(",", ":")), "utf-8")
        n += 1
    print(f"写出 {n} 套 → {OUT}")


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("todo")
    p.add_argument("ids", nargs="*")
    p = sub.add_parser("run")
    p.add_argument("jobs")
    p.add_argument("pool")
    p.add_argument("--workers", type=int, default=6)
    p.add_argument("--batch", type=int, default=12)
    p.add_argument("--limit", type=int, default=0)
    p.add_argument("--config", default="/srv/yingyu/config/agent.json")
    p = sub.add_parser("write")
    p.add_argument("ids", nargs="*")
    a = ap.parse_args()
    {"todo": cmd_todo, "run": cmd_run, "write": cmd_write}[a.cmd](a)


if __name__ == "__main__":
    main()
