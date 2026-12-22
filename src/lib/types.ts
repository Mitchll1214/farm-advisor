/**
 * 农忙参谋 — 共享类型定义
 *
 * 这些类型是 /api/advisony 响应体的契约来源，同时被 Pages Functions（functions/）
 * 与决策模块（src/decision/）复用。
 */

/** 建议等级，前端用它决定卡片配色与排序。 */
export type AdviceLevel = "ok" | "watch" | "warn" | "alert";

export const LEVEL_RANK: Record<AdviceLevel, number> = {
  ok: 0,
  watch: 1,
  warn: 2,
  alert: 3,
};

export const LEVEL_LABEL: Record<AdviceLevel, string> = {
  ok: "平稳",
  watch: "关注",
  warn: "预警",
  alert: "警报",
};

/** 卡片上展示的关键指标。 */
export interface Metric {
  label: string;
  value: string;
}

/** 一个可作业时段，用于「喷洒窗口」卡片上的时间轴。 */
export interface SprayWindowView {
  /** 起始时刻，原样保留 Open-Meteo 的 "YYYY-MM-DDTHH:00"。 */
  start: string;
  /** 结束时刻（含该小时）。 */
  end: string;
  /** 连续可作业小时数。 */
  hours: number;
  /** 该时段适宜度 0–100。 */
  score: number;
}

/** 一张中文建议卡片：结论 + 原因 + 操作建议。 */
export interface AdviceCard {
  id: string;
  category: string;
  level: AdviceLevel;
  levelLabel: string;
  /** 结论：一句话给出判断，尽量带上关键数字。 */
  headline: string;
  /** 原因：说明判断依据与所用数据。 */
  reason: string;
  /** 操作建议：可直接执行的农事动作。 */
  actions: string[];
  metrics: Metric[];
  /** 候选作业时段；目前仅「喷洒窗口」卡片会带，供前端画时间轴。 */
  sprayWindows?: SprayWindowView[];
}

/** Open-Meteo hourly 变量规范化结果。缺失值一律为 NaN。 */
export interface HourlySeries {
  time: string[];
  temperature: number[];
  humidity: number[];
  dewPoint: number[];
  precipitation: number[];
  precipProbability: number[];
  /** WMO 天气现象代码（0–99），缺失为 NaN。 */
  weatherCode: number[];
  windSpeed: number[];
  /** 风向，气象学定义（风的来向），单位度，0 = 北风。 */
  windDirection: number[];
  windGust: number[];
  et0: number[];
  soilMoisture0to1: number[];
  soilMoisture3to9: number[];
  soilMoisture9to27: number[];
  soilMoisture27to81: number[];
  soilTemperature6: number[];
  /** 地表 0cm 温度 ℃（Open-Meteo soil_temperature_0cm）；与 2m 气温之差用于判定逆温。 */
  soilTemperature0: number[];
  /** 80m 高度风速 m/s（wind_speed_80m）；与 10m 风速之差用于判定低空风切变。 */
  wind80: number[];
  cloudCover: number[];
  /** 叶面湿润概率 %（ECMWF），缺失为 NaN。 */
  leafWetness: number[];
  /** 饱和水汽压差 kPa，缺失为 NaN。 */
  vpd: number[];
  /** 地面气压 hPa：气压梯度小的静稳天气易形成逆温，不利于喷洒扩散。 */
  surfacePressure: number[];
  /** 向下短波辐射 W/m²。 */
  shortwaveRadiation: number[];
  /** 紫外线指数。 */
  uvIndex: number[];
}

/** Open-Meteo daily 变量规范化结果。缺失值一律为 NaN。 */
export interface DailySeries {
  time: string[];
  tMax: number[];
  tMin: number[];
  precipitation: number[];
  et0: number[];
  precipProbabilityMax: number[];
  windSpeedMax: number[];
  /** 当日最大阵风 m/s，缺失为 NaN。阵风是喷洒作业的硬性排除条件。 */
  windGustMax: number[];
  /** 当日主导 WMO 天气现象代码，缺失为 NaN。 */
  weatherCode: number[];
  /** 当日主导风向（来向，度），缺失为 NaN。 */
  windDirectionDominant: number[];
  /** 日出时刻，Open-Meteo 本地时间字符串 "YYYY-MM-DDTHH:MM"；缺失为空串。 */
  sunrise: string[];
  /** 日落时刻，格式同 sunrise。 */
  sunset: string[];
  /** 昼长，秒。 */
  daylightDuration: number[];
}

/** 一次请求拿到的全部气象/土壤数据。 */
export interface WeatherBundle {
  latitude: number;
  longitude: number;
  elevation: number;
  timezone: string;
  utcOffsetSeconds: number;
  /** 站点本地日期，形如 2026-09-20。 */
  localDate: string;
  localHour: number;
  /** hourly 数组中对应“当前小时”的下标。 */
  nowIndex: number;
  hourly: HourlySeries;
  daily: DailySeries;
  fetchedAt: string;
  /** 是否因为变量裁剪而降级到精简变量集。 */
  degradedVariables: boolean;
  /** 变量完整度：full 全部变量；extended 缺新增农业变量；core 仅核心变量。 */
  variableTier: "full" | "extended" | "core";
  /** 本次实际向上游请求的变量名清单（已按降级档位裁剪），用于页面核对数据来源。 */
  requestedVariables: { hourly: string[]; daily: string[] };
}

/** 作物分组，用于前端下拉框分组展示。 */
export type CropGroup = "粮食作物" | "油料作物" | "经济作物" | "蔬菜" | "果树" | "饲草" | "其他";

/** FAO-56 三段作物系数。 */
export interface KcStages {
  /** 苗期 Kc。 */
  initial: number;
  /** 旺盛期 Kc。 */
  mid: number;
  /** 成熟期 Kc。 */
  late: number;
  /** 阶段分界（占全生育期 GDD 的比例）：苗期末、发育期末、旺盛期末。 */
  ratios: [number, number, number];
}

/** 物候阶段。 */
export type PhenologyStage = "initial" | "development" | "mid" | "late";

/** 由播种日期与积温推算出的当前物候。 */
export interface Phenology {
  sowingDate: string;
  stage: PhenologyStage;
  stageLabel: string;
  /** 当前作物系数 Kc。 */
  kc: number;
  /** 生育进度 0–1（超过 1 表示已过全生育期）。 */
  progress: number;
  /** 播种以来累计 GDD。 */
  gddSinceSowing: number;
  /** 全生育期参考 GDD。 */
  gddToMaturity: number;
}

/** 病虫害气象风险模型（简化版，仅依赖温湿条件与参考积温）。 */
export interface PestModel {
  id: string;
  name: string;
  kind: "虫害" | "病害";
  /** 发育起点温度 ℃。 */
  baseTemp: number;
  /** 参考积温阈值（自生长季起算，仅作发育进度参考）。 */
  gddReference: number;
  /** 适宜日均气温区间 ℃。 */
  tempMin: number;
  tempMax: number;
  /** 适宜相对湿度下限 %。 */
  humidityMin: number;
  /** 是否需要连续湿润（降水）条件。 */
  needsWet: boolean;
  advice: string;
}

/** 作物参数档案。土壤水文参数为经验假定值，用于在没有田块实测数据时给出量级合理的建议。 */
export interface CropProfile {
  id: string;
  name: string;
  aliases: string[];
  /** 作物分组，用于前端下拉框分组。 */
  group?: CropGroup;
  /** 多年生作物（茶、柑橘、苹果、葡萄等）不按播种期推算物候。 */
  perennial?: boolean;
  /** GDD 基温 ℃（生长度日基点）。 */
  baseTemp: number;
  /** GDD 上限温度 ℃（超出部分不计入积温）。 */
  upperTemp: number;
  /** 作物系数 Kc，用于由 ET₀ 换算作物蒸散量 ETc；有物候时作为回退值。 */
  kc: number;
  /** FAO-56 三段 Kc；缺省时不推算物候，直接使用 kc。 */
  kcStages?: KcStages;
  /** 全生育期参考 GDD（自播种起算）；缺省时不推算物候。 */
  gddToMaturity?: number;
  /** 霜冻风险阈值：预报最低气温低于该值即提示霜冻。 */
  frostTmin: number;
  /** 热应激阈值：预报最高气温高于该值即提示高温胁迫。 */
  heatTmax: number;
  /** 假定田间持水量 m³/m³。 */
  fieldCapacity: number;
  /** 假定凋萎点 m³/m³。 */
  wiltingPoint: number;
  /** 根区有效水补给触发比例：剩余有效水低于 TAW×该值时建议灌溉。 */
  refillTrigger: number;
  /** 有效根区深度 m。 */
  rootDepth: number;
  /** 土壤参数假定说明，会写进灌溉卡片的原因里。 */
  assumptions: string;
  pests: PestModel[];
}

/** 地区季节窗口：该地区某一季主要种植什么、这些作物在田的月份。 */
export interface SeasonWindow {
  label: string;
  /** 作物 id，按当季重要性排序，与 src/lib/crops.ts 的 CROPS 一致。 */
  crops: string[];
  /** 在地月份（1–12）。 */
  months: number[];
  /** 该季主要作物的播种月份（1–12），用于在没有用户输入时估算物候。 */
  sowingMonth?: number;
}

/**
 * 地区参数覆盖：只包含确实随地理变化的量。
 * 作物自身的生理参数（基点温度、Kc、霜冻阈值）不随地区改变，因此不在此覆盖。
 */
export interface RegionOverrides {
  /** 该地区主要土类的田间持水量 m³/m³。 */
  fieldCapacity?: number;
  /** 该地区主要土类的凋萎点 m³/m³。 */
  wiltingPoint?: number;
  /** 有效降水系数：降水真正进入根区的比例，湿润区低于半干旱区。 */
  effectiveRainFactor?: number;
}

/** 省级地区档案，见 src/lib/regions.ts。 */
export interface RegionProfile {
  /** ISO 3166-2 短码，与 Cloudflare request.cf.regionCode 对应，如 SD。 */
  code: string;
  name: string;
  short: string;
  aliases: string[];
  climateZone: string;
  croppingSystem: string;
  seasons: SeasonWindow[];
  overrides: RegionOverrides;
  /** 主要土类说明，会写进灌溉卡片的原因里。 */
  soilNote: string;
  /** 该地区重点监测的病虫害 id（对应 CropProfile.pests[].id）。 */
  pestPriority: string[];
}

/** 响应中的地区信息：本次建议所采用的地区口径。 */
export interface RegionInfo {
  code: string;
  name: string;
  climateZone: string;
  croppingSystem: string;
  soilNote: string;
  effectiveRainFactor: number;
  /** 参考地（市/县级）地名，如"南阳市"；用于让用户核对数据是按哪里计算的。 */
  placeName: string;
  /** 省份是怎么认出来的：IP 省码 / 地名匹配 / 坐标反查。 */
  matchedBy: "region_code" | "region_name" | "reverse_geocode";
}

/** 自动选取作物的依据，前端据此展示"为什么默认给这个作物"。 */
export interface CropSelection {
  /** 是否为自动选取（false 表示用户手动指定）。 */
  auto: boolean;
  reason: string;
  seasonLabel: string | null;
  /** 该地区同季的备选作物，供一键切换。 */
  alternatives: { id: string; name: string }[];
  /** 本次采用的播种日期（YYYY-MM-DD）；无法确定时为 null。 */
  sowingDate: string | null;
  /** 播种日期来源：user 手动输入；region 按地区季节窗口估算。 */
  sowingSource: "user" | "region" | null;
  /** 由播种日期与积温推算的当前物候；无法推算时为 null。 */
  phenology: Phenology | null;
}

/** 定位结果。 */
export interface ResolvedLocation {
  name: string;
  region: string;
  lat: number;
  lon: number;
  /** ip = 网络粗定位；manual = 手动选择城市；device = 浏览器本机定位。 */
  source: "ip" | "manual" | "device";
  timezone: string;
}

/** 决策模块的统一输入。 */
export interface AdvisoryContext {
  location: ResolvedLocation;
  /** 命中的省级地区档案；未识别到省份时为 null（按作物档案的全国经验值计算）。 */
  region: RegionProfile | null;
  crop: CropProfile;
  weather: WeatherBundle;
  /** 由播种日期与积温推算的物候；无播种期或多年生作物时为 null。 */
  phenology?: Phenology | null;
}

export interface AdvisorySummary {
  level: AdviceLevel;
  headline: string;
  /** 最需要关注的那张卡片。 */
  focusId: string;
}

export interface AdvisoryResult {
  summary: AdvisorySummary;
  cards: AdviceCard[];
  notices: string[];
}

/**
 * 页面「未来 7 天」区块的一行。
 * 全部字段直接来自 Open-Meteo 的 daily 响应，缺失值为 null；
 * effectivePrecipitation 与 balance 是按地区有效降水系数和作物 Kc 换算的派生量。
 */
export interface DailyForecastDay {
  /** 日期，YYYY-MM-DD。 */
  date: string;
  tMax: number | null;
  tMin: number | null;
  /** 日降水总量 mm。 */
  precipitation: number | null;
  /** 日最大降水概率 %。 */
  precipProbability: number | null;
  /** 日最大风速 m/s。 */
  windSpeedMax: number | null;
  /** 日最大阵风 m/s；阵风是喷洒作业的硬性排除条件。 */
  windGustMax: number | null;
  /** 参考蒸散 ET₀ mm，与水分盈亏同源。 */
  et0: number | null;
  /** 有效降水 mm = 降水 × 地区有效降水系数。 */
  effectivePrecipitation: number | null;
  /** 昼长小时数（由 daylight_duration 秒换算）。 */
  daylightHours: number | null;
  /** 当日主导天气现象，WMO 代码对应的中文描述；缺失为 null。 */
  weather: string | null;
  /** 当日主导风向方位，如「西北风」；缺失为 null。 */
  windDirection: string | null;
  /** 日出时刻，本地时间 "HH:MM"；缺失为 null。 */
  sunrise: string | null;
  /** 日落时刻，本地时间 "HH:MM"；缺失为 null。 */
  sunset: string | null;
  /** 有效降水 − 作物蒸散 ETc，mm（正为盈余、负为亏缺）。 */
  balance: number | null;
  /** 根区土壤体积含水量日均值 %（分层湿度按根深加权）；缺失为 null。 */
  rootZoneMoisture: number | null;
}

/** 一层土壤湿度的展示项，供页面画墒情剖面。 */
export interface SoilLayerView {
  /** 层名，如「0–1 cm」。 */
  label: string;
  /** 体积含水量 %；缺失为 null。 */
  value: number | null;
}

/** 坐标点土壤参数（SoilGrids 0–5 cm 表层，供第 7 项展示）。 */
export interface SoilFacts {
  /** 砂粒/粉粒/粘粒含量 %。 */
  sand: number;
  silt: number;
  clay: number;
  /** pH（水浸）；缺失为 null。 */
  ph: number | null;
  /** 容重 g/cm³；缺失为 null。 */
  bulkDensity: number | null;
  /** 有机质 g/kg；缺失为 null。 */
  organicMatter: number | null;
  /** 质地中文名。 */
  textureClass: string;
  /** 按质地推出的田间持水量 m³/m³。 */
  fieldCapacity: number;
  /** 按质地推出的凋萎点 m³/m³。 */
  wiltingPoint: number;
  /** 数据深度标签。 */
  depth: string;
}

/** 页面顶部“当前条件”条的数据。 */
export interface CurrentConditions {
  timeLabel: string;
  temperature: number | null;
  humidity: number | null;
  windSpeed: number | null;
  /** 当前阵风 m/s；它是喷洒窗口的硬性排除条件之一。 */
  windGust: number | null;
  /** 风向方位，如「西北风」；缺失为 null。 */
  windDirection: string | null;
  /** 当前天气现象（WMO 代码对应的中文描述）；缺失为 null。 */
  weather: string | null;
  /** 露点温度 ℃：与气温接近时易结露，是病害风险的前兆。 */
  dewPoint: number | null;
  /** 云量 %。 */
  cloudCover: number | null;
  /** 饱和水汽压差 kPa。 */
  vpd: number | null;
  /** 地面气压 hPa：气压梯度小的静稳天气易形成逆温，不利于喷洒扩散。 */
  pressure: number | null;
  /** 向下短波辐射 W/m²，来自数值天气模式。 */
  shortwaveRadiation: number | null;
  /** 紫外线指数，来自数值天气模式。 */
  uvIndex: number | null;
  /** 叶面湿润概率 %。 */
  leafWetness: number | null;
  /** 当前小时降水概率 %。 */
  precipProbability: number | null;
  soilMoisture: number | null;
  /** 分层土壤湿度剖面（0–1 / 3–9 / 9–27 / 27–81 cm）。 */
  soilProfile: SoilLayerView[];
  soilTemperature: number | null;
  precipitation1h: number | null;
  et0Today: number | null;
  /** 今日日出/日落（本地 "HH:MM"）；缺失为 null。 */
  sunrise: string | null;
  sunset: string | null;
}

export interface AirQualityData {
  source: string;
  fetchedAt: string;
  time: string | null;
  europeanAqi: number | null;
  usAqi: number | null;
  pm25: number | null;
  pm10: number | null;
  ozone: number | null;
  nitrogenDioxide: number | null;
  /** null 表示取数成功；非 null 表示不可用，不能解读为零或优良。 */
  error: string | null;
}

/* ==========================================================================
   官方气象预警信号（数据源：中央气象台 www.nmc.cn 的公开预警接口）
   ========================================================================== */

/** 中国气象局预警信号的四色等级，严重程度递增。 */
export type AlertSeverity = "blue" | "yellow" | "orange" | "red";

/** 信号与本次地块的行政范围关系。 */
export type AlertScope = "local" | "region" | "province";

/**
 * 一条官方预警信号。
 *
 * 字段全部来自中央气象台的公开列表接口与标题文本，不做二次推断：
 * `kind` / `severity` 从标准信号名称里解析，`areaCode` 取自 alertid 前缀。
 */
export interface OfficialAlert {
  /** 中央气象台预警编号；前 6 位是发布单位的行政区划代码。 */
  id: string;
  /** 信号标题原文，如「河南省驻马店市汝南县气象台发布大风蓝色预警信号」。 */
  title: string;
  /** 信号类型，如「大风」「霜冻」「寒潮」；无法归类时为「其它」。 */
  kind: string;
  severity: AlertSeverity;
  /** 等级中文，如「蓝色」。 */
  severityLabel: string;
  /** 发布单位行政区划代码（前 6 位）。 */
  areaCode: string;
  /** 发布台站所在地名，即标题中「发布」之前的部分。 */
  issuer: string;
  /** 发布时间原文，形如 "2026/11/27 15:03"。 */
  issuedAt: string;
  /** 发布范围：命中参考地所在市县 / 同省其它市县 / 省级台。 */
  scope: AlertScope;
  /** 与本次农事建议的关联说明；无关联时为 null。 */
  relevance: string | null;
  /** 关联的本站建议卡片 id（如 spray、frost），无对应时为 null。 */
  cardId: string | null;
  /** 中央气象台详情页，含预警正文与防御指南。 */
  url: string;
}

/** 一次筛选得到的官方预警集合。 */
export interface AlertBundle {
  /** 数据源标识，用于页面署名。 */
  source: string;
  /** 筛出的信号，按「等级高 → 时间新」排序，已按 MAX_ALERTS 截断。 */
  items: OfficialAlert[];
  /** 该省当日全部有效信号数（含未列出的）。 */
  provinceCount: number;
  /** 命中参考地所在市县、或发布单位为省级台的信号数。 */
  localCount: number;
  /** 全国当日有效信号总数，用于说明这是一次全量筛选。 */
  nationalCount: number;
  /** 抓取时刻（ISO 8601）。 */
  fetchedAt: string;
  /**
   * 上游不可用时的原因。**非 null 时表示"没查到"而不是"没有预警"**，
   * 前端必须据此区分，不能把失败显示成"当前无预警"。
   */
  error: string | null;
}

export type AdvisoryErrorCode =
  | "locate_failed"
  | "bad_request"
  | "upstream_error"
  | "internal_error";

/** 常年值与距平（口径见 src/lib/climatology.ts 文件头）。 */
export interface ClimatologyData {
  /** 窗口天数（含端点）。 */
  windowDays: number;
  /** 参与统计的有效年份数。 */
  years: number;
  /** 基准期标签，如 1995–2024。 */
  basePeriod: string;
  /** 同期常年值：窗口平均日均温 ℃、窗口累计降水 mm、窗口累计 ET₀ mm。 */
  normals: { temperature: number | null; precipitation: number | null; et0: number | null };
  /** 数据来源标签（前端署名用）。 */
  source: string;
}

export interface ClimateAnomaly {
  climate: ClimatologyData;
  /** 当前实况（当天 daily 值）：日均温 ℃、日降水 mm、日 ET₀ mm。 */
  today: { temperature: number | null; precipitation: number | null; et0: number | null };
  /** 距平：日均温偏差 ℃（正为偏高）、降水距平百分比、ET₀ 偏差 mm。 */
  anomalies: { temperature: number | null; precipitationPct: number | null; et0: number | null };
}

/** 预报可信度 —— 未来 7 天累计降水的集合分歧与版本对比（口径见 src/lib/ensemble.ts 文件头）。 */
export interface ForecastConfidence {
  /** 未来 7 天累计降水（mm）。CMA 确定性预报为页面主口径。 */
  precip7d: {
    /** CMA 确定性预报累计 mm；上游不可用为 null。 */
    cma: number | null;
    /** 集合成员累计降水的最小值 mm。 */
    membersMin: number | null;
    /** 集合成员累计降水的中位数 mm。 */
    membersMedian: number | null;
    /** 集合成员累计降水的最大值 mm。 */
    membersMax: number | null;
    /** 参与统计的集合成员数。 */
    memberCount: number;
    /** 成员中 7 天累计 ≥ 10 mm 的比例（有效降水过程概率）%；成员不足为 null。 */
    wetFraction: number | null;
  };
  /**
   * 与上一版预报对比：用缓存保存的上一次 CMA 累计降水。
   * 模式一版约 6–12 小时；间隔不足 5 小时不比（视为同版），此时为 null。
   */
  previous: { precip7d: number; diff: number | null; ageHours: number } | null;
  /** 分歧大：true 时喷洒窗口与灌溉建议附带「预报不稳定」提示。 */
  unstable: boolean;
  /** 分歧判定的依据说明（前端提示语用）。 */
  unstableReason: string | null;
  /** 数据来源标签。 */
  source: string;
  /** 计算时刻（ISO 8601，含写入缓存的时刻）。 */
  fetchedAt: string;
}

/**
 * 卫星长势（第 12 项）：NDVI 无免密钥公开源（tpdc 需注册、NSMC 无免密钥 API、
 * MODIS AppEEARS 需注册），先用「同期气象条件对比」做长势代理口径。
 */
export interface GrowthProxy {
  /** 今年窗口有效积温（日均温 − 基点温度，下限 0）℃·d；上游不可用为 null。 */
  gddThisYear: number | null;
  /** 去年同窗口有效积温 ℃·d。 */
  gddLastYear: number | null;
  /** 今年窗口累计降水 mm。 */
  rainThisYear: number | null;
  /** 去年同窗口累计降水 mm。 */
  rainLastYear: number | null;
  /** 代理口径说明（NDVI 待接入），前端必须展示。 */
  note: string;
  /** 数据来源标签。 */
  source: string;
  /** 统计窗口（当地日期，含端点）。 */
  window: { start: string; end: string };
  /** 对比的两个年份。 */
  years: { thisYear: number; lastYear: number };
}

/** 农业气象专报（第 13 项）：中央气象台最新一期全国农业气象专报。 */
export interface AgroReport {  /** 专报标题；抓取失败时为空串。 */
  title: string;
  /** 签发日期（原文格式，如 "2026 年 12 月 21 日"）；缺失为 null。 */
  issueDate: string | null;
  /** 正文摘要（约前 160 字，去标签）；缺失为 null。 */
  summary: string | null;
  /** 官方原文链接（外链，不在本站内嵌）。 */
  url: string;
  /** 相关农业气象产品（10cm 墒情监测、周报、月报等），链接为 nmc.cn 相对路径拼接。 */
  products: { title: string; url: string; time: string | null }[];
  /** 数据来源标签。 */
  source: string;
  /** 抓取时刻（ISO 8601）。 */
  fetchedAt: string;
  /** 抓取失败原因；非 null 表示「没查到」而非「无专报」，前端必须区分。 */
  error: string | null;
}

/** 病虫实测情报（第 14 项）：全国农技中心公开病虫情报，按省份关联展示。 */
export interface PestNews {
  /** 情报标题。 */
  title: string;
  /** 发布日期（YYYY-MM-DD）。 */
  date: string | null;
  /** 关联到用户所选省份主栽作物的作物名；无法关联为 null。 */
  cropTag: string | null;
  /** 官方原文链接（外链）。 */
  url: string;
  /** 分类标签原文（如"动态信息,病虫害"）。 */
  category: string | null;
}

/** 病虫情报集合：全国级抓取 + 按省份主栽作物关联标注。 */
export interface PestBundle {
  source: string;
  items: PestNews[];
  /** 抓取时刻（ISO 8601）。 */
  fetchedAt: string;
  /** 抓取失败原因；非 null 表示"没查到"而非"无情报"。 */
  error: string | null;
}

/** 各省农情（第 15 项）：主栽作物/播种面积/产量，静态口径（国家统计局公开年鉴整理）。 */
export interface ProvinceFarmStat {
  /** 省级行政区名称（与三级联动一致，如"河南"）。 */
  province: string;
  /** 主栽作物（按播种面积排序）。 */
  mainCrops: string[];
  /** 主要作物播种面积（千公顷）；缺失为 null。 */
  sownArea: { crop: string; value: number | null }[];
  /** 主要作物产量（万吨）；缺失为 null。 */
  output: { crop: string; value: number | null }[];
  /** 农时进度简述（按当前月份的阶段提示）。 */
  seasonNote: string | null;
}

/** 农情与产量集合：按省份从静态配置读取。 */
export interface FarmStatBundle {
  source: string;
  /** 数据年份（口径标注）。 */
  dataYear: string;
  province: ProvinceFarmStat | null;
  /** 用户所选省份无数据时的说明。 */
  note: string;
}

/** 农产品批发价格指数（第 16 项）：农业农村部信息中心 pfsc.agri.cn 当日指数与环比。 */
export interface PriceIndexItem {
  /** 指数名称（如「农产品批发价格200指数」「粮油产品批发价格指数」）。 */
  name: string;
  /** 当日指数值；缺失为 null。 */
  value: number | null;
  /** 上期指数值（环比参考）；缺失为 null。 */
  previous: number | null;
  /** 发布日期（YYYY-MM-DD）。 */
  date: string | null;
}

/** 农产品批发价格集合：pfsc.agri.cn 价格指数（当日口径）。 */
export interface MarketBundle {
  source: string;
  /** 一级总指数（200 指数）。 */
  headline: PriceIndexItem | null;
  /** 二级与主要三级指数。 */
  items: PriceIndexItem[];
  /** 口径说明：品种级走势与成本收益估算的数据限制。 */
  note: string;
  /** 抓取时刻（ISO 8601）。 */
  fetchedAt: string;
  /** 抓取失败原因；非 null 表示"没查到"。 */
  error: string | null;
}

/** 农资与补贴（第 17 项）：静态公示口径（无公开 API）。 */
export interface AgriInputPrice {
  /** 农资类别（如「尿素」「磷酸二铵」「复合肥」）。 */
  name: string;
  /** 近期全国均价（元/吨 或 元/L，见 unit）；静态整理口径，缺失为 null。 */
  price: number | null;
  unit: string;
  /** 时点标签（如「2024 年均」）。 */
  period: string;
}

/** 补贴政策条目（静态整理，按省份筛选，仅公示）。 */
export interface SubsidyPolicy {
  /** 政策名称。 */
  name: string;
  /** 适用范围（"全国" 或省名）。 */
  scope: string;
  /** 要点简述（一句话）。 */
  summary: string;
  /** 官方发布年份。 */
  year: string;
}

/** 农资与补贴集合：静态口径 + 按省份筛选。 */
export interface AgriInputBundle {
  source: string;
  /** 农资参考价（全国口径）。 */
  inputs: AgriInputPrice[];
  /** 补贴政策：全国性在前，其次用户所选省份。 */
  subsidies: SubsidyPolicy[];
  /** 用户所选省份；未选为 null（此时只展示全国性政策）。 */
  province: string | null;
}

/** 主要作物成本收益参考（第 16 项后半）：发改委成本收益汇编公开口径，量级整理。 */
export interface CropEconomy {
  /** 作物中文名。 */
  crop: string;
  /** 每亩主产品产量（kg）；缺失为 null。 */
  yieldPerMu: number | null;
  /** 每亩总成本（元）；缺失为 null。 */
  costPerMu: number | null;
  /** 每亩净利润（元）；缺失为 null。 */
  profitPerMu: number | null;
  /** 口径年份。 */
  dataYear: string;
}

/** 成本收益集合：按所选作物匹配静态表。 */
export interface CropEconomyBundle {
  source: string;
  /** 匹配到的作物条目；未匹配为 null。 */
  entry: CropEconomy | null;
  note: string;
}

export interface AdvisorySuccess {
  ok: true;
  generatedAt: string;
  location: ResolvedLocation;
  /** 参考点海拔 m，来自 Open-Meteo；缺失为 null。 */
  elevation: number | null;
  crop: { id: string; name: string };
  /** 本次建议采用的地区口径；未识别到省份时为 null。 */
  region: RegionInfo | null;
  /** 作物是自动选取还是用户指定，以及自动选取的依据。 */
  selection: CropSelection | null;
  current: CurrentConditions;
  /** 未来逐日预报；数据不足时为空数组。 */
  forecast: DailyForecastDay[];
  /** 坐标点土壤参数（SoilGrids 0–5 cm 表层）；上游不可用时为 null（回落经验值口径）。 */
  soilFacts: SoilFacts | null;
  /**
   * 气候常年值与距平（ERA5 近 30 年同期 ±15 天窗口）。
   * 上游不可用或有效年份不足时为 null，前端不展示距平块。
   */
  climate: ClimateAnomaly | null;
  /**
   * 预报可信度（未来 7 天累计降水的集合分歧与版本对比）。
   * 上游不可用时为 null，前端不展示该块、卡片不加不稳定提示。
   */
  confidence: ForecastConfidence | null;
  /**
   * 卫星长势气象代理（ERA5 同期积温/降水对比）。
   * 上游不可用时为 null，前端不展示该块。
   */
  growth: GrowthProxy | null;
  /**
   * 农业气象专报（中央气象台全国级最新一期）。
   * 与坐标无关；抓取失败时仍返回对象并由 error 说明。
   */
  report: AgroReport | null;
  /**
   * 病虫实测情报（全国农技中心公开情报，按省份主栽作物关联）。
   * 抓取失败时仍返回对象并由 error 说明。
   */
  pest: PestBundle | null;
  /**
   * 各省农情与产量（静态口径，国家统计局公开年鉴整理）。
   * 未选择省份时 province 为 null，由 note 说明。
   */
  farmStat: FarmStatBundle;
  /**
   * 农产品批发价格指数（pfsc.agri.cn 当日指数与环比）。
   * 全国级；抓取失败时仍返回对象并由 error 说明。
   */
  market: MarketBundle | null;
  /** 农资参考价与补贴政策公示（静态口径，按省份筛选）。 */
  agriInput: AgriInputBundle;
  /** 所选作物的成本收益静态参考。 */
  cropEconomy: CropEconomyBundle;
  summary: AdvisorySummary;
  cards: AdviceCard[];
  notices: string[];
  source: {
    weather: string;
    cache: "HIT" | "MISS" | "STALE";
    /** 上游失败时降级返回旧缓存的原因；正常路径缺省。 */
    degraded?: string;
    /** 变量完整度：full 全部变量；extended 缺新增农业变量；core 仅核心变量。 */
    variableTier: WeatherBundle["variableTier"];
    /** 本次实际向上游请求的变量清单，供页面「数据来源」区块核对。 */
    hourlyVariables: string[];
    dailyVariables: string[];
    /** 上游数据源署名（CC BY 4.0 要求）。 */
    license: string;
  };
  /**
   * 官方农业气象灾害预警信号。
   * 未识别到省份时为 null（无法确定查哪个省）；抓取失败时仍返回对象，
   * 由 error 字段说明原因 —— 前端据此区分「没有预警」与「没查到」。
   */
  alerts: AlertBundle | null;
  /** 公共空气质量模式数据；上游失败时保留对象并由 error 说明，不影响主建议。 */
  airQuality: AirQualityData;
}

export interface AdvisoryFailure {
  ok: false;
  code: AdvisoryErrorCode;
  message: string;
  /** 是否属于可预期降级（前端据此提示手动选择城市等）。 */
  fallback: boolean;
  detail?: string;
}

export type AdvisoryResponse = AdvisorySuccess | AdvisoryFailure;
