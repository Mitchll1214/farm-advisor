/**
 * 农业气象专报（第 13 项）—— 中央气象台最新一期全国农业气象专报。
 *
 * 数据源：http://www.nmc.cn/publish/crop/index.htm
 *   - 该页本身即最新一期《全国农业气象影响预报与评估》全文；
 *   - 页面 GBK/UTF-8 混编风险低（实测 utf8 解码正常），正文在 <div id=text> 内，
 *     结构：<div class=title>标题</div><div class=author>预报：… 签发：… 2026 年 12 月 21 日</div>
 *   - 相关产品（10cm 墒情图、周报、月报）在 /rest/relevant/544 JSON 接口，
 *     title/link/time 三个字段，link 为站内相对路径。
 *
 * 口径说明（与用户需求第 13 项的冲突，已在审计阶段说明）：
 *   中央气象台农业气象专报是**全国级**产品，没有按区县过滤的版本；
 *   按用户所选区县的过滤由已有的省级预警信号（alerts.ts）承担，
 *   本模块提供全国专报 + 相关产品入口，页面标注口径。
 *
 * 缓存：全国级与坐标无关，TTL 1 小时（专报约每周更新，但留出快速重试空间）。
 * 降级：抓取失败返回 error 非空的对象（前端显示「没查到」而不是「无专报」）。
 */

import type { CacheLike } from "./http";
import type { AgroReport } from "./types";
import { settings } from "./config";

export type { AgroReport };

const REPORT_URL = "http://www.nmc.cn/publish/crop/index.htm";
const RELEVANT_URL = "http://www.nmc.cn/rest/relevant/544";
const SITE_BASE = "http://www.nmc.cn";
const CACHE_HOST = "https://advisory.internal";
const CACHE_VERSION = "agroreport1";
/** 专报约每周更新；缓存时长见 config/settings.json（agroReport）。 */
const CACHE_TTL_SECONDS = settings.agroReport.cacheTtlSeconds;
const NEGATIVE_TTL_SECONDS = settings.agroReport.negativeTtlSeconds;
const REQUEST_TIMEOUT_MS = settings.agroReport.requestTimeoutMs;
/** 摘要长度上限（字符）。 */
const SUMMARY_MAX_CHARS = 160;
/** 相关产品最多取几条。 */
const MAX_PRODUCTS = 6;

interface Deps {
  cache: CacheLike | null;
  waitUntil: (promise: Promise<unknown>) => void;
}

/** 取最新农业气象专报；返回 null 仅当缓存与上游都无法给出可用结构。 */
export async function fetchAgroReport(deps: Deps): Promise<AgroReport | null> {
  const cacheKey = `${CACHE_HOST}/agroreport/${CACHE_VERSION}`;
  const { cache } = deps;

  if (cache) {
    try {
      const hit = await cache.match(new Request(cacheKey));
      if (hit) {
        const body = await hit.json();
        if (isAgroReport(body)) return body;
      }
    } catch {
      // 缓存读失败继续抓上游
    }
  }

  const report = await scrapeReport();
  if (cache && report) {
    try {
      const put = cache
        .put(
          new Request(cacheKey),
          new Response(JSON.stringify(report), {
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
  return report;
}

/** 并行抓专报页与相关产品列表。 */
async function scrapeReport(): Promise<AgroReport | null> {
  const [reportResult, products] = await Promise.all([
    fetchPage(REPORT_URL),
    fetchProducts(),
  ]);
  if (!reportResult) return null;

  const { text } = reportResult;
  const title = extractTag(text, "title") ?? "全国农业气象影响预报与评估";
  const authorLine = extractTag(text, "author");
  const issueDate = authorLine ? extractDate(authorLine) : null;
  const summary = extractSummary(text);

  return {
    title: title.trim(),
    issueDate: issueDate ? issueDate.trim() : authorLine ? authorLine.trim().slice(-20) : null,
    summary,
    url: REPORT_URL,
    products,
    source: "中央气象台农业气象专报（www.nmc.cn）",
    fetchedAt: new Date().toISOString(),
    error: null,
  };
}

/** 抓页面 HTML（超时/非 200 返回 null）。 */
async function fetchPage(url: string): Promise<{ text: string } | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        accept: "text/html,application/xhtml+xml",
        // nmc.cn 对无 UA 请求可能返回简化页，带常规浏览器 UA。
        "user-agent": "Mozilla/5.0 (compatible; FarmAdvisorBot/1.0; +https://farm-advisor.pages.dev)",
      },
      redirect: "follow",
    });
    if (!response.ok) return null;
    const text = await response.text();
    return { text };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 抓相关产品列表（10cm 墒情图、周报、月报等）。 */
async function fetchProducts(): Promise<{ title: string; url: string; time: string | null }[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(RELEVANT_URL, {
      signal: controller.signal,
      headers: {
        accept: "application/json",
        // 实测：node/workerd 默认 UA 会被 nmc.cn 拒为 HTML 404 页，必须带 UA。
        "user-agent": "Mozilla/5.0 (compatible; FarmAdvisorBot/1.0; +https://farm-advisor.pages.dev)",
      },
    });
    if (!response.ok) return [];
    const payload = (await response.json()) as unknown;
    if (!Array.isArray(payload)) return [];
    const products: { title: string; url: string; time: string | null }[] = [];
    for (const item of payload.slice(0, MAX_PRODUCTS)) {
      if (!item || typeof item !== "object") continue;
      const v = item as Record<string, unknown>;
      const title = typeof v.title === "string" ? v.title : "";
      const link = typeof v.link === "string" ? v.link : "";
      if (!title || !link) continue;
      const url = link.startsWith("http") ? link : `${SITE_BASE}${link}`;
      const time = typeof v.time === "string" ? v.time : null;
      products.push({ title, url, time });
    }
    return products;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/** 提取 <div class=title|author>xxx</div> 的内容（nmc.cn 页面属性值可不加引号）。 */
function extractTag(text: string, className: string): string | null {
  const re = new RegExp(`<div[^>]*class=["']?${className}["']?[^>]*>([\\s\\S]{2,300}?)</div>`, "i");
  const match = re.exec(text);
  if (!match) return null;
  return match[1]
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** 从 author 行提取签发日期（形如 "2026 年 12 月 21 日"）。 */
function extractDate(authorLine: string): string | null {
  const match = /(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/.exec(authorLine);
  if (!match) return null;
  return `${match[1]} 年 ${match[2]} 月 ${match[3]} 日`;
}

/** 提取正文摘要：<div id=text> 内去掉标签后的前 N 个字符。 */
function extractSummary(text: string): string | null {
  const start = text.indexOf('<div id=text');
  if (start < 0) return null;
  const seg = text.slice(start, start + 20_000);
  const writing = /<div[^>]*class=["']?writing["']?[^>]*>([\s\S]*?)<\/div>/i.exec(seg);
  const body = writing ? writing[1] : seg;
  const plain = body
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&[a-z]+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!plain) return null;
  return plain.slice(0, SUMMARY_MAX_CHARS) + (plain.length > SUMMARY_MAX_CHARS ? "…" : "");
}

function isAgroReport(value: unknown): value is AgroReport {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return typeof v.url === "string" && Array.isArray(v.products) && typeof v.source === "string";
}
