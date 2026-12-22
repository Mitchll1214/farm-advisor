/**
 * 卫星长势气象代理（第 12 项）—— 近 30 天有效积温与降水，今年 vs 去年同期。
 *
 * 为什么是"代理"：NDVI 无免密钥公开源（国家青藏高原科学数据中心需注册、
 * 国家卫星气象中心无免密钥 API、MODIS AppEEARS 需注册），先以「同期气象
 * 条件对比」给出长势的驱动因素（积温偏多/偏少、降水偏多/偏少），NDVI 时序
 * 留待后续接入；前端必须展示 note 中的代理口径说明，不能冒充卫星数据。
 *
 * 数据源：Open-Meteo ERA5 archive（archive-api.open-meteo.com），免密钥。
 *   - 今年窗口 = 当地日期往前 30 天（含端点）；去年窗口 = 同 MM-DD 去年。
 *   - 有效积温 = Σ max(日均温 − 作物基点温度, 0)；作物基点温度由调用方传入。
 *
 * 缓存：0.1° 网格 + MM-DD + 作物 id，TTL 30 天（历史数据不会变）。
 * 降级：任一年窗口失败 → 该项为 null；两年都失败 → 整体 null。
 */

import type { CacheLike } from "./http";
import type { GrowthProxy } from "./types";
import { settings } from "./config";

export type { GrowthProxy };

const ENDPOINT = "https://archive-api.open-meteo.com/v1/archive";
const CACHE_HOST = "https://advisony.internal";
const CACHE_VERSION = "growth1";
/** 历史统计不会变；时长见 config/settings.json（growthProxy）。 */
const CACHE_TTL_SECONDS = settings.growthProxy.cacheTtlSeconds;
const REQUEST_TIMEOUT_MS = settings.growthProxy.requestTimeoutMs;
/** 对比窗口长度（天，含端点）。 */
const WINDOW_DAYS = 30;

interface Deps {
  cache: CacheLike | null;
  waitUntil: (promise: Promise<unknown>) => void;
}

/** 一年窗口的聚合结果。 */
interface WindowStats {
  gdd: number | null;
  rain: number | null;
}

/** 取长势气象代理；上游不可用返回 null（前端不展示该块）。 */
export async function fetchGrowthProxy(
  lat: number,
  lon: number,
  localDate: string,
  baseTemp: number,
  cropId: string,
  deps: Deps,
): Promise<GrowthProxy | null> {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(localDate);
  if (!match) return null;
  const gridLat = lat.toFixed(1);
  const gridLon = lon.toFixed(1);
  const mmdd = `${match[2]}${match[3]}`;
  const thisYear = Number(match[1]);
  const cacheKey = `${CACHE_HOST}/growth/${CACHE_VERSION}/${gridLat}/${gridLon}/${mmdd}/${cropId}`;
  const { cache } = deps;

  // 1. 缓存（GrowthProxy 直接缓存，null 负缓存 6 小时）。
  if (cache) {
    try {
      const hit = await cache.match(new Request(cacheKey));
      if (hit) {
        const body = await hit.json();
        if (body === null) return null;
        if (isGrowthProxy(body)) return body;
      }
    } catch {
      // 缓存读失败继续查上游
    }
  }

  // 2. 并行拉两个年份窗口。
  const end = new Date(`${localDate}T00:00:00Z`);
  if (Number.isNaN(end.getTime())) return null;
  const start = new Date(end.getTime() - (WINDOW_DAYS - 1) * 86400_000);
  const lastStart = new Date(Date.UTC(start.getUTCFullYear() - 1, start.getUTCMonth(), start.getUTCDate()));
  const lastEnd = new Date(Date.UTC(end.getUTCFullYear() - 1, end.getUTCMonth(), end.getUTCDate()));

  const [thisYearStats, lastYearStats] = await Promise.all([
    fetchWindow(Number(gridLat), Number(gridLon), start, end, baseTemp),
    fetchWindow(Number(gridLat), Number(gridLon), lastStart, lastEnd, baseTemp),
  ]);
  const result: GrowthProxy | null = assemble(thisYearStats, lastYearStats, {
    start: isoDate(start),
    end: isoDate(end),
    thisYear,
    lastYear: thisYear - 1,
  });

  // 3. 写缓存（含 null 负缓存）。
  if (cache) {
    try {
      const ttl = result ? CACHE_TTL_SECONDS : 6 * 3600;
      const put = cache
        .put(
          new Request(cacheKey),
          new Response(JSON.stringify(result), {
            headers: {
              "content-type": "application/json; charset=utf-8",
              "cache-control": `public, max-age=${ttl}`,
            },
          }),
        )
        .catch(() => undefined);
      deps.waitUntil(put);
    } catch {
      // 写缓存失败不致命
    }
  }

  return result;
}

/** 两年都有值才组装结果；一年缺测整体返回 null（对比口径不完整不如不展示）。 */
function assemble(
  thisYear: WindowStats,
  lastYear: WindowStats,
  window: { start: string; end: string; thisYear: number; lastYear: number },
): GrowthProxy | null {
  if (thisYear.gdd === null && thisYear.rain === null) return null;
  if (lastYear.gdd === null && lastYear.rain === null) return null;
  return {
    gddThisYear: thisYear.gdd,
    gddLastYear: lastYear.gdd,
    rainThisYear: thisYear.rain,
    rainLastYear: lastYear.rain,
    note: "暂无公开免密钥的 NDVI 卫星数据源；本块以同期积温与降水对比反映长势的气象驱动条件，非卫星观测值。",
    source: "Open-Meteo ERA5 再分析资料",
    window: { start: window.start, end: window.end },
    years: { thisYear: window.thisYear, lastYear: window.lastYear },
  };
}

/** 拉一个窗口并聚合有效积温与降水。 */
async function fetchWindow(
  gridLat: number,
  gridLon: number,
  start: Date,
  end: Date,
  baseTemp: number,
): Promise<WindowStats> {
  const params = new URLSearchParams({
    latitude: String(gridLat),
    longitude: String(gridLon),
    start_date: isoDate(start),
    end_date: isoDate(end),
    daily: "temperature_2m_mean,precipitation_sum",
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let payload: Record<string, unknown> | null = null;
  try {
    const init: RequestInit & { cf?: { cacheTtl: number } } = {
      signal: controller.signal,
      headers: { accept: "application/json" },
      cf: { cacheTtl: 86400 },
    };
    const response = await fetch(`${ENDPOINT}?${params.toString()}`, init);
    if (!response.ok) {
      console.warn(`[growth] 窗口 HTTP ${response.status}: ${params.toString()}`);
      return { gdd: null, rain: null };
    }
    const parsed = (await response.json()) as unknown;
    if (!parsed || typeof parsed !== "object") {
      console.warn(`[growth] 响应非对象: ${params.toString()}`);
      return { gdd: null, rain: null };
    }
    payload = parsed as Record<string, unknown>;
  } catch (error) {
    console.warn(`[growth] 窗口异常: ${error instanceof Error ? error.message : String(error)}`);
    return { gdd: null, rain: null };
  } finally {
    clearTimeout(timer);
  }

  const daily = payload.daily as Record<string, unknown> | undefined;
  const times = (daily?.time as string[] | undefined) ?? [];
  const temps = (daily?.temperature_2m_mean as (number | null)[] | undefined) ?? [];
  const rains = (daily?.precipitation_sum as (number | null)[] | undefined) ?? [];

  let gdd = 0;
  let gddCount = 0;
  let rain = 0;
  let rainCount = 0;
  for (let i = 0; i < times.length; i += 1) {
    const t = temps[i];
    if (typeof t === "number" && Number.isFinite(t)) {
      gdd += Math.max(t - baseTemp, 0);
      gddCount += 1;
    }
    const r = rains[i];
    if (typeof r === "number" && Number.isFinite(r)) {
      rain += r;
      rainCount += 1;
    }
  }
  return {
    gdd: gddCount > 0 ? round(gdd, 0) : null,
    rain: rainCount > 0 ? round(rain, 1) : null,
  };
}

function isGrowthProxy(value: unknown): value is GrowthProxy {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return typeof v.note === "string" && !!v.window && typeof v.window === "object";
}

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
