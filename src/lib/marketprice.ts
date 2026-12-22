/**
 * 农产品批发价格指数（第 16 项）—— 农业农村部信息中心 pfsc.agri.cn。
 *
 * 数据源：POST https://pfsc.agri.cn/price_portal/pi-info-day/getIndexByLevel
 * 实测要点（2026-12）：
 *   - 首页与多数路径对 bot UA 返回 403，**必须带完整浏览器 UA**；
 *   - 该接口 POST 空 body 即可返回当日全部层级指数（200 指数、粮油/菜篮子、
 *     畜产/水产/水果等三级），含 nextRecordValue（上期值，可算环比）；
 *   - 日期参数（publishDate/startDate）实测不生效：只返回当日口径，
 *     **历史走势无法从该接口取** —— 品种级 getMarketReportPriceChart 返回
 *     加密字符串（520KB 不可解析）。因此本模块只给「当日指数与环比」，
 *     前端标注口径限制，不冒充"走势"。
 *
 * 缓存：全国级 1 小时（价格指数每日更新一次）。
 * 降级：抓取失败返回 error 非空对象（前端显示「没查到」）。
 */

import type { CacheLike } from "./http";
import type { MarketBundle, PriceIndexItem } from "./types";
import { settings } from "./config";

export type { MarketBundle, PriceIndexItem };

const ENDPOINT = "https://pfsc.agri.cn/price_portal/pi-info-day/getIndexByLevel";
const CACHE_HOST = "https://advisory.internal";
const CACHE_VERSION = "market1";
/** 指数每日更新一次；时长见 config/settings.json（marketPrice）。 */
const CACHE_TTL_SECONDS = settings.marketPrice.cacheTtlSeconds;
const REQUEST_TIMEOUT_MS = settings.marketPrice.requestTimeoutMs;
/** 完整浏览器 UA：bot UA 会被 pfsc 的 WAF 拦成 403。 */
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

interface Deps {
  cache: CacheLike | null;
  waitUntil: (promise: Promise<unknown>) => void;
}

/** 取当日批发价格指数（各层级）；失败返回带 error 的对象。 */
export async function fetchMarketIndices(deps: Deps): Promise<MarketBundle> {
  const cacheKey = `${CACHE_HOST}/market/${CACHE_VERSION}/indices`;
  const { cache } = deps;

  if (cache) {
    try {
      const hit = await cache.match(new Request(cacheKey));
      if (hit) {
        const body = (await hit.json()) as MarketBundle | null;
        if (body && typeof body === "object" && Array.isArray(body.items)) return body;
      }
    } catch {
      // 缓存读失败继续抓上游
    }
  }

  const fetched = await fetchIndices();
  if (fetched) {
    if (cache) {
      try {
        const put = cache
          .put(
            new Request(cacheKey),
            new Response(JSON.stringify(fetched), {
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
    return fetched;
  }

  // 失败：尝试读旧缓存兜底（24 小时内的旧指数仍有参考价值，标注旧时间）。
  if (cache) {
    try {
      const hit = await cache.match(new Request(cacheKey));
      if (hit) {
        const body = (await hit.json()) as MarketBundle | null;
        if (body && Array.isArray(body.items)) {
          return {
            ...body,
            note: `${body.note}（上游暂时不可用，以上为缓存数据）`,
            error: "价格指数接口暂时不可用，已返回最近一次缓存",
          };
        }
      }
    } catch {
      // 旧缓存也不可用
    }
  }

  return {
    source: "农业农村部信息中心（pfsc.agri.cn）",
    headline: null,
    items: [],
    note: "品种级历史走势无公开接口，仅提供当日指数与环比。",
    fetchedAt: new Date().toISOString(),
    error: "价格指数接口暂时不可用",
  };
}

/** 拉指数并解析三层结构。 */
async function fetchIndices(): Promise<MarketBundle | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(ENDPOINT, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "content-type": "application/json;charset=UTF-8",
        accept: "application/json",
        "user-agent": BROWSER_UA,
      },
      body: "{}",
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as unknown;
    if (!payload || typeof payload !== "object") return null;
    const v = payload as Record<string, unknown>;
    const content = v.content;
    if (!Array.isArray(content) || content.length === 0) return null;

    const all: PriceIndexItem[] = [];
    for (const group of content) {
      if (!Array.isArray(group)) continue;
      for (const raw of group) {
        if (!raw || typeof raw !== "object") continue;
        const item = raw as Record<string, unknown>;
        const name = typeof item.indexName === "string" ? item.indexName.trim() : "";
        if (!name) continue;
        const value = typeof item.indexValue === "number" && Number.isFinite(item.indexValue) ? round(item.indexValue, 2) : null;
        const previous =
          typeof item.nextRecordValue === "number" && Number.isFinite(item.nextRecordValue) ? round(item.nextRecordValue, 2) : null;
        const date = typeof item.publishDate === "string" ? normalizeDate(item.publishDate) : null;
        all.push({ name, value, previous, date });
      }
    }
    if (all.length === 0) return null;

    const headline = all.find((it) => it.name.includes("200指数")) ?? null;
    const items = all.filter((it) => it !== headline);

    return {
      source: "农业农村部信息中心（pfsc.agri.cn）",
      headline,
      items,
      note: "品种级批发价历史走势无公开接口（本站仅取当日指数与环比）；批发价与田头价存在流通差价，成本收益参考需结合当地实际。",
      fetchedAt: new Date().toISOString(),
      error: null,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** "2026-12-22 00:00:00" → "2026-12-22"。 */
function normalizeDate(raw: string): string | null {
  const m = /(\d{4})-(\d{2})-(\d{2})/.exec(raw);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
