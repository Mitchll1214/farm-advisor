/**
 * GET /api/advisony —— 农忙参谋的核心接口。
 *
 * 流程：读取 request.cf 的 IP 粗定位（或 query 中手动指定的坐标）
 *   → 识别省级地区档案（regionCode 优先，其次省名）
 *   → 按地区 + 当前月份自动选取当季作物（用户显式传 crop 时以用户为准）
 *   → 用地区土壤参数覆盖作物档案 → 查 Cache API（1 小时，SWR：过期先返旧再后台刷新）
 *   → 拉取 Open-Meteo 数据 → 跑 src/decision 的决策模块
 *   → 返回中文建议卡片 JSON，并写回缓存。
 *
 * 缓存体的设计要点：**只缓存与请求者无关的内容**（气象派生的卡片与摘要）。
 * 定位结果（城市名、经纬度、来源）在每次请求里按当前请求者重新组装。
 * 否则同一坐标格网内的用户会共享同一个缓存条目，后到的用户会看到别人的
 * IP 定位城市名与坐标 —— 既是可见的错误，也是不必要的定位信息泄漏。
 * 地区与作物选取结果与坐标格网一一对应（key 里已含省码与 auto/fixed 维度），
 * 因此可以随缓存体一起缓存。
 *
 * 降级策略：
 *   - 定位失败    → ok:false, code=locate_failed, fallback=true（前端引导手动选城市）
 *   - 未识别省份   → 不报错：按通用大田作物 + 作物档案全国经验值计算，并在 notices 里说明
 *   - 上游数据源失败 → 降级返回旧缓存并在响应中标注 degraded（无任何缓存时才 ok:false）
 *   - 缓存不可用   → 直接跳过缓存，请求照常返回
 */

import { buildCurrentConditions, buildDailyForecast, generateAdvisory } from "../../src/decision/index";
import { computePhenology } from "../../src/lib/agro";
import { CROPS, resolveCrop } from "../../src/lib/crops";
import { applyRegion, matchRegion, rainFactorOf, recommendCrops, seasonForCrop } from "../../src/lib/regions";
import { reverseRegion } from "../../src/lib/reverseGeo";
import type { CacheLike, PagesContext } from "../../src/lib/http";
import { getDefaultCache, jsonResponse, parseCoord, readCfGeo, sanitizeText } from "../../src/lib/http";
import { fetchWeather, WeatherError } from "../../src/lib/openmeteo";
import { settings } from "../../src/lib/config";
import { fetchAirQuality } from "../../src/lib/airQuality";
import { fetchAlerts } from "../../src/lib/alerts";
import { fetchSoilGrids } from "../../src/lib/soilgrids";
import { climateAnomaly, fetchClimatology, type ClimateAnomaly } from "../../src/lib/climatology";
import { fetchForecastConfidence, writePreviousSnapshot, type ForecastConfidence } from "../../src/lib/ensemble";
import { fetchGrowthProxy, type GrowthProxy } from "../../src/lib/growthproxy";
import { fetchAgroReport, type AgroReport } from "../../src/lib/agroreport";
import { fetchPestNews, type PestBundle } from "../../src/lib/pestnews";
import { buildFarmStat, type FarmStatBundle } from "../../src/lib/farmstats";
import { fetchMarketIndices, type MarketBundle } from "../../src/lib/marketprice";
import { buildAgriInput, buildCropEconomy, type AgriInputBundle, type CropEconomyBundle } from "../../src/lib/agriinput";
import type {
  AdviceCard,
  AdvisoryErrorCode,
  AdvisoryFailure,
  AdvisorySummary,
  AdvisorySuccess,
  AlertBundle,
  AirQualityData,
  CropProfile,
  CropSelection,
  CurrentConditions,
  DailyForecastDay,
  RegionInfo,
  RegionProfile,
  ResolvedLocation,
  SeasonWindow,
  SoilFacts,
} from "../../src/lib/types";
import { round } from "../../src/lib/util";

/** 缓存版本：调整响应结构或决策逻辑时递增，即可让旧缓存立即失效。 */
const CACHE_VERSION = "v16";
/** 新鲜期与旧数据服务窗口见 config/settings.json（advisory 组）。 */
const CACHE_TTL_SECONDS = settings.advisory.cacheTtlSeconds;
/**
 * 旧数据可继续服务的窗口（stale-while-revalidate）。
 * 写缓存时按 TTL + 窗口设置 max-age，新鲜度由应用层按 generatedAt 判断：
 * 超过 TTL 的条目仍能从 Cache API 读出，先返回给用户（STALE），再后台刷新覆盖。
 */
const STALE_WINDOW_SECONDS = settings.advisory.staleWindowSeconds;
/** 仅用于 Cache API 的内部 key，不对外暴露。 */
const CACHE_HOST = "https://advisony.internal";
/** IP 定位的响应只允许浏览器短时缓存；同时显式禁止 CDN 按 URL 缓存。 */
const IP_CLIENT_MAX_AGE = 300;
const WEATHER_SOURCE = "Open-Meteo";
/** 自动选取作物时最多回传几个备选。 */
const MAX_ALTERNATIVES = 3;

/** 缓存体：不含任何请求者相关信息。 */
interface CachedAdvisony {
  generatedAt: string;
  crop: { id: string; name: string };
  /** 地块时区，由坐标决定，与请求者无关。 */
  timezone: string;
  /** 参考点海拔 m，由坐标决定；缺失为 null。 */
  elevation: number | null;
  /** 变量完整度，由上游响应决定，与请求者无关。 */
  variableTier: "full" | "extended" | "core";
  /** 本次实际请求的变量清单，与请求者无关；用于页面「数据来源」核对。 */
  requestedVariables: { hourly: string[]; daily: string[] };
  /** 省级地区口径；未识别到省份时为 null。 */
  region: RegionInfo | null;
  /** 作物选取依据（自动或手动）。 */
  selection: CropSelection | null;
  current: CurrentConditions;
  /** 未来逐日预报（逐日只与坐标、作物有关）。 */
  forecast: DailyForecastDay[];
  /** 坐标点土壤参数（SoilGrids）；由坐标决定，随缓存体走；不可用为 null。 */
  soilFacts: SoilFacts | null;
  /** 气候常年值与距平（ERA5 近 30 年同期）；由坐标与日期决定；不可用为 null。 */
  climate: ClimateAnomaly | null;
  /** 预报可信度（集合分歧 + 版本对比）；由坐标决定；不可用为 null。 */
  confidence: ForecastConfidence | null;
  /** 卫星长势气象代理（同期积温/降水对比）；由坐标/日期/作物决定；不可用为 null。 */
  growth: GrowthProxy | null;
  summary: AdvisorySummary;
  cards: AdviceCard[];
  notices: string[];
}

/** 与请求者相关、因此不进缓存的定位部分。 */
type LocationBase = Omit<ResolvedLocation, "timezone">;

export async function onRequestGet(context: PagesContext): Promise<Response> {
  const { request } = context;

  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return failure("bad_request", "请求地址不合法。", false);
  }
  const params = url.searchParams;

  // 1. 定位：query 参数优先（手动切换城市或浏览器本机定位），否则用 Cloudflare 的 IP 粗定位。
  const queryLat = parseCoord(params.get("lat"), -90, 90);
  const queryLon = parseCoord(params.get("lon"), -180, 180);
  const manual = queryLat !== null && queryLon !== null;
  /** 浏览器本机定位：坐标来自设备（精度远高于 IP），行政区仍借用网络定位的省份兜底。 */
  const device = manual && sanitizeText(params.get("src"), 12).toLowerCase() === "device";
  const cf = readCfGeo(request);

  const lat = manual ? queryLat : parseCoord(cf.latitude, -90, 90);
  const lon = manual ? queryLon : parseCoord(cf.longitude, -180, 180);

  if (lat === null || lon === null) {
    return failure("locate_failed", "无法根据网络位置判断你所在的地区，请手动选择城市。", true);
  }

  const queryCity = sanitizeText(params.get("city"), 40);
  const queryRegion = sanitizeText(params.get("region"), 40);
  const cfCity = sanitizeText(cf.city, 40);
  const cfRegion = sanitizeText(cf.region, 40);

  // 2. 地区：手动地名 > IP 行政区（仅网络定位时可信）> 坐标反查。
  //    本机定位与手动坐标的省份**不能**取自 IP —— 设备位置与网络出口经常不同省
  //    （代理、蜂窝网络、企业出口），这正是"坐标对、地区错"的根因。
  //    先解析地区：反查会返回市/县级地名，作为页面上的"数据参考地"。
  const cache = getDefaultCache();
  const resolvedRegion = await resolveRegion({
    queryRegion,
    cfRegionCode: cf.regionCode,
    cfCity,
    cfRegion,
    manual,
    lat,
    lon,
    cache,
    waitUntil: (promise) => context.waitUntil(promise),
  });
  const regionProfile: RegionProfile | null = resolvedRegion?.profile ?? null;
  const referencePlace = resolvedRegion?.placeName ?? "";
  const dateParts = localDateParts(lon, regionProfile);
  const month = dateParts.month;

  // 3. 定位展示：地名优先用（手选 / 反查 / 网络定位）得到的参考地。
  //    本机定位若既没有手选地名、也没反查出地名，就如实显示"本机定位"，
  //    不拿网络定位的城市名冒充 —— 否则用户会以为建议是按那个城市算的。
  const city = queryCity || referencePlace || (device ? "本机定位" : cfCity || cfRegion || "当前位置");
  const displayRegion = queryRegion || (device ? "" : cfRegion);

  const locationBase: LocationBase = {
    name: city,
    region: displayRegion,
    lat: round(lat, 4),
    lon: round(lon, 4),
    source: manual ? (device ? "device" : "manual") : "ip",
  };

  // 3. 作物：默认按地区当季自动选取；显式传 crop 时以用户选择为准。
  //    播种日期优先用 query 中的 sowing（用户手动输入），否则按地区季节窗口估算。
  const requestedCrop = sanitizeText(params.get("crop"), 24).toLowerCase();
  const auto = requestedCrop === "" || requestedCrop === "auto";
  const querySowing = sanitizeText(params.get("sowing"), 10);
  const userSowing = parseSowingDate(querySowing, dateParts.date);
  const { crop, selection, sowingDate, sowingSource } = resolveCropForRequest({
    auto,
    requestedCrop,
    regionProfile,
    month,
    today: dateParts.date,
    userSowing,
  });

  const force = params.get("force") === "1";

  // 客户端缓存指令：手动坐标在 URL 里，可被 CDN 按 URL 缓存；
  // IP 定位的 URL 对所有用户都一样，必须阻止 CDN 缓存，否则不同地区会串味。
  const clientHeaders: Record<string, string> = manual
    ? { "cache-control": `public, max-age=${CACHE_TTL_SECONDS}` }
    : {
        "cache-control": `private, max-age=${IP_CLIENT_MAX_AGE}`,
        "CDN-Cache-Control": "no-store",
      };

  const regionInfo = buildRegionInfo(regionProfile, resolvedRegion?.matchedBy, referencePlace);

  // 官方预警信号：与气象取数并行启动，不拖慢首屏。
  // 分级依赖请求者的「数据参考地」，因此不进主缓存体（alerts.ts 内部另有省级缓存）。
  const alertPlace = referencePlace || (device ? "" : cfCity || cfRegion);
  const alertsPromise = fetchAlerts({
    region: regionProfile,
    placeName: alertPlace,
    cache,
    waitUntil: (promise) => context.waitUntil(promise),
  });
  // 第 13 项：农业气象专报（中央气象台全国级最新一期），与预警同模式：
  // 不进主缓存体，模块内部自有 1 小时缓存；失败不致命（null 不展示该块）。
  const reportPromise = fetchAgroReport({
    cache,
    waitUntil: (promise) => context.waitUntil(promise),
  }).catch(() => null);
  // 第 14 项：病虫情报（全国农技中心）。全国级列表由模块内缓存（2 小时），
  // 作物关联标签依赖请求者的省份主栽作物，因此不进主缓存体。
  const pestPromise = regionProfile
    ? fetchPestNews(
        regionProfile.seasons.flatMap((season) =>
          season.months.includes(month) ? season.crops.map((id) => cropNameOf(id)) : [],
        ),
        { cache, waitUntil: (promise) => context.waitUntil(promise) },
      )
    : null;
  // 第 15 项：各省农情与产量（静态口径，国家统计局公开数据整理）。请求者相关。
  const farmStat = buildFarmStat(regionProfile?.short ?? null, month);
  // 第 16 项：农产品批发价格指数（pfsc.agri.cn，全国级当日指数与环比）。
  // 与专报同模式：模块内 1 小时缓存，不进主缓存体；失败返回带 error 的对象。
  const marketPromise = fetchMarketIndices({
    cache,
    waitUntil: (promise) => context.waitUntil(promise),
  }).catch(() => null);
  // 第 17 项：农资参考价与补贴政策（静态公示，按省份筛选）。请求者相关。
  const agriInput = buildAgriInput(regionProfile?.short ?? null);
  // 第 16 项后半：所选作物的成本收益静态参考（全国平均量级）。请求者相关。
  const cropEconomy = buildCropEconomy(crop.id, crop.name);
  // 空气质量是独立公共参考数据；与主气象请求并行，失败时由客户端返回 error，不阻断主建议。
  const airQualityPromise = fetchAirQuality(lat, lon);

  // 4. 缓存：同一坐标格网（2 位小数）+ 同一作物 + 同一地区 + 同一选取方式 + 同一播种日期。
  //    key 不含时间桶：新鲜度按缓存体的 generatedAt 判断，支持 SWR（过期先返旧、后台再刷新）。
  const cropMode = auto ? "auto" : "fixed";
  const regionKey = regionProfile ? regionProfile.code : "none";
  const sowingKey = sowingDate ?? "none";
  const cacheKey = `${CACHE_HOST}/${CACHE_VERSION}/${crop.id}/${cropMode}/${regionKey}/${locationBase.source}/${lat.toFixed(2)}/${lon.toFixed(2)}/${sowingKey}`;

  /** 取数 + 物候 + 决策，构建可缓存体。上游失败时返回 { error }，不抛出。 */
  const buildBundle = async (): Promise<
    { bundle: CachedAdvisony; location: ResolvedLocation } | { error: string }
  > => {
    // 取数：有播种日期时需要覆盖播种以来的积温窗口，Open-Meteo past_days 上限 92 天。
    // 土壤参数（SoilGrids，30 天缓存）与气象并行取：土壤查询慢（上游在欧洲），
    // 但失败不致命 —— 回落地区/作物档案的经验值（原口径）。
    const weatherPromise = fetchWeather(lat, lon, { pastDays: sowingDate ? 92 : 14 });
    const soilPromise = fetchSoilGrids(lat, lon, {
      cache,
      waitUntil: (promise) => context.waitUntil(promise),
    });
    // 第 10 项：气候常年值（ERA5 近 30 年同期）与气象/土壤并行取。
    // 自带 MM-DD + 0.1° 网格缓存（30 天），只在首次或换季时真正打上游；
    // 失败不致命——返回 null 时前端不展示距平块。
    const climatePromise = fetchClimatology(lat, lon, dateParts.date, {
      cache,
      waitUntil: (promise) => context.waitUntil(promise),
    });
    // 第 11 项：预报可信度（集合分歧 + 版本对比），与其它上游并行取。
    // 0.1° 网格 + 2 小时缓存；失败不致命——null 时前端不展示、卡片不加提示。
    const confidencePromise = fetchForecastConfidence(lat, lon, {
      cache,
      waitUntil: (promise) => context.waitUntil(promise),
    });
    // 第 12 项：卫星长势气象代理（ERA5 近 30 天积温/降水，今年 vs 去年同期）。
    // 与常年值同一数据源、同样的 30 天缓存策略；失败不致命。
    const growthPromise = fetchGrowthProxy(lat, lon, dateParts.date, crop.baseTemp, crop.id, {
      cache,
      waitUntil: (promise) => context.waitUntil(promise),
    });
    let weather;
    try {
      weather = await weatherPromise;
    } catch (error) {
      return {
        error:
          error instanceof WeatherError
            ? `${error.code}: ${error.detail}`
            : error instanceof Error
              ? error.message
              : String(error),
      };
    }
    const soil = await soilPromise.catch(() => null);
    // 常年值与当天实况合成距平；常年值失败（null）不致命，前端不展示距平块。
    let climate: ClimateAnomaly | null = null;
    const climateRaw = await climatePromise.catch(() => null);
    if (climateRaw) {
      const dailyIndex = weather.daily.time.indexOf(weather.localDate);
      if (dailyIndex >= 0) {
        climate = climateAnomaly(climateRaw.climate, {
          temperature: (weather.daily.tMax[dailyIndex] + weather.daily.tMin[dailyIndex]) / 2,
          precipitation: weather.daily.precipitation[dailyIndex],
          et0: weather.daily.et0[dailyIndex],
        });
      }
    }

    // 第 7 项：有实测土壤质地时，用 SoilGrids 推的 FC/PWP 覆盖经验假定值，
    // TAW 与灌溉判定随之重算；假定口径标注在 assumptions 里。
    let resolvedCrop = crop;
    if (soil) {
      resolvedCrop = {
        ...crop,
        fieldCapacity: soil.fieldCapacity,
        wiltingPoint: soil.wiltingPoint,
        assumptions: `${crop.assumptions}；土壤参数已按 SoilGrids 实测质地（${soil.textureClass}：砂 ${soil.sand}% / 粉 ${soil.silt}% / 粘 ${soil.clay}%）修正`,
      };
    }

    // 物候与决策（ctx.crop 已按地区土壤参数覆盖，ctx.region 供病虫害加权与水文系数使用）
    const phenology = sowingDate
      ? computePhenology({
          crop,
          sowingDate,
          dates: weather.daily.time,
          tMax: weather.daily.tMax,
          tMin: weather.daily.tMin,
          today: weather.localDate,
        })
      : null;
    selection.phenology = phenology;

    const builtLocation: ResolvedLocation = { ...locationBase, timezone: weather.timezone };
    const ctx = { location: builtLocation, region: regionProfile, crop: resolvedCrop, weather, phenology };
    const { summary, cards, notices } = generateAdvisory(ctx);
    if (sowingDate && !phenology) {
      notices.push(
        "播种日期早于可用气象数据窗口（或该作物未配置物候参数），本次未能推算生育阶段，Kc 使用作物档案的单值。",
      );
    }

    // 第 11 项：预报可信度。分歧大时在喷洒窗口与灌溉卡片上注入「预报不稳定」提示，
    // 并把结果与上一版对比值写入响应；CMA 累计降水写回 previous 快照（waitUntil 后台写）。
    const confidence = await confidencePromise.catch(() => null);
    if (confidence) {
      annotateUnstable(cards, confidence);
      if (confidence.precip7d.cma !== null) {
        context.waitUntil(
          writePreviousSnapshot(lat, lon, confidence.precip7d.cma, {
            cache,
            waitUntil: (promise) => context.waitUntil(promise),
          }),
        );
      }
    }

    // 第 12 项：长势气象代理（失败为 null，前端不展示该块）。
    const growth = await growthPromise.catch(() => null);

    const bundle: CachedAdvisony = {
      generatedAt: new Date().toISOString(),
      crop: { id: crop.id, name: crop.name },
      timezone: weather.timezone,
      elevation: Number.isFinite(weather.elevation) ? weather.elevation : null,
      variableTier: weather.variableTier,
      requestedVariables: weather.requestedVariables,
      region: regionInfo,
      selection,
      current: buildCurrentConditions(ctx),
      forecast: buildDailyForecast(ctx),
      soilFacts: soil,
      climate,
      confidence,
      growth,
      summary,
      cards,
      notices,
    };
    return { bundle, location: builtLocation };
  };

  /** 写缓存：单独构造一份 public 响应，Cache API 不接受 private 响应。 */
  const writeCache = async (target: CacheLike, bundle: CachedAdvisony): Promise<void> => {
    const body = JSON.stringify(bundle);
    const cacheCopy = new Response(body, {
      headers: {
        "content-type": "application/json; charset=utf-8",
        // 存活期 = 新鲜期 + 旧数据服务窗口；是否新鲜由应用层按 generatedAt 判断。
        "cache-control": `public, max-age=${CACHE_TTL_SECONDS + STALE_WINDOW_SECONDS}`,
      },
    });
    await target.put(new Request(cacheKey), cacheCopy);
  };

  /** 用缓存体响应本次请求（STALE：SWR 过期或上游失败降级）。 */
  const respondFromCache = async (staleBundle: CachedAdvisony, degraded?: string): Promise<Response> => {
    // 预警不随主缓存体返回：它的 local/region 分级依赖本次请求的参考地名，
    // 但省维度的数据本身在 alerts.ts 内部按 10 分钟缓存，重复调用不会重复抓取。
    const alerts = await alertsPromise;
    const airQuality = await airQualityPromise;
    const report = await reportPromise;
    const pest = pestPromise ? await pestPromise : null;
    const market = await marketPromise;
    // 过期/降级响应只允许浏览器极短缓存，用户稍后重试即可拿到刷新结果。
    const headers: Record<string, string> = {
      ...clientHeaders,
      "cache-control": "private, max-age=60",
      "CDN-Cache-Control": "no-store",
    };
    return respond(
      staleBundle,
      { ...locationBase, timezone: staleBundle.timezone },
      "STALE",
      headers,
      alerts,
      airQuality,
      report,
      pest,
      farmStat,
      market,
      agriInput,
      cropEconomy,
      degraded,
    );
  };

  const cachedBundle = cache ? await readCached(cache, cacheKey) : null;
  const generatedAtMs = cachedBundle ? Date.parse(cachedBundle.generatedAt) : NaN;
  const ageMs = Number.isFinite(generatedAtMs) ? Date.now() - generatedAtMs : null;

  if (cachedBundle && !force) {
    if (ageMs !== null && ageMs <= CACHE_TTL_SECONDS * 1000) {
      // 新鲜命中：直接返回，不触发上游请求。
      const alerts = await alertsPromise;
      const airQuality = await airQualityPromise;
      const report = await reportPromise;
      const pest = pestPromise ? await pestPromise : null;
      const market = await marketPromise;
      return respond(
        cachedBundle,
        { ...locationBase, timezone: cachedBundle.timezone },
        "HIT",
        clientHeaders,
        alerts,
        airQuality,
        report,
        pest,
        farmStat,
        market,
        agriInput,
        cropEconomy,
      );
    }
    if (ageMs !== null && ageMs <= (CACHE_TTL_SECONDS + STALE_WINDOW_SECONDS) * 1000) {
      // SWR：过期但在旧数据服务窗口内 —— 先把旧数据还给用户，
      // 后台重新取数并覆盖缓存；刷新失败只记日志，不影响已返回的响应。
      context.waitUntil(
        (async () => {
          const result = await buildBundle();
          if ("bundle" in result && cache) {
            try {
              await writeCache(cache, result.bundle);
            } catch (error) {
              console.warn("[advisony] 写入缓存失败:", error instanceof Error ? error.message : String(error));
            }
          }
        })().catch((error: unknown) => {
          console.warn("[advisony] 后台刷新失败:", error instanceof Error ? error.message : String(error));
        }),
      );
      return respondFromCache(cachedBundle);
    }
    // 超过旧数据服务窗口（或 generatedAt 不可解析）：视为未命中，同步重建。
  }

  // 5. 同步重建（首次请求或 force=1）。
  const built = await buildBundle();
  if ("error" in built) {
    // 上游失败：有旧缓存就降级返回（页面标注兜底数据及时间），没有才如实报错。
    if (cachedBundle) return respondFromCache(cachedBundle, built.error);
    return failure("upstream_error", "气象数据源暂时不可用，请稍后重试。", false, built.error);
  }
  const { bundle, location } = built;

  if (cache) {
    const put = writeCache(cache, bundle).catch((error: unknown) => {
      // 写缓存失败不致命，但要让 wrangler pages deployment tail 能看到。
      console.warn("[advisony] 写入缓存失败:", error instanceof Error ? error.message : String(error));
    });
    context.waitUntil(put);
  }

  const alerts = await alertsPromise;
  const airQuality = await airQualityPromise;
  const report = await reportPromise;
  const pest = pestPromise ? await pestPromise : null;
  const market = await marketPromise;
  return respond(
    bundle,
    location,
    "MISS",
    clientHeaders,
    alerts,
    airQuality,
    report,
    pest,
    farmStat,
    market,
    agriInput,
    cropEconomy,
  );
}

/**
 * 解析本次请求要用的作物档案与选取依据。
 * 自动模式下先按地区 + 月份取当季首选作物，再叠加地区土壤参数；
 * 手动模式下只叠加地区土壤参数，不改变用户选的作物。
 */
function resolveCropForRequest(input: {
  auto: boolean;
  requestedCrop: string;
  regionProfile: RegionProfile | null;
  month: number;
  today: string;
  userSowing: string | null;
}): {
  crop: CropProfile;
  selection: CropSelection;
  sowingDate: string | null;
  sowingSource: "user" | "region" | null;
} {
  const { auto, requestedCrop, regionProfile, month, today, userSowing } = input;
  const picked = regionProfile ? recommendCrops(regionProfile, month) : null;

  const alternatives = (picked?.alternatives ?? [])
    .slice(0, MAX_ALTERNATIVES)
    .map((id) => ({ id, name: resolveCrop(id).name }));

  if (!auto) {
    const crop = applyRegion(resolveCrop(requestedCrop), regionProfile);
    const season = regionProfile ? seasonForCrop(regionProfile, crop.id, month) : null;
    const sowing = resolveSowing({ crop, season, userSowing, today, month });
    const selection: CropSelection = {
      auto: false,
      reason: regionProfile
        ? `已手动指定作物；土壤参数仍按${regionProfile.name}修正`
        : "已手动指定作物；未识别到省份，按作物档案的全国经验值计算",
      seasonLabel: season?.label ?? null,
      alternatives,
      sowingDate: sowing.sowingDate,
      sowingSource: sowing.sowingSource,
      phenology: null,
    };
    return { crop, selection, ...sowing };
  }

  if (!regionProfile) {
    return {
      crop: resolveCrop(null),
      selection: {
        auto: true,
        reason: "未能识别所在省份，按通用大田作物计算",
        seasonLabel: null,
        alternatives: [],
        sowingDate: null,
        sowingSource: null,
        phenology: null,
      },
      sowingDate: null,
      sowingSource: null,
    };
  }

  const primaryId = picked?.primary ?? null;
  const seasonLabel = picked?.season?.label ?? null;
  const crop = applyRegion(resolveCrop(primaryId), regionProfile);
  const season = picked?.season ?? null;
  const sowing = resolveSowing({ crop, season, userSowing, today, month });

  return {
    crop,
    selection: {
      auto: true,
      reason: seasonLabel
        ? `按${regionProfile.name}（${regionProfile.croppingSystem}）${month} 月当季「${seasonLabel}」自动选用`
        : `按${regionProfile.name}（${regionProfile.croppingSystem}）常年主要作物自动选用`,
      seasonLabel,
      alternatives: alternatives.filter((item) => item.id !== crop.id),
      sowingDate: sowing.sowingDate,
      sowingSource: sowing.sowingSource,
      phenology: null,
    },
    ...sowing,
  };
}

/**
 * 播种日期来源：用户输入优先；否则按该作物在当前地区季节窗口中的播种月估算。
 * 多年生作物没有播种期概念，返回 null。
 */
function resolveSowing(input: {
  crop: CropProfile;
  season: SeasonWindow | null;
  userSowing: string | null;
  today: string;
  month: number;
}): { sowingDate: string | null; sowingSource: "user" | "region" | null } {
  if (input.userSowing) return { sowingDate: input.userSowing, sowingSource: "user" };
  if (input.crop.perennial) return { sowingDate: null, sowingSource: null };

  const sowingMonth = input.season?.sowingMonth;
  if (!sowingMonth) return { sowingDate: null, sowingSource: null };

  const inferred = inferSowingDate(sowingMonth, input.month, input.today);
  return inferred
    ? { sowingDate: inferred, sowingSource: "region" }
    : { sowingDate: null, sowingSource: null };
}

/** 按季节窗口的播种月估算最近一个播种日期；跨年作物（冬小麦）自动落到去年。 */
function inferSowingDate(sowingMonth: number, currentMonth: number, today: string): string {
  const year = Number(today.slice(0, 4));
  const month = String(sowingMonth).padStart(2, "0");
  const targetYear = currentMonth >= sowingMonth ? year : year - 1;
  return `${targetYear}-${month}-01`;
}

/** 校验用户传入的播种日期：必须是合法日期、不晚于今天、且不超过 400 天前。 */
function parseSowingDate(value: string, today: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const stamp = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(stamp)) return null;
  if (new Date(stamp).toISOString().slice(0, 10) !== value) return null;
  if (value > today) return null;
  const oldest = Date.parse(`${today}T00:00:00Z`) - 400 * 86_400_000;
  return stamp < oldest ? null : value;
}

/**
 * 解析省级地区档案。链路：
 *   1) 用户手输/手选的行政区名（最可信）
 *   2) Cloudflare 的 IP 行政区（仅"网络定位"时可信）
 *   3) 按坐标反查（本机定位与手动坐标的主路径）
 *   4) 全部失败 → null（按通用作物计算，前端提示手动选择城市）
 *
 * 刻意**不**在第 3 步失败后回退到 IP 省份：IP 省份与真实坐标可能不同省，
 * 那会把"未识别"变成"识别错"，比不识别更糟（这正是线上报回来的问题）。
 */
async function resolveRegion(input: {
  queryRegion: string;
  cfRegionCode?: string;
  cfCity: string;
  cfRegion: string;
  manual: boolean;
  lat: number;
  lon: number;
  cache: CacheLike | null;
  waitUntil: (promise: Promise<unknown>) => void;
}): Promise<{
  profile: RegionProfile;
  matchedBy: RegionInfo["matchedBy"];
  placeName: string;
} | null> {
  if (input.queryRegion) {
    const byName = matchRegion({ region: input.queryRegion });
    if (byName) {
      return { profile: byName.region, matchedBy: byName.matchedBy, placeName: input.queryRegion };
    }
  }

  if (!input.manual) {
    const byIp = matchRegion({ regionCode: input.cfRegionCode, region: input.cfRegion });
    if (byIp) {
      return {
        profile: byIp.region,
        matchedBy: byIp.matchedBy,
        placeName: input.cfCity || input.cfRegion,
      };
    }
  }

  const reversed = await reverseRegion({
    lat: input.lat,
    lon: input.lon,
    cache: input.cache,
    waitUntil: input.waitUntil,
  });
  if (reversed) {
    const byReverse =
      matchRegion({ region: reversed.region }) ?? matchRegion({ region: reversed.detail });
    if (byReverse) {
      return {
        profile: byReverse.region,
        matchedBy: "reverse_geocode",
        // 市/县级地名作为"数据参考地"，拿不到就用省级名。
        placeName: reversed.city || reversed.region,
      };
    }
  }

  return null;
}

/** 组装响应里的地区信息；识别失败时为 null。 */
function buildRegionInfo(
  region: RegionProfile | null,
  matchedBy: RegionInfo["matchedBy"] | undefined,
  placeName: string,
): RegionInfo | null {
  if (!region) return null;
  return {
    code: region.code,
    name: region.name,
    climateZone: region.climateZone,
    croppingSystem: region.croppingSystem,
    soilNote: region.soilNote,
    effectiveRainFactor: rainFactorOf(region),
    placeName,
    matchedBy: matchedBy ?? "region_name",
  };
}

/**
 * 估算访问者所在地的本地月份与日期。
 * 识别到中国省份时固定按东八区（全境同一时区）；否则按经度粗算（每 15° 一小时）。
 */
/**
 * 第 11 项：分歧大时给喷洒窗口与灌溉卡片注入「预报不稳定」提示。
 * 原卡片的 level 不动（那是基于确定性预报的农事判断），
 * 只在 reason/actions 里追加可信度说明，避免静默吞掉集合分歧。
 */
/** 作物 id → 中文名（病虫情报关联标签用）；未知 id 原样返回。 */
const CROP_NAME_MAP = new Map(CROPS.map((c) => [c.id, c.name]));
function cropNameOf(id: string): string {
  return CROP_NAME_MAP.get(id) ?? id;
}

function annotateUnstable(cards: AdviceCard[], confidence: ForecastConfidence): void {
  if (!confidence.unstable || !confidence.unstableReason) return;
  const note = `预报不稳定：${confidence.unstableReason}。`;
  for (const card of cards) {
    if (card.id !== "spray" && card.id !== "irrigation") continue;
    card.reason = card.reason ? `${card.reason}${note}` : note;
    card.actions.push(
      "未来 7 天降水预报分歧较大，喷洒/灌溉作业请再临近 24–48 小时确认一次最新预报。",
    );
  }
}

function localDateParts(
  lon: number,
  region: RegionProfile | null,
): { month: number; date: string } {
  const offsetHours = region ? 8 : Math.round(lon / 15);
  const shifted = new Date(Date.now() + offsetHours * 3_600_000);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  return {
    month,
    date: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
  };
}

/** 把缓存体 + 当前请求者的定位信息组装成响应。 */
function respond(
  bundle: CachedAdvisony,
  location: ResolvedLocation,
  cacheState: "HIT" | "MISS" | "STALE",
  clientHeaders: Record<string, string>,
  alerts: AlertBundle | null,
  airQuality: AirQualityData,
  report: AgroReport | null,
  pest: PestBundle | null,
  farmStat: FarmStatBundle,
  market: MarketBundle | null,
  agriInput: AgriInputBundle,
  cropEconomy: CropEconomyBundle,
  degraded?: string,
): Response {
  const payload: AdvisorySuccess = {
    ok: true,
    generatedAt: bundle.generatedAt,
    location,
    elevation: bundle.elevation,
    crop: bundle.crop,
    region: bundle.region,
    selection: bundle.selection,
    current: bundle.current,
    forecast: bundle.forecast,
    soilFacts: bundle.soilFacts,
    climate: bundle.climate,
    confidence: bundle.confidence,
    growth: bundle.growth,
    summary: bundle.summary,
    cards: bundle.cards,
    notices: bundle.notices,
    source: {
      weather: WEATHER_SOURCE,
      cache: cacheState,
      variableTier: bundle.variableTier,
      hourlyVariables: bundle.requestedVariables.hourly,
      dailyVariables: bundle.requestedVariables.daily,
      license: "CC BY 4.0",
      ...(degraded ? { degraded } : {}),
    },
    alerts,
    airQuality,
    report,
    pest,
    farmStat,
    market,
    agriInput,
    cropEconomy,
  };

  return jsonResponse(payload, {
    headers: {
      ...clientHeaders,
      "x-advisony-cache": cacheState,
      "x-advisony-crop": bundle.crop.id,
      "x-advisony-region": bundle.region ? bundle.region.code : "none",
    },
  });
}

/** 读取并校验缓存体；结构不符（例如版本升级遗留）时按未命中处理。 */
async function readCached(cache: CacheLike, cacheKey: string): Promise<CachedAdvisony | null> {
  try {
    const hit = await cache.match(new Request(cacheKey));
    if (!hit) return null;

    const parsed = (await hit.json()) as Partial<CachedAdvisony> | null;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.generatedAt !== "string" ||
      typeof parsed.timezone !== "string" ||
      !parsed.crop ||
      !Array.isArray(parsed.cards) ||
      !Array.isArray(parsed.notices) ||
      !Array.isArray(parsed.forecast) ||
      !parsed.summary ||
      !parsed.current ||
      !("region" in parsed) ||
      !("selection" in parsed) ||
      !("elevation" in parsed) ||
      typeof parsed.variableTier !== "string" ||
      // 旧版本缓存体没有变量清单，前端「数据来源」区块会空白，按未命中处理重新取数。
      !parsed.requestedVariables ||
      !Array.isArray(parsed.requestedVariables.hourly) ||
      !Array.isArray(parsed.requestedVariables.daily)
    ) {
      return null;
    }
    return parsed as CachedAdvisony;
  } catch {
    return null;
  }
}

function failure(
  code: AdvisoryErrorCode,
  message: string,
  fallback: boolean,
  detail?: string,
): Response {
  const payload: AdvisoryFailure = { ok: false, code, message, fallback };
  if (detail) payload.detail = detail;
  return jsonResponse(payload, { headers: { "cache-control": "no-store" } });
}
