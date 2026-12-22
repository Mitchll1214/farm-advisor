/**
 * 农资价格与补贴政策公示（第 17 项）+ 主要作物成本收益参考（第 16 项后半）。
 *
 * 数据口径（重要）：
 *   - 农资价格与补贴政策**没有统一公开 API**（审计结论：全国农资价格指数无免密钥
 *     接口，各省补贴政策分散在政府文件页）。本模块是**静态整理的公示数据**，
 *     来源：全国农技中心农资价格监测公开信息、农业农村部与各省财政厅公开文件，
 *     页面必须标注"静态整理、以官方正式文件为准"，且**仅作公示、不做推荐**。
 *   - 成本收益参考：国家发改委《全国农产品成本收益资料汇编》公开口径的量级
 *     整理（每亩产量/成本/净利润），用于第 16 项的"按所选作物估算成本收益"；
 *     是全国平均量级而非分省值，页面标注口径。
 *
 * 更新策略：数字写死在本表但**集中在文件头注释的数据区**，每季度人工核对一次；
 * 后续接入真实 API 时替换 buildXxx 函数的实现即可，类型契约不变。
 */

import type { AgriInputBundle, AgriInputPrice, CropEconomy, CropEconomyBundle, SubsidyPolicy } from "./types";

export type { AgriInputBundle, AgriInputPrice, CropEconomy, CropEconomyBundle, SubsidyPolicy };

const SOURCE_INPUT = "农业农村部及各省公开文件静态整理（仅公示，不构成推荐）";
const SOURCE_ECONOMY = "国家发改委《全国农产品成本收益资料汇编》公开口径整理";

/** 农资参考价（全国口径，元/吨，2024 年均量级）。 */
const INPUT_PRICES: AgriInputPrice[] = [
  { name: "尿素（中小颗粒）", price: 2300, unit: "元/吨", period: "2024 年均" },
  { name: "磷酸二铵（64%）", price: 3800, unit: "元/吨", period: "2024 年均" },
  { name: "复合肥（45%）", price: 3100, unit: "元/吨", period: "2024 年均" },
  { name: "氯化钾（60%）", price: 3000, unit: "元/吨", period: "2024 年均" },
  { name: "柴油（0 号）", price: 7.8, unit: "元/升", period: "2024 年均" },
  { name: "地膜（0.01mm）", price: 13500, unit: "元/吨", period: "2024 年均" },
];

/** 全国性补贴政策（近年稳定政策，公示口径）。 */
const NATIONAL_SUBSIDIES: SubsidyPolicy[] = [
  { name: "耕地地力保护补贴", scope: "全国", summary: "按承包耕地面积直补到户，各省标准不同（一般 60–120 元/亩）", year: "2024" },
  { name: "农机购置与应用补贴", scope: "全国", summary: "购置目录内农机按比例补贴，单机限额各省自定", year: "2024" },
  { name: "实际种粮农民一次性补贴", scope: "全国", summary: "应对农资上涨的临时性补贴，按实际种植面积发放，视年度安排", year: "2024" },
  { name: "玉米大豆生产者补贴", scope: "东北与内蒙古", summary: "玉米、大豆种植者按面积补贴，大豆补贴标准普遍高于玉米", year: "2024" },
  { name: "稻谷补贴", scope: "水稻主产区", summary: "稻谷种植者按面积或产量补贴，省际差异较大", year: "2024" },
  { name: "中央财政农业保险保费补贴", scope: "全国", summary: "三大主粮完全成本保险与种植收入保险覆盖主要产区，保费大部分由各级财政承担", year: "2024" },
];

/** 省级补贴政策（部分主产区示例，非全集）。 */
const PROVINCE_SUBSIDIES: Record<string, SubsidyPolicy[]> = {
  河南: [
    { name: "河南耕地地力保护补贴", scope: "河南", summary: "全省统一标准发放到户，以确权耕地面积为准", year: "2024" },
    { name: "河南大豆玉米带状复合种植补贴", scope: "河南", summary: "按实际推广面积补贴，鼓励大豆玉米协同增产", year: "2024" },
  ],
  黑龙江: [
    { name: "黑龙江耕地地力保护补贴", scope: "黑龙江", summary: "按二轮承包面积发放", year: "2024" },
    { name: "黑龙江玉米大豆生产者补贴", scope: "黑龙江", summary: "大豆补贴标准显著高于玉米，引导结构调整", year: "2024" },
  ],
  山东: [
    { name: "山东耕地地力保护补贴", scope: "山东", summary: "小麦种植户按面积补贴", year: "2024" },
  ],
  新疆: [
    { name: "新疆棉花目标价格补贴", scope: "新疆", summary: "棉花按交售量与目标价格差补贴", year: "2024" },
  ],
  江苏: [
    { name: "江苏耕地地力保护补贴", scope: "江苏", summary: "水稻与小麦种植户按面积补贴", year: "2024" },
  ],
  安徽: [
    { name: "安徽耕地地力保护补贴", scope: "安徽", summary: "按二轮承包面积发放到户", year: "2024" },
  ],
};

/** 主要作物成本收益（全国平均量级，每亩，元/kg）。 */
const CROP_ECONOMY: Record<string, CropEconomy> = {
  水稻: { crop: "水稻", yieldPerMu: 480, costPerMu: 1300, profitPerMu: 350, dataYear: "2023" },
  小麦: { crop: "小麦", yieldPerMu: 400, costPerMu: 1000, profitPerMu: 200, dataYear: "2023" },
  玉米: { crop: "玉米", yieldPerMu: 500, costPerMu: 1100, profitPerMu: 250, dataYear: "2023" },
  大豆: { crop: "大豆", yieldPerMu: 160, costPerMu: 750, profitPerMu: 150, dataYear: "2023" },
  棉花: { crop: "棉花", yieldPerMu: 110, costPerMu: 2100, profitPerMu: 400, dataYear: "2023" },
  花生: { crop: "花生", yieldPerMu: 300, costPerMu: 1500, profitPerMu: 500, dataYear: "2023" },
  油菜: { crop: "油菜", yieldPerMu: 160, costPerMu: 800, profitPerMu: 150, dataYear: "2023" },
  马铃薯: { crop: "马铃薯", yieldPerMu: 2000, costPerMu: 1800, profitPerMu: 900, dataYear: "2023" },
  设施蔬菜: { crop: "设施蔬菜", yieldPerMu: 5000, costPerMu: 8000, profitPerMu: 5000, dataYear: "2023" },
  果园: { crop: "果园（苹果为主）", yieldPerMu: 2500, costPerMu: 6000, profitPerMu: 4000, dataYear: "2023" },
};

/**
 * crop id → 静态表键。页面作物口径是 id（wheat/corn/...），名称存在
 * 「冬小麦 / 春玉米」等地域变体，直接按 name 匹配会漏；id 映射优先，
 * 名称归一化只作兜底。
 */
const ID_TO_ECONOMY_KEY: Record<string, string> = {
  rice: "水稻",
  wheat: "小麦",
  corn: "玉米",
  soybean: "大豆",
  cotton: "棉花",
  peanut: "花生",
  rapeseed: "油菜",
  potato: "马铃薯",
  tomato: "设施蔬菜",
  apple: "果园",
};

/** 组装农资与补贴公示；按省份合并全国性 + 省级政策。 */
export function buildAgriInput(provinceShort: string | null): AgriInputBundle {
  const provincial = provinceShort ? (PROVINCE_SUBSIDIES[provinceShort] ?? []) : [];
  return {
    source: SOURCE_INPUT,
    inputs: INPUT_PRICES,
    subsidies: [...NATIONAL_SUBSIDIES, ...provincial],
    province: provinceShort,
  };
}

/** 按所选作物匹配成本收益静态参考：id 优先，名称归一化（去季节前缀）兜底。 */
export function buildCropEconomy(cropId: string, cropName: string): CropEconomyBundle {
  const key = ID_TO_ECONOMY_KEY[cropId] ?? normalizeEconomyKey(cropName);
  const entry = CROP_ECONOMY[key] ?? null;
  return {
    source: SOURCE_ECONOMY,
    entry,
    note: entry
      ? "全国平均量级参考，未含土地租金与家庭用工折价的地域差异，实际收益以当地为准。"
      : `暂无「${cropName}」的成本收益参考数据。`,
  };
}

/** 名称兜底匹配：先试原名，再试去掉季节前缀（「冬小麦」→「小麦」）。 */
function normalizeEconomyKey(name: string): string {
  if (CROP_ECONOMY[name]) return name;
  const stripped = name.replace(/^(冬|春|夏|秋)/, "");
  return CROP_ECONOMY[stripped] ? stripped : name;
}
