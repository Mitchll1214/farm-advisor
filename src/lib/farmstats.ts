/**
 * 各省农情与产量（第 15 项）—— 主栽作物/播种面积/产量，静态口径。
 *
 * 数据口径（重要）：
 *   - data.stats.gov.cn 为强反爬 SPA、无公开 API（审计结论）；nc.moa.gov.cn
 *     DNS 不可达。因此本表按《中国统计年鉴》与国家统计局公开年报的**公开数字
 *     做量级整理**（2023 年口径），不是实时查询——页面必须标注"静态口径、
 *     以国家统计局正式公布为准"。
 *   - 用途（对应需求第 15 项）：判断"该省主栽作物"与当地生育期参考；
 *     面积/产量只做量级公示，不参与决策计算。
 *   - 数字为量级整理值（千公顷 / 万吨，取整），小省仅给主栽作物列表。
 *
 * 农时进度：按月份 × 主栽作物给全国通用的阶段提示（seasonNote），
 * 因为各省逐月农时进度无公开统一口径，写死逐省逐月会变成虚构精度。
 */

import type { FarmStatBundle, ProvinceFarmStat } from "./types";

export type { FarmStatBundle, ProvinceFarmStat };

/** 数据口径标签与年份。 */
const DATA_YEAR = "2023";
const SOURCE = "国家统计局《中国统计年鉴》公开数据整理（量级参考）";

/** 各省主栽作物（按播种面积排序）与量级数字；未列省份不给面积/产量。 */
const PROVINCE_STATS: Record<string, { mainCrops: string[]; sownArea?: [string, number][]; output?: [string, number][] }> = {
  黑龙江: { mainCrops: ["玉米", "水稻", "大豆"], sownArea: [["玉米", 6600], ["水稻", 3500], ["大豆", 4700]], output: [["玉米", 4500], ["水稻", 2600], ["大豆", 1000]] },
  河南: { mainCrops: ["小麦", "玉米", "花生"], sownArea: [["小麦", 5700], ["玉米", 5800], ["花生", 1300]], output: [["小麦", 3800], ["玉米", 2400], ["花生", 650]] },
  山东: { mainCrops: ["小麦", "玉米", "蔬菜"], sownArea: [["小麦", 4000], ["玉米", 4100]], output: [["小麦", 2600], ["玉米", 2600]] },
  内蒙古: { mainCrops: ["玉米", "大豆", "马铃薯"], sownArea: [["玉米", 4400], ["大豆", 2900], ["马铃薯", 670]], output: [["玉米", 3100], ["大豆", 400]] },
  河北: { mainCrops: ["小麦", "玉米"], sownArea: [["小麦", 2200], ["玉米", 2900]], output: [["小麦", 1500], ["玉米", 2000]] },
  安徽: { mainCrops: ["小麦", "水稻", "玉米"], sownArea: [["小麦", 2800], ["水稻", 2500], ["玉米", 1600]], output: [["小麦", 1700], ["水稻", 1600]] },
  江苏: { mainCrops: ["水稻", "小麦", "油菜"], sownArea: [["水稻", 2200], ["小麦", 2100]], output: [["水稻", 2000], ["小麦", 1400]] },
  吉林: { mainCrops: ["玉米", "水稻"], sownArea: [["玉米", 4400], ["水稻", 800]], output: [["玉米", 3300], ["水稻", 700]] },
  湖南: { mainCrops: ["水稻", "油菜"], sownArea: [["水稻", 3900], ["油菜", 1400]], output: [["水稻", 2700]] },
  湖北: { mainCrops: ["水稻", "小麦", "油菜"], sownArea: [["水稻", 2200], ["小麦", 1100], ["油菜", 1100]], output: [["水稻", 1900], ["小麦", 400]] },
  四川: { mainCrops: ["水稻", "小麦", "油菜", "马铃薯"], sownArea: [["水稻", 1800], ["小麦", 1200], ["油菜", 1200]], output: [["水稻", 1600], ["小麦", 500]] },
  新疆: { mainCrops: ["棉花", "玉米", "小麦"], sownArea: [["棉花", 2500], ["玉米", 1200], ["小麦", 1000]], output: [["棉花", 510], ["玉米", 1000]] },
  辽宁: { mainCrops: ["玉米", "水稻"], sownArea: [["玉米", 2800], ["水稻", 600]], output: [["玉米", 2000]] },
  江西: { mainCrops: ["水稻", "油菜"], sownArea: [["水稻", 3300], ["油菜", 900]], output: [["水稻", 2100]] },
  广东: { mainCrops: ["水稻", "蔬菜"], sownArea: [["水稻", 1800]], output: [["水稻", 1200]] },
  广西: { mainCrops: ["甘蔗", "水稻"], sownArea: [["甘蔗", 800], ["水稻", 1700]], output: [["甘蔗", 7000], ["水稻", 1000]] },
  云南: { mainCrops: ["玉米", "水稻", "马铃薯"] },
  贵州: { mainCrops: ["玉米", "水稻", "马铃薯"] },
  重庆: { mainCrops: ["水稻", "玉米", "油菜"] },
  陕西: { mainCrops: ["小麦", "玉米"], sownArea: [["小麦", 1000], ["玉米", 1800]], output: [["玉米", 900], ["小麦", 400]] },
  山西: { mainCrops: ["玉米", "小麦"], sownArea: [["玉米", 1700], ["小麦", 600]], output: [["玉米", 1000]] },
  甘肃: { mainCrops: ["玉米", "小麦", "马铃薯"] },
  福建: { mainCrops: ["水稻", "蔬菜"] },
  浙江: { mainCrops: ["水稻", "油菜"] },
  海南: { mainCrops: ["水稻", "热带作物"] },
  宁夏: { mainCrops: ["玉米", "小麦"] },
  青海: { mainCrops: ["小麦", "马铃薯", "油菜"] },
  西藏: { mainCrops: ["青稞", "小麦"] },
  天津: { mainCrops: ["小麦", "玉米"] },
  北京: { mainCrops: ["蔬菜", "小麦"] },
  上海: { mainCrops: ["水稻", "蔬菜"] },
};

/** 按月份的全国通用农时阶段提示（与主栽作物交集后输出）。 */
const SEASON_NOTES: { months: number[]; crops: string[]; note: string }[] = [
  { months: [12, 1], crops: ["小麦", "油菜", "青稞"], note: "越冬期：防寒防冻为主，冬前镇压保墒" },
  { months: [2], crops: ["小麦", "油菜"], note: "返青期：早春追肥、化学除草窗口" },
  { months: [3], crops: ["小麦", "油菜", "水稻", "马铃薯", "青稞"], note: "春耕备耕：冬小麦拔节、南方早稻育秧" },
  { months: [4], crops: ["小麦", "水稻", "玉米", "棉花", "马铃薯", "油菜"], note: "春播高峰：棉花与春玉米播种、冬小麦拔节孕穗" },
  { months: [5], crops: ["小麦", "水稻", "油菜", "蔬菜"], note: "南方夏收始：油菜与早茬小麦成熟，注意抢晴收晒" },
  { months: [6], crops: ["小麦", "玉米", "水稻", "大豆", "花生"], note: "「三夏」收种：小麦抢收、夏玉米与夏大豆夏播" },
  { months: [7, 8], crops: ["玉米", "水稻", "大豆", "棉花", "花生", "甘蔗", "蔬菜", "热带作物"], note: "田间管理与防汛：中后期水肥管理、防高温与涝渍" },
  { months: [9], crops: ["玉米", "水稻", "大豆", "棉花", "花生"], note: "秋收始：一季稻与早熟玉米成熟、油菜备播" },
  { months: [10], crops: ["玉米", "水稻", "小麦", "油菜", "大豆", "花生"], note: "「三秋」收种：秋粮抢收、冬小麦与油菜播种" },
  { months: [11], crops: ["小麦", "油菜"], note: "冬前管理：查苗补种、冬前化除" },
];

/** 按省份 short 名与月份组装农情口径；无省份时 province 为 null。 */
export function buildFarmStat(provinceShort: string | null, month: number): FarmStatBundle {
  if (!provinceShort) {
    return {
      source: SOURCE,
      dataYear: DATA_YEAR,
      province: null,
      note: "未选择省份，暂不展示省级农情。",
    };
  }
  const stat = PROVINCE_STATS[provinceShort];
  if (!stat) {
    return {
      source: SOURCE,
      dataYear: DATA_YEAR,
      province: null,
      note: `暂无${provinceShort}的农情量级数据。`,
    };
  }

  const province: ProvinceFarmStat = {
    province: provinceShort,
    mainCrops: stat.mainCrops,
    sownArea: (stat.sownArea ?? []).map(([crop, value]) => ({ crop, value })),
    output: (stat.output ?? []).map(([crop, value]) => ({ crop, value })),
    seasonNote: seasonNoteFor(stat.mainCrops, month),
  };
  return {
    source: SOURCE,
    dataYear: DATA_YEAR,
    province,
    note: province.sownArea.length === 0 ? "该省以主栽作物结构为主，面积与产量量级数据暂缺。" : "",
  };
}

/** 当月农时提示：取与该省主栽作物有交集的第一条。 */
function seasonNoteFor(mainCrops: string[], month: number): string | null {
  for (const note of SEASON_NOTES) {
    if (!note.months.includes(month)) continue;
    if (note.crops.some((crop) => mainCrops.includes(crop))) return note.note;
  }
  return null;
}
