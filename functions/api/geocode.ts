/**
 * GET /api/geocode?q=地名 —— 手动切换城市时的城市检索。
 *
 * 主数据源：Photon（OpenStreetMap，komoot 运营的免费地理编码服务）。
 *   覆盖中国县级市（邹城、灵宝、济源等 GeoNames 缺失或错配的名称），
 *   且对短前缀/模糊输入有较好的相关性排序。
 *   注意：不能带 lang 参数 —— 实测 lang=zh 会让中文短前缀查询返回空结果。
 * 回退数据源：Open-Meteo Geocoding（GeoNames），Photon 不可用或无结果时兜底。
 *
 * 走服务端代理的原因：避免浏览器直连的 CORS 与配额不可控问题，
 * 同时用 Cache API 把查询结果缓存一天，几乎不消耗上游配额。
 */

import type { PagesContext } from "../../src/lib/http";
import { getDefaultCache, jsonResponse, sanitizeText } from "../../src/lib/http";
import { settings } from "../../src/lib/config";

const PHOTON_ENDPOINT = "https://photon.komoot.io/api/";
const OPEN_METEO_ENDPOINT = "https://geocoding-api.open-meteo.com/v1/search";
const CACHE_HOST = "https://advisony.internal";
const CACHE_VERSION = "v2"; // v2：切换到 Photon 主搜，结果结构与过滤规则都变了
const CACHE_TTL_SECONDS = settings.geocode.cacheTtlSeconds;
const REQUEST_TIMEOUT_MS = settings.geocode.requestTimeoutMs;
const MAX_RESULTS = 8;

/** /api/geocode 的响应契约，前端 public/app.js 依赖 results[].{name,region,country,latitude,longitude}。 */
interface GeoResult {
  name: string;
  region: string;
  country: string;
  latitude: number;
  longitude: number;
  timezone?: string;
  /** 城市级别（city=地级/县级市，county=县，town/village=乡镇村），仅用于排序，不参与前端契约。 */
  tier?: number;
}

interface PhotonFeature {
  properties?: {
    name?: string;
    city?: string;
    county?: string;
    state?: string;
    country?: string;
    countrycode?: string;
    osm_value?: string;
  };
  geometry?: {
    coordinates?: [number, number];
  };
}

/**
 * 行政区划类型白名单与城市层级。
 * 只保留真正的聚落/行政区（市、县、乡镇），过滤车站、产业园、山峰、学校等 POI 噪声；
 * 层级数字越小越重要，用于把「邹城市[city]」排到「邹城[station]」这类同名 POI 之前（后者直接被过滤）。
 */
const PLACE_TIER: Record<string, number> = {
  city: 0, // 地级市 / 县级市（OSM admin_level 6/8 的 boundary 常见值）
  municipality: 0,
  county: 1, // 县 / 区
  borough: 1,
  town: 2, // 乡镇
  village: 3, // 村
  hamlet: 3,
};

function tierOf(osmValue: unknown): number | null {
  return typeof osmValue === "string" && osmValue in PLACE_TIER ? PLACE_TIER[osmValue] : null;
}

/** 解析偏置坐标参数；缺省或非法时返回 null（表示不带偏置）。 */
function parseBiasCoord(raw: string | null, min: number, max: number): number | null {
  if (raw === null) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= min && value <= max ? value : null;
}

export async function onRequestGet(context: PagesContext): Promise<Response> {
  let url: URL;
  try {
    url = new URL(context.request.url);
  } catch {
    return jsonResponse(
      { ok: false, message: "请求地址不合法。" },
      { headers: { "cache-control": "no-store" } },
    );
  }

  const query = sanitizeText(url.searchParams.get("q"), 40);
  if (!query) {
    return jsonResponse(
      { ok: false, message: "请输入要查询的城市名称。" },
      { headers: { "cache-control": "no-store" } },
    );
  }

  // 坐标偏置（可选）：三级级联选完省/地市后搜区县时传入地市坐标，
  // 让 Photon 把结果压在所选地市附近，避免同名区县跨省噪声。
  const biasLat = parseBiasCoord(url.searchParams.get("lat"), -90, 90);
  const biasLon = parseBiasCoord(url.searchParams.get("lon"), -180, 180);
  const bias = biasLat !== null && biasLon !== null ? { lat: biasLat, lon: biasLon } : null;

  const cacheKey =
    `${CACHE_HOST}/geo/${CACHE_VERSION}/${encodeURIComponent(query.toLowerCase())}` +
    (bias ? `/${bias.lat.toFixed(2)}/${bias.lon.toFixed(2)}` : "");
  const cache = getDefaultCache();

  if (cache) {
    try {
      const hit = await cache.match(new Request(cacheKey));
      if (hit) {
        const response = new Response(hit.body, hit);
        response.headers.set("x-advisony-cache", "HIT");
        return response;
      }
    } catch {
      // 缓存不可用时直接查询上游
    }
  }

  // ---- 主数据源：Photon。注意省略 lang 参数（中文短前缀 + lang=zh 会返回空）。 ----
  let results: GeoResult[] = [];
  let photonFailed = false;
  try {
    results = await searchPhoton(query, bias);
  } catch (error) {
    photonFailed = true;
    console.warn("[geocode] Photon 查询失败:", error instanceof Error ? error.message : String(error));
  }

  // ---- 回退：Photon 无结果或不可用时，用 Open-Meteo（GeoNames）兜底。 ----
  if (results.length === 0) {
    try {
      results = await searchOpenMeteo(query);
    } catch (error) {
      // 两个数据源都失败才算检索失败；GeoNames 对县级市覆盖差，结果为空不算错误。
      const detail = error instanceof Error ? error.message : String(error);
      if (photonFailed) {
        return jsonResponse(
          { ok: false, message: "城市检索服务暂时不可用，请稍后重试或直接使用网络定位。", detail },
          { headers: { "cache-control": "no-store" } },
        );
      }
      console.warn("[geocode] Open-Meteo 回退查询失败:", detail);
    }
  }

  const payload = { ok: true, query, results: results.slice(0, MAX_RESULTS) };
  const body = JSON.stringify(payload);

  if (cache) {
    try {
      const cacheCopy = new Response(body, {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": `public, max-age=${CACHE_TTL_SECONDS}`,
        },
      });
      const put = cache.put(new Request(cacheKey), cacheCopy).catch((error: unknown) => {
        // 写缓存失败不致命，但要让 wrangler pages deployment tail 能看到。
        console.warn("[geocode] 写入缓存失败:", error instanceof Error ? error.message : String(error));
      });
      context.waitUntil(put);
    } catch (error) {
      console.warn("[geocode] 构造缓存副本失败:", error instanceof Error ? error.message : String(error));
    }
  }

  return new Response(body, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": `public, max-age=${CACHE_TTL_SECONDS}`,
    },
  });
}

/** 查询 Photon 并归一化：类型过滤 → 同名同省去重 → 按城市层级与人口排序。 */
async function searchPhoton(query: string, bias?: { lat: number; lon: number } | null): Promise<GeoResult[]> {
  const params = new URLSearchParams({ q: query, limit: "16" });
  // 坐标偏置：让结果压在所选地市附近（约 100 km 内优先），过滤跨省同名区县。
  if (bias) {
    params.set("lat", String(bias.lat));
    params.set("lon", String(bias.lon));
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const init: RequestInit & { cf?: { cacheTtl: number } } = {
      signal: controller.signal,
      headers: { accept: "application/json" },
      cf: { cacheTtl: 3600 },
    };
    const response = await fetch(`${PHOTON_ENDPOINT}?${params.toString()}`, init);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = (await response.json()) as { features?: unknown };
    const features = Array.isArray(payload.features) ? (payload.features as PhotonFeature[]) : [];

    const seen = new Set<string>();
    const results: GeoResult[] = [];
    for (const feature of features) {
      const item = normalizePhotonResult(feature);
      if (!item) continue;
      // 同名同省级去重（Photon 常同时返回 city 节点与同名 POI，POI 已被类型过滤，这里再兜一层）
      const key = `${item.name}|${item.region}`;
      if (seen.has(key)) continue;
      seen.add(key);
      results.push(item);
    }

    // 稳定排序：城市层级（市→县→镇→村）优先，同层级保持 Photon 原始相关性次序。
    results.sort((a, b) => (a.tier ?? 9) - (b.tier ?? 9));
    return results;
  } finally {
    clearTimeout(timer);
  }
}

function normalizePhotonResult(feature: PhotonFeature): GeoResult | null {
  const props = feature.properties || {};
  const tier = tierOf(props.osm_value);
  if (tier === null) return null; // 非行政区划/聚落（车站、产业园、山峰等）直接丢弃

  const coordinates = feature.geometry && feature.geometry.coordinates;
  if (!Array.isArray(coordinates) || coordinates.length < 2) return null;
  const [longitude, latitude] = coordinates;
  if (typeof latitude !== "number" || typeof longitude !== "number") return null;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;

  const name = typeof props.name === "string" ? props.name : "";
  if (!name) return null;

  // 区县名不含省时，用 Photon 的 state 补全（如「灵宝市」→ 河南省）；
  // 参考地需要省级名给预警匹配与作物区划使用。
  let region = typeof props.state === "string" ? props.state : "";
  if (!region && typeof props.city === "string") region = props.city;

  const country =
    typeof props.country === "string" && props.country
      ? props.country
      : props.countrycode === "CN"
        ? "中国"
        : "";

  return { name, region, country, latitude, longitude, tier };
}

/** 回退数据源：Open-Meteo Geocoding（GeoNames），仅取人口 ≥ 1000 的聚落。 */
async function searchOpenMeteo(query: string): Promise<GeoResult[]> {
  const params = new URLSearchParams({
    name: query,
    count: String(MAX_RESULTS),
    language: "zh",
    format: "json",
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const init: RequestInit & { cf?: { cacheTtl: number } } = {
      signal: controller.signal,
      headers: { accept: "application/json" },
      cf: { cacheTtl: 3600 },
    };
    const response = await fetch(`${OPEN_METEO_ENDPOINT}?${params.toString()}`, init);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = (await response.json()) as { results?: unknown };
    const raw = Array.isArray(payload.results) ? payload.results : [];
    const results: GeoResult[] = [];
    for (const item of raw) {
      const normalized = normalizeOpenMeteoResult(item);
      if (normalized) results.push(normalized);
    }
    return results;
  } finally {
    clearTimeout(timer);
  }
}

function normalizeOpenMeteoResult(item: unknown): GeoResult | null {
  if (!item || typeof item !== "object") return null;
  const record = item as Record<string, unknown>;
  const latitude = typeof record.latitude === "number" ? record.latitude : NaN;
  const longitude = typeof record.longitude === "number" ? record.longitude : NaN;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  const name = typeof record.name === "string" ? record.name : "";
  if (!name) return null;

  return {
    name,
    region: typeof record.admin1 === "string" ? record.admin1 : "",
    country: typeof record.country === "string" ? record.country : "",
    latitude,
    longitude,
    timezone: typeof record.timezone === "string" ? record.timezone : "",
  };
}
