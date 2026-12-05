#!/usr/bin/env node
/**
 * 将 AI漫剧工作流/产出分镜/ 中的标准分镜文档 (.md / .txt)
 * 直接同步写入 傻逼映创.app 的当前激活剧目 (project.json + drama-library.json)。
 *
 * 用法：
 *   node sync_to_yingchuang.mjs                 # 同步 产出分镜/ 下全部 .md/.txt
 *   node sync_to_yingchuang.mjs 第1集分镜.md     # 仅同步指定文件
 *   node sync_to_yingchuang.mjs --dry-run       # 仅预览解析结果，不写入磁盘
 *   node sync_to_yingchuang.mjs --drama "剧名"   # 指定目标剧目（默认当前激活剧目）
 */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const APP_ROOT = "/Users/zhishu/Desktop/墨鱼丸工作台.app/Contents/Resources/app";
const DATA_DIR = path.join(APP_ROOT, "data");
const LIBRARY_FILE = path.join(DATA_DIR, "drama-library.json");
const STORYBOARD_DIR = path.join(__dirname, "产出分镜");

const { appendImportedStoryboards } = await import(
  path.join(APP_ROOT, "electron/storyboard-asset-pipeline.mjs")
);
const { normalizeHeadings, stripSegmentNotes } = await import(path.join(__dirname, "normalize_headings.mjs"));
const { readProject, writeProject } = await import(
  path.join(APP_ROOT, "electron/project-storage.mjs")
);
const { removeStoryboardDocuments } = await import(
  path.join(APP_ROOT, "electron/storyboard-removal.mjs")
);
const { organizeDocuments } = await import(
  path.join(APP_ROOT, "electron/chapters.mjs")
);
const { captureStoryboardSource } = await import(
  path.join(APP_ROOT, "electron/storyboard-source.mjs")
);
const { groupChapters } = await import(
  path.join(APP_ROOT, "electron/chapters.mjs")
);

function isAppRunning() {
  try {
    const out = execSync('pgrep -f "墨鱼丸工作台.app/Contents/MacOS/Electron"', {
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
    return out.length > 0;
  } catch {
    return false;
  }
}

function parseArgs(argv) {
  const args = { dryRun: false, force: false, drama: null, files: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") args.dryRun = true;
    else if (a === "--force") args.force = true;
    else if (a === "--drama" && argv[i + 1]) args.drama = argv[++i];
    else args.files.push(a);
  }
  return args;
}

function collectFiles(targets) {
  const cleanTargets = targets.filter((t) => typeof t === "string" && t.trim().length > 0);
  if (cleanTargets.length > 0) {
    return cleanTargets.map((t) => {
      const p = path.isAbsolute(t) ? t : path.join(STORYBOARD_DIR, t);
      if (!fs.existsSync(p) || !fs.statSync(p).isFile()) {
        throw new Error(`找不到指定文件: ${p}`);
      }
      return p;
    });
  }
  if (!fs.existsSync(STORYBOARD_DIR)) {
    throw new Error(`找不到分镜目录: ${STORYBOARD_DIR}`);
  }
  return fs
    .readdirSync(STORYBOARD_DIR)
    .filter((f) => /\.(md|txt|markdown)$/i.test(f) && !f.startsWith("."))
    .map((f) => path.join(STORYBOARD_DIR, f))
    .filter((p) => fs.statSync(p).isFile())
    .sort((a, b) => a.localeCompare(b, "zh-CN", { numeric: true }));
}

function writeAtomic(filePath, dataObj) {
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(dataObj), "utf8");
  fs.renameSync(tmp, filePath);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (!args.dryRun && !args.force && isAppRunning()) {
    console.error(
      "❌ 检测到「墨鱼丸工作台」正在运行！\n" +
        "   为避免软件退出时用内存覆盖磁盘数据，请先退出墨鱼丸后再运行本脚本（或加 --dry-run 预览）。"
    );
    process.exit(1);
  }

  if (!fs.existsSync(LIBRARY_FILE)) throw new Error(`找不到剧目索引文件: ${LIBRARY_FILE}`);
  const library = JSON.parse(fs.readFileSync(LIBRARY_FILE, "utf8"));
  const targetDrama = args.drama
    ? library.dramas.find((d) => d.id === args.drama || d.name === args.drama)
    : library.dramas.find((d) => d.id === library.activeId) || library.dramas[0];
  if (!targetDrama) throw new Error(`未找到目标剧目: ${args.drama || library.activeId}`);

  const dramaDir = path.join(DATA_DIR, "dramas", targetDrama.id);
  const projectFile = path.join(dramaDir, "project.json");
  if (!fs.existsSync(projectFile)) throw new Error(`找不到剧目数据文件: ${projectFile}`);

  const files = collectFiles(args.files);
  if (files.length === 0) {
    console.log(`ℹ️ ${STORYBOARD_DIR} 中暂无可同步的 .md / .txt 分镜文件。`);
    return;
  }

  // 新版墨鱼丸把文档拆分存放在 project-parts/，必须用 App 自带的读写函数
  let state = await readProject(projectFile);
  state.documents ||= [];
  state.videos ||= [];

  // 读取本地文件（自动把「## 第 01 段」转换成「## 第2集 · 第01段（27.5秒）」）
  const incoming = files.map((fp) => ({
    fp,
    name: path.basename(fp),
    // 再去掉【本段节奏设计原因】【时长核算计算器】等非提示词内容（桌面原文件不改）
    content: stripSegmentNotes(
      normalizeHeadings(fs.readFileSync(fp, "utf8"), path.basename(fp)).text
    ).text,
  }));

  // 同名文档：内容没变就跳过；内容变了就先删除旧的再导入新的（等同于在 App 里点删除再上传）
  const existingByName = new Map();
  for (const d of state.documents) {
    if (!d.manualStoryboard && !d.sourceOwnerId) existingByName.set(d.name, d);
  }
  const replaceIds = [];
  const toImport = [];
  const unchanged = [];
  for (const item of incoming) {
    const old = existingByName.get(item.name);
    const oldSource = old?.sourceSnapshot?.content ?? old?.content;
    if (old && (oldSource === item.content || old.content === item.content)) { unchanged.push(item.name); continue; }
    if (old) replaceIds.push(old.id);
    toImport.push(item);
  }

  if (toImport.length === 0) {
    console.log("ℹ️ 所有文件均已存在且内容未变化，无需重复写入。");
    return;
  }

  if (replaceIds.length) state = removeStoryboardDocuments(state, replaceIds);

  // 照搬 App 上传逻辑：文件复制到 documents/<id>/，再整理章节、记录原文快照
  const nowIso = new Date().toISOString();
  const raw = toImport.map((item) => {
    const id = randomUUID();
    const dir = path.join(dramaDir, "documents", id);
    const originalPath = path.join(dir, item.name);
    if (!args.dryRun) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(originalPath, item.content, "utf8");
    }
    return { id, name: item.name, content: item.content, originalPath };
  });
  const newDocs = organizeDocuments(raw).map((d) => captureStoryboardSource({ ...d, importedAt: nowIso }));
  const { state: nextState, added } = appendImportedStoryboards(state, newDocs);

  const chapters = groupChapters(nextState.documents || [], nextState.videos || []);
  const summary = {
    drama: `${targetDrama.name} (${targetDrama.id})`,
    新导入: added.map((d) => d.name),
    替换旧版: replaceIds.length,
    未变化跳过: unchanged,
    totalDocuments: (nextState.documents || []).length,
    totalChapters: chapters.length,
    totalVideos: (nextState.videos || []).length,
    totalAssets: (nextState.assets || []).length,
  };

  if (args.dryRun) {
    console.log("🔍 [Dry Run] 解析预览结果（未写入磁盘）：");
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  // 写入前自动备份 project.json + project-parts/
  const backupDir = path.join(dramaDir, "sync-backups", nowIso.replace(/[:.]/g, "-"));
  fs.mkdirSync(backupDir, { recursive: true });
  fs.copyFileSync(projectFile, path.join(backupDir, "project.json"));
  const partsDir = path.join(dramaDir, "project-parts");
  if (fs.existsSync(partsDir)) fs.cpSync(partsDir, path.join(backupDir, "project-parts"), { recursive: true });

  await writeProject(projectFile, nextState);

  const nextLibrary = {
    ...library,
    dramas: library.dramas.map((d) =>
      d.id === targetDrama.id
        ? {
            ...d,
            updatedAt: nowIso,
            documentCount: summary.totalDocuments,
            chapterCount: summary.totalChapters,
            videoCount: summary.totalVideos,
            assetCount: summary.totalAssets,
          }
        : d
    ),
  };
  writeAtomic(LIBRARY_FILE, nextLibrary);

  console.log("✅ 已成功同步写入墨鱼丸工作台！");
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error("❌ 同步失败：", err?.message || err);
  process.exit(1);
});
