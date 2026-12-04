"""从全站真实真题语料提炼每个单词的「真题常见语境释义」与「真题出现套数」→ public/dict/core.json & public/dict-core.json
同时将已有的 data/cache/gloss/pool.jsonl 导出为 public/papers/gloss/<id>.json。

语料来源（全部来自本站真实试卷，现已覆盖 173 套四六级/考研真题 + 雅思真题 + 五大考纲词书）：
1. 真题多义词权威语境考义表（最高优置顶）：覆盖四六级/考研/雅思托福最常考的熟词生义与高频多义词，确保常见语境考义永远排在最前
2. 题目精析词表（权重 ×4.5）：public/papers/explain/*.json 的 fields.vocab + fields.vocabDropped + 动词介词短语
3. AI 逐句消歧词义（权重 ×2.5）：public/papers/gloss/*.json + data/cache/gloss/pool.jsonl
4. 真题全文句译对齐（权重 ×1.0）：public/papers/trans/*.json + pdf/*.words.json + *.json 听力原文
5. 五大考纲词书 100% 全覆盖兜底精简：cet4 / cet6 / ky / ielts / toefl 全部词条去除生僻专业杂项，提取最常见简明释义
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

# 句译匹配前先抹掉固定高频虚化短语，防止 "of course -> 当然" / "at least -> 至少" 污染实词
IDIOM_MASK_RE = re.compile(
    r"\b(?:of\s+course|as\s+a\s+matter\s+of\s+fact|in\s+fact|at\s+least|at\s+most|at\s+all|"
    r"as\s+well(?:\s+as)?|no\s+longer|each\s+other|one\s+another|right\s+now|just\s+now|"
    r"in\s+spite\s+of|on\s+the\s+other\s+hand|for\s+instance|for\s+example|so\s+far|"
    r"by\s+means\s+of|in\s+terms\s+of|on\s+behalf\s+of|for\s+the\s+sake\s+of|in\s+light\s+of|"
    r"take\s+place|take\s+part\s+in|make\s+sense)\b",
    re.I,
)

# 绝不允许从固定短语泄漏到独立实词上的虚化中文词
BLOCKED_IDIOM_SENSES = {
    "当然", "至少", "至多", "根本", "不再", "彼此", "互相", "刚才",
    "事实上", "实际上", "例如", "比如", "换言之", "换句话说", "另一方面", "迄今",
    "一个", "一种", "某物", "某人", "人名", "地名", "姓氏",
}

# 普通高频词上需要剔除的计算机/电工等狭窄技术义（除非该词本身就是纯技术词）
TECH_NOISE_SENSES = {
    "program": {"编程", "编写程序"},
    "address": {"寻址", "编址"},
    "bus": {"总线"},
    "port": {"端口"},
    "thread": {"线程"},
    "drive": {"驱动器"},
    "memory": {"内存", "存储器"},
    "window": {"窗口"},
    "mouse": {"鼠标"},
    "cloud": {"云端"},
    "net": {"互联网"},
    "web": {"万维网"},
    "field": {"字段", "场"},
    "table": {"数据表"},
    "cell": {"电池", "单元格"},
    "charge": {"充电", "电荷"},
    "current": {"电流", "水流"},
}

# 真题高频多义词与熟词考义精校表（把四六级/考研/雅思托福真正反复考到的常见语境义排在最前面，杜绝词典冷僻义喧宾夺主）
EXAM_CURATED_CORE: dict[str, str] = {
    "deploy": "v. 推行，实施；部署，调配",
    "aspire": "v. 渴望，立志，追求",
    "implement": "v. 实施，执行，落实；n. 工具，器具",
    "intervention": "n. 干预，介入，调停",
    "vision": "n. 愿景，远见；视野，视力",
    "embrace": "v. 欣然接受，采纳；拥抱，包含",
    "subject": "n. 主题，实验对象，学科；adj. 受…影响的，易遭受…的",
    "address": "v. 解决，应对，处理；发表演讲；n. 地址，演讲",
    "account": "v. 占（比例），解释，说明；n. 账户，叙述，原因",
    "subscribe": "v. 订阅，订购；赞同，认同（subscribe to）",
    "yield": "v. 产生，带来；屈服，让步；n. 产量，收益",
    "compromise": "v. 妥协，折中；损害，危及；n. 妥协，折中方案",
    "faculty": "n. 全体教员，院系；能力，天赋",
    "discipline": "n. 学科；纪律，自制力；v. 训导，处罚",
    "issue": "n. 问题，议题；（报刊）期号；v. 发布，颁布，发行",
    "plant": "n. 植物；工厂，发电厂；v. 种植，栽种",
    "fine": "adj. 良好的，精细的；n. 罚款；v. 处…以罚款",
    "mean": "v. 意味着，打算；adj. 刻薄的，吝啬的；平均的",
    "means": "n. 方式，方法，手段；财富，收入",
    "course": "n. 课程，科目；过程，进程；路线，航向",
    "least": "adj. 最少的，最小的；adv. 最少，最小",
    "within": "prep. 在…之内，不超过；adv. 在内部",
    "program": "n. 计划，项目，方案；课程，节目",
    "project": "n. 项目，工程，课题；v. 预计，投射，展现",
    "present": "adj. 当前的，在场的；v. 呈现，提出，颁发；n. 目前，礼物",
    "feature": "n. 特征，特色，专题报道；v. 以…为特色，由…主演",
    "novel": "adj. 新颖的，新奇的；n. （长篇）小说",
    "engage": "v. 从事，参与；吸引（注意力），雇用",
    "critical": "adj. 关键的，至关重要的；批判性的，挑剔的",
    "appeal": "v. 呼吁，吸引，上诉；n. 吸引力，呼吁，上诉",
    "board": "n. 董事会，委员会；木板；v. 登（机/船/车）",
    "term": "n. 术语，措辞；学期，任期；条款，条件",
    "value": "n. 价值，价值观；v. 重视，珍视，估价",
    "measure": "n. 措施，办法；衡量标准；v. 测量，衡量，评估",
    "practice": "n. 做法，惯例；实践，练习；v. 践行，练习，执业",
    "credit": "n. 功劳，赞扬；信用，学分；v. 把…归功于，相信",
    "charge": "v. 收费，要价；指控，指责；负责；n. 费用，指控，主管",
    "current": "adj. 当前的，现行的；n. 潮流，趋势；水流，气流",
    "capital": "n. 资金，资本；首都，省会；adj. 死刑的，大写的",
    "deliver": "v. 发表（演讲）；交付，兑现（承诺）；递送，接生",
    "appreciate": "v. 理解，意识到；欣赏，赏识；感激；升值",
    "observe": "v. 观察，注意到；遵守（规则/法律）；评论说",
    "entertain": "v. 心怀，抱有（想法/怀疑）；使快乐，招待",
    "accommodate": "v. 容纳，提供住宿；顺应，适应，满足（需求）",
    "acknowledge": "v. 承认，认可；致谢，确认收到",
    "attribute": "v. 把…归因于；n. 属性，特质，特征",
    "claim": "v. 声称，断言；索取，夺走（生命）；n. 声称，索赔",
    "argue": "v. 认为，主张；争论，论证",
    "suggest": "v. 表明，暗示；建议，提议",
    "maintain": "v. 坚称，认为；维持，保持；维修，保养",
    "hold": "v. 认为，主张；保持，举行，容纳；n. 把握，控制",
    "bear": "v. 承受，承担；怀有（情感）；结果实，生育",
    "bound": "adj. 必定会，受…约束的；开往…的；n. 界限，限制",
    "conduct": "v. 开展，进行，实施；引导；n. 行为，举止",
    "contract": "n. 合同，契约；v. 感染（疾病），收缩；订立合同",
    "content": "adj. 满意的，满足的；n. 内容，含量；v. 使满足",
    "counsel": "n. 忠告，建议；辩护律师；v. 建议，劝告",
    "craft": "n. 工艺，手艺；行业，船只；v. 精心制作，构思",
    "desert": "v. 抛弃，遗弃，擅离；n. 沙漠，荒漠",
    "digest": "v. 消化；领会，理解；n. 文摘，汇编",
    "drive": "v. 推动，驱使，迫使；驾驶；n. 动力，干劲，运动",
    "echo": "v. 附和，呼应，重现；回响；n. 回声，共鸣",
    "exploit": "v. 开发，利用；剥削，滥用；n. 功绩，壮举",
    "figure": "n. 数字，数据；人物，身材；v. 认为，计算，出现",
    "frame": "v. 构建，制定，表达；陷害；n. 框架，体系",
    "fuel": "v. 助长，刺激，推动；给…加燃料；n. 燃料",
    "gauge": "v. 衡量，评估，判断；n. 测量仪器，标准",
    "ground": "n. 理由，根据；场地，地面；v. 以…为基础，使停飞",
    "harbor": "v. 心怀，抱有（怨恨/疑虑）；庇护；n. 港口，避难所",
    "harness": "v. 有效利用，驾驭，控制（自然力/资源）",
    "launch": "v. 发起，推出（产品/项目）；发射；n. 推出，发射",
    "mirror": "v. 反映，映照；n. 镜子，写照",
    "mount": "v. 逐步增加，加剧；发起，开展；登上",
    "note": "v. 指出，特别提到，注意到；n. 笔记，便条，迹象",
    "object": "n. 物体，对象；目标，宗旨；v. 反对（object to）",
    "passage": "n. （文章）段落，节选；（法案）通过；流逝，通道",
    "perform": "v. 表现，运转；执行，履行；演出",
    "pose": "v. 造成，构成（威胁/挑战）；提出（问题）；摆姿势",
    "post": "n. 职位，岗位；帖子，邮政；v. 发布，张贴，派驻",
    "potential": "adj. 潜在的，可能的；n. 潜力，潜能，可能性",
    "press": "n. 新闻界，媒体，出版社；v. 催促，施压，按压",
    "process": "n. 过程，进程，工序；v. 加工，处理（信息/数据）",
    "produce": "v. 产生，生产，引起；出示；n. 农产品",
    "promise": "v. 预示，有望带来；承诺；n. 前景，希望，诺言",
    "promote": "v. 促进，推动；推广，促销；晋升",
    "prospect": "n. 前景，展望，可能性；潜在客户",
    "pursue": "v. 追求，致力于；继续探讨，从事",
    "qualify": "v. 使具备资格；限定，修饰（观点/说法）",
    "question": "v. 质疑，怀疑；询问；n. 问题，疑问",
    "raise": "v. 提出（问题/异议）；筹集，提高；抚养，饲养",
    "range": "n. 范围，一系列；山脉；v. 在…范围内变化，涵盖",
    "rate": "n. 比率，速度，费率；v. 评价，评估，被评为",
    "read": "v. 理解，解读；写着，显示；阅读",
    "reason": "n. 原因，理由；理性，理智；v. 推理，思考",
    "recognize": "v. 承认，意识到；认出；表彰，公认",
    "record": "n. 记录，履历，最高纪录；v. 记录，记载，录制",
    "reflect": "v. 反映，体现；认真思考，反省（reflect on）",
    "register": "v. 登记，注册；显现出，注意到；n. 登记簿",
    "relate": "v. 与…有关，联系；理解共情；讲述",
    "release": "v. 发布，公布；释放，排放；n. 发布，释放",
    "relieve": "v. 缓解，减轻（痛苦/压力）；接替，解除职务",
    "remain": "v. 仍然是，保持不变；剩余，尚待处理",
    "remark": "v. 评论，谈到；注意到；n. 言论，评述",
    "render": "v. 使成为，致使；提供，给予；翻译，呈现",
    "represent": "v. 代表，象征；占，相当于；描绘",
    "reserve": "n. 储备，自然保护区；矜持；v. 保留，预订",
    "resolve": "v. 解决（问题/冲突）；决心，决定；n. 决心",
    "resort": "v. 诉诸，采取（resort to）；n. 度假胜地，求助手段",
    "respect": "n. 方面，细节（in this respect）；尊重；v. 尊重，遵守",
    "rest": "v. 取决于，在于（rest on/with）；休息；n. 其余部分，休息",
    "restore": "v. 恢复，修复；归还，重建",
    "retain": "v. 保留，保持；记住，聘请（律师）",
    "retire": "v. 退休，退役；退出，淘汰",
    "reveal": "v. 揭示，表明，显示；透露，展现",
    "reverse": "v. 扭转，推翻，颠倒；n. 相反情况，挫败；adj. 相反的",
    "review": "n. 审查，评估，综述，评论；v. 审查，回顾，评论",
    "rival": "n. 竞争对手，匹敌者；v. 与…匹敌，比得上；adj. 竞争的",
    "rule": "n. 规则，定律；统治，惯例；v. 裁定，统治，排除（rule out）",
    "run": "v. 经营，管理，运作；刊登，竞选；持续",
    "sanction": "n. 制裁，处罚；批准，认可；v. 批准，实施制裁",
    "scale": "n. 规模，程度；比例尺，等级；v. 攀登，扩展规模",
    "score": "n. 得分，分数；大量（scores of）；v. 得分，赢得",
    "screen": "v. 筛查，审查，甄别；遮蔽，放映；n. 屏幕，屏障",
    "secure": "v. 获得，争取到；保护，使安全；adj. 安全的，稳固的",
    "sense": "n. 感觉，意识；意义，道理；v. 察觉，意识到",
    "serve": "v. 起…作用，充当；服务，服役；供应",
    "settle": "v. 解决（争端），定居，结清；使平静",
    "shape": "v. 塑造，决定，深刻影响；n. 形状，状况",
    "share": "n. 份额，股份，一份；v. 分享，共同拥有，分担",
    "shelter": "n. 住所，庇护所；避难处；v. 保护，庇护，躲避",
    "shift": "v. 转移，转变，改变；n. 转变，轮班",
    "sound": "adj. 合理的，稳健的，健康的；n. 声音；v. 听起来",
    "spare": "v. 抽出（时间），免除，不惜；adj. 空闲的，备用的",
    "spot": "v. 发现，认出，注意到；n. 地点，斑点，处境",
    "stage": "n. 阶段，时期；舞台；v. 举办，上演，发起",
    "stand": "v. 承受，忍受；处于（某种状态），代表；n. 立场，看台",
    "state": "n. 状态，状况；国家，政府，州；v. 陈述，阐明",
    "stem": "v. 源于，由…造成（stem from）；遏制，阻止；n. 茎，干",
    "store": "n. 商店；储备，贮藏；v. 储存，保存",
    "strain": "n. 压力，负担；品种，拉伤；v. 拉紧，使不堪重负",
    "stress": "v. 强调，着重指出；n. 压力，紧张；重点，重音",
    "strike": "v. 打击，侵袭；突然想到，给…印象；罢工；n. 罢工，袭击",
    "subjected": "adj. 遭受…的，受制于…的",
    "submit": "v. 提交，呈递；屈服，顺从（submit to）；主张",
    "succeed": "v. 成功；接替，继任（succeed to）",
    "suit": "v. 适合，满足（需要）；n. 诉讼，西装",
    "support": "v. 支持，证实（观点）；供养，支撑；n. 支持，依据",
    "surface": "v. 浮现，显露，浮出水面；n. 表面，外表",
    "suspect": "v. 怀疑，猜想；n. 嫌疑犯；adj. 可疑的",
    "sustain": "v. 维持，保持；承受，遭受（损失/伤害）",
    "swallow": "v. 轻信，全盘接受；吞咽，抑制（情绪）",
    "tackle": "v. 解决，应付，处理（难题）",
    "tailor": "v. 专门定制，使适应（特定需求）；n. 裁缝",
    "tap": "v. 开发，发掘，利用（资源/潜力）；轻拍；n. 水龙头",
    "tax": "n. 税，税款；负担；v. 对…征税，使大伤脑筋",
    "tell": "v. 辨别，区分；看出，产生效果；告诉",
    "temper": "v. 缓和，调和，使温和；n. 脾气，性情",
    "tend": "v. 往往会，倾向于；照料，护理",
    "tender": "adj. 温柔的，脆弱的；v. 正式提出，投标；n. 投标",
    "tie": "n. 联系，纽带；平局，领带；v. 系，把…联系起来",
    "title": "n. 标题，头衔；所有权，冠军；v. 加标题于",
    "touch": "v. 触及，涉及；感动；n. 少许，接触，风格",
    "trace": "v. 追溯，查明，发现；n. 痕迹，微量",
    "track": "v. 追踪，跟踪；n. 轨道，足迹，小径",
    "train": "v. 培训，训练；瞄准；n. 火车，一连串",
    "translate": "v. 转化为，转变为（translate into）；翻译，理解",
    "treat": "v. 对待，看待；治疗，处理；款待；n. 乐事，款待",
    "trial": "n. 试验，试用；审判，审讯；磨难",
    "trigger": "v. 引发，触发，激起；n. 诱因，扳机",
    "undermine": "v. 逐渐削弱，暗中破坏，动摇（基础/信心）",
    "undertake": "v. 承担，从事，着手做；承诺",
    "upset": "v. 打乱，搅乱；使心烦意乱；adj. 沮丧的，不安的",
    "utility": "n. 效用，实用性；公用事业（水/电/燃气）",
    "vessel": "n. 船只，舰艇；血管，脉管；容器",
    "view": "v. 把…视为，看待；观察；n. 观点，视野，景色",
    "virtue": "n. 美德，优点，长处（by virtue of 凭借）",
    "voice": "v. 表达，说出（意见/担忧）；n. 声音，发言权",
    "volume": "n. 总量，体积，音量；卷，册",
    "warrant": "v. 使有必要，值得，证明…正当；n. 搜查令，依据",
    "weather": "v. 经受住，平安度过（危机/困难）；n. 天气",
    "weigh": "v. 权衡，认真考虑；重达，施压于",
    "witness": "v. 见证，目睹，经历（时期/变化）；n. 目击者，证人",
    "work": "v. 奏效，起作用；运作，工作；n. 工作，著作，作品",
}

PHRASAL_PREPS = {"to", "for", "in", "on", "with", "from", "by", "into", "upon", "at", "of", "about", "against", "over"}
LIGHT_VERBS = {
    "be", "is", "are", "was", "were", "have", "has", "had", "do", "does", "did",
    "make", "take", "get", "give", "go", "come", "put", "set", "keep", "turn",
    "look", "bring", "cut", "break", "fall", "run", "pull", "push", "hold", "call", "carry",
    "let", "see", "find", "leave", "play", "stand", "hand", "pass", "pick", "lay",
}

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
    if p.startswith("prep"):
        return "prep"
    if p.startswith("conj"):
        return "conj"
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
        is_lexicalized = w in book_words and not re.search(r"的(?:复数|过去式|过去分词|现在分词|第三人称)", wt.split("\n")[0])
        if is_lexicalized:
            return [w]
        if not re.search(r"的(?:复数|过去|现在分词|第三人称)", wt):
            if w not in targets:
                targets.append(w)
    return targets


def parse_dict_senses(word_key: str, entry: dict) -> list[tuple[str, str, str]]:
    out = []
    blocked_tech = TECH_NOISE_SENSES.get(word_key, set())
    for raw_line in entry.get("t", "").split("\n"):
        line = raw_line.replace("\\r", "").strip()
        if not line or line.startswith(("[计]", "[化]", "[医]", "[机]", "[电]", "[法]", "[经]", "[建]", "[生]", "abbr.")):
            continue
        m = POS_RE.match(line)
        pos = norm_pos(m.group(1)) if m else ""
        body = line[m.end(1) if m else 0 :].strip()
        if re.search(r"人名|姓氏|地名|的(?:复数|过去式|过去分词|现在分词|第三人称单数)", body) and len(body) < 28:
            if not CJK_RE.search(re.sub(r"人名|姓氏|地名|的(?:复数|过去式|过去分词|现在分词|第三人称单数).*", "", body)):
                continue
        for part in re.split(r"[,，;；]", body):
            disp = clean_sense(part)
            cc = core_chars(disp)
            if not CJK_RE.search(cc) or len(cc) > 12:
                continue
            if cc in BLOCKED_IDIOM_SENSES or cc in blocked_tech:
                continue
            out.append((pos, disp, cc))
    # 若词条本身同时有 prep./conj. 和冷僻 n.（如 within 的 prep. 在...之内 vs n. 内部），把 prep./conj. 排到前面
    if any(pos_family(p) in ("prep", "conj") for p, _, _ in out) and word_key in (
        "within", "beyond", "despite", "throughout", "amid", "whereas", "albeit", "barring", "pending", "via", "per", "plus", "minus"
    ):
        out.sort(key=lambda item: 0 if pos_family(item[0]) in ("prep", "conj") else 1)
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
    if "n" in fams and (
        body.endswith(("学", "科", "者", "员", "家", "性", "度", "率", "量", "力", "权", "费", "金", "物", "品", "体", "系", "制", "法", "观", "论", "感", "症", "义", "意"))
        or body in ("意义", "意思", "学科", "对象", "实验对象", "受试者", "课题", "议题", "住址", "地址", "演讲", "演说", "工厂", "罚款", "术语", "学期", "条款", "产量", "收益", "纪律", "愿景")
    ):
        return "n."
    if "v" in fams and (
        body.startswith(("使", "让", "把", "被", "加以", "进行"))
        or body in ("解决", "应对", "处理", "应付", "探讨", "阐述", "发表", "提倡", "主张", "赞同", "认同", "订阅", "归因于", "致力于", "妥协", "损害", "危及", "促进", "推动", "推行", "实施", "部署", "接受", "接纳", "拥抱", "培养", "塑造", "缓解", "抑制", "削弱", "忽视", "破坏", "取代", "维持")
    ):
        for p in pos_list:
            if pos_family(p) == "v":
                return p
    if rw != word_key:
        if rw.endswith(("ed", "ing")) and "v" in fams:
            for p in pos_list:
                if pos_family(p) == "v":
                    return p
        if rw.endswith(("s", "es", "ies")) and "n" in fams and "v" not in fams:
            return "n."
    return pos_list[0] if pos_list else ""


def match_pos_from_dict(raw_word: str, word_key: str, zh_sense: str, dict_senses: list[tuple[str, str, str]]) -> tuple[str, str]:
    m = POS_RE.match(zh_sense)
    given_pos = norm_pos(m.group(1)) if m else ""
    body = clean_sense(zh_sense[m.end(1) if m else 0 :])
    cc = core_chars(body)
    if not cc or not CJK_RE.search(cc):
        return "", ""
    if cc in BLOCKED_IDIOM_SENSES or cc in TECH_NOISE_SENSES.get(word_key, set()):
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
        if not core or core in BLOCKED_IDIOM_SENSES:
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


def extract_phrasal_head_verb(phrase: str) -> str | None:
    parts = [p.strip().lower() for p in phrase.split() if p.strip()]
    if len(parts) == 2 and parts[1] in PHRASAL_PREPS and parts[0] not in LIGHT_VERBS and parts[0].isalpha() and len(parts[0]) >= 4:
        return parts[0]
    return None


def main():
    print("1. 加载词典与五大考纲词书（CET4 / CET6 / 考研 / 雅思 / 托福）...")
    shards, lemma, book_words = load_dictionary()
    dict_senses_cache = {k: parse_dict_senses(k, e) for k, e in shards.items()}
    print(f"   考纲核心词汇总计（去重）：{len(book_words)} 个词。")

    paper_sets: dict[str, set[str]] = defaultdict(set)
    sense_weights: dict[str, Counter[tuple[str, str]]] = defaultdict(Counter)

    def add_sense_hit(raw_word: str, word_key: str, raw_zh: str, weight: float, force_pos: str = ""):
        ds = dict_senses_cache.get(word_key, [])
        fams = {pos_family(p) for p, _, _ in ds if p}
        m = POS_RE.match(raw_zh)
        prefix_pos = force_pos or (norm_pos(m.group(1)) if m else "")
        rest = raw_zh[m.end(1) if m else 0 :]
        parts = [p.strip() for p in re.split(r"[,，;；/、]", rest) if p.strip()]
        for idx, p in enumerate(parts[:2]):
            if raw_word.lower() != word_key and p.endswith("的") and "adj" not in fams:
                continue
            pos, disp = match_pos_from_dict(raw_word, word_key, f"{prefix_pos} {p}".strip() if prefix_pos else p, ds)
            cc = core_chars(disp)
            if not disp or not cc or len(cc) > 10:
                continue
            if cc in BLOCKED_IDIOM_SENSES or cc in TECH_NOISE_SENSES.get(word_key, set()):
                continue
            sense_weights[word_key][(pos, disp)] += weight * (1.0 if idx == 0 else 0.6)

    print("2. 扫描全站 173 套四六级/考研真题与雅思语料及句译层...")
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
        if "explain" in ip.parts:
            continue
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

    # ---------- 3. 来源一（权重 4.5）：155 套真题题目精析词表（含熟词僻义及实义动词介词搭配） ----------
    explain_hits = 0
    for ep in sorted((PAPERS_DIR / "explain").glob("*.json")) if (PAPERS_DIR / "explain").exists() else []:
        pid = ep.stem
        edata = json.loads(ep.read_text("utf-8"))
        for q in (edata.get("questions") or {}).values():
            fl = q.get("fields") or {}
            for v in [*(fl.get("vocab") or []), *(fl.get("vocabDropped") or [])]:
                w = (v.get("w") or "").strip()
                zh = (v.get("zh") or "").strip()
                if not w or not zh:
                    continue
                if " " not in w:
                    for tgt in resolve_targets(w, shards, lemma, book_words):
                        paper_sets[tgt].add(pid)
                        add_sense_hit(w, tgt, zh, 4.5)
                        explain_hits += 1
                else:
                    hv = extract_phrasal_head_verb(w)
                    if hv:
                        for tgt in resolve_targets(hv, shards, lemma, book_words):
                            if any(pos_family(p) == "v" for p, _, _ in dict_senses_cache.get(tgt, [])):
                                paper_sets[tgt].add(pid)
                                add_sense_hit(hv, tgt, zh, 3.8, force_pos="v.")
                                explain_hits += 1
            for ph in fl.get("phrases") or []:
                en = (ph.get("en") or "").strip()
                zh = (ph.get("zh") or "").strip()
                if not en or not zh:
                    continue
                if " " not in en and "-" not in en:
                    for tgt in resolve_targets(en, shards, lemma, book_words):
                        paper_sets[tgt].add(pid)
                        add_sense_hit(en, tgt, zh, 4.0)
                        explain_hits += 1
                else:
                    hv = extract_phrasal_head_verb(en)
                    if hv:
                        for tgt in resolve_targets(hv, shards, lemma, book_words):
                            if any(pos_family(p) == "v" for p, _, _ in dict_senses_cache.get(tgt, [])):
                                paper_sets[tgt].add(pid)
                                add_sense_hit(hv, tgt, zh, 3.5, force_pos="v.")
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
    print(f"   已聚合题目解析语境词义（含熟词僻义与动词短语） {explain_hits} 条。")

    # ---------- 4. 来源二（权重 2.5）：AI 逐句消歧池 pool.jsonl + public/papers/gloss/*.json ----------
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
            except Exception:
                continue
    if GLOSS_OUT.exists():
        for gp in sorted(GLOSS_OUT.glob("*.json")):
            try:
                gobj = json.loads(gp.read_text("utf-8"))
                for sk, g in (gobj.get("sentences") or {}).items():
                    if isinstance(g, dict):
                        pool_map.setdefault(sk, {}).update(g)
            except Exception:
                continue

    for sk, g in pool_map.items():
        for w, zh in g.items():
            for tgt in resolve_targets(w, shards, lemma, book_words):
                add_sense_hit(w, tgt, zh, 2.5)
                pool_hits += 1
    print(f"   已聚合 AI 语境消歧词义 {pool_hits} 条（覆盖 {len(pool_map)} 句）。")

    if POOL_PATH.exists() and pool_map:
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
    for tp in sorted((PAPERS_DIR / "trans").glob("*.json")) if (PAPERS_DIR / "trans").exists() else []:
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

    # ---------- 6. 合成精炼干净的「真题常见语境释义」 ----------
    core_out = {}
    for word_key, e in shards.items():
        n_papers = len(paper_sets.get(word_key, ()))
        if word_key in EXAM_CURATED_CORE:
            rec_cur: dict[str, object] = {"m": EXAM_CURATED_CORE[word_key]}
            if n_papers > 0:
                rec_cur["n"] = n_papers
            core_out[word_key] = rec_cur
            continue

        weights = sense_weights.get(word_key)
        ds = dict_senses_cache.get(word_key, [])

        if not weights and n_papers == 0 and word_key not in book_words:
            continue

        fam_label: dict[str, str] = {}
        chosen_by_fam: dict[str, list[str]] = defaultdict(list)
        fam_top_score: dict[str, float] = defaultdict(float)
        all_selected: list[str] = []

        if weights:
            ranked = weights.most_common()
            top_score = ranked[0][1]
            default_pos = next((p for (p, _), _ in ranked if p), next((p for p, _, _ in ds if p), ""))
            for (pos, disp), sc in ranked:
                if sc < top_score * 0.14 and sc < 3.5:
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

        # 考纲词书 100% 全覆盖 + 出现 >=2 套真题的词条精简常见义兜底（绝不回退生僻全词典）
        if not all_selected and (word_key in book_words or n_papers >= 2) and ds:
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
    print(f"\n✅ 已写出 {CORE_OUT} & public/dict-core.json：共 {len(core_out)} 个真题核心词条（{size_kb:.1f} KB）")

    sample_words = [
        "deploy", "account", "address", "novel", "subject", "subscribe",
        "compromise", "yield", "critical", "discipline", "faculty", "issue",
        "plant", "fine", "course", "mean", "within", "program", "entertain", "deliver",
    ]
    print("\n--- 典型真题多义词抽检 ---")
    for sw in sample_words:
        print(f"  {sw:12s} -> {core_out.get(sw)}")


if __name__ == "__main__":
    main()
