/**
 * 病虫实测情报（第 14 项）—— 全国农技中心（natesc.agri.cn）公开病虫情报。
 *
 * 数据源：https://natesc.agri.cn/NEWS/GetScrollNewsList?top=N（XHR 接口，免密钥）。
 * 实测要点（2026-12）：
 *   - 必须走 **https**（http 会被 WAF 拦成 400 "plain HTTP to HTTPS port"）；
 *   - / 与 /news/list 等页面路径返回 403，仅 XHR 接口可用；
 *   - 标题字段是 FullHead（不是 Title），日期是 ReleaseTimeString / CreateDateString；
 *   - top 上限实测 50 正常；接口不按栏目过滤，病虫条目靠关键词筛。
 *
 * 口径说明（与用户需求第 14 项的冲突，已在审计阶段说明）：
 *   全国农技中心的病虫情报是**全国级**发布，没有按省份过滤的接口；
 *   省级植保站情报分散在各站官网、无统一接口。因此本模块给出全国级
 *   病虫情报列表，并按用户所选省份的**主栽作物**给条目加作物关联标签
 *   （例如小麦条锈病情报 → 河南用户看到「关联作物：小麦」），前端标注口径。
 *   病虫害风险卡片（本地气象反推）与本块（官方实发情报）分开展示。
 *
 * 缓存：全国级 2 小时（情报发布频率约每周数条）。
 * 降级：抓取失败返回 error 非空的对象（前端显示「没查到」而不是「无情报」）。
 */

import type { CacheLike } from "./http";
import type { PestBundle, PestNews } from "./types";
import { settings } from "./config";

export type { PestBundle, PestNews };

const ENDPOINT = "https://natesc.agri.cn/NEWS/GetScrollNewsList";
const SITE_BASE = "https://natesc.agri.cn";
const CACHE_HOST = "https://advisory.internal";
const CACHE_VERSION = "pest1";
/** 情报发布频率约每周数条；时长见 config/settings.json（pestNews）。 */
const CACHE_TTL_SECONDS = settings.pestNews.cacheTtlSeconds;
const REQUEST_TIMEOUT_MS = settings.pestNews.requestTimeoutMs;
/** 拉取条数：top=50 已覆盖近 1–2 个月滚动新闻。 */
const FETCH_TOP = 50;
/** 页面最多展示几条病虫情报。 */
const MAX_ITEMS = 6;
/** 病虫关键词：标题或分类命中即视为病虫情报。 */
const PEST_KEYWORDS =
  /病虫|蝗|螟|锈病|蚜|飞虱|贪夜|粘虫|草地贪|稻瘟|纹枯|白粉|赤霉|灰飞虱|麦蚜|棉铃|红蜘蛛|鼠害|检疫性有害|植保|测报|防治技术|防控/i;
/** 作物名提取：用于给条目打「关联作物」标签。 */
const CROP_WORDS: { word: RegExp; name: string }[] = [
  { word: /小麦|条锈|赤霉|麦蚜|纹枯(?=病)/, name: "小麦" },
  { word: /水稻|稻瘟|稻飞虱|二化螟|三化螟|稻纵/, name: "水稻" },
  { word: /玉米|草地贪夜|粘虫/, name: "玉米" },
  { word: /大豆|豆天蛾|食心虫/, name: "大豆" },
  { word: /棉(花|铃)|棉蚜|红蜘蛛/, name: "棉花" },
  { word: /油菜|菌核/, name: "油菜" },
  { word: /花生|蛴螬/, name: "花生" },
  { word: /马铃薯|晚疫(?=病)/, name: "马铃薯" },
  { word: /蔬菜|黄瓜霜|番茄|设施/, name: "设施蔬菜" },
  { word: /果园|苹果|柑橘|葡萄|梨/, name: "果园" },
];

interface Deps {
  cache: CacheLike | null;
  waitUntil: (promise: Promise<unknown>) => void;
}

/**
 * 取病虫情报列表；带主栽作物关联标签（标签依赖请求者的省份，全国级列表本身缓存）。
 * 返回 null 仅当缓存与上游都完全失败。
 */
export async function fetchPestNews(
  provinceMainCrops: string[],
  deps: Deps,
): Promise<PestBundle | null> {
  const cacheKey = `${CACHE_HOST}/pest/${CACHE_VERSION}/list`;
  const { cache } = deps;

  let items: PestNews[] | null = null;
  let error: string | null = null;

  if (cache) {
    try {
      const hit = await cache.match(new Request(cacheKey));
      if (hit) {
        const body = (await hit.json()) as { items: PestNews[] } | null;
        if (body && Array.isArray(body.items)) items = body.items;
      }
    } catch {
      // 缓存读失败继续抓上游
    }
  }

  if (items === null) {
    const fetched = await fetchList();
    if (fetched) {
      items = fetched;
      if (cache) {
        try {
          const put = cache
            .put(
              new Request(cacheKey),
              new Response(JSON.stringify({ items }), {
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
    } else {
      error = "全国农技中心情报接口暂时不可用";
      // 失败时读旧缓存兜底（延长 24 小时内的旧数据可用）
      if (cache) {
        try {
          const hit = await cache.match(new Request(cacheKey));
          if (hit) {
            const body = (await hit.json()) as { items: PestNews[] } | null;
            if (body && Array.isArray(body.items)) {
              items = body.items;
              error = null;
            }
          }
        } catch {
          // 旧缓存也不可用
        }
      }
    }
  }

  if (items === null) {
    return { source: "全国农技中心病虫情报（natesc.agri.cn）", items: [], fetchedAt: new Date().toISOString(), error };
  }

  // 全国级列表 + 按省份主栽作物打关联标签（请求者相关，不入缓存）。
  const tagged = items.map((item) => ({
    ...item,
    cropTag: matchCropTag(item.title, provinceMainCrops),
  }));

  return {
    source: "全国农技中心病虫情报（natesc.agri.cn）",
    items: tagged,
    fetchedAt: new Date().toISOString(),
    error: null,
  };
}

/** 拉滚动新闻并筛病虫条目。 */
async function fetchList(): Promise<PestNews[] | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${ENDPOINT}?top=${FETCH_TOP}`, {
      signal: controller.signal,
      headers: { accept: "application/json" },
      redirect: "follow",
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as unknown;
    if (!Array.isArray(payload)) return null;

    const news: PestNews[] = [];
    for (const raw of payload) {
      if (!raw || typeof raw !== "object") continue;
      const v = raw as Record<string, unknown>;
      const title = typeof v.FullHead === "string" ? v.FullHead.trim() : "";
      if (!title) continue;
      const category = typeof v.Category === "string" ? v.Category : null;
      const haystack = `${title} ${category ?? ""}`;
      if (!PEST_KEYWORDS.test(haystack)) continue;
      const date = normalizeDate(
        typeof v.ReleaseTimeString === "string" ? v.ReleaseTimeString : typeof v.CreateDateString === "string" ? v.CreateDateString : null,
      );
      const id = typeof v.NewsId === "string" ? v.NewsId : "";
      const url = id
        ? `${SITE_BASE}/NEWS/Detail?newsId=${id}`
        : SITE_BASE;
      news.push({ title, date, cropTag: null, url, category });
    }
    return news.slice(0, MAX_ITEMS);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 日期归一为 YYYY-MM-DD（接口可能是 "2026-12-22 08:00" 或 ISO）。 */
function normalizeDate(raw: string | null): string | null {
  if (!raw) return null;
  const m = /(\d{4})-(\d{2})-(\d{2})/.exec(raw);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

/** 标题与省份主栽作物匹配：命中给标签（如「关联作物：小麦」）。 */
function matchCropTag(title: string, provinceMainCrops: string[]): string | null {
  const hitCrops = CROP_WORDS.filter(({ word, name }) => word.test(title)).map(({ name }) => name);
  if (hitCrops.length === 0) return null;
  // 优先命中用户省份主栽作物的那个标签（对农户更有行动指向）。
  const prioritized = hitCrops.find((name) => provinceMainCrops.includes(name)) ?? hitCrops[0];
  return prioritized;
}
