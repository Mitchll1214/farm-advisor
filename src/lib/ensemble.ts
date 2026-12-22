/**
 * 预报可信度 —— 未来 7 天累计降水的集合分歧与版本对比（第 11 项）。
 *
 * 数据源：Open-Meteo Ensemble API（ensemble-api.open-meteo.com），免密钥。
 *   - cma_grapes_global：CMA GRAPES 全球确定性预报（本站主口径，第 9 项）。
 *   - ncep_gefs_seamless：GEFS 集合 30 成员 + 控制预报。
 *   - icon_seamless_eps：ICON EPS 集合 40 成员。
 *   “本版 vs 上一版”无历史版本 API：用 Cache API 保存上一次 CMA 累计值，
 *   模式一版约 6–12 小时；间隔不足 5 小时视为同版不比。
 *
 * 分歧判定（任一命中即 unstable）：
 *   - 集合成员 7 天累计降水的极差（max−min）≥ 15 mm；
 *   - 或成员中位数与 CMA 确定性值相差 ≥ 10 mm（确定性预报落在集合分布外）；
 *   - 或湿成员比例（累计 ≥ 10 mm）在 30%–70% 之间（有效降水过程“会不会下”无共识）。
 *
 * unstable 时调用方在喷洒窗口与灌溉卡片上注入“预报不稳定”提示。
 *
 * 缓存：0.1° 网格、TTL 2 小时（对齐主预报节奏）；上一版对比值单独键、
 * TTL 7 天（只在差异 ≥ 5 mm 或间隔 ≥ 5 小时时覆盖写入）。
 */

import type { CacheLike } from "./http";
import type { ForecastConfidence } from "./types";
import { settings } from "./config";

export type { ForecastConfidence };

const ENDPOINT = "https://ensemble-api.open-meteo.com/v1/ensemble";
const CACHE_HOST = "https://advisony.internal";
const CACHE_VERSION = "ens1";
/** 各 TTL 见 config/settings.json（ensemble）：与主预报 TTL 同量级，避免每个请求都打上游。 */
const CACHE_TTL_SECONDS = settings.ensemble.cacheTtlSeconds;
/** 上游失败负缓存：避免同坐标反复等满超时。 */
const NEGATIVE_TTL_SECONDS = settings.ensemble.negativeTtlSeconds;
const REQUEST_TIMEOUT_MS = settings.ensemble.requestTimeoutMs;
/** 上游 fetch 的 Cloudflare 边缘缓存。 */
const UPSTREAM_CACHE_TTL = settings.ensemble.upstreamCacheTtlSeconds;
/** 上一版对比值保留时长见配置（previousTtlSeconds）。 */
const PREVIOUS_TTL_SECONDS = settings.ensemble.previousTtlSeconds;
/** 与上一版间隔不足该小时数视为同版，不比对。 */
const PREVIOUS_MIN_GAP_HOURS = 5;
/** 参与统计的集合模式（成员键后缀）。 */
const ENSEMBLE_MODELS = "cma_grapes_global,ncep_gefs_seamless,icon_seamless_eps" as const;
/** 分歧阈值（口径见文件头）。 */
const SPREAD_THRESHOLD_MM = 15;
const CMA_VS_MEDIAN_THRESHOLD_MM = 10;
/** 湿成员定义：7 天累计 ≥ 该值视为一次有效降水过程。 */
const WET_THRESHOLD_MM = 10;
const WET_FRACTION_UNCERTAIN_MIN = 0.3;
const WET_FRACTION_UNCERTAIN_MAX = 0.7;

interface Deps {
  cache: CacheLike | null;
  waitUntil: (promise: Promise<unknown>) => void;
}

/** 上一版 CMA 累计值的缓存体。 */
interface PreviousSnapshot {
  precip7d: number;
  fetchedAt: string;
}

/**
 * 取预报可信度；上游不可用返回 null（调用方不展示、不注入提示）。
 * 返回值内含与上一版的对比（previous），缓存命中时为 null（同版不比）。
 */
export async function fetchForecastConfidence(
  lat: number,
  lon: number,
  deps: Deps,
): Promise<ForecastConfidence | null> {
  const gridLat = lat.toFixed(1);
  const gridLon = lon.toFixed(1);
  const cacheKey = `${CACHE_HOST}/ensemble/${CACHE_VERSION}/${gridLat}/${gridLon}`;
  const { cache } = deps;

  // 1. 读缓存（null 负缓存 = 近期算过且上游不可用）。
  let cached: ForecastConfidence | null = null;
  let cachedNull = false;
  if (cache) {
    try {
      const hit = await cache.match(new Request(cacheKey));
      if (hit) {
        const body = await hit.json();
        if (body === null) cachedNull = true;
        else if (isForecastConfidence(body)) cached = body;
      }
    } catch {
      // 缓存读失败继续查上游
    }
  }

  if (cached) return { ...cached, previous: null };

  if (cachedNull) {
    // 负缓存期内上游已知不可用；仍尝试给出上一版对比（如果有）。
    const previous = await readPrevious(cache, cacheKey);
    return previous ? buildDegraded(previous) : null;
  }

  // 2. 拉上游：CMA 确定性 + 两套集合成员，一次请求。
  const computed = await computeConfidence(Number(gridLat), Number(gridLon));
  const previous = await readPrevious(cache, cacheKey);

  if (computed) {
    // 与上一版合成（不足间隔或无上一版时 diff 为 null）。
    const merged = mergePrevious(computed, previous);
    if (cache) {
      try {
        const put = cache
          .put(
            new Request(cacheKey),
            new Response(JSON.stringify(computed), {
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
    return merged;
  }

  // 3. 上游失败：负缓存 + 上一版兜底。
  if (cache) {
    try {
      const put = cache
        .put(
          new Request(cacheKey),
          new Response(JSON.stringify(null), {
            headers: {
              "content-type": "application/json; charset=utf-8",
              "cache-control": `public, max-age=${NEGATIVE_TTL_SECONDS}`,
            },
          }),
        )
        .catch(() =>undefined);
      deps.waitUntil(put);
    } catch {
      // 写缓存失败不致命
    }
  }
  return previous ? buildDegraded(previous) : null;
}

/** 上游失败但有上一版时：只给版本对比（没有最新集合信息，unstable 保持保守的 true）。 */
function buildDegraded(previous: PreviousSnapshot): ForecastConfidence {
  return {
    precip7d: {
      cma: null,
      membersMin: null,
      membersMedian: null,
    membersMax: null,
      memberCount: 0,
      wetFraction: null,
    },
    previous: { precip7d: previous.precip7d, diff: null, ageHours: round((Date.now() - Date.parse(previous.fetchedAt)) / 3600_000, 1) },
    unstable: true,
    unstableReason: `集合预报暂不可用（上次获取于 ${Math.round((Date.now() - Date.parse(previous.fetchedAt)) / 3600_000)} 小时前），建议以最新临近预报为准`,
    source: "Open-Meteo Ensemble（降级：仅有上一版数据）",
    fetchedAt: previous.fetchedAt,
  };
}

/** 把计算结果与上一版对比合成（间隔不足时视为同版，diff 为 null）。 */
function mergePrevious(
  computed: ForecastConfidence,
  previous: PreviousSnapshot | null,
): ForecastConfidence {
  if (!previous) return { ...computed, previous: null };
  const ageHours = (Date.now() - Date.parse(previous.fetchedAt)) / 3600_000;
  if (!Number.isFinite(ageHours) || ageHours < PREVIOUS_MIN_GAP_HOURS) {
    return { ...computed, previous: null };
  }
  const cma = computed.precip7d.cma;
  const diff = typeof cma === "number" ? round(cma - previous.precip7d, 1) : null;
  return {
    ...computed,
    previous: { precip7d: previous.precip7d, diff, ageHours: round(ageHours, 1) },
  };
}

/** 拉取 ensemble API 并计算分歧指标；失败返回 null。 */
async function computeConfidence(gridLat: number, gridLon: number): Promise<ForecastConfidence | null> {
  const params = new URLSearchParams({
    latitude: String(gridLat),
    longitude: String(gridLon),
    daily: "precipitation_sum",
    models: ENSEMBLE_MODELS,
    forecast_days: "7",
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let payload: Record<string, unknown> | null = null;
  try {
    const init: RequestInit & { cf?: { cacheTtl: number } } = {
      signal: controller.signal,
      headers: { accept: "application/json" },
      cf: { cacheTtl: UPSTREAM_CACHE_TTL },
    };
    const response = await fetch(`${ENDPOINT}?${params.toString()}`, init);
    if (!response.ok) return null;
    const parsed = (await response.json()) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    payload = parsed as Record<string, unknown>;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }

  const daily = payload.daily as Record<string, unknown> | undefined;
  if (!daily || !Array.isArray(daily.time) || daily.time.length === 0) return null;

  // 3. 收集所有集合成员的 7 天累计（键形如 precipitation_sum_memberNN_model）。
  const totals: number[] = [];
  for (const key of Object.keys(daily)) {
    if (!/^precipitation_sum_member\d+_.+$/.test(key)) continue;
    const values = daily[key] as unknown;
    if (!Array.isArray(values)) continue;
    const total = cumulative(values);
    if (total !== null) totals.push(total);
  }
  // CMA 确定性值。
  const cmaRaw = daily.precipitation_sum_cma_grapes_global;
  const cma = Array.isArray(cmaRaw) ? cumulative(cmaRaw) : null;

  // 4. 计算指标与分歧判定。
  const memberCount = totals.length;
  const membersMin = totals.length > 0 ? round(Math.min(...totals), 1) : null;
  const membersMax = totals.length > 0 ? round(Math.max(...totals), 1) : null;
  const membersMedian = totals.length > 0 ? median(totals) : null;
  const wetFraction =
    totals.length >= 10
      ? round((totals.filter((t) => t >= WET_THRESHOLD_MM).length / totals.length) * 100, 0)
      : null;

  const reasons: string[] = [];
  if (membersMin !== null && membersMax !== null && membersMax - membersMin >= SPREAD_THRESHOLD_MM) {
    reasons.push(`各集合成员 7 天累计降水相差 ${round(membersMax - membersMin, 1)} mm（≥${SPREAD_THRESHOLD_MM} mm）`);
  }
  if (
    cma !== null &&
    membersMedian !== null &&
    Math.abs(cma - membersMedian) >= CMA_VS_MEDIAN_THRESHOLD_MM
  ) {
    reasons.push(`CMA 确定性预报（${round(cma, 1)} mm）与集合中位数（${membersMedian} mm）相差 ≥${CMA_VS_MEDIAN_THRESHOLD_MM} mm`);
  }
  if (wetFraction !== null && wetFraction >= WET_FRACTION_UNCERTAIN_MIN * 100 && wetFraction <= WET_FRACTION_UNCERTAIN_MAX * 100) {
    reasons.push(`集合成员中仅 ${wetFraction}% 预计出现有效降水过程（≥${WET_THRESHOLD_MM} mm），有无降雨分歧明显`);
  }

  return {
    precip7d: {
      cma: cma !== null ? round(cma, 1) : null,
      membersMin,
      membersMedian,
      membersMax,
      memberCount,
      wetFraction,
    },
    previous: null,
    unstable: reasons.length > 0,
    unstableReason: reasons.length > 0 ? reasons.join("；") : null,
    source: "Open-Meteo Ensemble（CMA + GEFS + ICON EPS）",
    fetchedAt: new Date().toISOString(),
  };
}

/** 一组日降水求 7 天累计；含缺测（null/NaN）返回 null。 */
function cumulative(values: unknown[]): number | null {
  let total = 0;
  let count = 0;
  for (const value of values) {
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    total += value;
    count += 1;
  }
  if (count === 0) return null;
  return total;
}

/** 读上一版 CMA 累计值缓存。 */
async function readPrevious(
  cache: CacheLike | null,
  cacheKey: string,
): Promise<PreviousSnapshot | null> {
  if (!cache) return null;
  try {
    const hit = await cache.match(new Request(`${cacheKey}/previous`));
    if (!hit) return null;
    const body = (await hit.json()) as PreviousSnapshot | null;
    if (
      body &&
      typeof body.precip7d === "number" &&
      Number.isFinite(body.precip7d) &&
      typeof body.fetchedAt === "string" &&
      Number.isFinite(Date.parse(body.fetchedAt))
    ) {
      return body;
    }
  } catch {
    // 读失败视为无上一版
  }
  return null;
}

/** 写上一版 CMA 累计值（与现值差异 ≥ 5 mm 或间隔 ≥ 5 小时时才覆盖，避免每 2 小时刷掉）。 */
export async function writePreviousSnapshot(
  lat: number,
  lon: number,
  cma: number,
  deps: Deps,
): Promise<void> {
  const gridLat = lat.toFixed(1);
  const gridLon = lon.toFixed(1);
  const cacheKey = `${CACHE_HOST}/ensemble/${CACHE_VERSION}/${gridLat}/${gridLon}/previous`;
  const { cache } = deps;
  if (!cache) return;
  try {
    const existing = await readPrevious(cache, cacheKey);
    if (existing) {
      const ageHours = (Date.now() - Date.parse(existing.fetchedAt)) / 3600_000;
      if (ageHours < PREVIOUS_MIN_GAP_HOURS && Math.abs(cma - existing.precip7d) < 5) return;
    }
    const put = cache.put(
      new Request(cacheKey),
      new Response(JSON.stringify({ precip7d: cma, fetchedAt: new Date().toISOString() } satisfies PreviousSnapshot), {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": `public, max-age=${PREVIOUS_TTL_SECONDS}`,
        },
      }),
    );
    deps.waitUntil(put);
  } catch {
    // 写失败不致命
  }
}

function isForecastConfidence(value: unknown): value is ForecastConfidence {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return typeof v.unstable === "boolean" && !!v.precip7d && typeof v.precip7d === "object";
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return round(
    sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2,
    1,
  );
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
