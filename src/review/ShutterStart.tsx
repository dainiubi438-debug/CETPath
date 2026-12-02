import { Link } from "react-router";
import { setSetting, useSettings, type MemoryMethod } from "@/lib/settings";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui";
import { PixelIcon } from "@/components/PixelIcon";
import { PAGE_SIZE, shutterQuota } from "./shutter";

const METHODS: {
  value: MemoryMethod;
  name: string;
  desc: string;
  icon: "cards" | "rows";
}[] = [
  {
    value: "flash",
    name: "传统记忆",
    desc: "一张张翻卡，自己评认不认识；可以拼写、听写",
    icon: "cards",
  },
  {
    value: "shutter",
    name: "瞬猜词尺",
    desc: "整页遮住中文，一路往下滑；想不出就看一眼，认识的收起",
    icon: "rows",
  },
];

/** 记忆法二选一：两张并排的纸卡，选中的描蓝边 */
export function MethodPicker({ value, onChange }: { value: MemoryMethod; onChange: (v: MemoryMethod) => void }) {
  return (
    <div role="radiogroup" aria-label="记忆法" className="grid grid-cols-2 gap-2.5 sm:gap-3">
      {METHODS.map((m) => {
        const on = m.value === value;
        return (
          <button
            key={m.value}
            type="button"
            role="radio"
            aria-checked={on}
            onClick={() => onChange(m.value)}
            className={cn(
              "card card-press flex items-start gap-3 p-3.5 text-left transition-shadow sm:p-4",
              on ? "shadow-[inset_0_0_0_2px_var(--blue),var(--elev-1)]" : "opacity-80 hover:opacity-100",
            )}
          >
            <MethodGlyph kind={m.icon} on={on} />
            <span className="min-w-0">
              <span className={cn("block text-[15px] font-semibold", on ? "text-[var(--ink)]" : "text-[var(--ink-700)]")}>{m.name}</span>
              <span className="mt-0.5 hidden text-[12.5px] leading-snug text-[var(--ink-500)] sm:block">{m.desc}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** 小示意图：闪卡是叠起的两张卡；词尺是几行词 + 右边一条遮挡条 */
function MethodGlyph({ kind, on }: { kind: "cards" | "rows"; on: boolean }) {
  const c = on ? "var(--blue)" : "var(--ink-300)";
  return (
    <svg viewBox="0 0 40 40" className="size-9 flex-none sm:size-10" aria-hidden>
      {kind === "cards" ? (
        <>
          <rect x="9" y="6" width="22" height="28" rx="4" fill="var(--paper-200)" transform="rotate(-8 20 20)" />
          <rect x="10" y="7" width="22" height="28" rx="4" fill="#fff" stroke={c} strokeWidth="1.6" />
          <rect x="15" y="17" width="12" height="3" rx="1.5" fill={c} />
        </>
      ) : (
        <>
          {[8, 16, 24, 32].map((y, i) => (
            <g key={y}>
              <rect x="4" y={y - 2} width="13" height="3" rx="1.5" fill={i === 1 ? c : "var(--ink-300)"} />
              <rect x="21" y={y - 3} width="15" height="5" rx="2" fill={i === 1 ? "var(--mark)" : "var(--paper-300)"} />
            </g>
          ))}
        </>
      )}
    </svg>
  );
}

/** 瞬猜词尺的开始卡：不报总数，只给一枚"刮空第 1 页"的行动胶囊 */
export function ShutterStart({ total, onStart, noSource }: { total: number; onStart: () => void; noSource: boolean }) {
  const settings = useSettings();
  const first = Math.min(PAGE_SIZE, total);
  const pages = Math.ceil(total / PAGE_SIZE);
  const quota = shutterQuota(settings);
  return (
    <div className="mt-6">
      {noSource ? (
        <Link to="/books">
          <Button variant="primary" size="lg">
            <PixelIcon name="books" size={20} accent="none" /> 先选一本词书
          </Button>
        </Link>
      ) : total === 0 ? (
        <p className="well px-4 py-5 text-[14px] text-[var(--ink-700)]">今天的词都刮完了。想多背可以把每天新词调多一点。</p>
      ) : (
        <button type="button" onClick={onStart} className="btn btn-primary btn-lg h-14 max-w-full rounded-full px-6 text-[16px] sm:px-7 shadow-[0_6px_18px_-6px_rgba(22,119,255,0.55)]">
          刮空第 1 页 · {first} 词<span className="hidden font-normal opacity-80 sm:inline">（约 {Math.max(20, Math.round((first * 2.7) / 10) * 10)} 秒）</span>
        </button>
      )}
      {pages > 1 && (
        <div className="mt-4 flex items-center gap-2 text-[13px] text-[var(--ink-500)]">
          <ol className="flex gap-1" aria-hidden>
            {Array.from({ length: Math.min(pages, 12) }, (_, i) => (
              <li key={i} className={cn("h-2 w-5 rounded-full", i === 0 ? "bg-[var(--blue)]" : "bg-[var(--paper-300)]")} />
            ))}
          </ol>
          今天 {pages} 页，刮完一页自动翻下一页
        </div>
      )}
      <p className="mt-5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[13px] text-[var(--ink-500)]">
        每天新词
        <select
          value={settings.shutterDailyNew}
          onChange={(e) => void setSetting("shutterDailyNew", Number(e.target.value))}
          aria-label="瞬猜词尺每天新词数"
          className="h-7 rounded-[7px] bg-white px-1.5 text-[13px] text-[var(--ink)] shadow-[inset_0_0_0_1px_var(--line-control)]"
        >
          {[30, 45, 60, 80, 100, 150].map((n) => (
            <option key={n} value={n}>
              {n} 个
            </option>
          ))}
        </select>
        {quota < settings.shutterDailyNew ? `，刚开始的 3 天先背 ${quota} 个。` : "。"}
        到期的复习词和最近揭开过中文的词也会排进来。
      </p>
    </div>
  );
}
