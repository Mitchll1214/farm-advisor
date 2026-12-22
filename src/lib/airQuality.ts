import type { AirQualityData } from "./types";
import { settings } from "./config";

const ENDPOINT = "https://air-quality-api.open-meteo.com/v1/air-quality";
const TIMEOUT_MS = settings.airQuality.requestTimeoutMs;
const CACHE_TTL = settings.airQuality.cacheTtlSeconds;

/** Open-Meteo 空气质量模式数据；独立请求，失败不会影响天气/建议主链路。 */
export async function fetchAirQuality(latitude: number, longitude: number): Promise<AirQualityData> {
  const fetchedAt = new Date().toISOString();
  const params = new URLSearchParams({
    latitude: latitude.toFixed(4),
    longitude: longitude.toFixed(4),
    timezone: "auto",
    current: "european_aqi,us_aqi,pm2_5,pm10,ozone,nitrogen_dioxide",
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const init: RequestInit & { cf?: { cacheTtl: number } } = {
      signal: controller.signal,
      headers: { accept: "application/json" },
      cf: { cacheTtl: CACHE_TTL },
    };
    const response = await fetch(`${ENDPOINT}?${params}`, init);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload: unknown = await response.json();
    if (!payload || typeof payload !== "object") throw new Error("响应格式无效");
    const root = payload as Record<string, unknown>;
    const current = root.current && typeof root.current === "object"
      ? (root.current as Record<string, unknown>)
      : {};
    const num = (key: string): number | null => {
      const value = current[key];
      return typeof value === "number" && Number.isFinite(value) ? value : null;
    };
    return {
      source: "Open-Meteo Air Quality API",
      fetchedAt,
      time: typeof current.time === "string" ? current.time : null,
      europeanAqi: num("european_aqi"),
      usAqi: num("us_aqi"),
      pm25: num("pm2_5"),
      pm10: num("pm10"),
      ozone: num("ozone"),
      nitrogenDioxide: num("nitrogen_dioxide"),
      error: null,
    };
  } catch (error) {
    return {
      source: "Open-Meteo Air Quality API",
      fetchedAt,
      time: null,
      europeanAqi: null,
      usAqi: null,
      pm25: null,
      pm10: null,
      ozone: null,
      nitrogenDioxide: null,
      error: error instanceof Error ? error.message : "空气质量数据暂不可用",
    };
  } finally {
    clearTimeout(timer);
  }
}
