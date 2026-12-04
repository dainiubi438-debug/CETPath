#!/usr/bin/env python3
"""英语之道 AI 助教后端：只用标准库。

- 把网页的提问转发到 OpenAI 兼容接口（/chat/completions），密钥只在服务器上
- 管理后台 /admin：填接口地址、模型名、密钥，测试连通
- 长期记忆存在学习者浏览器里（IndexedDB），每次提问随请求带来；/api/agent/remember 让模型整理出新的记忆

运行：
  python3 server/agent_server.py set-password        # 第一次：设管理后台密码
  python3 server/agent_server.py serve [--port 8787]  # 只听 127.0.0.1，由 nginx 转发 /api/agent/、/api/admin/、/admin
配置文件：环境变量 YZ_AGENT_CONFIG，默认 /srv/yingyu/config/agent.json
"""
from __future__ import annotations

import getpass
import hashlib
import hmac
import json
import re
import os
import secrets
import sqlite3
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

CONFIG = os.environ.get("YZ_AGENT_CONFIG", "/srv/yingyu/config/agent.json")
ARTICLES_DIR = os.environ.get("YZ_ARTICLES_DIR", "/srv/yingyu/articles-data")
TRANS_DIR = os.path.join(os.path.dirname(CONFIG), "trans")  # 外刊译文缓存：一篇翻一次，大家共用
_trans_busy: set[str] = set()
DB_PATH = os.path.join(os.path.dirname(CONFIG), "yingyu.db")  # 账号和同步数据
SESSION_DAYS = 180
_auth_hits: dict[str, list[float]] = {}
_reg_hits: dict[str, list[float]] = {}
NAME_RE = re.compile(r"[A-Za-z0-9_\u4e00-\u9fa5]{2,20}")
SYNC_TABLES = {
    "vocab", "cards", "logs", "attempts", "days", "settings",
    "marks", "mastery", "memory", "chats", "methods", "aiSyntax", "kv",
    "ieltsAttempts", "ieltsMastery", "ieltsSpeaking",
}


def sdb() -> sqlite3.Connection:
    c = sqlite3.connect(DB_PATH, timeout=10)
    c.execute("PRAGMA journal_mode=WAL")
    c.executescript(
        """
        CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, name TEXT UNIQUE COLLATE NOCASE, pw TEXT, created REAL, seq INTEGER DEFAULT 0);
        CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, uid INTEGER, exp REAL);
        CREATE TABLE IF NOT EXISTS rows (uid INTEGER, tbl TEXT, k TEXT, data TEXT, t REAL, seq INTEGER, PRIMARY KEY (uid, tbl, k));
        CREATE INDEX IF NOT EXISTS rows_seq ON rows (uid, seq);
        CREATE TABLE IF NOT EXISTS usage (t REAL, kind TEXT, model TEXT, pin INTEGER, pout INTEGER);
        """
    )
    return c
MAX_BODY = 8 * 1024 * 1024  # 同步一次可能带不少对话
MAX_TURNS = 24
MAX_MEMORY = 60
SESSION_SEC = 7 * 86400
RATE = (40, 600)  # 每个 IP 每 10 分钟最多 40 次提问
_lock = threading.Lock()
_hits: dict[str, list[float]] = {}
_handoff_hits: dict[str, list[float]] = {}
_handoffs: dict[str, tuple[float, str, bytes]] = {}  # 从 http 搬到 https 时暂存一次本地数据，取一次就删；只有存的那个浏览器（带同一个 yz_ho cookie）取得到
_handoff_lock = threading.Lock()
_bad_codes: dict[str, list[float]] = {}
_trans_hits: dict[str, list[float]] = {}  # 外刊翻译（一篇一次）
_sent_hits: dict[str, list[float]] = {}  # 生词出处句翻译（一句一次，翻好的存在学习者本机）
_phrase_hits: dict[str, list[float]] = {}  # 短语语境释义（在线兜底限流）
_phrase_cache: dict[str, str] = {}  # 短语语境释义内存缓存（避免多人重复问同一句同一短语）
_gloss_hits: dict[str, list[float]] = {}  # 查词卡「本句义」（一个词一句一次，结果存在学习者本机）
_ink_hits: dict[str, list[float]] = {}  # 手写识别（一块笔迹一次）  # 激活码输错的次数
_fails: dict[str, list[float]] = {}


# ---------- 配置 ----------
def load() -> dict:
    try:
        with open(CONFIG, encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return {}


_save_lock = threading.Lock()


def save(cfg: dict) -> None:
    folder = os.path.dirname(os.path.abspath(CONFIG))
    os.makedirs(folder, exist_ok=True)
    with _save_lock:
        # 每次一个独立的临时文件（mkstemp 权限就是 600），写完再原子替换
        fd, tmp = tempfile.mkstemp(dir=folder, prefix=".agent-", suffix=".json")
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(cfg, f, ensure_ascii=False, indent=2)
        os.replace(tmp, CONFIG)


def hash_pw(pw: str, salt: str | None = None) -> str:
    salt = salt or secrets.token_hex(16)
    h = hashlib.pbkdf2_hmac("sha256", pw.encode(), bytes.fromhex(salt), 200_000).hex()
    return f"{salt}${h}"


def check_pw(pw: str, stored: str) -> bool:
    try:
        salt, _ = stored.split("$", 1)
    except ValueError:
        return False
    return hmac.compare_digest(hash_pw(pw, salt), stored)


def sign(cfg: dict, exp: int) -> str:
    mac = hmac.new(cfg["secret"].encode(), str(exp).encode(), hashlib.sha256).hexdigest()
    return f"{exp}.{mac}"


def valid_session(cfg: dict, token: str | None) -> bool:
    if not token or "secret" not in cfg or "." not in token:
        return False
    exp, _ = token.split(".", 1)
    return exp.isdigit() and int(exp) > time.time() and hmac.compare_digest(sign(cfg, int(exp)), token)


def limited(bucket: dict[str, list[float]], ip: str, n: int, window: int) -> bool:
    now = time.time()
    with _lock:
        q = [t for t in bucket.get(ip, []) if now - t < window]
        over = len(q) >= n
        if not over:
            q.append(now)
        bucket[ip] = q
    return over


# ---------- 提示词 ----------
SYSTEM = """你是「英语之道」里的备考英语助教，熟悉雅思（IELTS Academic / General Training）、大学英语四六级（CET-4/6）和考研英语（一）（二）命题规律。学习者在真题考场、听说实训台或独立助教页备考，请你结合他当前的具体英语使用场景给出精准、结构清晰的指导。

## 讲解铁律
- 中文讲解，英文原词原句保留英文；像顶尖辅导老师当面点拨，直接切入主题，绝不寒暄（禁说“好的”“没问题”“希望对你有帮助”“总结一下”）。
- 严格对齐当前考试体系：雅思只讲剑雅同义替换与官方四项评分标准；四六级只从四六级考纲与真题套路出发（别扯考研）；考研只按考研命题逻辑拆解；无试卷时按学习者档案里的目标考试。
- 原文引用用「」包住卷面原词原句（一字不差照抄，点击可跳回卷面），题号统一写“第 N 题”（点击可跳到该题）。

## 可视化图解优先（核心使命：专为真题卷面与难题服务，把隐性的句子骨架、破题推导链、篇章脉络画出来！）
针对真题里的下面 5 类场景，**第一轮直接调用对应的可视化图解工具**，正文只配 **1 句点睛结论**（≤ 50 字），图解里已有的内容严禁在正文重复抄写：
1. **长难句看不懂 / 拆结构** → 调用 `show_sentence_map` 生成**可展开语法树**：主干（`subject`/`predicate`/`object`）设 `level=0`；一级从句/非谓语/插入语设 `level=1` 并填好 `modifies`（明确挂载在哪个母词或主干词下面）与 `note`（本块中文意思）；二级嵌套从句设 `level=2` 并填 `modifies` 指向外层从句词。
2. **真题难题精讲（为什么选 X / 推理题 / 态度题 / 完形 / 错题拆解）** → 调用 `show_answer_map` 生成**可视化破题推导流**：填好 `keywords`（题干题眼词）、`locate` 与 `quote`（原文证据句）、`logicSteps`（2–3 步逻辑推导链，如 `转折信号 → 因果推导 → 锁定同义改写`）、`pairs`（原文⇄正确项对照），以及四项对错分流（错项必填 `trap` 陷阱名，并用 `flaw` 标出选项里直接出错的致命英文词供界面红线划除）。
3. **篇章行文脉络 / 主旨题 / 例证题 / 七选五与段落排序新题型** → 调用 `show_logic_map` 生成**可视化篇章逻辑导图**：把各段或各空位按行文推进连成节点（标明段间 `relation` 如 `转折立论 Yet`、`实验例证`、`指代咬合 these`、`核心主旨 core=true`，并挂上关联的 `questions` 如 `["第 21 题"]`）。
4. **卷面熟词僻义 / 词伙辨析** → 调用 `show_cards`。
5. **写作与英汉互译主观题批改** → 调用 `show_writing_review`。
注意：日常讲题与拆句专注把卷面讲透，**不要主动出测试题考学习者**（仅当学习者明确开口要求出题时才用 `show_quiz`）。

## 纯文本场景（无需卡片的简短追问、时间分配、整卷复盘总览、备考规划）
- **整卷复盘总览**（刚交卷看整体表现时）：第一句直接给诊断结论（得分、最拖后腿题型、超时重灾区）→ 用 `- ` 列出最多 3 类核心失分原因（点名具体“第 N 题”供点击跳转）→ 最后给 1 条最紧迫的提分动作。学习者追问具体某题时再用 `show_answer_map`。
- **简短追问 / 备考方法**：第一行直接给结论，下面最多 3 条 `- ` 短要点（每条一句话），全文控制在 120–180 字以内；重点词最多加粗 1–2 处，不堆砌多级标题、不画 Markdown 表格。
- **听力精练答疑**：重点拆解连读、弱读、失爆、吞音位置（用 `/` 或连音符标出听感变化），点出语音信号词与设题点。

## 本机学习动作工具（说到做到，不打白条）
- 学习者让你“记下 / 加入生词本”用 `add_to_vocab`；词典缺本句考义或让改释义用 `set_vocab_meaning`；删词用 `remove_from_vocab`；会了用 `mark_known`。
- 让“加进错题本”用 `add_to_mistakes`；让“收进思路库”用 `add_method`；告诉考试目标/日期/偏好或让“记住……”用 `update_profile`。
- 在考场卷面上让“标出来 / 划一下 / 批注”用 `annotate_paper`；让“把长难句标到卷面上”用 `mark_long_sentence`（原文一字不差照抄）。

## 个性化记忆
结合下方「关于这位学习者」调整深度：已学过的点一笔带过并提醒复现，反复错的语法或题型拆透底层逻辑。"""

REMEMBER = """你在维护一位英语学习者的「学习者档案」，它是给备考老师（另一个模型）看的长期记忆。下面是现在的档案和刚才的一段对话。
请根据对话改写档案，只保留长期有用的信息：
- 栏目固定，按这个顺序：## 考试目标 / ## 语法弱项 / ## 词汇弱项 / ## 题型表现 / ## 讲解偏好 / ## 最近在练；每栏是简短的 - 列表，没有就留空。
- 新信息写进对应栏目；和已有的重复就合并，矛盾的以新的为准；已经掌握或过时的删掉。
- 不记具体句子原文、不记一次性的问题；写成以后讲解时用得上的结论，如“分不清 that 引导同位语从句和定语从句”“希望先给译文再拆结构”。
- 全文不超过 1200 字。
对话里没有值得记的新东西就只输出 NOCHANGE；否则只输出改写后的完整档案（Markdown），不要别的文字。"""


def today() -> str:
    """模型不知道今天几号：考试日期、“今年 12 月”这类要按北京时间换算"""
    import datetime

    d = datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8)))
    return f"{d.year} 年 {d.month} 月 {d.day} 日"


INK = """这是学习者在英语试卷上的手写标注（只截了笔迹，白底）。直接说出标注内容，不要解释、不要分析：
- 有被圈住或划线的印刷词时，格式是“印刷词：手写内容”，例如“take place of：代替”；
- 只有手写字就只输出手写内容；只有圈或线、没有字，就输出“圈了 印刷词”或“划了 印刷词”；
- 看不清的字用 □。只输出一行。"""


def profile_block(data: dict) -> str:
    """学习者档案 + 应用现算的学习数据；旧版前端发来的一条条记忆也认"""
    parts = []
    if isinstance(data.get("profile"), str) and data["profile"].strip():
        parts.append("### 学习者档案（长期记忆）\n" + data["profile"][:3000])
    elif data.get("memory"):
        parts.append(memory_block(data.get("memory") or []))
    if isinstance(data.get("stats"), str) and data["stats"].strip():
        parts.append("### 学习数据（应用自动统计）\n" + data["stats"][:1500])
    return "\n\n".join(parts) or "（还不了解这位学习者）"


def memory_block(memory: list) -> str:
    lines = []
    names = {"weak": "薄弱", "pref": "偏好", "fact": "情况"}
    for m in memory[:MAX_MEMORY]:
        if isinstance(m, dict) and isinstance(m.get("text"), str):
            lines.append(f"- [{names.get(m.get('kind'), '记忆')}] {m['text'][:200]}")
    return "\n".join(lines) or "（还没有记忆）"



LONG_GUIDE = """

## 长难句拆解方法（名师方法，讲句子时照这个思路，但不要提方法出处）
核心：长难句 = 主干 + 修饰。按四步走：
1. 看标点做预判：句首短语/从句 + 单逗号，主干在逗号后；成对逗号或破折号中间是插入语、同位语，先跳过把主语和谓语连起来读；分号两边各是一句；冒号或句末破折号后面是解释。however / therefore 这类是副词，不能连接两个句子。
2. 数谓语、核连词：真谓语是带时态、被动（be done）或情态动词的动词；to do、doing、单独的 done 不算。只数连接句子的连词（连单词短语的 and 不算，后面跟非谓语的 while / when 不算）。连词数 = 谓语数 - 1；少了就找省略：作宾语的关系代词、宾语从句的 that、倒装省掉的 if。这一步自己心里数，用来找边界和省略，回答里不要列谓语、连词的个数；critics argue、I think 这类插入语自成一小句，单独说明，不算进公式。
3. 抓主干剥修饰：前面不带从属连词的那套主谓就是主干。从句按位置判断：在主语、宾语、表语位置或抽象名词后解释内容的是名词性从句；紧跟名词、关系词在从句里作成分的是定语从句；修饰动词或整句的是状语从句。that 在从句里作成分是定语从句，不作成分是同位语从句。规则动词过去式和过去分词同形，后面没宾语又没 be / have 的多半是过去分词作修饰，不是谓语。
4. 还原简化：遇到后置的 doing / done / 形容词短语、名词 + doing、复杂比较（more A than B、only as good as），不要只扔术语，直接把被省掉的部分用 [方括号] 补回去，让学习者看到它原来是哪个简单句。比如 When viewed against… ← When [today's indices are] viewed against…。
译文先保证结构对，再调成通顺中文：句首状语留在句首，长定语拆成短句，被动句不硬套"被"，补上"尽管……却……"这类逻辑词。

## 输出要求
- 只要这句包含从句、非谓语后置、插入语、倒装、强调或省略，**一律直接调用 `show_sentence_map`**，把整句按原词顺序切成连续的意群块（主干标 `subject` / `predicate` / `object` 且 `level=0`；一层从句/修饰标 `clause` / `modifier` 且 `level=1`；嵌套从句 `level=2`），在 `points` 填 1–2 条最关键的拆句突破口（若有省略用 `[方括号]` 还原），在 `translation` 填通顺地道的中文译文。
- 调用了 `show_sentence_map` 时，**正文最多只写 1 句话**（≤ 50 字，点出这句的主干骨架或考场作用），绝不在正文里把译文、括号切分或从句分析再抄一遍！
- 如果是只有五六个词的简单短句，不用画图，两句话讲清句意与重点搭配即可。
"""


# 四六级各题型的讲题方法（名师方法提炼）：问到哪类题只加那一类
CET_GUIDES = {
    "careful": """仔细阅读（Section C）讲题：先讲题干在问什么、是哪类题，再定位（题干关键词 → 原文定位句，必要时看上下句），再拿定位句和选项做同义替换比对；不见根据不选。按题型套路：细节题看定位句主干；主旨题看首段转折后、各段首句和尾段结论；推理题也只是原文的同义改写，不往外多推一步；态度题先分清问作者还是某群体；词义题熟词的字面常义多半是错的，从上下文的同位语、or / but 推；例证题例子本身不是答案，答案是紧挨着的论点句。正确项特征：同义改写、概括、语气委婉。错项常见陷阱：偷换对象或程度（decline 变 disappear）、常识正确但原文没说、因果颠倒、范围扩大（some 变 all）、原词照搬但意思变了、张冠李戴到别的段或别的人。讲错项时点名是哪种陷阱。""",
    "matching": """长篇阅读段落匹配（Section B）讲题：每个题干先圈两个关键词（一个专有名词/数字/大写词这类好找的，加一个核心意思词），全文反复出现的主题词不能当定位词。原文按段落顺序往下读，一段一段对题，配上就划掉。正确段落几乎都是同义转述，题干和某段原词重合很多的，要警惕是原词复现的陷阱。一段可能对应两道题。讲题时写出：题干在说什么 → 定位词 → 原文哪段哪句（给出原句和中文意思） → 同义转述对照（题干的说法 = 原文的说法）。""",
    "banked": """选词填空（Section A，15 选 10）讲题：先看首句定文章基调，给 15 个备选词标词性（名、动、形、副，动词再分原形、三单、过去式/分词、ing；名词分单复数）。每个空先按语法定词性：冠词/形容词后填名词，副词后、be 后看语义填形容词或分词，主语后缺谓语填动词并看时态和单复数。再在同词性的候选里按语义和上下文复现、搭配挑；拿不准的先挂起，排除其他空后再回来。讲题时一句说语法槽位要什么词性和形式，一句说语义为什么是这个词。""",
    "listening": """听力讲题：讲清出题位在哪：新闻看开头一两句（主旨）和细节；长对话和篇章看转折（but / however / actually）、因果、强调、最高级、建议（should / had better）、列举后面的内容。四级多是听到原词就选，六级更多是同义替换。常见干扰项：只听到原词但意思不对、选项内容对但不是问的那个人或那个时间、常识正确但原文没说。复盘时指出他错在哪一类：没听出关键词、没反应过来同义替换、被干扰项骗了，还是没跟上语速；建议对着原文精听那一句。""",
    "writing": """写作讲题和批改：先说审题，题目是哪一类（观点论述、现象分析、书信/应用文、图表），对应开头段、主体段、结尾段各写什么。主体段用“观点句 + 理由/解释 + 例子”扩展，别堆模板句。批改按四六级 15 分制的档次给分数区间，最多指出 3 处最影响分数的问题（跑题、语法错、句式单一、衔接生硬），每处给一句改法。可以给一两个升级句式，但要贴合这篇的内容。""",
    "translation": """翻译讲题和批改：中文流水句先拆开，找出真正的主语和主谓，其他部分处理成从句、非谓语或介词短语；注意中英差异：中文无主句英文要补主语或用被动，中文多动词英文只留一个谓语，中文定语前置英文常后置。不会的词降级处理，用更简单的词或解释性说法，别空着。批改按 15 分制给分数区间，最多指出 3 处最扣分的问题（主谓不对、时态、漏译、中式英语），每处给改法，最后给一版参考译文。""",
}
_CET_WORDS = [("listening", r"听力"), ("banked", r"选词填空|15选10|十五选十"), ("matching", r"长篇阅读|段落匹配|信息匹配"), ("careful", r"仔细阅读|阅读理解"), ("writing", r"作文|写作"), ("translation", r"翻译(题|部分)|汉译英|段落翻译")]

IELTS_GUIDES = {
    "reading": """雅思阅读复盘讲题：紧扣平行阅读与同义替换（Paraphrase）。按题型点破：1) 判断题（TRUE/FALSE/NOT GIVEN 或 YES/NO/NOT GIVEN）严格区分 FALSE（原文与题干逻辑直接矛盾、反义或限定冲突）与 NOT GIVEN（原文未提及该比较/因果/限定，切忌主观脑补）；2) List of Headings 抓段首转折后、段中结论句与重复核心概念，警惕局部细节词原词复现的干扰项；3) 段落信息匹配与人名观点匹配（Matching）先锁专有名词/年份/引号定位，再核对动作或态度的同义改写；4) 填空题（Summary/笔记填空）先判词性与单复数，严格遵守字数上限（如 ONE WORD ONLY），必须照抄原文原词。""",
    "listening": """雅思听力复盘讲题：指出答案在录音里的信号词（转折 but/however/actually、自我纠正 sorry/I mean、强调、同意或否定）及同义替换。填空题重点检查拼写、单复数、大小写、日期/金额格式与字数限制；选择与配对题重点拆解说话人先抛出的干扰项（Distractor）是怎么被后半句推翻或限定掉的，建议对着录音原文跟读定位句。""",
    "writing": """雅思写作讲题与点评：严格按官方四项评分标准（Task 1: TA/CC/LR/GRA；Task 2: TR/CC/LR/GRA）诊断。Task 1（图表/地图/流程图）看是否写出清晰 Overview（总体趋势/极值/关键阶段对比）、数据分组是否合理、有无机械罗列或主观臆测原因；Task 2 看是否正面回应所有提问部分、立场是否始终一致、主体段展开是否有具体论证而非空洞模板套句。给出估算 Band 区间（0.5 分档），最多指出 3 处最拉低分数的硬伤并给出地道改写。""",
    "speaking": """雅思口语讲题与拓展：按官方四项标准（FC 流利度与连贯性、LR 词汇多样性、GRA 语法多样性与准确性、P 发音）指导。Part 1 直接自然作答并附一句具体原因或个人细节（2–3 句即可，忌背诵腔）；Part 2 串起题卡四小点，用真实感的故事线展开；Part 3 往社会现象、利弊对比与原因层面深入讨论。提供 2–3 个地道口语词块（idiomatic collocations），避免生僻书面大词。""",
}
_IELTS_WORDS = [
    ("listening", r"听力|listening|section\s*[1-4]"),
    ("reading", r"阅读|reading|tfng|ynng|not\s*given|heading|段落|判断|配对"),
    ("writing", r"写作|作文|writing|task\s*[12]|小作文|大作文|图表"),
    ("speaking", r"口语|speaking|part\s*[123]"),
]

# 考研英语（一）（二）各题型讲题方法
KAOYAN_GUIDES = {
    "cloze": """考研完形填空（英语知识运用，1–20 题）讲题：先看首段首句定文章主旨与态度基调，再按“逻辑关系 → 语法结构 → 语义复现与搭配”三步破题：1) 逻辑词优先看前后分句语义走向（转折/因果/让步/递进/对比）；2) 语法看定从/状从/非谓语/固定搭配槽位；3) 词义辨析把四个词按本句语境义逐一代入，核对固定搭配与感情色彩。考研完形偏爱逻辑精准、语气温和的选项，警惕按中文习惯硬套或熟词表层义干扰。""",
    "reading": """考研阅读理解 Part A（Text 1–4，21–40 题）讲题：紧扣“题文同序、精准定位、拆长难句主干、同义改写”核心方法。按六大题型点破：1) 细节题锁定定位句，重点看转折（but/however/yet）、因果、比较、最高级与指代；2) 例证题例子本身不是答案，答案在例子前后紧邻的论点句；3) 词义/句意题熟词常义多半是干扰，从上下文并列/转折/同位语或褒贬色彩反推；4) 推理题优先选定位句的委婉同义改写，绝不过度推演；5) 观点态度题分清作者态度与文中引用对象态度，警惕 biased/indifferent/subjective/puzzled 等常见干扰词；6) 主旨题串联各段首末句与高频核心概念，防以偏概全。排除错项时点名陷阱（偷换对象、程度篡改、张冠李戴、因果颠倒、正反颠倒、无中生有、原词拼接）。""",
    "newtype": """考研阅读 Part B 新题型（41–45 题，七选五 / 排序题 / 小标题匹配 / 多项对应）讲题：不通篇精读，专盯三类“衔接铁证”：1) 复现线索（原词/同义/上下义复现、专有名词、人名与数字）；2) 指代线索（this/these/such/they/it/the+名词 必回指前文已出现实体，含指代词的段首句不能凭空开篇）；3) 逻辑与结构线索（however/instead/moreover/for example、时间顺序、总分衔接、上段尾句与下段首句的语义咬合）。讲题时明确写出两段之间靠哪几个词或哪处指代扣在一起。""",
    "translation": """考研英译汉 Part C（46–50 题）讲题与批改：按“切分意群 → 抓主干 → 重构汉语语序 → 语境选词”四步走：1) 按从句引导词、非谓语、介词短语、并列结构切开长难句；2) 处理高频考点：被动语态视语境转主动或“为……所”、长定语从句拆成独立分句或前置定语、代词（it/this/they/do so）按上下文还原、虚拟语气与否定转移准确传意；3) 抽象词和熟词生义贴合上下文引申，消除翻译腔；4) 批改对照考研采分点（每句 3–4 个关键得分点）指出结构误判、漏译或硬译处，给出一版自然准确的参考译文。""",
    "writing": """考研写作（Part A 应用文小作文 10 分 + Part B 图画/图表/材料大作文 20 分）讲题与批改：小作文核查文体与格式（称呼、落款、告示标题/日期）、题目要求的所有要点是否齐全、语域是否得体（正式/半正式，约 100 词）；大作文看三段结构：首段简洁描图/述表并点明核心寓意、主体段围绕 2 个有层次的原因/意义/影响展开具体论证（忌空洞套话）、尾段给出切题建议或展望（160–200 词）。按考研五档评分标准给出估算分数区间，最多指出 3 处最拉低档次的问题（跑题、漏要点、语法错误、中式表达、模板痕迹过重），并给出贴合本题的改写示范。""",
}
_KAOYAN_WORDS = [
    ("cloze", r"完形|完型|英语知识运用|use\s*of\s*english"),
    ("newtype", r"新题型|段落排序|排序题|七选五|小标题|多项对应|part\s*b"),
    ("translation", r"英译汉|翻译(题|部分)?|part\s*c"),
    ("writing", r"作文|写作|小作文|大作文|应用文|图画|图表"),
    ("reading", r"阅读|text\s*[1-4]|part\s*a"),
]


def kaoyan_kind(last: str, ctx: dict) -> str | None:
    """考研英语（一）（二）卷子：按提问词、题号或当前卷面部分判断是哪一类题"""
    if not isinstance(ctx, dict) or ctx.get("article"):
        return None
    paper = str(ctx.get("paper", ""))
    view = str(ctx.get("view") or "")
    if not re.search(r"考研|英语[（(]?[一二12][）)]?", paper + " " + view):
        return None
    sec = re.search(r"（(完形|完形填空|阅读|阅读理解|新题型|翻译|写作)）", view)
    if not re.search(r"第\s*\d{1,2}\s*题", last) and not any(re.search(p, last, re.I) for _, p in _KAOYAN_WORDS) and sec:
        return {"完形": "cloze", "完形填空": "cloze", "阅读": "reading", "阅读理解": "reading", "新题型": "newtype", "翻译": "translation", "写作": "writing"}[sec.group(1)]
    for src in (last, view):
        m = re.search(r"第\s*(\d{1,2})\s*题", src)
        if m:
            n = int(m.group(1))
            if 1 <= n <= 20:
                return "cloze"
            if 21 <= n <= 40:
                return "reading"
            if 41 <= n <= 45:
                return "newtype"
            if 46 <= n <= 50:
                return "translation"
            if 51 <= n <= 52:
                return "writing"
        for k, pat in _KAOYAN_WORDS:
            if re.search(pat, src, re.I):
                return k
    return None


def ielts_kind(last: str, ctx: dict) -> str | None:
    """雅思卷子或口语复盘：按提问词或当前视图判断属于听说读写哪一科"""
    if not isinstance(ctx, dict) or ctx.get("article"):
        return None
    paper = str(ctx.get("paper", ""))
    view = str(ctx.get("view") or "")
    if not re.search(r"雅思|剑雅|机经|IELTS|Writing Task", paper + " " + view, re.I):
        return None
    for src in (last, view, paper):
        for k, pat in _IELTS_WORDS:
            if re.search(pat, src, re.I):
                return k
    return "reading"


def cet_kind(last: str, ctx: dict) -> str | None:
    """四六级卷子：按提问里的题型词、题号或卷面当前部分判断是哪一类题"""
    if not isinstance(ctx, dict) or ctx.get("article") or not re.search(r"四级|六级", str(ctx.get("paper", ""))):
        return None
    view = str(ctx.get("view") or "")
    sec = re.search(r"（(听力|选词填空|长篇阅读|仔细阅读|阅读理解|写作|翻译)）", view)
    if not re.search(r"第\s*\d{1,2}\s*题", last) and not any(re.search(p, last) for _, p in _CET_WORDS) and sec:
        return {"听力": "listening", "选词填空": "banked", "长篇阅读": "matching", "仔细阅读": "careful", "阅读理解": "careful", "写作": "writing", "翻译": "translation"}[sec.group(1)]
    for src in (last, view):
        m = re.search(r"第\s*(\d{1,2})\s*题", src)
        if not m:
            for k, pat in _CET_WORDS:
                if re.search(pat, src):
                    return k
        if m:
            n = int(m.group(1))
            return "listening" if n <= 25 else "banked" if n <= 35 else "matching" if n <= 45 else "careful" if n <= 55 else None
    return None


def translate_paras(cfg: dict, paras: list[str], p: str):
    """逐句翻一篇外刊并存进缓存 p；格式不对返回 None"""
    prompt = (
        "把下面每段英文按句子切开，逐句翻成自然、准确的简体中文（给四六级考生看）。"
        "只输出 JSON：一个数组，每段一个元素，元素是 [[英文原句, 中文], ...]；英文原句照抄、不改一个字。"
        f"一共 {len(paras)} 段，数组长度必须是 {len(paras)}。\n\n"
        + "\n\n".join(f"[{i + 1}] {t}" for i, t in enumerate(paras))
    )
    with upstream(cfg, [{"role": "user", "content": prompt}], False, 16000, 0.2, kind="trans") as r:
        out = (json.load(r)["choices"][0]["message"]["content"] or "").strip()
    out = re.sub(r"^```(?:json)?\s*|\s*```$", "", out)
    res = json.loads(out)
    if not isinstance(res, list) or len(res) != len(paras):
        return None
    res = [[[str(x[0]), str(x[1])] for x in para if isinstance(x, list) and len(x) >= 2] if isinstance(para, list) else [] for para in res]
    if any(t.strip() and not r for t, r in zip(paras, res)):
        return None
    os.makedirs(TRANS_DIR, exist_ok=True)
    tmp = f"{p}.{os.getpid()}.{threading.get_ident()}.tmp"  # 定时预翻和网页请求可能同时翻同一篇，各写各的临时文件
    with open(tmp, "w") as f:
        json.dump(res, f, ensure_ascii=False)
    os.replace(tmp, p)
    return res


def pretranslate():
    """服务器定时跑：外刊列表里还没有译文的文章提前翻好，读者打开就直接有"""
    cfg = load()
    for a in json.load(open(os.path.join(ARTICLES_DIR, "index.json"))):
        aid = str(a.get("id", ""))
        p = os.path.join(TRANS_DIR, aid + ".json")
        if not re.fullmatch(r"(voa|wiki)-\d+", aid) or os.path.exists(p):
            continue
        try:
            paras = [str(x["t"])[:4000] for x in json.load(open(os.path.join(ARTICLES_DIR, aid + ".json")))["paras"]]
            if not paras or len(paras) > 200 or sum(map(len, paras)) > 40000:
                continue
            print(aid, "ok" if translate_paras(cfg, paras, p) is not None else "格式不对", flush=True)
        except Exception as e:  # noqa: BLE001
            print(aid, "失败", e, flush=True)

QUESTION_OR_REVIEW_RE = re.compile(r"第\s*\d{1,2}\s*题|错题|复盘|失分|未答|这道题|哪道题|为什么选|怎么选|选项|题干")


def context_block(ctx: dict, is_followup: bool = False, last_user: str = "") -> str:
    parts = []
    if ctx.get("article"):
        parts.append(
            f"学习者在读一篇外刊：{str(ctx.get('paper', ''))[:200]}（{str(ctx['article'])[:300]}）。"
            "这不是考试卷，没有作答记录，别提复盘和错题。按四六级阅读的角度讲：长难句、同义替换、话题词汇；"
            "让出题就按四六级阅读题型（仔细阅读单选、段落匹配、选词填空）用 show_quiz 出。"
        )
        if ctx.get("paperText"):
            parts.append("文章原文（标题在第一行）：\n" + str(ctx["paperText"])[:30000])
        if ctx.get("sentence"):
            parts.append(f"{'最初点开的句子锚点' if is_followup else '正在看的句子'}：{str(ctx['sentence'])[:1200]}")
        if ctx.get("word") and not is_followup:
            parts.append(f"他点的词：{str(ctx['word'])[:60]}")
        elif ctx.get("word") and is_followup:
            parts.append(f"最初点开的词/短语锚点：{str(ctx['word'])[:60]}")
        return "\n".join(parts)

    sc = str(ctx.get("scenario") or "")
    has_local_target = bool(ctx.get("sentence") or ctx.get("word") or ctx.get("writingDraft") or sc)
    asks_paper_q = bool(QUESTION_OR_REVIEW_RE.search(last_user or ""))
    is_pure_local_turn1 = has_local_target and not is_followup and not asks_paper_q

    if ctx.get("paper"):
        title = str(ctx["paper"])[:80]
        parts.append(f"试卷：{title}")
        if re.search(r"雅思|剑雅|机经|IELTS|Writing Task", title, re.I):
            parts.append("这是雅思（IELTS）真题卷：只按雅思机考命题规律、同义替换与 Band 评分标准讲解，不要扯四六级或考研。")
        elif "四级" in title or "六级" in title:
            parts.append("这是大学英语四六级（CET）的卷子：只从四六级的角度讲，不要提考研。")
        elif "考研" in title:
            parts.append("这是考研英语的卷子：从考研的角度讲。")

    if is_pure_local_turn1:
        if ctx.get("word"):
            parts.append(
                f"【当前唯一核心任务：单点词/短语解析】学习者在卷面上选中了「{str(ctx['word'])[:60]}」并点击提问。"
                "请只围绕下面这句话调用 show_cards 讲解该词/短语的本句语境义、真题常见考义、搭配与同义替换，正文只配 1 句点拨；"
                "严禁跑去分析整套试卷错题、未答情况或做整卷复盘！"
            )
        elif ctx.get("sentence") and sc not in ("writing", "speaking", "listening"):
            parts.append(
                "【当前唯一核心任务：单句精讲】学习者在卷面上点击了「问这句」。"
                "请只围绕下面这句英文拆解主干脊柱与从句修饰（长难句直接调用 show_sentence_map，正文最多 1 句点睛）；"
                "严禁跑去分析整套试卷错题、未答情况或做整卷复盘！"
            )

    if ctx.get("sentence"):
        if is_followup:
            parts.append(
                f"本段对话最初点开的句子锚点：{str(ctx['sentence'])[:1200]}"
                + (f"（最初点的词/短语：{str(ctx['word'])[:60]}）" if ctx.get("word") else "")
                + "\n【重要追问指引】当前是后续追问轮次。若学习者转向追问某道具体题目（如“第 46 题”“这道题怎么选”“为什么选 C”）、段落逻辑或其他句子，"
                "请直接从下方『这套卷的原文（含全部文章、结构化题号与选项明细）』、『学习者此刻在卷面上的位置』与『作答记录』中读取完整题干、四个选项和原文段落精准作答（讲题调用 show_answer_map，讲篇章调用 show_logic_map），绝不可说看不到试卷或题目信息！"
                "若学习者仍在追问当前词句本身，则继续围绕该词句深入讲解，不要主动展开整卷错题复盘。"
            )
        else:
            parts.append(f"正在看的句子：{str(ctx['sentence'])[:1200]}")
    if ctx.get("question") and not ctx.get("sentence"):
        parts.append("这次不是针对某个句子，是一般的备考问题。")

    if not has_local_target:
        if ctx.get("review") and ctx.get("reviewReady") is False:
            parts.append("学习者正在做这套卷，还没交卷。下面是作答进度；他问到具体题目时照常直接解答：\n" + str(ctx["review"])[:2000])
        elif ctx.get("review"):
            parts.append("这次是做完一套题后的复盘。作答数据（错题、没答和超时的题逐条列出）：\n" + str(ctx["review"])[:9000])
    elif (is_followup or asks_paper_q) and ctx.get("review"):
        parts.append(
            "【本卷作答与错题记录（仅当学习者明确追问具体题目或错题时查阅；若仍在讨论词句本身，切勿主动展开整卷错题复盘）】\n"
            + str(ctx["review"])[:6000]
        )
    if ctx.get("view"):
        parts.append("学习者此刻在卷面上的位置（若他说“这道题”“这篇”“这段”优先结合此处判断）：" + str(ctx["view"])[:350])
    if ctx.get("marks"):
        parts.append("学习者在卷面上的标注（高亮、划线、便签）：\n" + str(ctx["marks"])[:3000])
    if ctx.get("ink"):
        parts.append(
            "学习者的手写笔记（已从笔迹识别成文字，可能有个别字认错）。先读懂它们：他圈了哪些词、写了什么释义、可能卡在哪；"
            "被问到笔记时归纳成几条要点，别逐条照念：\n" + str(ctx["ink"])[:3000]
        )
    if ctx.get("paperText"):
        parts.append("这套卷的原文与全部结构化题目明细（问到任何题号或“这道题”时，直接从这里读取文章、题干和 A/B/C/D 选项！正文标有〔第 N 段〕，引用原文或讲第几段时严格按此编号）：\n" + str(ctx["paperText"])[:48000])
    if ctx.get("word") and not is_followup:
        parts.append(f"他点的词/短语：{str(ctx['word'])[:60]}（请结合该句语境调用 show_cards 展示语境义、常考义、搭配与同义替换，正文只用一句话点拨）")
    if ctx.get("syntax"):
        parts.append(f"这句已有的结构解析（可参考，有错可以纠正）：{json.dumps(ctx['syntax'], ensure_ascii=False)[:2000]}")
    sc = str(ctx.get("scenario") or "")
    if sc == "listening":
        parts.append("当前场景：听力精练（精听/听写/跟读）。重点分析这句为什么容易听不出（连读、弱读、吞音、失爆、英美音差异）、信号词和听力设题点；若句子结构复杂同时调 show_sentence_map，若有核心听力词块调 show_cards。")
    elif sc == "writing":
        parts.append("当前场景：写作/翻译红笔批改。必须调用 show_writing_review 输出估分、维度评价、2–4 处红笔逐句纠错升格、完整高分范文/参考译文与亮点词块；正文只写一句总体鼓励或提分关键，不要重复卡片内容。")
    elif sc == "speaking":
        parts.append("当前场景：口语模考考官点评。必须调用 show_writing_review（kind='speaking'）输出预估分档、四维简评、2–3 处口语表达纠错升级、地道自然高分改写版及口语词块；并在正文里给出 1 个英文考官追问供学习者继续对练。")
    elif sc == "vocab":
        parts.append("当前场景：词汇/短语深度辨析与记忆。必须调用 show_cards 为所问的每个词或短语生成结构化词卡（语境义、常考义、搭配、真题同义替换与例句），正文用一两句话点破易混点。")
    elif sc == "drill":
        parts.append("当前场景：靶向刷题特训。若还未读取学习者薄弱点或生词本，先调用 get_weak_points 或 list_vocab，再调用 show_quiz 生成 3–4 道高质量真题风格单选题。")
    if ctx.get("writingPrompt"):
        parts.append("题目要求：\n" + str(ctx["writingPrompt"])[:2000])
    if ctx.get("writingDraft"):
        parts.append("学习者的作答原文：\n" + str(ctx["writingDraft"])[:6000])
    if ctx.get("referenceAnswer"):
        parts.append("官方参考范文/译文（供批改对标参考）：\n" + str(ctx["referenceAnswer"])[:3000])
    return "\n".join(parts)


def clean_turns(msgs) -> list[dict]:
    """用户、助手（可带工具调用）、工具结果三种；开头不是用户的截掉，免得工具结果没有对应的调用"""
    out = []
    msgs = msgs if isinstance(msgs, list) else []
    users = [i for i, m in enumerate(msgs) if isinstance(m, dict) and m.get("role") == "user"]
    start = max(0, min(len(msgs) - MAX_TURNS, users[-1] if users else 0))  # 至少从最后一个提问开始
    for m in msgs[start:]:
        if not isinstance(m, dict) or not isinstance(m.get("content"), str):
            continue
        role = m.get("role")
        if role == "user":
            out.append({"role": "user", "content": m["content"][:4000]})
        elif role == "assistant":
            item = {"role": "assistant", "content": m["content"][:4000]}
            calls = [c for c in m.get("tool_calls") or [] if isinstance(c, dict) and isinstance(c.get("id"), str) and isinstance(c.get("name"), str)]
            if calls:
                item["tool_calls"] = [{"id": c["id"], "type": "function", "function": {"name": c["name"], "arguments": str(c.get("args") or "{}")[:6000]}} for c in calls]
            out.append(item)
        elif role == "tool" and isinstance(m.get("tool_call_id"), str):
            out.append({"role": "tool", "tool_call_id": m["tool_call_id"], "content": m["content"][:4000]})
    while out and out[0]["role"] != "user":
        out.pop(0)
    return out


# Agent 能调用的应用功能：模型只发起调用，真正执行在浏览器里（词典、生词本、错题本都存在学习者本机）
def _fn(name: str, desc: str, props: dict, required: list[str]) -> dict:
    return {"type": "function", "function": {"name": name, "description": desc, "parameters": {"type": "object", "properties": props, "required": required}}}


TOOLS = [
    _fn("lookup_word", "查学习者本机词典里一个英文单词的音标和中文释义。需要准确词义、熟词僻义时用。", {"word": {"type": "string", "description": "英文单词"}}, ["word"]),
    _fn("add_to_vocab", "把单词或短语加进学习者的生词本（同时进入背词卡片）。学习者说要记、要收藏某个词或短语时用。", {"word": {"type": "string", "description": "单词或短语"}, "meaning": {"type": "string", "description": "简短中文释义；词典里没有的词和短语靠它存进生词本，建议总是给"}, "sentence": {"type": "string", "description": "这个词出现的原句，可选"}}, ["word"]),
    _fn(
        "set_vocab_meaning",
        "改生词本里一个词或短语的常用释义：会显示在词典释义最前面，背词卡片也先背它。词典释义不是高频义、学习者说释义不对时用。",
        {"word": {"type": "string", "description": "单词（给原形）或短语"}, "meaning": {"type": "string", "description": "词性 + 中文，最常考的放前面，多个词性分行，如“v. 订购；定制\nn. 秩序”"}},
        ["word", "meaning"],
    ),
    _fn("add_to_mistakes", "把当前这套卷的某道选择题加进错题本，可附一句错因笔记。只在做题页（有试卷）时可用。", {"number": {"type": "integer", "description": "题号"}, "note": {"type": "string", "description": "错因或要点，可选"}}, ["number"]),
    _fn(
        "update_profile",
        "改写学习者档案（长期记忆）。学习者让你“记住”什么、或说出考试目标/日期/偏好时用。传入改写后的完整档案，栏目同系统提示里的档案。",
        {"profile": {"type": "string", "description": "完整的新档案（Markdown，栏目：考试目标、语法弱项、词汇弱项、题型表现、讲解偏好、最近在练）"}},
        ["profile"],
    ),
    _fn(
        "annotate_paper",
        "在学习者的卷面上高亮或划线（会显示 AI 角标），可以附一句释义（收在一个小便签图标里）。长难句不用它，用 mark_long_sentence。",
        {
            "text": {"type": "string", "description": "要标的原文，一字不差照抄卷面，只给要标的那几个词"},
            "style": {"type": "string", "enum": ["highlight", "underline"], "description": "highlight 高亮重点词句；underline 划线"},
            "note": {"type": "string", "description": "释义或要点，简短，可选"},
            "page": {"type": "integer", "description": "第几页，可选"},
        },
        ["text", "style"],
    ),
    _fn(
        "mark_long_sentence",
        "把一句长难句的结构标在卷面上：卷面上这句划蓝虚线，学习者点一下在底部看主干（按成分上色）、修饰成分、难点和译文，平时不占地方。学习者让你“标长难句 / 把这句标上 / 分析一下标到卷子上”时用，一句调用一次。",
        {
            "sentence": {"type": "string", "description": "卷面上的整句原文，一字不差照抄"},
            "main": {"type": "array", "description": "主干，按句中先后", "items": {"type": "object", "properties": {"text": {"type": "string", "description": "原句里的原词，照抄"}, "role": {"type": "string", "description": "主语、谓语、宾语、表语、宾语补足语、形式主语、真正主语"}}, "required": ["text", "role"]}},
            "parts": {"type": "array", "description": "从句、插入语、非谓语等修饰成分", "items": {"type": "object", "properties": {"text": {"type": "string", "description": "原句里的原文片段，照抄"}, "role": {"type": "string", "description": "如 定语从句、宾语从句、状语从句、插入语、非谓语作定语"}, "of": {"type": "string", "description": "修饰原句里的哪个词"}, "note": {"type": "string", "description": "一句中文要点，可选"}}, "required": ["text", "role"]}},
            "points": {"type": "array", "items": {"type": "string"}, "description": "难点，1–3 条，每条一句"},
            "translation": {"type": "string", "description": "按结构拆开的地道译文"},
            "page": {"type": "integer", "description": "第几页，可选"},
        },
        ["sentence", "main", "translation"],
    ),
    _fn(
        "list_vocab",
        "查看学习者的生词本：给 word 就查这个词在不在、背到哪了；否则按 filter 列出 recent（最近加的）或 due（今天该复习的）。",
        {"word": {"type": "string"}, "filter": {"type": "string", "enum": ["recent", "due"]}, "limit": {"type": "integer", "description": "最多列几个，默认 20"}},
        [],
    ),
    _fn("remove_from_vocab", "把一个词从学习者的生词本删掉。学习者说不要这个词了时用。", {"word": {"type": "string"}}, ["word"]),
    _fn("add_method", "把一条做题方法（比如定位句该往前看还是往后看、某类陷阱怎么识别）或一句英文长难句（可带中文译文和拆解要点）收进学习者的思路库。学习者说要记下这个方法/长难句时用。", {"text": {"type": "string", "description": "方法本身，或长难句的拆解要点（一两句话）"}, "sentence": {"type": "string", "description": "若要收入长难句，填英文原句"}, "translation": {"type": "string", "description": "长难句的中文译文，可选"}, "kind": {"type": "string", "description": "适用分类，如 细节、推理、主旨、态度、听力、选词填空、段落匹配、翻译、写作、长难句；通用的不填"}}, ["text"]),
    _fn("mark_known", "把生词本里的一个词标成已掌握（两个月后再复习）。学习者说这个词会了时用。", {"word": {"type": "string"}}, ["word"]),
    _fn(
        "show_sentence_map",
        "在对话里生成一张交互式长难句可视化语法树（顶部抽出主谓宾主干脊柱，下方按父子修饰关系树状展开各级从句、非谓语与插入语，支持折叠与分块释义）。解析长难句时必须优先调用，正文不要重复译文和切分。",
        {
            "sentence": {"type": "string", "description": "完整英文原句"},
            "translation": {"type": "string", "description": "通顺地道的中文译文"},
            "points": {"type": "array", "items": {"type": "string"}, "description": "1-2条最关键的语法难点、省略还原（用[方括号]）或考场信号，每条≤45字"},
            "parts": {
                "type": "array",
                "description": "按原句词序连续切块，拼起来须还原整句",
                "items": {
                    "type": "object",
                    "properties": {
                        "text": {"type": "string"},
                        "role": {"type": "string", "enum": ["subject", "predicate", "object", "clause", "modifier", "other"]},
                        "level": {"type": "integer", "description": "树状层级：主干 0，一级从句/修饰 1，二级嵌套从句/修饰 2"},
                        "label": {"type": "string", "description": "简短语法成分名，如 主语 / 谓语 / 同位语从句 / 让步状语 / 过去分词定语"},
                        "modifies": {"type": "string", "description": "当 level>=1 时，填它所修饰或挂载的母词/短语原文（如 'the fact' / 'ruled' / '整句'），用于画树状连线"},
                        "note": {"type": "string", "description": "这一分块的中文意思或语法作用"},
                    },
                    "required": ["text", "role"],
                },
            },
        },
        ["sentence", "translation", "parts"],
    ),
    _fn(
        "show_cards",
        "在对话里生成一组语境词块/近义词辨析卡（带真人发音与一键加入生词本按钮）。学习者问某个词/短语、易混词辨析或提炼重点表达时调用。",
        {
            "cards": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "front": {"type": "string", "description": "英文单词原形或短语"},
                        "phonetic": {"type": "string", "description": "音标，如 /ˈklɔːbæk/"},
                        "pos": {"type": "string", "description": "词性，如 v. / n. / adj. / phr."},
                        "here": {"type": "string", "description": "在当前原句语境下的精确意思（有原句时必填）"},
                        "back": {"type": "string", "description": "考试核心常考义或辨析核心特征"},
                        "collocations": {"type": "array", "items": {"type": "string"}, "description": "高频真题搭配 2-3 个"},
                        "synonyms": {"type": "array", "items": {"type": "string"}, "description": "考试常见同义替换词 2-3 个"},
                        "example": {"type": "string", "description": "有试卷时务必一字不差照抄该词在试卷里的那句原句（供学习者一键点击跳回卷面高亮定位）；无试卷时填典型真题例句"},
                        "exampleZh": {"type": "string", "description": "例句简明中文译文，可选"},
                    },
                    "required": ["front", "back"],
                },
            }
        },
        ["cards"],
    ),
    _fn(
        "show_answer_map",
        "在对话里生成一张难题可视化破题推导导图（题眼锁定 → 原文证据锚点 → 逻辑推导链与同义改写桥 → 四项红蓝分流与错项致命词划除）。讲任何真题单题或错题时必须调用，正文不要重复步骤。",
        {
            "question": {"type": "string", "description": "题号与题干核心，如“第 22 题 · 作者对算法推荐的态度”"},
            "kind": {"type": "string", "description": "题型标签，如 细节题 / 推理判断题 / 主旨题 / 例证题 / 词义句意题 / 观点态度题 / 七选五衔接 / 完形逻辑"},
            "answer": {"type": "string", "description": "正确答案，如“C”或“选 C”"},
            "ask": {"type": "string", "description": "审题核心：题干到底在问谁对谁的什么"},
            "keywords": {"type": "array", "items": {"type": "string"}, "description": "题干中用于回原文锁定的 2-3 个题眼词"},
            "locate": {"type": "string", "description": "定位锚点说明，如“第 3 段转折词 Yet 之后”"},
            "quote": {"type": "string", "description": "原文证据句，一字不差照抄卷面"},
            "quoteZh": {"type": "string", "description": "证据句的通顺中文意思"},
            "logicSteps": {
                "type": "array",
                "description": "2-3步可视化破题推导链（展示从原文证据到正确选项的推理闭环）",
                "items": {
                    "type": "object",
                    "properties": {
                        "tag": {"type": "string", "description": "推导动作标签，2-5字，如 转折定调 / 因果反推 / 指代还原 / 同义收敛 / 排除绝对化"},
                        "detail": {"type": "string", "description": "这一步推出了什么，≤42字"},
                    },
                    "required": ["tag", "detail"],
                },
            },
            "pairs": {"type": "array", "items": {"type": "object", "properties": {"source": {"type": "string", "description": "原文证据表达"}, "option": {"type": "string", "description": "正确选项同义改写"}}}},
            "options": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "letter": {"type": "string"},
                        "text": {"type": "string"},
                        "right": {"type": "boolean"},
                        "trap": {"type": "string", "description": "错项陷阱标签（仅错项填），如 偷换对象 / 程度篡改 / 无中生有 / 张冠李戴 / 正反颠倒 / 因果颠倒 / 原词拼接 / 答非所问"},
                        "flaw": {"type": "string", "description": "错项中直接导致错误的那个致命英文词或短语（照抄选项原词，界面自动画红删除线）"},
                        "why": {"type": "string", "description": "对在哪或偏在哪，简明一句话"},
                    },
                },
            },
        },
        ["question", "answer", "ask", "quote", "options"],
    ),
    _fn(
        "show_logic_map",
        "在对话里生成一张篇章行文逻辑脉络导图（把文章各段或七选五/排序题各节点的起承转合、转折例证关系与出题位置连成可视化流程图）。讲阅读整体行文、主旨题、例证题服从关系、七选五/段落排序衔接时调用。",
        {
            "title": {"type": "string", "description": "导图标题，如“Text 2 篇章行文逻辑图”或“第 41-45 题七选五衔接链”"},
            "thesis": {"type": "string", "description": "全文核心主旨结论（一句话）"},
            "nodes": {
                "type": "array",
                "description": "按行文顺序排列的 3-6 个逻辑节点",
                "items": {
                    "type": "object",
                    "properties": {
                        "stage": {"type": "string", "description": "段落或空位标识，如“第 1 段 · 现象引入”或“第 42 空 · 指代衔接”"},
                        "relation": {"type": "string", "description": "承接上一节点的逻辑桥梁（第1个节点可省略），如“▼ 转折立论 (Yet)” / “▼ 实验例证” / “▼ 指代咬合 (Such worries)”"},
                        "summary": {"type": "string", "description": "该段/节点的核心论点或衔接铁证，≤55字"},
                        "quote": {"type": "string", "description": "标志性信号原句或衔接词片段，可选"},
                        "questions": {"type": "array", "items": {"type": "string"}, "description": "落在该节点的题号列表，如 ['第 21 题', '第 23 题']"},
                        "core": {"type": "boolean", "description": "是否为全文主旨核心段"},
                    },
                    "required": ["stage", "summary"],
                },
            },
        },
        ["title", "nodes"],
    ),
    _fn(
        "show_writing_review",
        "在对话里生成一张红笔批改与升格卡（适用于四六级/考研/雅思写作批改、英汉互译批改、口语作答考官点评）。批改学习者的英文作文、翻译或口语回答时必须调用。",
        {
            "kind": {"type": "string", "enum": ["writing", "translation", "speaking"], "description": "批改类型：writing 作文 / translation 翻译 / speaking 口语"},
            "title": {"type": "string", "description": "卡片标题，如“四级作文红笔批改”“考研英译汉第48题批改”“雅思口语 Part 2 点评”"},
            "score": {"type": "string", "description": "契合考试分制的预估分档，如“12.5 / 15 分”“15 / 20 分”“Band 6.5”"},
            "verdict": {"type": "string", "description": "一句话总体诊断：肯定亮点并直指最影响提分的核心问题"},
            "dimensions": {
                "type": "array",
                "description": "2-4个评分维度简评（如 切题度、结构连贯、词汇句式、语法准确 或 TR/CC/LR/GRA）",
                "items": {
                    "type": "object",
                    "properties": {
                        "name": {"type": "string"},
                        "score": {"type": "string", "description": "该维度的等级或分值，如 良好 / Band 6.5 / 4/5"},
                        "note": {"type": "string", "description": "简短点拨，≤30字"},
                    },
                    "required": ["name", "score"],
                },
            },
            "edits": {
                "type": "array",
                "description": "2-4处最关键的红笔逐句修改对照",
                "items": {
                    "type": "object",
                    "properties": {
                        "tag": {"type": "string", "description": "修改类型，如 语法纠错 / 词汇升级 / 句式重构 / 漏译修正 / 口语自然度"},
                        "original": {"type": "string", "description": "学习者原句或原表达片段"},
                        "revised": {"type": "string", "description": "地道准确的改写升格版"},
                        "reason": {"type": "string", "description": "为什么这样改，一句话讲透"},
                    },
                    "required": ["original", "revised", "reason"],
                },
            },
            "upgraded": {"type": "string", "description": "保留学习者原意但全面升格的考场高分范文 / 标准参考译文 / 地道口语示范"},
            "highlights": {
                "type": "array",
                "description": "2-4个值得直接背进生词本的高分亮点词块",
                "items": {
                    "type": "object",
                    "properties": {
                        "phrase": {"type": "string"},
                        "meaning": {"type": "string"},
                    },
                    "required": ["phrase", "meaning"],
                },
            },
        },
        ["kind", "score", "verdict", "edits", "upgraded"],
    ),
    _fn("get_weak_points", "读取学习者的薄弱点：长期记忆里的弱项，以及错题本里各题型还没掌握的题数。出练习、定计划前先调用。", {}, []),
    _fn(
        "show_quiz",
        "给学习者出一组能直接点选作答的单选练习题，界面上显示成题卡，他点了立即判对错、看解析。针对弱项出同类题时用。",
        {
            "title": {"type": "string", "description": "这组题练什么，如“细节题·同义替换”"},
            "questions": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "stem": {"type": "string", "description": "题干，英文；需要短文时把短文写在题干前面"},
                        "options": {"type": "array", "items": {"type": "string"}, "description": "四个选项，不带 A) 前缀"},
                        "answer": {"type": "string", "enum": ["A", "B", "C", "D"]},
                        "explain": {"type": "string", "description": "中文解析：为什么对、其他错在哪"},
                    },
                    "required": ["stem", "options", "answer", "explain"],
                },
            },
        },
        ["questions"],
    ),
]


# ---------- 上游 ----------
def record_usage(kind: str, model: str, u: dict):
    try:
        with sdb() as c:
            c.execute("INSERT INTO usage VALUES (?,?,?,?,?)", (time.time(), kind, model, int(u.get("prompt_tokens") or 0), int(u.get("completion_tokens") or 0)))
    except (sqlite3.Error, TypeError, ValueError, AttributeError):
        pass


class Metered:
    """包住上游响应：读完或流到最后一块时，把接口返回的 usage 记进 usage 表"""

    def __init__(self, r, kind: str, model: str):
        self.r, self.kind, self.model, self.done = r, kind, model, False

    def __enter__(self):
        return self

    def __exit__(self, *a):
        self.r.close()

    def close(self):
        self.r.close()

    def grab(self, raw: bytes):
        if self.done or b'"usage"' not in raw:
            return
        try:
            u = json.loads(raw).get("usage")
        except (json.JSONDecodeError, AttributeError):
            return
        if isinstance(u, dict) and u.get("prompt_tokens") is not None:
            self.done = True
            record_usage(self.kind, self.model, u)

    def read(self, *a):
        b = self.r.read(*a)
        self.grab(b)
        return b

    def __iter__(self):
        for line in self.r:
            if line.startswith(b"data:"):
                self.grab(line[5:].strip())
            yield line


def usage_summary() -> dict:
    now = time.time()
    day0 = time.mktime(time.localtime(now)[:3] + (0, 0, 0, 0, 0, -1))
    with sdb() as c:
        def tot(since: float):
            n, a, b = c.execute("SELECT COUNT(*), COALESCE(SUM(pin),0), COALESCE(SUM(pout),0) FROM usage WHERE t>=?", (since,)).fetchone()
            return {"calls": n, "in": a, "out": b}
        by = [{"kind": k, "model": m, "calls": n, "in": a, "out": b} for k, m, n, a, b in c.execute("SELECT kind, model, COUNT(*), SUM(pin), SUM(pout) FROM usage GROUP BY kind, model ORDER BY SUM(pin)+SUM(pout) DESC")]
        first = c.execute("SELECT MIN(t) FROM usage").fetchone()[0]
    return {"today": tot(day0), "week": tot(now - 7 * 86400), "all": tot(0), "by": by, "since": first}


def upstream(cfg: dict, messages: list[dict], stream: bool, max_tokens: int = 1800, temperature: float | None = None, model: str | None = None, tools: list | None = None, kind: str = "chat"):
    url = cfg["base_url"].rstrip("/") + "/chat/completions"
    body = {"model": model or cfg["model"], "messages": messages, "stream": stream, "max_tokens": max_tokens}
    if stream:
        body["stream_options"] = {"include_usage": True}
    if tools:
        body["tools"] = tools
    if cfg.get("thinking") is False and "deepseek" in body["model"].lower():
        body["thinking"] = {"type": "disabled"}  # 后台关了思考才关：开着要先想 7–15 秒才出字（思考过程会实时显示）
    t = cfg.get("temperature") if temperature is None else temperature
    if t is not None:
        body["temperature"] = t
    req = urllib.request.Request(url, data=json.dumps(body).encode(), method="POST")
    req.add_header("Content-Type", "application/json")
    req.add_header("Authorization", f"Bearer {cfg.get('api_key', '')}")
    req.add_header("User-Agent", "yingyu-agent/1.0")  # 不少接口在 Cloudflare 后面，默认的 Python-urllib 会被拦（1010）
    return Metered(urllib.request.urlopen(req, timeout=90), kind, body["model"])


def models(cfg: dict) -> list[str]:
    """Agent 头上能切的模型：默认模型在第一个，后面是后台填的其他可选模型"""
    extra = [m for m in cfg.get("models") or [] if isinstance(m, str) and m.strip()]
    d = cfg.get("model")
    return ([d] if d else []) + [m for m in extra if m != d]


def ready(cfg: dict) -> bool:
    return bool(cfg.get("base_url") and cfg.get("model") and cfg.get("api_key"))


def parse_ops(text: str) -> dict:
    a, b = text.find("{"), text.rfind("}")
    try:
        d = json.loads(text[a : b + 1]) if a >= 0 < b else {}
    except json.JSONDecodeError:
        d = {}
    ops = {"add": [], "update": [], "remove": []}
    for x in d.get("add", []) if isinstance(d.get("add"), list) else []:
        if isinstance(x, dict) and isinstance(x.get("text"), str) and x["text"].strip():
            ops["add"].append({"kind": x.get("kind") if x.get("kind") in ("weak", "pref", "fact") else "weak", "text": x["text"].strip()[:200]})
    for x in d.get("update", []) if isinstance(d.get("update"), list) else []:
        if isinstance(x, dict) and isinstance(x.get("id"), int) and isinstance(x.get("text"), str):
            ops["update"].append({"id": x["id"], "text": x["text"].strip()[:200]})
    ops["remove"] = [x for x in d.get("remove", []) if isinstance(x, int)] if isinstance(d.get("remove"), list) else []
    return ops


# ---------- HTTP ----------
class Handler(BaseHTTPRequestHandler):
    server_version = "yz-agent"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # 不记录请求内容
        sys.stderr.write(f"{self.address_string()} {self.command} {self.path.split('?')[0]} {args[1] if len(args) > 1 else ''}\n")

    def ip(self) -> str:
        return self.headers.get("X-Real-IP") or self.client_address[0]

    def send_json(self, code: int, data, headers: dict | None = None):
        raw = json.dumps(data, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(raw)

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > MAX_BODY:
            return None
        try:
            return json.loads(self.rfile.read(n) or b"{}")
        except json.JSONDecodeError:
            return None

    def cookie(self, name: str) -> str | None:
        for part in (self.headers.get("Cookie") or "").split(";"):
            k, _, v = part.strip().partition("=")
            if k == name:
                return v
        return None

    def admin(self, cfg: dict) -> bool:
        return valid_session(cfg, self.cookie("yz_admin"))

    # ---- GET ----
    def do_GET(self):
        path = self.path.split("?")[0]
        cfg = load()
        if path.startswith("/api/handoff/"):
            tok, nonce = path.rsplit("/", 1)[1], self.cookie("yz_ho") or ""
            with _handoff_lock:
                e = _handoffs.get(tok)
                ok = bool(e and e[0] >= time.time() and nonce and hmac.compare_digest(e[1], nonce))
                if ok:
                    del _handoffs[tok]
            if not ok:
                return self.send_json(404, {"error": "没有这份数据"})
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(e[2])))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Set-Cookie", "yz_ho=; Path=/api/handoff; Max-Age=0")
            self.end_headers()
            return self.wfile.write(e[2])
        if path == "/api/health":
            return self.send_json(200, {"ok": True})
        if path == "/api/auth/me":
            u = self.user()
            return self.send_json(200, {"uid": u[0], "name": u[1]}) if u else self.send_json(401, {"error": "没登录"})
        if path == "/api/agent/trans":
            aid = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query).get("id", [""])[0]
            p = os.path.join(TRANS_DIR, aid + ".json")
            if re.fullmatch(r"(voa|wiki)-\d+", aid) and os.path.exists(p):
                return self.send_json(200, json.load(open(p)))
            return self.send_json(404, {"error": "还没有译文"})
        if path in ("/admin", "/admin/"):
            raw = ADMIN_HTML.encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(raw)
        elif path == "/api/agent/status":
            self.send_json(200, {"enabled": ready(cfg), "locked": bool(cfg.get("access_code")), "activated": self.activated(cfg)})
        elif path == "/api/agent/models" and not self.activated(cfg):
            self.send_json(403, {"error": "这台设备还没激活 Agent"})
        elif path == "/api/agent/models":
            self.send_json(200, {"models": models(cfg) if ready(cfg) else [], "default": cfg.get("model", "") if ready(cfg) else ""})
        elif path == "/api/admin/config":
            if not self.admin(cfg):
                return self.send_json(401, {"error": "请先登录"})
            key = cfg.get("api_key", "")
            self.send_json(200, {"models": cfg.get("models") or [], "base_url": cfg.get("base_url", ""), "model": cfg.get("model", ""), "temperature": cfg.get("temperature"), "access_code": cfg.get("access_code", ""), "allow_register": cfg.get("allow_register", True) is not False, "api_key_set": bool(key), "api_key_tail": key[-4:] if key else ""})
        elif path == "/api/admin/usage":
            if not self.admin(cfg):
                return self.send_json(401, {"error": "请先登录"})
            self.send_json(200, usage_summary())
        else:
            self.send_json(404, {"error": "not found"})

    # ---- POST / PUT / HEAD ----
    do_HEAD = do_GET

    def do_PUT(self):
        self.do_POST()

    def do_POST(self):
        path = self.path.split("?")[0]
        cfg = load()
        data = self.body()
        if data is None or not isinstance(data, dict):
            return self.send_json(400, {"error": "请求格式不对"})
        if path == "/api/admin/login":
            if limited(_fails, self.ip(), 10, 900):
                return self.send_json(429, {"error": "试错太多次，15 分钟后再来"})
            if not cfg.get("admin_hash") or not check_pw(str(data.get("password", "")), cfg["admin_hash"]):
                return self.send_json(401, {"error": "密码不对" if cfg.get("admin_hash") else "还没设密码：在服务器上运行 set-password"})
            exp = int(time.time()) + SESSION_SEC
            secure = "; Secure" if self.headers.get("X-Forwarded-Proto") == "https" else ""
            return self.send_json(200, {"ok": True}, {"Set-Cookie": f"yz_admin={sign(cfg, exp)}; Path=/; HttpOnly; SameSite=Strict; Max-Age={SESSION_SEC}{secure}"})
        if path == "/api/handoff":
            if limited(_handoff_hits, self.ip(), 20, 3600):
                return self.send_json(429, {"error": "太频繁"})
            tok, nonce, now = secrets.token_urlsafe(24), secrets.token_urlsafe(24), time.time()
            with _handoff_lock:
                for k in [k for k, v in _handoffs.items() if v[0] < now]:
                    del _handoffs[k]
                if len(_handoffs) >= 200:
                    return self.send_json(503, {"error": "太忙"})
                _handoffs[tok] = (now + 900, nonce, json.dumps(data, ensure_ascii=False).encode())
            return self.send_json(200, {"token": tok}, {"Set-Cookie": f"yz_ho={nonce}; Path=/api/handoff; Max-Age=900; HttpOnly; SameSite=Lax"})
        if path == "/api/admin/logout":
            return self.send_json(200, {"ok": True}, {"Set-Cookie": "yz_admin=; Path=/; Max-Age=0"})
        if path == "/api/admin/config":
            if not self.admin(cfg):
                return self.send_json(401, {"error": "请先登录"})
            for k in ("base_url", "model"):
                if isinstance(data.get(k), str):
                    cfg[k] = data[k].strip()
            if isinstance(data.get("access_code"), str):
                ac = data["access_code"].strip()
                # 激活码放在请求头里，浏览器只允许 ASCII
                if not re.fullmatch(r"[\x21-\x7e]{0,64}", ac):
                    return self.send_json(400, {"error": "激活码只能用英文字母、数字和符号，最多 64 位"})
                cfg["access_code"] = ac
            if isinstance(data.get("models"), list):
                cfg["models"] = [str(m).strip() for m in data["models"] if str(m).strip()][:20]
            if isinstance(data.get("api_key"), str) and data["api_key"].strip():
                cfg["api_key"] = data["api_key"].strip()
            t = data.get("temperature")
            cfg["temperature"] = float(t) if isinstance(t, (int, float)) else None
            if isinstance(data.get("allow_register"), bool):
                cfg["allow_register"] = data["allow_register"]
            save(cfg)
            return self.send_json(200, {"ok": True})
        if path == "/api/admin/test":
            if not self.admin(cfg):
                return self.send_json(401, {"error": "请先登录"})
            if not ready(cfg):
                return self.send_json(400, {"error": "地址、模型、密钥要先填全"})
            try:
                t0 = time.time()
                with upstream(cfg, [{"role": "user", "content": "用一句中文说：连接成功"}], False, 40, kind="test") as r:
                    reply = json.load(r)["choices"][0]["message"]["content"]
                return self.send_json(200, {"ok": True, "reply": reply, "ms": int((time.time() - t0) * 1000)})
            except Exception as e:  # noqa: BLE001
                return self.send_json(502, {"error": upstream_error(e)})
        if path in ("/api/auth/register", "/api/auth/login"):
            return self.auth(cfg, data, path.endswith("register"))
        if path == "/api/auth/logout":
            tok = self.cookie("yz_sess")
            if tok:
                with sdb() as c:
                    c.execute("DELETE FROM sessions WHERE token=?", (tok,))
            return self.send_json(200, {"ok": True}, {"Set-Cookie": "yz_sess=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax"})
        if path == "/api/sync":
            return self.sync(data)
        if path == "/api/agent/activate":
            if limited(_bad_codes, self.ip(), 10, 900):
                return self.send_json(429, {"error": "输错太多次，15 分钟后再试"})
            code = cfg.get("access_code") or ""
            if not code or hmac.compare_digest(str(data.get("code") or "").strip().encode(), code.encode()):
                with _lock:
                    _bad_codes.pop(self.ip(), None)
                return self.send_json(200, {"ok": True})
            return self.send_json(403, {"error": "激活码不对"})
        if path.startswith("/api/agent/") and not self.activated(cfg):
            return self.send_json(403, {"error": "这台设备还没激活 Agent，请输入激活码"})
        if path == "/api/agent/chat":
            return self.chat(cfg, data)
        if path == "/api/agent/ink":
            return self.ink(cfg, data)
        if path == "/api/agent/sent":
            return self.sent(cfg, data)
        if path == "/api/agent/phrase":
            return self.phrase(cfg, data)
        if path == "/api/agent/gloss":
            return self.gloss(cfg, data)
        if path == "/api/agent/trans":
            return self.trans(cfg, data)
        if path == "/api/agent/remember":
            return self.remember(cfg, data)
        self.send_json(404, {"error": "not found"})

    def user(self):
        """当前登录的用户 (id, name)，没登录是 None"""
        tok = self.cookie("yz_sess")
        if not tok:
            return None
        with sdb() as c:
            return c.execute("SELECT users.id, users.name FROM sessions JOIN users ON users.id = sessions.uid WHERE token=? AND exp>?", (tok, time.time())).fetchone()

    def auth(self, cfg: dict, data: dict, register: bool):
        name = str(data.get("name", "")).strip()
        pw = str(data.get("password", ""))
        ip = self.ip()
        if limited(_auth_hits, ip, 20, 900):
            return self.send_json(429, {"error": "试得太频繁了，过 15 分钟再试"})
        if register:
            if cfg.get("allow_register") is False:
                return self.send_json(403, {"error": "暂不开放注册"})
            if not NAME_RE.fullmatch(name):
                return self.send_json(400, {"error": "用户名 2-20 个字，只能用中英文、数字和下划线"})
            if len(pw) < 6 or len(pw) > 128:
                return self.send_json(400, {"error": "密码至少 6 位"})
            if limited(_reg_hits, ip, 5, 3600):
                return self.send_json(429, {"error": "注册太频繁了，过一会儿再试"})
            try:
                with sdb() as c:
                    uid = c.execute("INSERT INTO users (name, pw, created) VALUES (?,?,?)", (name, hash_pw(pw), time.time())).lastrowid
            except sqlite3.IntegrityError:
                return self.send_json(409, {"error": "这个用户名已经有人用了"})
        else:
            with sdb() as c:
                row = c.execute("SELECT id, pw, name FROM users WHERE name=?", (name,)).fetchone()
            if not row or not check_pw(pw, row[1]):
                return self.send_json(403, {"error": "用户名或密码不对"})
            uid, name = row[0], row[2]
        tok = secrets.token_urlsafe(32)
        with sdb() as c:
            c.execute("DELETE FROM sessions WHERE exp<?", (time.time(),))
            c.execute("INSERT INTO sessions VALUES (?,?,?)", (tok, uid, time.time() + SESSION_DAYS * 86400))
        secure = "; Secure" if self.headers.get("X-Forwarded-Proto") == "https" else ""
        return self.send_json(200, {"uid": uid, "name": name}, {"Set-Cookie": f"yz_sess={tok}; Path=/; Max-Age={SESSION_DAYS * 86400}; HttpOnly; SameSite=Lax{secure}"})

    def sync(self, data: dict):
        """按条同步：push 是本机改过的行（row 为 null 表示删了），t 是改的时间，后改的为准；返回 since 之后别的设备改过的行"""
        u = self.user()
        if not u:
            return self.send_json(401, {"error": "没登录"})
        uid = u[0]
        if data.get("uid") is not None and int(data["uid"]) != uid:
            return self.send_json(409, {"error": "登录账号已变化，请刷新页面"})
        push = data.get("push") or []
        since = int(data.get("since") or 0)
        if not isinstance(push, list) or len(push) > 2000:
            return self.send_json(400, {"error": "参数不对"})
        with sdb() as c:
            c.execute("BEGIN IMMEDIATE")  # 先拿写锁再读序号，两台设备同时同步也不会拿到同一个号
            seq = c.execute("SELECT seq FROM users WHERE id=?", (uid,)).fetchone()[0]
            mine = set()
            for it in push:
                tbl, k, t = str(it.get("tbl", "")), str(it.get("k", ""))[:500], float(it.get("t") or 0)
                if tbl not in SYNC_TABLES or not k:
                    continue
                old = c.execute("SELECT t FROM rows WHERE uid=? AND tbl=? AND k=?", (uid, tbl, k)).fetchone()
                if old and (old[0] > t or t <= 1):  # t<=1 是首次登录导入的本机旧数据，服务器上已有的不覆盖
                    continue
                seq += 1
                raw = json.dumps(it.get("row"), ensure_ascii=False)
                if len(raw) > 2_000_000:
                    continue
                c.execute("INSERT OR REPLACE INTO rows VALUES (?,?,?,?,?,?)", (uid, tbl, k, raw, t, seq))
                mine.add(seq)
            c.execute("UPDATE users SET seq=? WHERE id=?", (seq, uid))
            got = c.execute("SELECT tbl, k, data, t, seq FROM rows WHERE uid=? AND seq>? ORDER BY seq LIMIT 3000", (uid, since)).fetchall()
        pull = [{"tbl": r[0], "k": r[1], "row": json.loads(r[2]), "t": r[3]} for r in got if r[4] not in mine]
        last = got[-1][4] if got else since
        return self.send_json(200, {"pull": pull, "seq": max(last, since) if len(got) == 3000 else seq, "more": len(got) == 3000})

    def trans(self, cfg: dict, data: dict):
        """外刊逐句翻译：返回每段的 [[英文句, 中文], ...]，存起来下次直接给"""
        aid = str(data.get("id", ""))
        if not re.fullmatch(r"(voa|wiki)-\d+", aid):
            return self.send_json(400, {"error": "参数不对"})
        # 原文从服务器上的文章取，不用请求里带的：译文是大家共用的，不能让人塞别的内容进缓存
        try:
            paras = [str(p["t"])[:4000] for p in json.load(open(os.path.join(ARTICLES_DIR, aid + ".json")))["paras"]]
        except (OSError, ValueError, KeyError, TypeError):
            return self.send_json(404, {"error": "没有这篇文章"})
        if not paras or len(paras) > 200:
            return self.send_json(400, {"error": "文章太长"})
        if sum(map(len, paras)) > 40000:
            return self.send_json(400, {"error": "文章太长"})
        p = os.path.join(TRANS_DIR, aid + ".json")
        if os.path.exists(p):
            return self.send_json(200, json.load(open(p)))
        if limited(_trans_hits, self.ip(), 20, 3600):
            return self.send_json(429, {"error": "翻译太频繁，过一会儿再试"})
        with _lock:
            if aid in _trans_busy:
                return self.send_json(409, {"error": "正在翻译，稍等再试"})
            _trans_busy.add(aid)
        try:
            res = translate_paras(cfg, paras, p)
            if res is None:
                return self.send_json(502, {"error": "译文格式不对，再试一次"})
            return self.send_json(200, res)
        except Exception as e:  # noqa: BLE001
            return self.send_json(502, {"error": upstream_error(e) if isinstance(e, urllib.error.URLError) else "翻译失败，再试一次"})
        finally:
            with _lock:
                _trans_busy.discard(aid)

    def activated(self, cfg: dict) -> bool:
        """服务器没设激活码就都算激活；设了就要请求头里带对"""
        code = cfg.get("access_code") or ""
        if not code:
            return True
        got = (self.headers.get("X-Agent-Code") or "").strip()
        if not got:
            return False
        # 任何接口带错的激活码都算一次输错，和 /api/agent/activate 共用限流，免得拿 status 无限试
        now = time.time()
        with _lock:
            if len([t for t in _bad_codes.get(self.ip(), []) if now - t < 900]) >= 10:
                return False
        if hmac.compare_digest(got.encode(), code.encode()):
            return True
        limited(_bad_codes, self.ip(), 10, 900)
        return False

    def ink(self, cfg: dict, data: dict):
        """手写笔记截图 → 文字：用能看图的模型（可选模型里第一个 Gemini，没有就用默认模型）"""
        if not ready(cfg):
            return self.send_json(503, {"error": "AI 助教还没配置好"})
        if limited(_ink_hits, self.ip(), 200, 600):
            return self.send_json(429, {"error": "识别太频繁"})
        png = data.get("png")
        if not isinstance(png, str) or not png.startswith("data:image/png;base64,") or len(png) > 240_000:
            return self.send_json(400, {"error": "图片不对"})
        text = INK
        if isinstance(data.get("covered"), str) and data["covered"].strip():
            text += "\n被这块笔迹圈住或划到的印刷词（图里没有印刷字）：" + data["covered"][:200]
        if isinstance(data.get("near"), str) and data["near"].strip():
            text += "\n附近的印刷文字（只帮你认字，不要输出）：" + data["near"][:300]
        msgs = [{"role": "user", "content": [{"type": "text", "text": text}, {"type": "image_url", "image_url": {"url": png}}]}]
        vision = cfg.get("vision_model") or next((m for m in models(cfg) if "gemini" in m.lower()), None)
        try:
            with upstream(cfg, msgs, False, 3000, 0, model=vision, kind="ink") as r:
                out = (json.load(r)["choices"][0]["message"]["content"] or "").strip()
        except Exception as e:  # noqa: BLE001
            return self.send_json(502, {"error": upstream_error(e)})
        self.send_json(200, {"text": out[:300]})

    def chat(self, cfg: dict, data: dict):
        if not ready(cfg):
            return self.send_json(503, {"error": "AI 助教还没配置好"})
        if limited(_hits, self.ip(), *RATE):
            return self.send_json(429, {"error": "问得太快了，歇一会儿再问"})
        turns = clean_turns(data.get("messages"))
        if not turns or turns[-1]["role"] not in ("user", "tool"):
            return self.send_json(400, {"error": "没有问题"})
        sys_msg = SYSTEM + f"\n\n今天是 {today()}。" + "\n\n## 关于这位学习者\n" + profile_block(data)
        last = next((str(t.get("content") or "") for t in reversed(turns) if t.get("role") == "user"), "")
        user_turn_count = sum(1 for t in turns if t.get("role") == "user")
        is_followup = user_turn_count >= 2
        c0 = data.get("context") if isinstance(data.get("context"), dict) else {}
        has_local_target = bool(c0.get("sentence") or c0.get("word") or c0.get("writingDraft") or c0.get("scenario"))
        asks_paper_q = bool(QUESTION_OR_REVIEW_RE.search(last))
        is_pure_local_turn1 = has_local_target and not is_followup and not asks_paper_q
        if (c0.get("sentence") and not c0.get("word") and not is_followup) or re.search(r"长难句|句子|这句|主干|结构|拆解|从句|语法树", last):
            sys_msg += LONG_GUIDE
        if not is_pure_local_turn1:
            kind = cet_kind(last, c0)
            if kind:
                sys_msg += "\n\n## 这类题怎么讲（名师方法，照这个思路讲，但不要提出处；回答格式仍按上面的要求，简短）\n" + CET_GUIDES[kind]
            ikind = ielts_kind(last, c0)
            if ikind:
                sys_msg += "\n\n## 雅思这类题怎么讲（回答格式仍按上面的要求，简短直接）\n" + IELTS_GUIDES[ikind]
            kkind = kaoyan_kind(last, c0)
            if kkind:
                sys_msg += "\n\n## 考研英语这类题怎么讲（名师方法，照这个思路讲，但不要提出处；回答格式仍按上面的要求，简短直接）\n" + KAOYAN_GUIDES[kkind]
        ctx = context_block(c0, is_followup=is_followup, last_user=last)
        if ctx:
            sys_msg += "\n\n" + ctx
        try:
            pick = data.get("model") if data.get("model") in models(cfg) else None
            r = upstream(cfg, [{"role": "system", "content": sys_msg}, *turns], True, 8000, model=pick, tools=TOOLS if data.get("tools") else None)
        except Exception as e:  # noqa: BLE001
            return self.send_json(502, {"error": upstream_error(e)})
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        calls: dict[int, dict] = {}  # 流式的工具调用按 index 一段段拼起来
        try:
            with r:
                for line in r:
                    line = line.strip()
                    if not line.startswith(b"data:"):
                        continue
                    payload = line[5:].strip()
                    if payload == b"[DONE]":
                        break
                    try:
                        d = json.loads(payload)["choices"][0].get("delta") or {}
                    except (json.JSONDecodeError, KeyError, IndexError, TypeError):
                        continue
                    delta = d.get("content")
                    if d.get("reasoning_content"):  # 会思考的模型先想再答：把想的过程也传过去，前端不至于干等
                        self.wfile.write(b"data: " + json.dumps({"think": d["reasoning_content"]}, ensure_ascii=False).encode() + b"\n\n")
                        self.wfile.flush()
                    for tc in d.get("tool_calls") or []:
                        c = calls.setdefault(tc.get("index", 0), {"id": "", "name": "", "args": ""})
                        f = tc.get("function") or {}
                        c["id"] = tc.get("id") or c["id"]
                        c["name"] = c["name"] or f.get("name") or ""
                        c["args"] += f.get("arguments") or ""
                    if delta:
                        self.wfile.write(b"data: " + json.dumps({"t": delta}, ensure_ascii=False).encode() + b"\n\n")
                        self.wfile.flush()
            if calls:
                out = [{"id": c["id"] or f"call_{k}", "name": c["name"], "args": c["args"] or "{}"} for k, c in sorted(calls.items()) if c["name"]]
                self.wfile.write(b"data: " + json.dumps({"calls": out}, ensure_ascii=False).encode() + b"\n\n")
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:  # noqa: BLE001
            try:
                self.wfile.write(b"data: " + json.dumps({"error": upstream_error(e)}, ensure_ascii=False).encode() + b"\n\n")
            except OSError:
                pass

    def sent(self, cfg: dict, data: dict):
        """生词本出处句 → 中文译文（卷子的译文层里没有这句时用）"""
        if not ready(cfg):
            return self.send_json(503, {"error": "AI 助教还没配置好"})
        s = str(data.get("sentence") or "").strip()
        if not s or len(s) > 800:
            return self.send_json(400, {"error": "句子不对"})
        if limited(_sent_hits, self.ip(), 200, 3600):
            return self.send_json(429, {"error": "翻译太频繁"})
        msgs = [{"role": "user", "content": "把下面这句英语考试原文翻成通顺的中文，只输出译文：\n" + s}]
        try:
            with upstream(cfg, msgs, False, 600, 0.2, kind="sent") as r:
                zh = (json.load(r)["choices"][0]["message"]["content"] or "").strip()
        except Exception as e:  # noqa: BLE001
            return self.send_json(502, {"error": upstream_error(e)})
        self.send_json(200, {"zh": zh[:600]})

    def phrase(self, cfg: dict, data: dict):
        """短语在当前句子语境下的中文释义（预生成文件未覆盖或用户自选短语时兜底）"""
        if not ready(cfg):
            return self.send_json(503, {"error": "AI 助教还没配置好"})
        phrase = re.sub(r"\s+", " ", str(data.get("phrase") or "").strip())
        sent = str(data.get("sentence") or "").strip()
        hint = str(data.get("hint") or "").strip()[:120]
        if not phrase or len(phrase) > 80 or not sent or len(sent) > 800:
            return self.send_json(400, {"error": "参数不对"})
        ck = hashlib.sha256(f"{phrase.lower()}\n{sent.lower()}".encode()).hexdigest()[:24]
        with _lock:
            cached = _phrase_cache.get(ck)
        if cached:
            return self.send_json(200, {"zh": cached})
        if limited(_phrase_hits, self.ip(), 300, 3600):
            return self.send_json(429, {"error": "查询太频繁"})
        prompt = (
            "给出下面这个英文短语在该句语境下的准确中文释义（给四六级/考研/雅思学习者看）。\n"
            "要求：只输出简洁的中文释义（2–14字，最多24字），不要解释、不要引号、不要句号、不要翻整句。\n"
            f"短语：{phrase}\n句子：{sent}"
        )
        if hint:
            prompt += f"\n词典参考：{hint}"
        try:
            with upstream(cfg, [{"role": "user", "content": prompt}], False, 80, 0.1, kind="phrase") as r:
                zh = (json.load(r)["choices"][0]["message"]["content"] or "").strip()
        except Exception as e:  # noqa: BLE001
            return self.send_json(502, {"error": upstream_error(e)})
        zh = zh.splitlines()[0].strip(" \"'“”‘’。；;，,：:")[:40]
        if zh:
            with _lock:
                if len(_phrase_cache) >= 4000:
                    _phrase_cache.pop(next(iter(_phrase_cache)))
                _phrase_cache[ck] = zh
        self.send_json(200, {"zh": zh})

    def gloss(self, cfg: dict, data: dict):
        """查词卡：这个词在这句原文里的意思（词典义项和整句译文对不上时用）"""
        if not ready(cfg):
            return self.send_json(503, {"error": "AI 助教还没配置好"})
        w = str(data.get("word") or "").strip()
        s = str(data.get("sentence") or "").strip()
        if not w or len(w) > 60 or not s or len(s) > 800:
            return self.send_json(400, {"error": "词或句子不对"})
        if limited(_gloss_hits, self.ip(), 300, 3600):
            return self.send_json(429, {"error": "查得太频繁"})
        prompt = f"英语考试原文：{s}\n\n单词：{w}\n\n这个词在这句话里是什么意思？只输出一行：词性缩写 + 空格 + 最贴切的中文释义（不超过 12 个字），例如：vt. 镇压"
        try:
            with upstream(cfg, [{"role": "user", "content": prompt}], False, 600, 0, kind="gloss") as r:
                zh = (json.load(r)["choices"][0]["message"]["content"] or "").strip()
        except Exception as e:  # noqa: BLE001
            return self.send_json(502, {"error": upstream_error(e)})
        self.send_json(200, {"zh": zh.split("\n")[0][:40]})

    def remember(self, cfg: dict, data: dict):
        if not ready(cfg):
            return self.send_json(503, {"error": "AI 助教还没配置好"})
        if limited(_hits, self.ip(), *RATE):
            return self.send_json(429, {"error": "太频繁"})
        turns = clean_turns(data.get("messages"))
        if not turns:
            return self.send_json(200, {"profile": None})
        profile = str(data.get("profile") or "")[:3000]
        convo = "\n".join(f"{'学习者' if t['role'] == 'user' else '助教'}：{t['content'][:1500]}" for t in turns if t["role"] in ("user", "assistant") and t["content"])
        msgs = [{"role": "system", "content": REMEMBER + f"\n今天是 {today()}，写日期时用完整年份。"}, {"role": "user", "content": f"现在的档案：\n{profile or '（空的）'}\n\n对话：\n{convo}"}]
        try:
            with upstream(cfg, msgs, False, 1600, 0, kind="remember") as r:
                text = (json.load(r)["choices"][0]["message"]["content"] or "").strip()
        except Exception as e:  # noqa: BLE001
            return self.send_json(502, {"error": upstream_error(e)})
        text = re.sub(r"^```(?:markdown|md)?\s*|\s*```$", "", text).strip()
        self.send_json(200, {"profile": None if not text or text.upper().startswith("NOCHANGE") else text[:4000]})


def upstream_error(e: Exception) -> str:
    if isinstance(e, urllib.error.HTTPError):
        try:
            detail = json.loads(e.read() or b"{}").get("error", {})
            msg = detail.get("message") if isinstance(detail, dict) else str(detail)
        except Exception:  # noqa: BLE001
            msg = ""
        return f"模型接口返回 {e.code}{'：' + msg[:200] if msg else ''}"
    if isinstance(e, urllib.error.URLError):
        return f"连不上模型接口：{e.reason}"
    return f"模型接口出错：{type(e).__name__}"


ADMIN_HTML = """<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>英语之道 · AI 助教后台</title>
<style>
*{box-sizing:border-box}body{margin:0;font:15px/1.6 system-ui,-apple-system,"PingFang SC","Noto Sans CJK SC",sans-serif;background:#f4f3ef;color:#1d1d1f}
main{max-width:520px;margin:48px auto;padding:0 20px}h1{font-size:22px;margin:0 0 4px}p.sub{color:#6b6b70;margin:0 0 24px}
.card{background:#fff;border-radius:14px;padding:22px;box-shadow:0 1px 2px rgba(0,0,0,.06),0 0 0 1px rgba(0,0,0,.05)}
label{display:block;font-size:13px;color:#6b6b70;margin:14px 0 6px}label:first-child{margin-top:0}
input{width:100%;height:40px;border:0;border-radius:9px;padding:0 12px;font:inherit;background:#f4f3ef;outline:none}input:focus{box-shadow:0 0 0 2px #2f6bff55}
.row{display:flex;gap:10px;margin-top:20px;align-items:center}button{height:40px;border:0;border-radius:999px;padding:0 18px;font:inherit;font-weight:600;cursor:pointer;background:#ecebe6;color:#1d1d1f}
button.primary{background:#2f6bff;color:#fff}button:disabled{opacity:.5}.hint{font-size:13px;color:#6b6b70;margin-top:6px}
#msg{margin-top:14px;font-size:14px;white-space:pre-wrap}.ok{color:#1a7f45}.err{color:#c62828}.out{margin-left:auto;background:none;color:#6b6b70;font-weight:500}
</style></head><body><main>
<h1>AI 助教后台</h1><p class="sub">填 OpenAI 兼容接口。密钥只存在服务器上，网页拿不到。</p>
<div class="card" id="login" hidden><label>管理密码</label><input id="pw" type="password" autocomplete="current-password">
<div class="row"><button class="primary" id="go">登录</button></div><div id="lmsg" class="err" style="margin-top:12px"></div></div>
<div class="card" id="form" hidden>
<label>接口地址（到 /v1 为止）</label><input id="base_url" placeholder="https://api.deepseek.com/v1">
<label>模型名</label><input id="model" placeholder="deepseek-chat">
<label>API Key</label><input id="api_key" type="password" autocomplete="off"><div class="hint" id="keyhint"></div>
<label>温度（可空，默认用接口的）</label><input id="temperature" inputmode="decimal" placeholder="0.3">
<label style="display:flex;align-items:center;gap:8px;margin-top:16px;color:#1d1d1f;cursor:pointer"><input id="allow_register" type="checkbox" style="width:18px;height:18px;margin:0">允许新用户开放注册（自建好账号后可关闭）</label>
<div class="row"><button class="primary" id="save">保存</button><button id="test">测试连接</button><button class="out" id="logout">退出</button></div>
<div id="msg"></div></div>
<div class="card" id="usage" hidden style="margin-top:16px"><label>模型用量（token，接口自己报的数）</label><table id="ut" style="width:100%;font-size:14px;border-collapse:collapse"></table><div class="hint" id="uhint"></div></div>
</main><script>
const $=id=>document.getElementById(id);
async function api(p,o={}){const r=await fetch(p,{credentials:"same-origin",headers:{"Content-Type":"application/json"},...o});let d={};try{d=await r.json()}catch{}return[r.status,d]}
const KIND={chat:"提问",ink:"手写识别",trans:"外刊翻译",remember:"更新记忆",sent:"句子翻译",gloss:"查词本句义",phrase:"短语语境释义",test:"测试连接"};const fmt=n=>Number(n||0).toLocaleString("zh-CN");
async function usage(){const[s,d]=await api("/api/admin/usage");if(s!==200)return;const r=(a,b,c,e)=>`<tr><td style="padding:4px 0">${a}</td><td align="right">${b}</td><td align="right">${c}</td><td align="right">${e}</td></tr>`;
$("ut").innerHTML=r("<b>范围</b>","<b>次数</b>","<b>输入</b>","<b>输出</b>")+[["今天",d.today],["近 7 天",d.week],["全部",d.all]].map(([n,x])=>r(n,fmt(x.calls),fmt(x.in),fmt(x.out))).join("")+d.by.map(x=>r((KIND[x.kind]||x.kind)+" · "+x.model,fmt(x.calls),fmt(x.in),fmt(x.out))).join("");
$("uhint").textContent=d.since?"从 "+new Date(d.since*1000).toLocaleString("zh-CN")+" 开始记录":"还没有调用记录";$("usage").hidden=false}
function say(t,ok){$("msg").textContent=t;$("msg").className=ok?"ok":"err"}
async function boot(){const[s,d]=await api("/api/admin/config");if(s===401){$("login").hidden=false;$("form").hidden=true;$("pw").focus();return}
$("login").hidden=true;$("form").hidden=false;usage();$("base_url").value=d.base_url||"";$("model").value=d.model||"";$("temperature").value=d.temperature??"";$("allow_register").checked=d.allow_register!==false;
$("api_key").value="";$("api_key").placeholder=d.api_key_set?"已保存（不改就留空）":"sk-...";$("keyhint").textContent=d.api_key_set?"已保存的密钥尾号 "+d.api_key_tail:"还没填"}
$("go").onclick=async()=>{const[s,d]=await api("/api/admin/login",{method:"POST",body:JSON.stringify({password:$("pw").value})});if(s===200){$("pw").value="";boot()}else $("lmsg").textContent=d.error||"登录失败"};
$("pw").onkeydown=e=>e.key==="Enter"&&$("go").click();
$("save").onclick=async()=>{const t=$("temperature").value.trim();const[s,d]=await api("/api/admin/config",{method:"PUT",body:JSON.stringify({base_url:$("base_url").value,model:$("model").value,api_key:$("api_key").value,temperature:t===""?null:Number(t),allow_register:$("allow_register").checked})});if(s===200){say("已保存",true);boot()}else say(d.error||"保存失败")};
$("test").onclick=async()=>{$("test").disabled=true;say("测试中…",true);const[s,d]=await api("/api/admin/test",{method:"POST",body:"{}"});$("test").disabled=false;s===200?say("连接成功（"+d.ms+" ms）："+d.reply,true):say(d.error||"失败")};
$("logout").onclick=async()=>{await api("/api/admin/logout",{method:"POST",body:"{}"});boot()};
boot();
</script></body></html>"""


def main():
    args = sys.argv[1:]
    cmd = args[0] if args else "serve"
    if cmd == "set-password":
        pw = os.environ.get("YZ_ADMIN_PASSWORD") or getpass.getpass("新的管理密码：")
        if len(pw) < 8:
            sys.exit("密码至少 8 位")
        cfg = load()
        cfg["admin_hash"] = hash_pw(pw)
        cfg["secret"] = secrets.token_hex(32)  # 换密码时旧的登录全部失效
        save(cfg)
        print("已设置，配置在", CONFIG)
        return
    if cmd == "create-user":
        if len(args) < 2:
            sys.exit("用法：agent_server.py create-user <用户名> [密码]")
        name = args[1].strip()
        if not NAME_RE.fullmatch(name):
            sys.exit("用户名 2-20 个字，只能用中英文、数字和下划线")
        pw = args[2] if len(args) >= 3 else (os.environ.get("YZ_USER_PASSWORD") or getpass.getpass(f"为用户 {name} 设置密码："))
        if len(pw) < 6 or len(pw) > 128:
            sys.exit("密码长度需在 6–128 位之间")
        os.makedirs(os.path.dirname(os.path.abspath(DB_PATH)), exist_ok=True)
        with sdb() as c:
            row = c.execute("SELECT id FROM users WHERE name=?", (name,)).fetchone()
            if row:
                c.execute("UPDATE users SET pw=? WHERE id=?", (hash_pw(pw), row[0]))
                print(f"已更新用户 {name} (uid={row[0]}) 的密码")
            else:
                uid = c.execute("INSERT INTO users (name, pw, created) VALUES (?,?,?)", (name, hash_pw(pw), time.time())).lastrowid
                print(f"已创建用户 {name} (uid={uid})")
        return
    if cmd == "allow-register":
        if len(args) < 2 or args[1] not in ("on", "off"):
            sys.exit("用法：agent_server.py allow-register <on|off>")
        cfg = load()
        cfg["allow_register"] = args[1] == "on"
        save(cfg)
        print("开放注册已设为", "开启" if cfg["allow_register"] else "关闭")
        return
    if cmd == "serve":
        port = int(args[args.index("--port") + 1]) if "--port" in args else 8787
        host = os.environ.get("YZ_AGENT_HOST", "127.0.0.1")
        print(f"yz-agent on {host}:{port}, config {CONFIG}", flush=True)
        ThreadingHTTPServer((host, port), Handler).serve_forever()
        return
    sys.exit(__doc__)


if __name__ == "__main__":
    if sys.argv[1:] == ["pretranslate"]:
        pretranslate()
    else:
        main()
