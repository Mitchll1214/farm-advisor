/**
 * 农忙参谋 — 运行时配置读取（第 20 项）。
 *
 * 配置源：config/settings.json（独立于代码，改参数不用改逻辑）。
 * 加载策略：静态 import（esbuild 打包时内联，Workers 运行时无文件系统开销）；
 * 字段缺失或非法（非正数）时用 DEFAULTS 同名值兜底，配置写错不击垮服务。
 *
 * 播期表/熟制等省级行政数据不在这里：它们是结构化数据模块
 * （src/lib/regions.ts），带作物 id 一致性约束，见该文件头注释。
 */

import raw from "../../config/settings.json";

/** 各上游模块的可调参数（与 config/settings.json 同构）。 */
export interface AppSettings {
  advisory: { cacheTtlSeconds: number; staleWindowSeconds: number };
  alerts: { cacheTtlSeconds: number; requestTimeoutMs: number };
  agroReport: { cacheTtlSeconds: number; negativeTtlSeconds: number; requestTimeoutMs: number };
  airQuality: { cacheTtlSeconds: number; requestTimeoutMs: number };
  weather: { requestTimeoutMs: number; upstreamCacheTtlSeconds: number };
  crops: { cacheTtlSeconds: number };
  geocode: { cacheTtlSeconds: number; requestTimeoutMs: number };
  climatology: { cacheTtlSeconds: number; requestTimeoutMs: number };
  ensemble: {
    cacheTtlSeconds: number;
    negativeTtlSeconds: number;
    requestTimeoutMs: number;
    upstreamCacheTtlSeconds: number;
    previousTtlSeconds: number;
  };
  growthProxy: { cacheTtlSeconds: number; negativeTtlSeconds: number; requestTimeoutMs: number };
  soilGrids: { cacheTtlSeconds: number; negativeTtlSeconds: number; requestTimeoutMs: number };
  pestNews: { cacheTtlSeconds: number; requestTimeoutMs: number };
  marketPrice: { cacheTtlSeconds: number; requestTimeoutMs: number };
}

/** 与 config/settings.json 缺失字段对应的兜底值（即历史硬编码值）。 */
const DEFAULTS: AppSettings = {
  advisory: { cacheTtlSeconds: 3600, staleWindowSeconds: 5 * 3600 },
  alerts: { cacheTtlSeconds: 600, requestTimeoutMs: 6000 },
  agroReport: { cacheTtlSeconds: 3600, negativeTtlSeconds: 600, requestTimeoutMs: 8000 },
  airQuality: { cacheTtlSeconds: 600, requestTimeoutMs: 4500 },
  weather: { requestTimeoutMs: 8000, upstreamCacheTtlSeconds: 600 },
  crops: { cacheTtlSeconds: 86400 },
  geocode: { cacheTtlSeconds: 86400, requestTimeoutMs: 6000 },
  climatology: { cacheTtlSeconds: 30 * 86400, requestTimeoutMs: 8000 },
  ensemble: {
    cacheTtlSeconds: 2 * 3600,
    negativeTtlSeconds: 30 * 60,
    requestTimeoutMs: 10_000,
    upstreamCacheTtlSeconds: 900,
    previousTtlSeconds: 7 * 86400,
  },
  growthProxy: { cacheTtlSeconds: 30 * 86400, negativeTtlSeconds: 6 * 3600, requestTimeoutMs: 12_000 },
  soilGrids: { cacheTtlSeconds: 30 * 86400, negativeTtlSeconds: 6 * 3600, requestTimeoutMs: 8000 },
  pestNews: { cacheTtlSeconds: 2 * 3600, requestTimeoutMs: 8000 },
  marketPrice: { cacheTtlSeconds: 3600, requestTimeoutMs: 10_000 },
};

/** 取正数值；缺失/非法回退默认。 */
function positive(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** 用配置覆盖默认值，逐字段校验（配置文件损坏时整体回退默认）。 */
function merge(rawValue: unknown): AppSettings {
  const source = (rawValue && typeof rawValue === "object" ? rawValue : {}) as Record<string, unknown>;
  const result = structuredClone(DEFAULTS);
  for (const groupKey of Object.keys(result) as (keyof AppSettings)[]) {
    const group = source[groupKey];
    if (!group || typeof group !== "object") continue;
    const defaults = result[groupKey] as Record<string, number>;
    for (const field of Object.keys(defaults)) {
      const value = (group as Record<string, unknown>)[field];
      if (value !== undefined) defaults[field] = positive(value, defaults[field]);
    }
  }
  return result;
}

/** 全局单例：模块加载时解析一次。 */
export const settings: AppSettings = merge(raw);
