/**
 * 国内农业气象灾害指标 —— 寒露风、干热风、倒春寒、连阴雨（参考 QX/T 之类的行业口径做简化判定）。
 *
 * 数据：Open-Meteo daily（过去 14 天 + 预报 7 天），日均温 = (tMax + tMin) / 2。
 * 口径（简化版，按国内常用业务标准）：
 *   寒露风：晚稻抽穗扬花期（9 月中—10 月中），日均温连续 3 天 ≤ 22 ℃（籼稻；粳稻 20 ℃）。
 *   干热风：小麦灌浆成熟期（5 月—6 月上），日最高温 ≥ 32 ℃ 且相对湿度低、风速大（用午后湿度近似）。
 *   倒春寒：3—4 月回暖后日均温再次 ≤ 12 ℃（连续 2 天以上）。
 *   连阴雨：连续 ≥ 3 天日降水 ≥ 0.1 mm 且无全天晴日（云量替代日照：日均云量 ≥ 80%）。
 * 大风不在本卡片：喷洒窗口卡片已按阵风排除，官方大风预警走 alerts。
 */

import type { AdviceCard, AdvisoryContext } from "../lib/types";
import { LEVEL_RANK, type AdviceLevel } from "../lib/types";
import { fmt, higherLevel, makeCard, todayIndex } from "../lib/util";

interface HazardFinding {
  /** 指标名，如「寒露风」。 */
  name: string;
  level: AdviceLevel;
  /** 结论一句话（含关键数字）。 */
  headline: string;
  /** 判定依据。 */
  reason: string;
  /** 农事对策。 */
  action: string;
}

export function agrometAdvice(ctx: AdvisoryContext): AdviceCard {
  const findings = detectHazards(ctx);
  const level = findings.reduce<AdviceLevel>((acc, f) => higherLevel(acc, f.level), "ok");
  const worst = [...findings].sort((a, b) => LEVEL_RANK[b.level] - LEVEL_RANK[a.level])[0];

  const headline =
    findings.length === 0
      ? "未来一周无寒露风、干热风、倒春寒、连阴雨风险"
      : worst.headline;
  const reason =
    findings.length === 0
      ? "按国内农业气象业务常用阈值扫描了过去 14 天与未来 7 天的逐日数据，未触发任何灾害指标。"
      : findings.map((f) => f.reason).join("；") +
        "。阈值为业务简化口径，实际发布以当地气象台为准。";
  const actions =
    findings.length === 0
      ? ["关注下一轮冷空气与连阴雨过程的预报更新"]
      : findings.map((f) => f.action);

  return makeCard({
    id: "agromet",
    category: "农业气象灾害",
    level,
    headline,
    reason,
    actions,
    metrics: findings.map((f) => ({ label: f.name, value: f.headline })),
  });
}

function detectHazards(ctx: AdvisoryContext): HazardFinding[] {
  const { crop, weather } = ctx;
  const daily = weather.daily;
  const today = todayIndex(daily.time, weather.localDate);
  const month = Number(weather.localDate.slice(5, 7));
  const findings: HazardFinding[] = [];
  if (!Number.isFinite(month) || today < 0) return findings;

  // 序列布局：past = 过去 14 天，future = 今天起 7 天（与预报窗口一致）。
  const pastStart = Math.max(0, today - 14);
  const futureEnd = Math.min(daily.time.length, today + 8);

  const means = dailyMeanTemps(daily, pastStart, futureEnd);
  const times = daily.time.slice(pastStart, futureEnd);

  if (crop.id === "rice" && (month === 9 || month === 10)) {
    const f = detectHanLuFeng(means, times, today - pastStart);
    if (f) findings.push(f);
  }
  if (crop.id === "wheat" && (month === 5 || month === 6)) {
    const f = detectDryHotWind(ctx, today, pastStart, futureEnd);
    if (f) findings.push(f);
  }
  if (month === 3 || month === 4) {
    const f = detectDaoChunHan(means, times, today - pastStart);
    if (f) findings.push(f);
  }
  const rain = detectLianYinYu(ctx, today, pastStart, futureEnd);
  if (rain) findings.push(rain);

  return findings;
}

/** 日均温序列 ℃（区间左闭右开），缺测日为 NaN。 */
function dailyMeanTemps(
  daily: AdvisoryContext["weather"]["daily"],
  start: number,
  end: number,
): number[] {
  const out: number[] = [];
  for (let i = start; i < end; i += 1) {
    const tMax = daily.tMax[i];
    const tMin = daily.tMin[i];
    out.push(Number.isFinite(tMax) && Number.isFinite(tMin) ? (tMax + tMin) / 2 : NaN);
  }
  return out;
}

/** 寒露风：连续 3 天日均温 ≤ 22 ℃（籼稻口径），窗口为过去 14 天 + 未来 7 天。 */
function detectHanLuFeng(means: number[], times: string[], todayOffset: number): HazardFinding | null {
  let run = 0;
  let worstRun = 0;
  let firstDay = "";
  let maxChill = NaN;
  for (let i = 0; i < means.length; i += 1) {
    const t = means[i];
    if (Number.isFinite(t) && t <= 22) {
      run += 1;
      if (!firstDay) firstDay = times[i] ?? "";
      if (!Number.isFinite(maxChill) || t < maxChill) maxChill = t;
      if (run > worstRun) worstRun = run;
    } else {
      run = 0;
    }
  }
  if (worstRun < 3) return null;

  // 未来 7 天内仍有低温才算"风险"，纯历史过程只提示已发生。
  const futureCold = means.slice(todayOffset).some((t) => Number.isFinite(t) && t <= 22);
  const level: AdviceLevel = futureCold && worstRun >= 3 ? "warn" : "watch";
  return {
    name: "寒露风",
    level,
    headline: `日均温已连续 ${worstRun} 天 ≤22 ℃（最低 ${fmt(maxChill, 1, "℃")}），晚稻抽穗扬花期谨防寒露风`,
    reason: `自 ${firstDay.slice(5)} 起日均温连续 ≤22 ℃ 达 ${worstRun} 天，符合寒露风（籼稻口径，简化）判定`,
    action: futureCold
      ? "提前灌深水护苗保温，扬花期避开冷空气时段；齐穗后勿过早断水"
      : "低温过程已过，检查空壳率，受影响田块酌情补施钾肥恢复",
  };
}

/** 干热风：5—6 月小麦灌浆期，tMax ≥ 32 ℃ + 午后湿度 ≤ 30% + 风 ≥ 3 m/s（三要素近似）。 */
function detectDryHotWind(
  ctx: AdvisoryContext,
  today: number,
  pastStart: number,
  futureEnd: number,
): HazardFinding | null {
  const daily = ctx.weather.daily;
  const hourly = ctx.weather.hourly;
  for (let i = Math.max(today, pastStart); i < futureEnd; i += 1) {
    const tMax = daily.tMax[i];
    const windMax = daily.windSpeedMax[i];
    if (!Number.isFinite(tMax) || tMax < 32) continue;

    // 午后（12—16 时）湿度：找到该日各小时里 14 时前后的最低值。
    const date = daily.time[i] ?? "";
    const prefix = `${date}T`;
    let humidity = NaN;
    for (let h = 0; h < hourly.time.length; h += 1) {
      if (!hourly.time[h].startsWith(prefix)) continue;
      const hour = Number(hourly.time[h].slice(11, 13));
      if (hour < 12 || hour > 16) continue;
      const rh = hourly.humidity[h];
      if (Number.isFinite(rh) && (!Number.isFinite(humidity) || rh < humidity)) humidity = rh;
    }
    if (!Number.isFinite(humidity) || humidity > 30) continue;
    if (!Number.isFinite(windMax) || windMax < 3) continue;

    return {
      name: "干热风",
      level: "warn",
      headline: `${date.slice(5)} 预计最高 ${fmt(tMax, 0, "℃")}、午后湿度 ${fmt(humidity, 0, "%")}、风速 ${fmt(windMax, 1, "m/s")}，符合干热风`,
      reason: "高温 + 低湿 + 风大三要素同时满足（日最高 ≥32 ℃、午后湿度 ≤30%、风速 ≥3 m/s，简化口径）",
      action: "提前浇好灌浆水调节田间小气候；叶面喷施磷酸二氢钾增强抗性，避免在干热风当天作业",
    };
  }
  return null;
}

/** 倒春寒：3—4 月已回暖（前期日均温 ≥ 12 ℃）后再次连续 ≥2 天 ≤ 12 ℃。 */
function detectDaoChunHan(means: number[], times: string[], todayOffset: number): HazardFinding | null {
  // 先确认前期已回暖：过去窗口内出现过 ≥12 ℃。
  const warmed = means.slice(0, todayOffset + 1).some((t) => Number.isFinite(t) && t >= 12);
  if (!warmed) return null;

  // 未来 7 天里从今天起找连续 ≤12 ℃ 的时段。
  let run = 0;
  let worstRun = 0;
  let firstDay = "";
  let coldest = NaN;
  for (let i = todayOffset; i < means.length; i += 1) {
    const t = means[i];
    if (Number.isFinite(t) && t <= 12) {
      run += 1;
      if (!firstDay) firstDay = times[i] ?? "";
      if (!Number.isFinite(coldest) || t < coldest) coldest = t;
      if (run > worstRun) worstRun = run;
    } else {
      run = 0;
    }
  }
  if (worstRun < 2) return null;

  return {
    name: "倒春寒",
    level: worstRun >= 4 ? "warn" : "watch",
    headline: `前期回暖后未来将连续 ${worstRun} 天日均温 ≤12 ℃（最低 ${fmt(coldest, 1, "℃")}），谨防倒春寒`,
    reason: `自 ${firstDay.slice(5)} 起日均温回落至 ≤12 ℃ 且持续 ${worstRun} 天，前期已出现 ≥12 ℃ 回暖，符合倒春寒（简化）判定`,
    action: "露地蔬菜与早播地块覆盖防寒；果树熏烟或喷防冻剂；冷空气过后缓浇水追肥，避免加重冷害",
  };
}

/** 连阴雨：连续 ≥3 天日降水 ≥0.1 mm，且期间无日均云量 <80% 的晴日。 */
function detectLianYinYu(
  ctx: AdvisoryContext,
  today: number,
  pastStart: number,
  futureEnd: number,
): HazardFinding | null {
  const daily = ctx.weather.daily;
  const hourly = ctx.weather.hourly;

  for (let i = Math.max(today - 6, pastStart); i < futureEnd; i += 1) {
    const rain = daily.precipitation[i];
    if (!Number.isFinite(rain) || rain < 0.1) continue;

    // 从第一个雨日起向后数连续雨日（至多 7 天，全部落在数据窗口内）。
    let run = 0;
    let total = 0;
    let clearDay = false;
    for (let j = i; j < Math.min(i + 7, futureEnd); j += 1) {
      const r = daily.precipitation[j];
      if (!Number.isFinite(r) || r < 0.1) {
        // 当天是否晴（云量 <80%）：晴日会打断连阴雨。
        const cloud = meanCloud(hourly, daily.time[j] ?? "");
        if (Number.isFinite(cloud) && cloud < 80) clearDay = true;
        break;
      }
      run += 1;
      total += r;
    }
    if (run >= 3 && !clearDay) {
      const ongoing = i <= today;
      return {
        name: "连阴雨",
        level: run >= 5 ? "warn" : "watch",
        headline: `${daily.time[i]?.slice(5) ?? ""} 起预计连续 ${run} 天降水（累计 ${fmt(total, 0, "mm")}），谨防连阴雨危害`,
        reason: `连续 ${run} 天日降水 ≥0.1 mm 且期间无晴日（云量替代日照近似，简化口径）${ongoing ? "，过程已开始" : ""}`,
        action: "清沟排渍防烂根；抢晴收晒粮油作物；设施农业加强通风降湿，防病害流行",
      };
    }
  }
  return null;
}

/** 一天内的平均云量 %（由 hourly 云量求均值）；缺测为 NaN。 */
function meanCloud(hourly: AdvisoryContext["weather"]["hourly"], date: string): number {
  const prefix = `${date}T`;
  let sum = 0;
  let count = 0;
  for (let h = 0; h < hourly.time.length; h += 1) {
    if (!hourly.time[h].startsWith(prefix)) continue;
    const c = hourly.cloudCover[h];
    if (Number.isFinite(c)) {
      sum += c;
      count += 1;
    }
  }
  return count > 0 ? sum / count : NaN;
}
