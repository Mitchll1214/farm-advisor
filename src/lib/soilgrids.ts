/**
 * SoilGrids（ISRIC）土壤属性查询 —— 第 7 项：按坐标获取真实土壤参数。
 *
 * 数据源：https://rest.isric.org/soilgrids/v2.0/properties/query
 *   - 免费公开、无需 API key；CC BY 4.0 许可，页面署名"SoilGrids (ISRIC)"。
 *   - 实测：多属性组合查询常 500/超时，**单属性并行请求**稳定可靠。
 *   - 上游在欧洲，从国内访问首包可能 10s+，超时设 15s。
 *
 * 单位换算（响应的 unit_measure.d_factor，实测均为固定值）：
 *   sand/silt/clay: g/kg × 10 → %；phh2o: pH×10 → pH；
 *   bdod: cg/cm³ × 100 → g/cm³；soc: dg/kg × 10 → g/kg。
 *
 * 缓存：土壤变化以十年计，按 0.1° 网格缓存 30 天。
 * 降级：任一失败/缺质地 → 整体返回 null，调用方回落地区经验值（现状口径）。
 */

import type { CacheLike } from "./http";
import { settings } from "./config";

const ENDPOINT = "https://rest.isric.org/soilgrids/v2.0/properties/query";
const CACHE_HOST = "https://advisony.internal";
const CACHE_VERSION = "v1";
/** 时长见 config/settings.json（soilGrids）：土壤属性随时间几乎不变。 */
const CACHE_TTL_SECONDS = settings.soilGrids.cacheTtlSeconds;
/**
 * 上游失败时的负缓存时长：避免同坐标每次请求都等满超时（上游不可达时整页被拖慢）。
 */
const NEGATIVE_TTL_SECONDS = settings.soilGrids.negativeTtlSeconds;
const REQUEST_TIMEOUT_MS = settings.soilGrids.requestTimeoutMs;

/** 对外返回的土壤参数（已换算为常用单位）。与前端展示的 SoilFacts 口径一致。 */
export interface SoilGridsData {
  /** 砂粒/粉粒/粘粒含量 %（0-5 cm 表层）。 */
  sand: number;
  silt: number;
  clay: number;
  /** pH（水浸）；缺失为 null。 */
  ph: number | null;
  /** 容重 g/cm³；缺失为 null。 */
  bulkDensity: number | null;
  /** 有机质 g/kg（SoilGrids soc 为有机碳，按 1.72 倍换算为有机质）；缺失为 null。 */
  organicMatter: number | null;
  /** USDA 质地中文名（简化分类）。 */
  textureClass: string;
  /** 按质地典型值推出的田间持水量 m³/m³。 */
  fieldCapacity: number;
  /** 按质地典型值推出的凋萎点 m³/m³。 */
  wiltingPoint: number;
  /** 深度区间标签。 */
  depth: string;
}

interface SoilGridsLayer {
  name?: string;
  depths?: {
    label?: string;
    values?: { mean?: number };
  }[];
}

/** 简化 USDA 质地分类（12 类简化为 11 档，按 clay 优先 + sand/silt 主导）与典型 FC/PWP。 */
const TEXTURE_TABLE: { name: string; fc: number; pwp: number }[] = [
  { name: "砂土", fc: 0.10, pwp: 0.04 },
  { name: "壤砂土", fc: 0.16, pwp: 0.06 },
  { name: "砂壤土", fc: 0.22, pwp: 0.09 },
  { name: "壤土", fc: 0.28, pwp: 0.12 },
  { name: "粉壤土", fc: 0.31, pwp: 0.14 },
  { name: "砂粘壤土", fc: 0.28, pwp: 0.15 },
  { name: "粉粘壤土", fc: 0.33, pwp: 0.18 },
  { name: "粘壤土", fc: 0.32, pwp: 0.19 },
  { name: "砂粘土", fc: 0.33, pwp: 0.21 },
  { name: "粉粘土", fc: 0.35, pwp: 0.23 },
  { name: "粘土", fc: 0.37, pwp: 0.26 },
];

/** 简化 USDA 质地分类（12 类简化为 11 档，按 clay 优先 + sand/silt 主导）。输入为百分含量（0-100）。 */
export function classifyTexture(sand: number, silt: number, clay: number): { name: string; fc: number; pwp: number } {
  if (clay >= 40) return entry(silt >= 40 ? 9 : 10); // 粉粘土 / 粘土
  if (clay >= 27) return entry(silt >= 40 ? 6 : 7); // 粉粘壤土 / 粘壤土
  if (clay >= 20) return entry(sand >= 45 ? 5 : silt >= 50 ? 6 : 7);
  if (clay >= 12) return entry(sand >= 50 ? 2 : silt >= 50 ? 4 : 3);
  return entry(sand >= 70 ? 0 : 1); // 砂土 / 壤砂土
}

function entry(i: number): { name: string; fc: number; pwp: number } {
  return TEXTURE_TABLE[i];
}

/**
 * 查询 SoilGrids 表层（0-5 cm）土壤属性。
 * 返回 null 表示不可用（未命中缓存且上游失败/数据缺失），调用方回落地区经验值。
 */
export async function fetchSoilGrids(
  lat: number,
  lon: number,
  deps: { cache: CacheLike | null; waitUntil: (promise: Promise<unknown>) => void },
): Promise<SoilGridsData | null> {
  const gridLat = lat.toFixed(1);
  const gridLon = lon.toFixed(1);
  const cacheKey = `${CACHE_HOST}/soilgrids/${CACHE_VERSION}/${gridLat}/${gridLon}`;

  const { cache } = deps;
  if (cache) {
    try {
      const hit = await cache.match(new Request(cacheKey));
      if (hit) {
        const cached = (await hit.json()) as SoilGridsData | null;
        return cached ?? null;
      }
    } catch {
      // 缓存读失败继续查上游
    }
  }

  /**
   * 上游失败/数据缺失时写负缓存：同一坐标在 TTL 内直接返回 null，
   * 不再每次都等满超时（上游不可达时整页响应会被拖慢十秒级）。
   */
  const putNegative = () => {
    if (!cache) return;
    try {
      const put = cache
        .put(
          new Request(cacheKey),
          new Response("null", {
            headers: {
              "content-type": "application/json; charset=utf-8",
              "cache-control": `public, max-age=${NEGATIVE_TTL_SECONDS}`,
            },
          }),
        )
        .catch((error: unknown) => {
          console.warn("[soilgrids] 写入负缓存失败:", error instanceof Error ? error.message : String(error));
        });
      deps.waitUntil(put);
    } catch {
      // 写缓存失败不致命
    }
  };

  const raw = await querySoilGrids(Number(gridLat), Number(gridLon));
  if (!raw) {
    putNegative();
    return null;
  }

  const data = buildSoilData(raw);
  if (!data) {
    putNegative();
    return null;
  }

  if (cache) {
    try {
      const body = JSON.stringify(data);
      const put = cache
        .put(
          new Request(cacheKey),
          new Response(body, {
            headers: {
              "content-type": "application/json; charset=utf-8",
              "cache-control": `public, max-age=${CACHE_TTL_SECONDS}`,
            },
          }),
        )
        .catch((error: unknown) => {
          console.warn("[soilgrids] 写入缓存失败:", error instanceof Error ? error.message : String(error));
        });
      deps.waitUntil(put);
    } catch {
      // 写缓存失败不致命
    }
  }
  return data;
}

/** 按属性并行查询（实测组合查询易 500，单属性稳定）。返回属性名 → 均值（原始刻度）。 */
async function querySoilGrids(
  lat: number,
  lon: number,
): Promise<Map<string, { mean: number; depth: string }> | null> {
  const properties = ["sand", "silt", "clay", "phh2o", "bdod", "soc"];
  const results = await Promise.all(
    properties.map(async (prop): Promise<[string, { mean: number; depth: string }] | null> => {
      const url = `${ENDPOINT}?lon=${lon}&lat=${lat}&property=${prop}&value=mean&depth=0-5cm`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      try {
        const init: RequestInit & { cf?: { cacheTtl: number } } = {
          signal: controller.signal,
          headers: { accept: "application/json" },
          cf: { cacheTtl: 86400 },
        };
        const response = await fetch(url, init);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const payload = (await response.json()) as { properties?: { layers?: SoilGridsLayer[] } };
        const layer = payload.properties?.layers?.[0];
        const first = layer?.depths?.[0];
        const mean = first?.values?.mean;
        if (typeof mean !== "number" || !Number.isFinite(mean)) return null;
        return [prop, { mean, depth: first?.label ?? "0-5cm" }];
      } catch {
        // 单属性失败按缺失处理；质地三要素缺失会让整体降级，其余仅少展示一项。
        return null;
      } finally {
        clearTimeout(timer);
      }
    }),
  );

  const map = new Map<string, { mean: number; depth: string }>();
  for (const item of results) if (item) map.set(item[0], item[1]);
  return map;
}

/** 原始刻度 → 常用单位并分类；缺质地三要素任一项即返回 null。 */
function buildSoilData(raw: Map<string, { mean: number; depth: string }>): SoilGridsData | null {
  const sand = raw.get("sand")?.mean;
  const silt = raw.get("silt")?.mean;
  const clay = raw.get("clay")?.mean;
  if (sand === undefined || silt === undefined || clay === undefined) return null;

  const texture = classifyTexture(sand / 10, silt / 10, clay / 10);
  const ph = raw.get("phh2o");
  const bdod = raw.get("bdod");
  const soc = raw.get("soc");

  return {
    sand: round(sand / 10, 1),
    silt: round(silt / 10, 1),
    clay: round(clay / 10, 1),
    ph: ph ? round(ph.mean / 10, 1) : null,
    bulkDensity: bdod ? round(bdod.mean / 100, 2) : null,
    organicMatter: soc ? round((soc.mean / 10) * 1.72, 1) : null,
    textureClass: texture.name,
    fieldCapacity: texture.fc,
    wiltingPoint: texture.pwp,
    depth: raw.get("sand")?.depth ?? "0-5cm",
  };
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
