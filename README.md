<div align="center"><a name="readme-top"></a>

<img src="public/favicon.svg" width="96" alt="英语之道 CETPath Logo">

# 英语之道 · CETPath

**把真题做透，把生词记牢。**

AI 驱动的 **四六级 · 考研英语 · 剑桥雅思 · 托福词汇** 一站式真题研习与主动记忆工作台：<br>
在原版 PDF 与 Inspera 仿真机考中做题、手写批注、秒看整句精译；让感知整卷题干的 **2.5D 可视化 AI 助教**画图讲题；<br>
用 **三阶真题主动回忆闭环 + 瞬猜词尺 + 三维词根记忆树** 把 1.7 万个真题高频核心考义真正记牢。

<p>
  <a href="https://yingyu-preview.vercel.app">
    <img src="https://img.shields.io/badge/在线预览-yingyu--preview.vercel.app-2563EB?style=for-the-badge&logo=vercel&logoColor=white" alt="在线预览">
  </a>
  <a href="https://github.com/luohui1/CETPath/releases/tag/data-v1">
    <img src="https://img.shields.io/badge/真题数据包-GitHub_Releases-0F172A?style=for-the-badge&logo=github&logoColor=white" alt="真题数据包">
  </a>
</p>

<sub>免登录即可体验完整样卷与可视化演示；可在「设置 → Agent 模型」填入自己的 OpenAI 兼容 API Key 实时调用大模型（密钥仅存本机浏览器）。</sub>

[在线预览](https://yingyu-preview.vercel.app) · [核心亮点](#核心亮点) · [功能详解](#功能详解) · [技术架构](#技术架构) · [快速开始](#快速开始) · [数据准备](#数据准备) · [常见问题](#常见问题)

[![AI Agent](https://img.shields.io/badge/AI_可视化助教-OpenAI_Compatible-10B981)](#1-全卷感知--25d-可视化-ai-助教) [![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white)](https://react.dev) [![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org) [![Vite](https://img.shields.io/badge/Vite-6-646CFF?logo=vite&logoColor=white)](https://vite.dev) [![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-4-06B6D4?logo=tailwindcss&logoColor=white)](https://tailwindcss.com) [![PWA](https://img.shields.io/badge/PWA-离线可刷-5A0FC8?logo=pwa&logoColor=white)](https://vite-pwa-org.netlify.app) [![FSRS](https://img.shields.io/badge/主动记忆-FSRS_v4-F08A24)](https://github.com/open-spaced-repetition/ts-fsrs) [![PDF.js](https://img.shields.io/badge/原卷引擎-PDF.js_+_Inspera-E44D26?logo=mozilla&logoColor=white)](https://mozilla.github.io/pdf.js/) [![License: MIT](https://img.shields.io/badge/License-MIT-green)](LICENSE) [![LINUX DO](https://img.shields.io/badge/LINUX_DO-社区-1a1a1a)](https://linux.do)

</div>

<p align="center">
  <img src="docs/images/promo-hero.webp" alt="英语之道 CETPath：原卷长难句高亮 + 2.5D 树状语法结构拆解 + 真题高频考义秒译词卡 + 三阶主动回忆测验" width="100%">
</p>

## 核心亮点

<table>
<tr>
<td width="33%" valign="top">

**🤖 全卷感知 · 2.5D 可视化助教**<br>
免复制粘贴，直接读取整套原文、全卷题号/选项与你的作答耗时。点词或选短语后可无缝跨轮追问任意题目；回答内直接渲染**破题推导图、2.5D 语法结构树、篇章脉络图与主观题红笔精修**。

</td>
<td width="33%" valign="top">

**📄 原版 PDF 研习 + 剑桥雅思机考**<br>
涵盖 **173 套**四六级与考研英一/英二原卷（整行无缝色带高亮、跨页长句自动拼接、点词出真题高频考义与离线整句精译、压感防误触手写），以及 **124 套**剑桥雅思 A/G 类 Inspera 仿真双栏机考。

</td>
<td width="33%" valign="top">

**🧠 三阶主动回忆 + 瞬猜词尺 + 记忆树**<br>
统计全库真题提炼 **17,676 个真题核心考义**与 **13,032 条真题精选原句**。「正向语境四选一 → 词根记忆树锚定 → 错词反向挖空选词」彻底终结翻面假熟，配合瞬猜词尺极速过筛。

</td>
</tr>
<tr>
<td valign="top">

**🎧 听力精练 + 🎙️ 口语全真模考**<br>
考场音频逐句同步并标出答案句题号；独立「听力精练」支持关键词挖空听写、盲听遮挡与逐句跟读录音；四六级与雅思口语支持全流程分段倒计时录音模考与 AI 考官点评。

</td>
<td valign="top">

**🎯 题型专项拆练 + 错题双次销号**<br>
从任意真题按听力、选词填空、长篇/仔细阅读、翻译或写作单独拆卷计分；错题自动归档，必须**连续两次重做答对**才自动销号移出，杜绝蒙对即过。

</td>
<td valign="top">

**📴 本地优先 · 平板横屏离线 PWA**<br>
作答、压感笔迹、FSRS 记忆卡片与 AI 学习档案均存于本机 `IndexedDB`；专为 iPad / 安卓平板横屏手写优化，安装 PWA 后无网亦可刷卷背词，支持备份导入与多端云同步。

</td>
</tr>
</table>

## 设计理念：听说读写练背一体的真题闭环

传统备考把「刷卷、精听、练口语、背单词、问 AI」割裂在五六个工具里，背单词脱离真题语境、问 AI 还要来回截图复制。**CETPath（英语之道）** 将全链路收束于真实考题语境：

```mermaid
flowchart LR
  A["选定备考目标<br/>(四级/六级/考研/雅思)"] --> B["原卷手写 & 仿真机考<br/>点词查真题核心义 / 秒看整句译文"]
  B --> C["交卷折算判分<br/>精听挖空 & 口语模考"]
  C --> D["2.5D 可视化 AI 助教<br/>语法树 / 推导流 / 红笔精修"]
  D --> E["错题双次销号 &<br/>原句生词入库"]
  E --> F["三阶主动回忆闭环<br/>瞬猜词尺 + 词根记忆树"]
  F -.后续真题卷面自动高亮已学生词.-> B
```

- **真题考频优先于字典罗列**：告别动辄十几个生僻义项的词典轰炸——系统从 155 套真题原卷中统计提炼高频考义，查词、生词本、背单词与瞬猜词尺全部优先展示**真题真正考到的核心释义**。
- **AI 看见你的整张试卷**：无论是点了一个词/短语点「问这个词」，还是框选长难句后继续追问「第 46 题为什么选 C」，AI 助教始终持有整套原文、全部题干选项与你的作答记录，跨轮追问永不断链。
- **主动提取替代被动眼熟**：背词不再靠「看一眼翻面觉得认识」，而是放回真题原句做客观提取测验，错词隔卡强制切换为「给考义 + 真题挖空选词」反向锁死。

---

## 功能详解

### 1. 全卷感知 · 2.5D 可视化 AI 助教

<img src="docs/images/promo-agent.webp" alt="AI 助教可视化工作台：破题逻辑推导图与主观题红笔精修" width="100%">

既可在做题页右侧**分屏伴读**，也可进入独立的**「真题可视化图解台」**。无需复制题干，直接提问即可在回答中生成可交互的 2.5D 教学卡片：

1. **难题破题推导图**：按「① 题眼锁定 → ② 原文铁证定位 → ③ 转折/同义改写推导链 → 正误选项逐一分流」可视化拆解阅读逻辑；
2. **主观题红笔精修**：对翻译与写作给出预估分档、四维诊断、红笔划改中式搭配与句式升格，并提供高分范文及亮点词伙一键入本；
3. **点词/短语无缝追问题目**：从卷面点词或框选短语发起对话后，依然完整继承全卷题干与 ABCD 选项，可随时追问段落关联题目。

<img src="docs/images/promo-agent-memory.webp" alt="阅读篇章三层逻辑脉络图、长期学习者档案与真题核心考义生词卡片" width="100%">

**全局工具调用与长期学习档案**：

| 感知与操作域 | AI 助教能力 |
| --- | --- |
| **整卷原文与题干** | 实时读取全文段落、全部题号题干与选项、你的勾选正误、单题耗时及手写笔迹；支持一键回跳原卷闪烁定位 |
| **篇章与语法图解** | 生成全文「引入 → 转折立论 → 例证」行文脉络图、2.5D 可折叠父子语法结构树，并在原卷直接划线批注 |
| **生词本与错题本** | 查词、增删改生词核心释义、生成随堂词汇卡与小测；归档错题并按题型诊断失分盲区 |
| **思路库与长期档案** | 一键把好用的破题信号收进「解题思路库」；每次对话后自动融合更新你的备考目标、语法弱项与讲解偏好 |

---

### 2. 原版 PDF 卷面研习：整行无缝高亮与离线整句秒译

<img src="docs/images/promo-exam.webp" alt="在 2025 六级原卷上点词：整行无缝色带高亮、真题高频核心考义与离线整句中文精译" width="100%">

- **词级精准对齐与整行无缝高亮**：针对扫描版与矢量版历年真题完成全库 OCR 校对、缩写连字符修复与**跨页长句自动拼接**，整句高亮呈现平滑纸书色带。
- **真题高频核心义 + 离线整句秒译**：点击任意单词自动还原词形并识别上下文高频词伙（如 `results in`、`more than`），置顶显示**真题出现套数与高频核心考义**，无需联网即可秒开当前真题原句的地道中文译文。
- **防误触压感手写**：手指专注滑动翻页，触控笔压感落墨（支持荧光笔、下划线、便签、套索移动与多级撤销），生词本词汇在后续每一套真题卷面自动划线提示。
- **双模式计分与逐题精析**：支持「练习即判」与「全真倒计时模考」（按四六级/考研规则折算分值），每道题内置答案、破题信号、定位句回跳与选项排除解析。

---

### 3. 剑桥雅思全真机考与口语模考工作台

<img src="docs/images/promo-ielts-studio.webp" alt="剑桥雅思 Inspera 仿真双栏机考界面与四六级/雅思口语训练台" width="100%">

- **124 套剑桥雅思 A/G 类 Inspera 仿真机考**：覆盖剑桥雅思 C5–C21 学术类（68 套）与培训类（56 套）原卷，支持全套模考或按听力、阅读、写作单项拆练，1:1 还原官方机考顶部计时、左右可拖拽双栏阅读、高亮笔记与交卷后防污染解锁评分机制。
- **五大考纲词书全覆盖**：内置**大学英语四级（3,848 词）、六级（5,406 词）、考研英语（4,800 词）、雅思核心词汇（5,034 词）与托福核心词汇（6,963 词）**，按真题语料库词频分级规划。
- **四六级 & 雅思口语模考台**：按真实考场流程（热身问答、短文朗读、个人陈述、双人互动 / Part 1–3）分段倒计时准备与录音作答，支持原声回放与 AI 考官逐句升格点评。

---

### 4. 真题听力同步与「听力精练」挖空听写台

<img src="docs/images/promo-listening.webp" alt="听力精练工作台：关键词挖空听写、盲听遮挡、逐句跟读录音与考题句定位" width="100%">

- **考场内原文逐句同步**：按 Conversation / Passage 一键跳段、0.8x–1.2x 倍速与单句循环；判分后答案所在原句自动用荧光笔与题号标出，点击即跳回对应题目。
- **独立「听力精练」工作台**：将真题听力拆成逐句精听训练——支持**关键词智能挖空听写**（空格跳空、回车核对、双击偷看）、**全句盲听遮挡**、**逐句跟读录音对比**，右侧句子单直接标出 `Q1 / Q2` 设题句。

---

### 5. 2.5D 可折叠父子语法结构树

<img src="docs/images/promo-syntax.webp" alt="2.5D 语法结构树：主谓宾三词主干脊柱与多级从句树状分支" width="100%">

- **先立脊柱，再挂分支**：抛弃传统密密麻麻的括号划线，先抽出「`主语 → 谓语 → 宾语`」极简主干脊柱，让你一秒看懂整句骨架；再将同位语从句、定语从句、分词与破折号插入语按父子层级挂接展开。
- **卷面双向联动**：支持一键切换「只看主干」与完整语法树；在分屏模式下点击任意语法色块或「定位」按钮，原卷自动平滑滚动到对应句子并高亮闪烁。

---

### 6. 背单词：三阶真题主动回忆闭环 + 瞬猜词尺 + 三维记忆树

<img src="docs/images/promo-words.webp" alt="三维词根记忆树、错词二阶反向语境挖空选词与瞬猜词尺" width="100%">

为彻底解决传统背词软件「翻面觉得眼熟、合上书全忘、上考场还是不认识」的痛点，系统构建了完整的**三阶真题主动回忆闭环**：

1. **一阶：正向语境四选一客观实测（默认模式）**  
   正面呈现 **单词 + 真题原句（隐去译文）** 与 **4 个同词性、同词长梯度的高频真题考义选项**（支持键盘 `1–4` 秒选、`H` 看词根提示、`空格` 诚实点「没印象」）。系统结合**正误、反应耗时与是否看提示**客观计算 [FSRS](https://github.com/open-spaced-repetition/ts-fsrs) 记忆评分。
2. **二阶：词根公式 + 三维记忆树 + 1.3 万条真题原句锚定**  
   作答后立即展开真题考频、词源拆解公式、同根/短语/易混三维记忆树，以及刚才那句真题的完整中文精译（哪怕是词书里还没在卷面碰到的新词，也全部预置了精选真题例句）。
3. **三阶：错词「反向语境挖空选词」回炉锁死**  
   凡是一阶答错、点「没印象」或犹豫的词，隔 4 张卡后自动切换为**反向提取考法**：给出**真题核心考义 + 挖空原词的真题句子**（如 `Most [ ? ] aspire to deploy...`），要求从 **4 个形近易混同词性考纲词**中精准选出原词，真正打通双向记忆回路。
4. **瞬猜词尺（含错词反向锁死轮）**  
   像拿尺子遮住词表一样按组极速过筛（支持「遮释义 / 遮单词 / 对照」切换，点开卡壳词即看词根与真题例句）；每组扫完进入下一组前，自动把刚偷看过/标红的词拉出来做一轮**「看核心考义反想英文」**锁死测试。

---

### 7. 题型专项拆练与错题双次销号

<img src="docs/images/promo-practice.webp" alt="专项训练：按题型拆卷精练与错题双次销号" width="100%">

- **6 大题型拆卷单练**：从历年真题中单独抽取听力、选词填空、长篇阅读、仔细阅读、翻译或写作，支持「练习即判」与「限时计分」两种模式，与整卷模考记录互不干扰。
- **错题双次销号机制**：做错题目自动进入错题本；支持按题型集中重做错题，**必须连续两次重做答对**才自动归入「已掌握」，并可一键召唤 AI 助教复盘错因。

---

### 8. 全景备考页面与平板横屏适配

<img src="docs/images/promo-pages.webp" alt="今日学习首页、历年真题库、口语训练台、真题核心义生词本、四大考纲词书与学习统计看板" width="100%">

- **四大目标一键切换**：侧边栏随时切换 **四级 / 六级 / 考研 / 雅思**，首页任务推荐、题库列表、专项训练、口语题库与配套词书全局联动。
- **平板横屏优先**：针对触控笔与手势分流深度调优，安装桌面或平板 PWA 后支持离线刷卷、CSV/PDF 导出与多设备账号云同步。

<div align="right"><a href="#readme-top">↑ 回到顶部</a></div>

---

## 技术架构

```
浏览器端 (Local-First PWA)
├── React 19 + TypeScript 5.8 + Vite 6 + Tailwind CSS 4
├── 双考场渲染引擎
│   ├── PDF.js 原卷引擎    词级坐标映射、整行无缝高亮、跨页长句拼接、压感手写批注 (src/exam/)
│   └── Inspera 机考引擎   剑桥雅思双栏阅读/听力/写作仿真考场与防污染解析锁 (src/ielts/)
├── 主动记忆与词典引擎
│   ├── 真题核心义与例句库 17,676 词高频考义 + 13,032 条真题精选例句分片懒加载 (public/dict/)
│   ├── 三阶测验与瞬猜词尺 正向语境四选一、形近词反向挖空回炉、词尺反向锁死轮 (src/review/, src/lib/wordQuiz.ts)
│   └── ts-fsrs + 记忆树   FSRS v4 5 级间隔重复调度 + 词根/短语/易混三维图谱 (src/components/MemoryTree.tsx)
├── 听说精练引擎           逐句音频切片、关键词挖空听写、WebAudio 波形跟读录音 (src/studio/, src/pages/)
├── 2.5D 生成式教学 UI     语法脊柱树、破题推导图、篇章脉络图、红笔作文精修 (src/exam/AgentVisuals.tsx)
├── Dexie / IndexedDB      本地优先存储作答、笔迹、生词、错题记录与 AI 学习者档案
└── Workbox ServiceWorker  外壳预缓存 + 词典/试卷按需缓存，弱网与离线顺畅可用

服务端 (可选，仅托管 AI 助教与多端账号云同步需要)
├── Nginx                  静态原子发布、JSON 强校验缓存策略与 /api/ 反向代理
└── server/agent_server.py 零第三方依赖 Python 标准库服务，对接任意 OpenAI 兼容模型并自带 /admin 后台
```

---

## 快速开始

环境要求：**Node.js 20+** 与 **Python 3**（`npm run dev` / `npm run build` 会自动运行 Python 脚本同步前后端 Agent 提示词；不启动后端服务或自填浏览器端 API Key 即可完整运行前端）。

```bash
git clone https://github.com/luohui1/CETPath.git
cd CETPath
npm install
npm run dev
```

> [!TIP]
> 为保持 Git 仓库轻量，真题原卷包与离线词典包独立发布在 **[GitHub Releases (`data-v1`)](https://github.com/luohui1/CETPath/releases/tag/data-v1)** 中（仅含纯净原卷题面、客观题标准答案与开源词典/词书，不含任何第三方商业机构解析或专属机经），下载解压至 `public/` 目录即可完整体验。

### 数据准备

#### 方式一：直接下载纯净原卷数据包（推荐）

前往 [Releases · data-v1](https://github.com/luohui1/CETPath/releases/tag/data-v1) 下载压缩包并解压到 `public/` 目录：

| 压缩包 | 解压路径 | 内容说明 |
| --- | --- | --- |
| `cetpath-papers.tar.gz` | `public/papers/` | **173 套**纯净原卷包（四级 68 套、六级 68 套、考研英语一 21 套 `2005–2025`、考研英语二 16 套 `2010–2025`），仅含原卷/数字原卷 PDF、词级坐标 JSON 与客观题标准答案，不含第三方解析 |
| `cetpath-ielts.tar.gz` | `public/ielts/` | **124 套**剑桥雅思纯净原卷包（C5–C21 学术类 A 类 68 套 + 培训类 G 类 56 套），仅含纯英文原卷题面、图表与客观题答案键，不含第三方解析、机经或外链音频 |
| `cetpath-dict.tar.gz` | `public/dict/` | 离线词典分片（ECDICT）、**五大考纲词书（四级 / 六级 / 考研 / 雅思 / 托福）**、真题高频核心考义（`core.json`）、真题精选例句（`examples/`）、词根词缀（OpenEtymology）与易混词数据 |

```bash
# 在项目根目录一键解压
tar -xzf cetpath-papers.tar.gz -C public
tar -xzf cetpath-ielts.tar.gz -C public
tar -xzf cetpath-dict.tar.gz -C public
```

#### 方式二：从原始资料构建与增强

<details>
<summary><b>常用构建、数据提炼与质检命令（点击展开）</b></summary>

| 命令 / 脚本 | 说明 |
| --- | --- |
| `npm run dev` / `npm run dev:lan` | 启动本地开发服务器 / 暴露局域网地址供平板真机调试 |
| `npm run build` / `npm run build:preview` | 类型检查并构建正式包或公开预览包至 `dist/` |
| `npm run build:dict` / `npm run build:roots` | 从 ECDICT 生成首字母词典分片 / 从 OpenEtymology 构建词根树 |
| `python scripts/build_core_meanings.py` | 扫描全库真题语料，统计词频并提炼 `public/dict/core.json` 真题高频核心考义 |
| `python scripts/build_word_examples.py` | 从历年真题与译文库为考纲词提取 `public/dict/examples/*.json` 精选原句 |
| `npm run build:context-phrases` | 构建卷面常见短语与固定词伙识别索引 |
| `npm run build:ielts` | 构建剑桥雅思机考题库、写作机经与口语话题索引（`public/ielts/`） |
| `npm run import:cet` / `npm run import:kaoyan -- 2019` | 导入四六级或考研英语原版 PDF、答案解析与听力 |
| `python scripts/repair_all_recognition.py` | 全库 PDF 扫描页 OCR 重建、缩写修复、跨段分句校对与译文增量对齐 |
| `npm run check:papers` / `npm run thumbs` | 校验全库试卷数据完整性并生成 `index.json` / 渲染首页缩略图 |

</details>

### 部署 AI 助教与云同步后端（可选）

```bash
python3 server/agent_server.py set-password   # 首次运行：设置 /admin 管理后台密码
python3 server/agent_server.py serve          # 启动轻量后端（默认监听 127.0.0.1:8787）
```

通过 Nginx 将 `/api/agent/`、`/api/auth/`、`/api/sync/`、`/api/admin/` 与 `/admin` 反向代理至 `127.0.0.1:8787`（参考 [`deploy/nginx.conf`](deploy/nginx.conf) 与 [`deploy/yingyu-agent.service`](deploy/yingyu-agent.service)），访问 `/admin` 配置任意 OpenAI 兼容接口（DeepSeek、Gemini、OpenAI、Qwen 等）即可。

> [!WARNING]
> 公网部署时请务必在 `/admin` 中启用**设备激活码**或在网关层配置访问控制，防止模型 API 额度被未授权消耗。

---

## 目录结构

```
src/
  pages/        核心页面（首页、真题库、专项、听力精练、口语训练、AI 图解台、背词、生词本、记忆树、统计…）
  exam/         原版 PDF 考场工作台（词级渲染、无缝高亮、压感手写、答题条、2.5D AI 助教分屏与视觉卡片）
  ielts/        剑桥雅思 Inspera 仿真机考引擎（双栏阅读、听力、写作与交卷防污染解析锁）
  review/       三阶真题主动回忆卡片（正向语境四选一、反向挖空回炉）、瞬猜词尺与拼写强化
  studio/       听说精练底层模块（逐句音频裁剪、挖空听写比对、麦克风录音存储）
  components/   通用组件（查词弹窗、三维词根记忆树、热力图、全局目标切换…）
  lib/          核心领域逻辑（IndexedDB、真题核心义词典、主动测验出题器、FSRS、跨页分句、Agent 工具链）
  grasso/       Grasso 界面设计令牌系统
server/         零外部依赖 Python 标准库后端（AI 助教流式代理、长期记忆融合、账号云同步、管理后台）
scripts/        PDF 词级对齐、OCR 修复、核心考义与真题例句提炼、雅思与四六级构建脚本
deploy/         Nginx、systemd 与原子化增量发布配置
docs/           架构设计记录、试卷数据规范与高清宣传海报
```

## 常见问题

<details>
<summary><b>1. 为什么 clone 仓库后本地没有全部真题 PDF 与音频？</b></summary>

为避免数 GB 的扫描版 PDF 和听力 MP3 拖慢 `git clone`，真题试卷、离线词典和听力音频独立托管在 [GitHub Releases (`data-v1`)](https://github.com/luohui1/CETPath/releases/tag/data-v1) 中。下载解压到 `public/` 目录即可本地完整运行。
</details>

<details>
<summary><b>2. 不部署 Python 后端可以使用 AI 助教吗？</b></summary>

可以！在应用内打开「**设置 → Agent 模型**」，直接填入你自己的 OpenAI 兼容接口地址与 API Key（支持 DeepSeek、OpenAI、Gemini、硅基流动等），浏览器会直连你的模型接口完成全卷讲题与可视化图解，Key 仅保存在你本机浏览器中。
</details>

<details>
<summary><b>3. 背单词的「三阶主动回忆」和传统翻面自评怎么切换？</b></summary>

系统默认开启记忆效率更高的「**语境四选一 + 错词反向挖空回炉**」模式；如果你在特定场景偏好经典的看词翻面自评，可在「设置」或背词页切换卡片复习模式，同时也可随时使用「瞬猜词尺」快速扫词过筛。
</details>

<details>
<summary><b>4. 学习记录保存在哪里？换平板或电脑怎么同步？</b></summary>

所有做题记录、手写笔迹、生词进度与 AI 学习者档案默认保存在本机浏览器的 `IndexedDB` 中，可在「设置」页一键导出/导入完整备份文件；若连接了自建后端服务，注册登录账号即可多端自动云同步。
</details>

## 数据来源、版权与致谢

- **开源数据致谢**：基础词典音标与词形变化来自 [ECDICT](https://github.com/skywind3000/ECDICT) (MIT)；词根词缀与词源来自 [OpenEtymology](https://github.com/openetymology/OpenEtymology) (CC BY-SA 4.0)；易混词辨析来自 [Lexkite confused-words-dataset](https://github.com/lexkiteapp/confused-words-dataset) (CC BY 4.0)。
- **核心依赖致谢**：[ts-fsrs](https://github.com/open-spaced-repetition/ts-fsrs)、[PDF.js](https://github.com/mozilla/pdf.js)、[Dexie.js](https://github.com/dexie/Dexie.js)、[perfect-freehand](https://github.com/steveruizok/perfect-freehand)、[Workbox](https://github.com/GoogleChrome/workbox)。
- **社区致谢**：感谢 [LINUX DO](https://linux.do) 社区友友们的反馈与建议。
- **开源协议**：本仓库软件源代码采用 [MIT License](LICENSE) 开源。
- **版权与合规声明**：数据包中的历年真题原卷、听力录音及相关解析版权归原权利人所有，仅供个人学习研究参考，不包含在 MIT 开源授权范围内；公开部署或商业使用前请务必取得相应授权。

<div align="right"><a href="#readme-top">↑ 回到顶部</a></div>

## Star 历史

<a href="https://star-history.com/#luohui1/CETPath&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=luohui1/CETPath&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=luohui1/CETPath&type=Date" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=luohui1/CETPath&type=Date" />
  </picture>
</a>

<div align="right"><a href="#readme-top">↑ 回到顶部</a></div>
