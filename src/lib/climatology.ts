/**
 * 气候常年值与距平 —— 近 30 年同期（当天 ±15 天）常年均温 / 降水 / ET₀。
 *
 * 数据源：Open-Meteo ERA5 archive API（archive-api.open-meteo.com），免密钥。
 * 国家气候中心 / 省级气候中心的常年值产品没有公开 API，ERA5 再分析资料是
 * 可公开获取的兜底口径，页面上必须标注来源与基准期（1995–2024）。
 *
 * 请求策略：
 *  - 常年值 = 30 个"该年 ±15 天窗口"的平均。整年全量请求会超时（实测 >30 s），
 *    每年一个小窗口请求（约 1 s / 个）。
 *  - 窗口跨年（如 12 月下旬）时单请求允许 start_date < end_date 跨年，仍是一个请求。
 *  - 并发限制 6（实测 30 并发触发 429 "Too many concurrent requests"），
 *    429 按退避重试一次。
 *  - 坐标按 0.1° 网格 + MM-DD 聚合缓存（常年值随日期缓慢滑动，30 天 TTL 足够）。
 *  - 部分年份失败时用成功年份计算；有效年份 < 15 视为不可用，返回 null。
 */

import type { CacheLike } from "./http";
import type { ClimatologyData, ClimateAnomaly } from "./types";
import { settings } from "./config";

export type { ClimatologyData, ClimateAnomaly };

const ENDPOINT = "https://archive-api.open-meteo.com/v1/archive";
const CACHE_HOST = "https://advisony.internal";
const CACHE_VERSION = "climate1";
/** 常年值缓存时长见 config/settings.json（climatology）：基准期固定，只有 MM-DD 窗口缓慢滑动。 */
const CACHE_TTL_SECONDS = settings.climatology.cacheTtlSeconds;
const REQUEST_TIMEOUT_MS = settings.climatology.requestTimeoutMs;
/** 同步窗口半径（天）：当天 ±15 天。 */
const WINDOW_DAYS = 15;
/** 并发上限：实测 30 并发触发 429。 */
const CONCURRENCY = 6;
/** 基准期：近 30 年。基准期终点固定为 2024（ERA5 发布滞后约 5 天，当年不完整）。 */
const BASE_PERIOD = { start: 1995, end: 2024 };
/** 有效年份下限：少于该数不认为常年值可用。 */
const MIN_VALID_YEARS = 15;

/** 常年值与距平的口径说明见文件头；类型契约在 types.ts（响应体契约来源）。 */

interface Deps {
  cache: CacheLike | null;
  waitUntil: (promise: Promise<unknown>) => void;
}

/** 按坐标与当地日期取常年值；不可用时返回 null（调用方不展示该块）。 */
export async function fetchClimatology(
  lat: number,
  lon: number,
  localDate: string,
  deps: Deps,
): Promise<ClimateAnomaly | null> {
  const gridLat = lat.toFixed(1);
  const gridLon = lon.toFixed(1);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(localDate);
  if (!match) return null;
  const mmdd = `${match[2]}${match[3]}`;
  const cacheKey = `${CACHE_HOST}/climate/${CACHE_VERSION}/${gridLat}/${gridLon}/${mmdd}`;

  // 1. 读缓存（含空值负缓存：值为 null 表示近期算过且不可用）。
  const { cache } = deps;
  let normals: ClimatologyData | null = null;
  let cachedNull = false;
  if (cache) {
    try {
      const hit = await cache.match(new Request(cacheKey));
      if (hit) {
        const body = await hit.json();
        if (body === null) cachedNull = true;
        else if (isValidClimatology(body)) normals = body;
      }
    } catch {
      // 缓存读失败继续查上游
    }
  }

  if (!normals && !cachedNull) {
    normals = await computeNormals(Number(gridLat), Number(gridLon), localDate);
    if (cache) {
      try {
        const put = cache
          .put(
            new Request(cacheKey),
            new Response(JSON.stringify(normals), {
              headers: {
                "content-type": "application/json; charset=utf-8",
                "cache-control": `public, max-age=${CACHE_TTL_SECONDS}`,
              },
            }),
          )
          .catch(() => undefined);
        deps.waitUntil(put);
      } catch {
        // 写缓存失败不致命
      }
    }
  }
  if (!normals) return null;
  return { climate: normals, today: EMPTY_TODAY, anomalies: EMPTY_ANOMALIES };
}

/** 空实况占位：实况由调用方（advisony）用当天 daily 数据填，避免把天气数据传进本模块。 */
const EMPTY_TODAY = { temperature: null, precipitation: null, et0: null };
const EMPTY_ANOMALIES = { temperature: null, precipitationPct: null, et0: null };

/** 由调用方把当天实况与常年值合成为距平（advisony 已有 daily 数据，不重复拉取）。 */
export function climateAnomaly(
  climate: ClimatologyData,
  today: { temperature: number; precipitation: number; et0: number },
): ClimateAnomaly {
  const anomalyTemp =
    Number.isFinite(today.temperature) && climate.normals.temperature !== null
      ? round(today.temperature - climate.normals.temperature, 1)
      : null;
  const anomalyEt0 =
    Number.isFinite(today.et0) && climate.normals.et0 !== null
      ? round(today.et0 - climate.normals.et0, 1)
      : null;
  const anomalyRainPct =
    Number.isFinite(today.precipitation) &&
    climate.normals.precipitation !== null &&
    climate.normals.precipitation > 0.1
      ? round(((today.precipitation - climate.normals.precipitation / climate.windowDays) / (climate.normals.precipitation / climate.windowDays)) * 100, 0)
      : null;

  return {
    climate,
    today: {
      temperature: Number.isFinite(today.temperature) ? round(today.temperature, 1) : null,
      precipitation: Number.isFinite(today.precipitation) ? round(today.precipitation, 1) : null,
      et0: Number.isFinite(today.et0) ? round(today.et0, 1) : null,
    },
    anomalies: { temperature: anomalyTemp, precipitationPct: anomalyRainPct, et0: anomalyEt0 },
  };
}

/** 拉取 30 个年份窗口并聚合。并发限制 6，429 退避重试一次。 */
async function computeNormals(gridLat: number, gridLon: number, localDate: string): Promise<ClimatologyData | null> {
  const center = new Date(`${localDate}T00:00:00Z`);
  if (Number.isNaN(center.getTime())) return null;

  const windows: { year: number; start: string; end: string }[] = [];
  for (let year = BASE_PERIOD.start; year <= BASE_PERIOD.end; year += 1) {
    // 窗口中心固定在该年的同月同日；跨年窗口（12 月下旬）允许 end 落在下一年 1 月。
    const centerThisYear = new Date(Date.UTC(year, center.getUTCMonth(), center.getUTCDate()));
    const start = new Date(centerThisYear.getTime() - WINDOW_DAYS * 86400_000);
    const end = new Date(centerThisYear.getTime() + WINDOW_DAYS * 86400_000);
    windows.push({ year, start: isoDate(start), end: isoDate(end) });
  }

  const dailyVars = "temperature_2m_mean,precipitation_sum,et0_fao_evapotranspiration";
  const payloads: Record<string, unknown>[] = [];
  let cursor = 0;
  let validYears = 0;

  const worker = async (): Promise<void> => {
    while (cursor < windows.length) {
      const index = cursor;
      cursor += 1;
      const win = windows[index];
      const payload = await fetchWindow(
        `?latitude=${gridLat}&longitude=${gridLon}&start_date=${win.start}&end_date=${win.end}&daily=${dailyVars}`,
      );
      if (payload) {
        payloads.push(payload as Record<string, unknown>);
        validYears += 1;
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, windows.length) }, worker));
  if (validYears < MIN_VALID_YEARS) return null;

  // 聚合：所有窗口日的值直接平均 / 求和（窗口大小一致，无需按年归一）。
  const agg = { tempSum: 0, tempCount: 0, rainSum: 0, et0Sum: 0 };
  for (const payload of payloads) {
    const daily = payload.daily as Record<string, unknown> | undefined;
    const times = (daily?.time as string[] | undefined) ?? [];
    const temps = (daily?.temperature_2m_mean as (number | null)[] | undefined) ?? [];
    const rains = (daily?.precipitation_sum as (number | null)[] | undefined) ?? [];
    const et0s = (daily?.et0_fao_evapotranspiration as (number | null)[] | undefined) ?? [];
    for (let i = 0; i < times.length; i += 1) {
      const t = temps[i];
      if (typeof t === "number" && Number.isFinite(t)) {
        agg.tempSum += t;
        agg.tempCount += 1;
      }
      const r = rains[i];
      if (typeof r === "number" && Number.isFinite(r)) agg.rainSum += r;
      const e = et0s[i];
      if (typeof e === "number" && Number.isFinite(e)) agg.et0Sum += e;
    }
  }
  if (agg.tempCount === 0) return null;

  return {
    windowDays: WINDOW_DAYS * 2 + 1,
    years: validYears,
    basePeriod: `${BASE_PERIOD.start}–${BASE_PERIOD.end}`,
    normals: {
      temperature: round(agg.tempSum / agg.tempCount, 1),
      precipitation: round(agg.rainSum / validYears, 1),
      et0: round(agg.et0Sum / validYears, 1),
    },
    source: "Open-Meteo ERA5 再分析资料",
  };
}

/** 单个年份窗口请求；429 / 网络错误退避 1.5 s 重试一次，仍失败返回 null。 */
async function fetchWindow(query: string): Promise<unknown | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const init: RequestInit & { cf?: { cacheTtl: number } } = {
        signal: controller.signal,
        headers: { accept: "application/json" },
        cf: { cacheTtl: 86400 },
      };
      const response = await fetch(`${ENDPOINT}${query}`, init);
      if (response.ok) return await response.json();
      if (response.status === 429 || response.status >= 500) {
        await sleep(1500);
        continue;
      }
      console.warn(`[climatology] 窗口请求失败 HTTP ${response.status}: ${query}`);
      return null; // 4xx（除 429）不重试
    } catch (error) {
      console.warn(
        `[climatology] 窗口请求异常:`,
        error instanceof Error ? error.message : String(error),
        `query=${query}`,
      );
      if (attempt === 0) {
        await sleep(1500);
        continue;
      }
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

function isValidClimatology(value: unknown): value is ClimatologyData {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.years === "number" &&
    typeof v.windowDays === "number" &&
    !!v.normals &&
    typeof v.normals === "object"
  );
}

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
