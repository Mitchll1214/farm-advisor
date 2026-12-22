/**
 * 喷洒窗口 —— 未来 48 小时逐小时打分，筛出适合喷施农药/叶面肥的时段
 * （参考 agrisignal-mcp 的喷洒窗口模型）。
 *
 * 硬性排除条件（任一命中即该小时不可作业）：
 *   夜间与清晨（20:00–05:00）、正在降水、风速 > 5 m/s、阵风 > 9 m/s、
 *   气温 < 5 ℃ 或 > 32 ℃、未来 6 小时雨量 > 1 mm、降水概率 > 70%。
 * 其余条件按风速/温度/湿度/降水概率/蒸发强度扣分，得到 0–100 的作业适宜度。
 */

import type { AdviceCard, AdviceLevel, AdvisoryContext } from "../lib/types";
import { avg, clamp, fmt, hourLabel, hourOf, isValid, makeCard, sum, windowOf } from "../lib/util";

const HORIZON_HOURS = 48;
const DAY_START = 5;
const DAY_END = 19;
const WIND_BLOCK = 5;
const WIND_IDEAL = 3;
const GUST_BLOCK = 9;
const TEMP_MIN = 5;
const TEMP_MAX = 32;
const HUMIDITY_LOW = 40;
const HUMIDITY_HIGH = 92;
const PROB_BLOCK = 70;
const RAIN_NEXT6_BLOCK = 1;
/** 逆温判定：地表 0cm 温度比 2m 气温低 0.8℃ 以上视为近地逆温（雾滴悬浮、扩散差）。 */
const INVERSION_DROP = 0.8;
/** 低空风切变判定：80m 与 10m 风速差超过该值时雾滴沉积轨迹不稳。 */
const SHEAR_DROP = 4;
/** 授粉昆虫活动近似条件：虫媒作物 + 3–10 月 + 9–16 时 + 气温 ≥ 15℃ + 风速 ≤ 4 m/s。 */
const POLLINATOR_CROPS = new Set(["rapeseed", "apple", "tomato"]);
/** 窗口至少要满足的分数与时长，避免把"勉强能喷"的碎片时段推给用户。 */
const MIN_WINDOW_SCORE = 45;
const MIN_SINGLE_HOUR_SCORE = 85;
const MAX_WINDOWS = 3;

interface HourScore {
  index: number;
  score: number;
  blocked: string | null;
  wind: number;
  temp: number;
  humidity: number;
  vpd: number;
  /** 该小时存在疑似近地逆温（地表温度低于 2m 气温 0.8℃ 以上）。 */
  inversion: boolean;
  /** 该小时低空风切变偏强（80m 与 10m 风速差 > 4 m/s）。 */
  shear: boolean;
  /** 该小时为虫媒作物的授粉昆虫活跃时段（近似判定）。 */
  pollinator: boolean;
}

interface SprayWindow {
  startIndex: number;
  endIndex: number;
  hours: number;
  score: number;
  wind: number;
  temp: number;
  humidity: number;
  vpd: number;
}

function scoreHour(ctx: AdvisoryContext, index: number): HourScore {
  const hourly = ctx.weather.hourly;
  const time = hourly.time[index] ?? "";
  const hour = hourOf(time);
  const wind = hourly.windSpeed[index];
  const gust = hourly.windGust[index];
  const temp = hourly.temperature[index];
  const humidity = hourly.humidity[index];
  const precip = hourly.precipitation[index];
  const probability = hourly.precipProbability[index];
  const et0 = hourly.et0[index];
  const vpd = hourly.vpd[index];
  const soilTemp0 = hourly.soilTemperature0[index];
  const wind80 = hourly.wind80[index];
  const base = {
    index,
    wind,
    temp,
    humidity,
    vpd,
    inversion: false,
    shear: false,
    pollinator: false,
  };

  if (!isValid(hour)) return { ...base, score: 0, blocked: "时间数据缺失" };
  if (hour < DAY_START || hour > DAY_END) {
    return { ...base, score: 0, blocked: "夜间与清晨时段，不宜喷洒作业" };
  }
  if (!isValid(wind) || !isValid(temp)) return { ...base, score: 0, blocked: "气象数据缺失" };
  if (isValid(precip) && precip > 0.1) return { ...base, score: 0, blocked: "正在降水" };
  if (wind > WIND_BLOCK) {
    return { ...base, score: 0, blocked: `风速 ${fmt(wind, 1, "m/s")}，飘移风险高` };
  }
  if (isValid(gust) && gust > GUST_BLOCK) return { ...base, score: 0, blocked: "阵风过大，飘移风险高" };
  if (temp < TEMP_MIN) return { ...base, score: 0, blocked: `气温 ${fmt(temp, 0, "℃")} 过低，药效差` };
  if (temp > TEMP_MAX) return { ...base, score: 0, blocked: `气温 ${fmt(temp, 0, "℃")} 过高，易药害` };

  const rainNext6 = sum(windowOf(hourly.precipitation, index, 6));
  if (isValid(rainNext6) && rainNext6 > RAIN_NEXT6_BLOCK) {
    return { ...base, score: 0, blocked: "未来 6 小时有雨，药液易被冲刷" };
  }
  if (isValid(probability) && probability > PROB_BLOCK) {
    return { ...base, score: 0, blocked: `降水概率 ${fmt(probability, 0, "%")}，风险偏高` };
  }

  let score = 100;
  if (wind > WIND_IDEAL) score -= 12;
  else if (wind > 2) score -= 5;
  if (isValid(gust) && gust > 6) score -= 8;
  if (temp < 10 || temp > 28) score -= 12;
  if (isValid(humidity)) {
    if (humidity < HUMIDITY_LOW) score -= 12;
    else if (humidity < 50) score -= 6;
    else if (humidity > HUMIDITY_HIGH) score -= 6;
    else if (humidity > 85) score -= 8;
  }
  if (isValid(vpd)) {
    // VPD 过高：雾滴蒸发快、飘移与药害风险上升；过低：叶面干燥慢、药液易流失。
    if (vpd > 2.5) score -= 10;
    else if (vpd > 2.0) score -= 6;
    else if (vpd < 0.4) score -= 5;
  }
  if (isValid(probability)) {
    if (probability > 50) score -= 12;
    else if (probability > 20) score -= 8;
  }
  if (isValid(et0) && et0 > 0.35) score -= 10;

  // 第 18 项扣分一：近地逆温（地表 0cm 温度低于 2m 气温 0.8℃ 以上）。
  // 逆温层抑制雾滴扩散并促发飘移热点，清晨逆温最常见；仅扣分不硬排除，
  // 因为 0cm 地温是模式量，与站点观测存在偏差。
  const inversion = isValid(soilTemp0) && temp - soilTemp0 > INVERSION_DROP;
  if (inversion) score -= 10;

  // 第 18 项扣分二：低空风切变（80m 与 10m 风速差 > 4 m/s）。
  // 切变强时雾滴在沉降过程中被不同高度的风带偏，沉积不均。
  const shear = isValid(wind80) && wind80 - wind > SHEAR_DROP;
  if (shear) score -= 8;

  // 第 18 项扣分三：授粉昆虫活动时段（虫媒作物近似判定）。
  // 蜜蜂等授粉昆虫在 3–10 月、9–16 时、气温 ≥ 15℃、风速 ≤ 4 m/s 时活跃；
  // 花期施药对蜂群高毒，此时段重扣，用户可自行权衡（不硬排除）。
  const month = Number(time.slice(5, 7));
  const pollinator =
    POLLINATOR_CROPS.has(ctx.crop.id) &&
    Number.isFinite(month) &&
    month >= 3 &&
    month <= 10 &&
    hour >= 9 &&
    hour <= 16 &&
    temp >= 15 &&
    wind <= 4;
  if (pollinator) score -= 15;

  return {
    ...base,
    inversion,
    shear,
    pollinator,
    score: clamp(Math.round(score), 0, 100),
    blocked: null,
  };
}

export function sprayAdvice(ctx: AdvisoryContext): AdviceCard {
  const hourly = ctx.weather.hourly;
  const start = ctx.weather.nowIndex + 1;
  const end = Math.min(hourly.time.length, start + HORIZON_HOURS);

  const hours: HourScore[] = [];
  for (let i = start; i < end; i += 1) hours.push(scoreHour(ctx, i));

  // 把连续可作业的小时合并成窗口
  const windows: SprayWindow[] = [];
  let current: HourScore[] = [];
  const flush = (): void => {
    if (current.length === 0) return;
    const score = avg(current.map((item) => item.score));
    const acceptable =
      current.length >= 2 || (current.length === 1 && current[0].score >= MIN_SINGLE_HOUR_SCORE);
    if (acceptable && isValid(score) && score >= MIN_WINDOW_SCORE) {
      windows.push({
        startIndex: current[0].index,
        endIndex: current[current.length - 1].index,
        hours: current.length,
        score: Math.round(score),
        wind: avg(current.map((item) => item.wind)),
        temp: avg(current.map((item) => item.temp)),
        humidity: avg(current.map((item) => item.humidity)),
        vpd: avg(current.map((item) => item.vpd)),
      });
    }
    current = [];
  };

  for (const hour of hours) {
    if (hour.blocked === null) current.push(hour);
    else flush();
  }
  flush();

  windows.sort((a, b) => b.score - a.score);
  const top = windows.slice(0, MAX_WINDOWS);
  const best = top[0];

  const blockedReasons = new Map<string, number>();
  for (const hour of hours) {
    if (hour.blocked) blockedReasons.set(hour.blocked, (blockedReasons.get(hour.blocked) ?? 0) + 1);
  }
  const mainBlocker = [...blockedReasons.entries()].sort((a, b) => b[1] - a[1])[0];

  // 第 18 项：首选窗口内逆温 / 风切变 / 授粉时段的小时数（供指标与说明引用）。
  const inversionHours = hours.filter((item) => item.inversion).length;
  const shearHours = hours.filter((item) => item.shear).length;
  const pollinatorHours = hours.filter((item) => item.pollinator).length;
  const bestInversionHours = best
    ? hours
        .filter((item) => item.inversion && item.index >= best.startIndex && item.index <= best.endIndex)
        .length
    : 0;
  const bestShearHours = best
    ? hours
        .filter((item) => item.shear && item.index >= best.startIndex && item.index <= best.endIndex)
        .length
    : 0;
  const bestPollinatorHours = best
    ? hours
        .filter((item) => item.pollinator && item.index >= best.startIndex && item.index <= best.endIndex)
        .length
    : 0;

  const metrics = best
    ? [
        {
          label: "最佳窗口",
          value: `${hourLabel(hourly.time[best.startIndex] ?? "")} – ${hourLabel(hourly.time[best.endIndex] ?? "")}`,
        },
        { label: "窗口适宜度", value: `${best.score} / 100` },
        { label: "窗口平均风速", value: fmt(best.wind, 1, "m/s") },
        { label: "窗口平均气温", value: fmt(best.temp, 1, "℃") },
        { label: "窗口平均湿度", value: fmt(best.humidity, 0, "%") },
        { label: "窗口平均 VPD", value: fmt(best.vpd, 2, "kPa") },
        { label: "逆温风险小时", value: `${bestInversionHours} h（48h 内 ${inversionHours} h）` },
        { label: "风切变偏强小时", value: `${bestShearHours} h（48h 内 ${shearHours} h）` },
        ...(POLLINATOR_CROPS.has(ctx.crop.id)
          ? [{ label: "授粉活跃时段小时", value: `${bestPollinatorHours} h（48h 内 ${pollinatorHours} h）` }]
          : []),
        { label: "未来 48h 候选窗口", value: `${windows.length} 个` },
      ]
    : [
        { label: "未来 48h 候选窗口", value: "0 个" },
        { label: "主要限制因素", value: mainBlocker ? mainBlocker[0] : "气象条件不满足作业要求" },
      ];

  const conditionText = `判定条件：风速 ≤ ${WIND_BLOCK} m/s、阵风 ≤ ${GUST_BLOCK} m/s、无降水且未来 6 小时雨量 < ${RAIN_NEXT6_BLOCK} mm、气温 ${TEMP_MIN}–${TEMP_MAX} ℃、降水概率 ≤ ${PROB_BLOCK}%，作业时段限 ${DAY_START}:00–${DAY_END}:00；VPD（>2.5 kPa 或 <0.4 kPa 降分）、近地逆温（地表温度低于 2m 气温 ${INVERSION_DROP} ℃ 以上扣 10 分）、低空风切变（80m 与 10m 风速差 > ${SHEAR_DROP} m/s 扣 8 分）${POLLINATOR_CROPS.has(ctx.crop.id) ? "、授粉昆虫活跃时段（虫媒作物花期 9–16 时气温 ≥15 ℃ 扣 15 分）" : ""}均作为扣分项计入适宜度。`;

  // 第 18 项：把 48h 内的新扣分项命中情况写进 reason，让用户知道分数为何被压低。
  const extraNotes: string[] = [];
  if (inversionHours > 0) {
    extraNotes.push(`48h 内约 ${inversionHours} 小时存在疑似近地逆温（以地表温度与 2m 气温差判定，清晨居多）`);
  }
  if (shearHours > 0) {
    extraNotes.push(`${shearHours} 小时低空风切变偏强（80m 与 10m 风速差 > ${SHEAR_DROP} m/s）`);
  }
  if (pollinatorHours > 0) {
    extraNotes.push(`${pollinatorHours} 小时为授粉昆虫活跃时段`);
  }
  const extraText = extraNotes.length > 0 ? `注意：${extraNotes.join("；")}。` : "";

  if (!best) {
    const level: AdviceLevel = "warn";
    return makeCard({
      id: "spray",
      category: "喷洒窗口",
      level,
      headline: "未来 48 小时没有适合作业的喷洒窗口",
      reason: `${conditionText}未来 48 小时逐小时评估后没有满足条件的连续时段${mainBlocker ? `，主要限制因素是「${mainBlocker[0]}」（占 ${mainBlocker[1]} 小时）` : ""}。${extraText}`,
      actions: [
        "暂缓喷药，等风速降低或无雨时段再安排作业",
        "确需作业时改用抗飘移喷头、降低喷头高度并加大雾滴粒径",
        "雨后重新评估药效，必要时按标签要求补喷",
        "优先处理病虫害已达防治指标的地块，其余地块可延后",
        "配药前核对农业农村部现行禁用农药名录及本省限用规定，以官方名录为准",
      ],
      metrics,
    });
  }

  const level: AdviceLevel = best.score >= 75 ? "ok" : best.score >= 60 ? "watch" : "warn";
  const windowText = top
    .map(
      (item) =>
        `${hourLabel(hourly.time[item.startIndex] ?? "")}–${hourLabel(hourly.time[item.endIndex] ?? "")}（${item.score} 分）`,
    )
    .join("、");

  // 供前端画时间轴：按时间先后排列，与"推荐顺序"分开，读起来更直观。
  const sprayWindows = top
    .slice()
    .sort((a, b) => a.startIndex - b.startIndex)
    .map((item) => ({
      start: hourly.time[item.startIndex] ?? "",
      end: hourly.time[item.endIndex] ?? "",
      hours: item.hours,
      score: item.score,
    }))
    .filter((item) => item.start && item.end);

  const headline =
    level === "ok"
      ? `适宜作业：${hourLabel(hourly.time[best.startIndex] ?? "")} 起 ${best.hours} 小时（${best.score} 分）`
      : level === "watch"
        ? `窗口条件一般：${hourLabel(hourly.time[best.startIndex] ?? "")} 起 ${best.hours} 小时（${best.score} 分）`
        : `窗口条件较差，仅 ${hourLabel(hourly.time[best.startIndex] ?? "")} 前后勉强可作业（${best.score} 分）`;

  return makeCard({
    id: "spray",
    category: "喷洒窗口",
    level,
    headline,
    reason: `${conditionText}未来 48 小时筛出 ${windows.length} 个候选窗口，推荐时段：${windowText}。首选窗口平均风速 ${fmt(best.wind, 1, "m/s")}、气温 ${fmt(best.temp, 1, "℃")}、相对湿度 ${fmt(best.humidity, 0, "%")}、VPD ${fmt(best.vpd, 2, "kPa")}。${extraText}`,
    actions: [
      "选择清晨露水干后或傍晚作业，此时风速低、蒸发损失小",
      "核查下风向 100 m 内有无敏感作物、水源、蜂场与居民点",
      "按标签推荐剂量与用水量配药，避免重喷、漏喷",
      "施药后 6 小时内如遇降雨，视药剂耐冲刷性决定是否补喷",
    ],
    metrics,
    sprayWindows,
  });
}
