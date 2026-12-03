import { dayKey, type DayRow } from "@/lib/db";
import { activityScore } from "@/lib/stats";
import { cn } from "@/lib/utils";

// 四档纸墨阶梯：没学是浅纸槽，学得越多墨色越深
const LEVELS = [
  "bg-[var(--paper-200)]/85",
  "bg-[#93c5fd]",
  "bg-[#2563eb]",
  "bg-[var(--ink)]",
];

const level = (score: number) =>
  score <= 0 ? 0 : score < 15 ? 1 : score < 45 ? 2 : 3;

/** 打卡热力图：一列一周，顶部标月份刻度，底部附简明图例 */
export function Heatmap({ days, weeks = 20 }: { days: DayRow[]; weeks?: number }) {
  const map = new Map(days.map((d) => [d.day, d]));
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  // 从本周日往回推，周一为每列第一格
  const end = new Date(today);
  end.setDate(end.getDate() + ((7 - ((end.getDay() + 6) % 7) - 1) % 7));
  const start = new Date(end);
  start.setDate(end.getDate() - weeks * 7 + 1);

  const cols: { key: string; date: Date }[][] = [];
  const monthLabels: (string | null)[] = [];
  let prevMonth = -1;

  for (let w = 0; w < weeks; w++) {
    const col = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(start);
      d.setDate(start.getDate() + w * 7 + i);
      col.push({ key: dayKey(d), date: d });
    }
    cols.push(col);
    const m = col[0].date.getMonth();
    if (m !== prevMonth && w < weeks - 1) {
      monthLabels.push(`${m + 1}月`);
      prevMonth = m;
    } else {
      monthLabels.push(null);
    }
  }

  return (
    <div className="space-y-2">
      <div className="scrollbar-none overflow-x-auto">
        <div className="inline-flex flex-col gap-1">
          <div className="flex gap-[3px] text-[10.5px] leading-3 text-[var(--ink-500)]">
            {monthLabels.map((lbl, i) => (
              <div key={i} className="w-3 flex-none overflow-visible whitespace-nowrap">
                {lbl}
              </div>
            ))}
          </div>
          <div className="flex gap-[3px]">
            {cols.map((col, i) => (
              <div key={i} className="flex flex-col gap-[3px]">
                {col.map(({ key, date }) => {
                  const d = map.get(key);
                  const future = date > today;
                  return (
                    <div
                      key={key}
                      title={future ? key : `${key}：复习 ${d?.reviews ?? 0} 次，做题 ${d?.questions ?? 0} 道，查词 ${d?.lookups ?? 0} 次`}
                      className={cn(
                        "size-3 rounded-[2.5px] transition-colors",
                        future
                          ? "bg-transparent shadow-[inset_0_0_0_1px_var(--paper-200)]"
                          : LEVELS[level(activityScore(d))],
                      )}
                    />
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="flex items-center justify-end gap-1.5 text-[11px] text-[var(--ink-500)]">
        <span>少</span>
        {LEVELS.map((cls, idx) => (
          <span key={idx} className={cn("size-2.5 rounded-[2px]", cls)} />
        ))}
        <span>多</span>
      </div>
    </div>
  );
}
