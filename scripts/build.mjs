/**
 * 农忙参谋 — 静态资源内容哈希构建（第 19 项）。
 *
 * 目标：
 *   1. 静态 JS/CSS 复制到 dist/ 并带内容哈希文件名（app.a1b2c3.js），
 *      HTML 中的引用同步重写 —— 文件内容一变文件名就变，可安全设长缓存；
 *   2. dist/_headers 按 Cloudflare Pages 规则下发：
 *      - /style.*.css / /app.*.js / /china-divisions.*.js → immutable 一年；
 *      - /index.html 与 / → no-store（HTML 永不缓存，保证引用即时生效）；
 *      - /api/* 不在 _headers 内声明（Cloudflare Pages 对函数路由不做
 *        静态头覆盖，接口的 Cache-Control 已由各 function 自带）。
 *
 * 用法：node scripts/build.mjs （deploy 前运行；dev 仍直接用 public/，不受影响）
 */

import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = join(root, "public");
const distDir = join(root, "dist");

/** 需要带内容哈希的静态资源（HTML 引用会被重写）。 */
const HASHED = ["app.js", "style.css", "china-divisions.js"];
/** 原样复制、不加哈希（HTML 本身与页内 data 图标等）。 */
const PLAIN = ["index.html"];

// 先清空 dist：内容哈希改名后旧哈希文件会残留并被部署上传，必须重建。
rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

/** SHA-256 前 8 位十六进制。 */
function hashOf(content) {
  return createHash("sha256").update(content).digest("hex").slice(0, 8);
}

let html = readFileSync(join(publicDir, "index.html"), "utf8");

for (const name of HASHED) {
  const source = join(publicDir, name);
  const content = readFileSync(source);
  const dot = name.lastIndexOf(".");
  const hashed = `${name.slice(0, dot)}.${hashOf(content)}${name.slice(dot)}`;
  writeFileSync(join(distDir, hashed), content);
  // 重写 HTML 引用：同名前缀匹配，避免误伤其它路径。
  const pattern = new RegExp(`/${name.replace(/\./g, "\\.")}(["'?])`);
  if (!pattern.test(html)) {
    console.error(`[build] index.html 未找到对 /${name} 的引用，请检查脚本与 HTML 是否同步。`);
    process.exit(1);
  }
  html = html.replace(pattern, `/${hashed}$1`);
}

// HTML 重写后写入 dist（no-store，保证新哈希引用即时生效）。
writeFileSync(join(distDir, "index.html"), html);

// 其余静态资源（图标等）原样复制，规则外保持默认缓存行为。
for (const entry of readdirSync(publicDir)) {
  if ([...HASHED, ...PLAIN].includes(entry)) continue;
  const from = join(publicDir, entry);
  const to = join(distDir, entry);
  try {
    copyFileSync(from, to);
  } catch {
    // 目录或不可复制项跳过
  }
}

const headerLines = [
  "# 自动生成（scripts/build.mjs）—— 静态资源按内容哈希长缓存，HTML 不缓存",
  "/index.html",
  "  Cache-Control: no-store",
  "/",
  "  Cache-Control: no-store",
  "/app.*.js",
  "  Cache-Control: public, max-age=31536000, immutable",
  "/style.*.css",
  "  Cache-Control: public, max-age=31536000, immutable",
  "/china-divisions.*.js",
  "  Cache-Control: public, max-age=31536000, immutable",
];
writeFileSync(join(distDir, "_headers"), headerLines.join("\n") + "\n");

console.log("[build] dist/ 生成完成：");
for (const name of [...HASHED, "index.html", "_headers"]) {
  const files = readdirSync(distDir).filter((f) => f.startsWith(name.split(".")[0] + ".") || f === name);
  for (const f of files) console.log(`  dist/${f}`);
}
