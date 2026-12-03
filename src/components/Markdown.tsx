import type { ReactNode } from "react";
import { QLink, Quote } from "@/exam/paperLink";

/*
 * AI 回答的轻量 Markdown：### 小标题、- / 1. 列表、> 引用（原句点击即跳回卷面）、
 * **重点**（英文原词加粗时点击同样可定位卷面）、`英文片段`、「英文片段」、“英文片段”、第 N 题 / Q22。
 */
function inline(text: string, key: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re =
    /(\*\*[^*\n]+\*\*|`[^`\n]+`|「[^」\n]+」|“[^”\n]{2,}”|"[A-Za-z][^"\n]{1,}"|第\s*\d{1,3}\s*题|(?<![A-Za-z0-9])Q\s*\d{1,3}(?![A-Za-z0-9]))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const t = m[0];
    const k = `${key}-${i++}`;
    if (t.startsWith("第") || /^Q\s*\d/i.test(t)) {
      out.push(
        <QLink key={k} n={Number(t.replace(/\D/g, ""))}>
          {t}
        </QLink>,
      );
    } else if (t.startsWith("**")) {
      const inner = t.slice(2, -2);
      const isEnglishQuote =
        /[A-Za-z]{2,}/.test(inner) && !/[\u4e00-\u9fff]/.test(inner);
      out.push(
        <strong
          key={k}
          className="font-semibold text-[var(--ink)] [background:linear-gradient(transparent_62%,color-mix(in_oklab,var(--yellow,#f5c542)_45%,transparent)_62%)]"
        >
          {isEnglishQuote ? <Quote text={inner}>{inner}</Quote> : inline(inner, k)}
        </strong>,
      );
    } else if (t.startsWith("`")) {
      const inner = t.slice(1, -1);
      out.push(
        <Quote
          key={k}
          text={inner}
          className="rounded-[5px] bg-[var(--blue-tint)] px-1 py-px font-serif text-[0.95em] text-[var(--blue)]"
        >
          {inner}
        </Quote>,
      );
    } else if (t.startsWith("「")) {
      const inner = t.slice(1, -1);
      out.push(
        <Quote key={k} text={inner} className="font-serif text-[var(--blue)]">
          「{inner}」
        </Quote>,
      );
    } else {
      const inner = t.slice(1, -1);
      out.push(
        <Quote key={k} text={inner} className="font-serif text-[var(--blue)]">
          {t[0]}
          {inner}
          {t[t.length - 1]}
        </Quote>,
      );
    }
    last = m.index + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

type Block =
  | { kind: "h" | "p" | "quote"; text: string }
  | { kind: "ul"; items: string[] }
  | { kind: "ol"; items: string[] };

function blocks(src: string): Block[] {
  const out: Block[] = [];
  for (const raw of src.replace(/\r/g, "").split("\n")) {
    const line = raw.trimEnd();
    const prev = out.at(-1);
    let m: RegExpMatchArray | null;
    if (!line.trim()) {
      out.push({ kind: "p", text: "" });
    } else if ((m = line.match(/^\s*#{1,4}\s+(.*)$/))) {
      out.push({ kind: "h", text: m[1] });
    } else if ((m = line.match(/^\s*[-*•]\s+(.*)$/))) {
      if (prev?.kind === "ul") prev.items.push(m[1]);
      else out.push({ kind: "ul", items: [m[1]] });
    } else if ((m = line.match(/^\s*\d+[.)、]\s*(.*)$/))) {
      if (prev?.kind === "ol") prev.items.push(m[1]);
      else out.push({ kind: "ol", items: [m[1]] });
    } else if ((m = line.match(/^\s*>\s?(.*)$/))) {
      if (prev?.kind === "quote") prev.text += "\n" + m[1];
      else out.push({ kind: "quote", text: m[1] });
    } else if (prev?.kind === "p" && prev.text) {
      prev.text += "\n" + line;
    } else {
      out.push({ kind: "p", text: line });
    }
  }
  return out.filter((b) => b.kind !== "p" || b.text);
}

export function Markdown({ text }: { text: string }) {
  return (
    <div className="space-y-2.5 text-[15px] leading-[1.75] text-[var(--ink-700)]">
      {blocks(text).map((b, i) => {
        const k = `b${i}`;
        if (b.kind === "h")
          return (
            <h4 key={k} className="pt-2 text-[14.5px] font-semibold text-[var(--ink)]">
              {inline(b.text.replace(/\*\*/g, ""), k)}
            </h4>
          );
        if (b.kind === "quote") {
          const pureEn = /[A-Za-z]{4,}/.test(b.text);
          return (
            <blockquote
              key={k}
              className="rounded-[10px] bg-[var(--paper-100)] px-3 py-2 font-serif whitespace-pre-wrap text-[var(--ink)] ring-1 ring-[var(--line-soft)]"
            >
              {pureEn ? <Quote text={b.text}>{inline(b.text, k)}</Quote> : inline(b.text, k)}
            </blockquote>
          );
        }
        if (b.kind === "ul" || b.kind === "ol") {
          const List = b.kind;
          return (
            <List
              key={k}
              className={
                b.kind === "ul"
                  ? "list-disc space-y-1 pl-5 marker:text-[var(--blue)]"
                  : "list-decimal space-y-1 pl-5 marker:font-semibold marker:text-[var(--blue)]"
              }
            >
              {b.items.map((it, j) => (
                <li key={j}>{inline(it, `${k}-${j}`)}</li>
              ))}
            </List>
          );
        }
        return (
          <p key={k} className="whitespace-pre-wrap">
            {inline(b.text, k)}
          </p>
        );
      })}
    </div>
  );
}
