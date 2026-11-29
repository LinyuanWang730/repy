const { app, BrowserWindow, Menu, shell, ipcMain, dialog, clipboard, screen } = require("electron");
const path = require("path");
const fs = require("fs");
const http = require("http");
const https = require("https");
const os = require("os");
const { spawn } = require("child_process");

const isDev = !app.isPackaged;
const isMac = process.platform === "darwin";
const INDEX = path.join(__dirname, "src", "index.html");
const PRELOAD = path.join(__dirname, "preload.js");
const SNAPSHOT_FILE = "agent-snapshot.json";
const API_PORT_START = 47821;

// 应用名统一叫 Repy：快捷方式、任务栏、卸载列表、关于面板都读这个
if (isMac) app.setName("Repy");

/* 改名前 userData 目录叫「训练记录生成器」，目录名跟着产品名变会让老记录找不到。
   只要旧目录还在，就固定继续用它——两版共用同一份数据，来回装也不会丢。 */
(function pinUserData() {
  try {
    const legacy = path.join(app.getPath("appData"), "训练记录生成器");
    if (fs.existsSync(legacy)) app.setPath("userData", legacy);
  } catch (err) {}
})();

let win = null;
let apiPort = 0;
let snapshotCache = null;

/* ---------------- 主进程日志：导出日志时和渲染层日志合并 ---------------- */

const MAIN_LOGS = [];
const LOG_LIMIT = 600;

function stamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function mlog(scope, message) {
  MAIN_LOGS.push(`[${stamp()}] [${scope}] ${message}`);
  if (MAIN_LOGS.length > LOG_LIMIT) MAIN_LOGS.splice(0, MAIN_LOGS.length - LOG_LIMIT);
}

process.on("uncaughtException", err => mlog("main:error", err && err.stack ? err.stack : String(err)));
process.on("unhandledRejection", err => mlog("main:reject", String(err)));

/* ---------------- 数据快照：给 AI / 本地接口用 ---------------- */

function snapshotPath() {
  return path.join(app.getPath("userData"), SNAPSHOT_FILE);
}

function saveSnapshot(payload) {
  if (!payload || typeof payload !== "object") return;
  snapshotCache = payload;
  try {
    fs.writeFileSync(snapshotPath(), JSON.stringify(payload, null, 2), "utf8");
  } catch (err) {
    console.warn("snapshot write failed:", err.message);
  }
}

/* ---------------- 记录文件夹：真身可以住在一个普通文件夹里 ----------------
   切到某个文件夹以后，记录的真身就是那个文件夹里的 repy-records.json，
   localStorage 退成缓存：每次启动由 preload 先把文件夹读进 localStorage，
   之后每次保存再写回去。身材照放 photos/ 下，一张一个文件，另有一份 index.json 记日期和缩略图。
   配置写在应用数据目录的 folder-config.json 里——文件夹被删了也还知道原来指的是哪儿。 */

const FOLDER_CONFIG_FILE = "folder-config.json";
const FOLDER_DATA_FILE = "repy-records.json";
const FOLDER_PHOTO_DIR = "photos";
const FOLDER_PHOTO_INDEX = "index.json";
const FOLDER_BACKUP_DIR = "backups";
const FOLDER_SCHEMA = 1;

/* 全量数据键：切换文件夹、启动比对都认这一份清单 */
const DATA_KEYS = [
  "fitness-log-v1",
  "fitness-log-records-v2",
  "fitness-log-custom-actions-v1",
  "fitness-log-week-plan-v1",
  "fitness-log-settings-v1",
  "fitness-log-hidden-actions-v1",
  "fitness-log-chat-lines-v1",
  "fitness-log-backfill-v1",
  "fitness-log-trend-v1",
  "fitness-log-day-notes-v1",
  "fitness-log-body-v1",
  "fitness-log-trend-prefs-v1",
  "overview-ai-strip-hidden-v1",
  "release-seen-version",
  "repy-rightbar-closed-v1",
  "repy-backfill-no-prompt-v1"
];

let lastPickedDir = "";

/* 双机共用一个文件夹时的「谁最后写的」：
   folderSeenAt —— 启动时在文件里看到的时间；
   lastWrittenAt —— 我们刚刚自己写出去的时间。
   只有这两个都不认识的时间戳 + 别的主机名，才算「另一台机器动过」。 */
let folderSeenAt = "";
let lastWrittenAt = "";
let lastConflictSig = "";

function normalizeDir(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  try { return path.resolve(text); } catch (err) { return text; }
}

function folderConfigPath() {
  return path.join(app.getPath("userData"), FOLDER_CONFIG_FILE);
}

function readFolderConfig() {
  try {
    const data = JSON.parse(fs.readFileSync(folderConfigPath(), "utf8"));
    return data && typeof data === "object" ? data : {};
  } catch (err) {
    return {};
  }
}

function writeFolderConfig(patch) {
  const next = Object.assign({}, readFolderConfig(), patch || {});
  try {
    fs.mkdirSync(app.getPath("userData"), { recursive: true });
    atomicWrite(folderConfigPath(), JSON.stringify(next, null, 2));
  } catch (err) {
    mlog("folder:error", "config " + err.message);
  }
  return next;
}

/* 只往已经存在的目录里落盘：文件夹被挪走、U 盘拔了的时候，
   绝不能靠 mkdir 把它「变」回来，否则用户搬走的那个文件夹会凭空复活，数据一分为二。 */
function atomicWrite(file, text) {
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, file);
}

function folderDataPath(dir) {
  return path.join(dir, FOLDER_DATA_FILE);
}

function folderPhotoRoot(dir) {
  return path.join(dir, FOLDER_PHOTO_DIR);
}

function photoDataPath(dir, id) {
  return path.join(folderPhotoRoot(dir), encodeURIComponent(String(id)) + ".json");
}

function backupRoot() {
  return path.join(app.getPath("userData"), FOLDER_BACKUP_DIR);
}

/* 渲染层只能往这三类地方写：当前记录文件夹、刚选过的那个文件夹、备份目录 */
function allowDir(dir) {
  const target = normalizeDir(dir);
  if (!target) return false;
  const cfg = readFolderConfig();
  if (target === normalizeDir(cfg.recordsDir)) return true;
  if (lastPickedDir && target === lastPickedDir) return true;
  const root = backupRoot();
  return target === root || target.startsWith(root + path.sep);
}

function readFolderData(dir) {
  try {
    const file = folderDataPath(dir);
    if (!fs.existsSync(file)) return null;
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!data || typeof data !== "object") return null;
    if (!data.data || typeof data.data !== "object") return null;
    return data;
  } catch (err) {
    mlog("folder:error", "read " + err.message);
    return null;
  }
}

function readPhotoIndex(dir) {
  try {
    const file = path.join(folderPhotoRoot(dir), FOLDER_PHOTO_INDEX);
    if (!fs.existsSync(file)) return [];
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(data && data.photos) ? data.photos.filter(item => item && item.id) : [];
  } catch (err) {
    return [];
  }
}

function writePhotoIndex(dir, photos) {
  const list = photos.slice().sort((a, b) => {
    const left = String(a.date || "");
    const right = String(b.date || "");
    if (left !== right) return left < right ? -1 : 1;
    return (Number(a.ts) || 0) - (Number(b.ts) || 0);
  });
  fs.mkdirSync(folderPhotoRoot(dir), { recursive: true });
  atomicWrite(path.join(folderPhotoRoot(dir), FOLDER_PHOTO_INDEX), JSON.stringify({ photos: list }, null, 0));
}

/* 文件夹占多大：数据文件 + photos/ 里的全部 json。
   不算目录本身的开销，只给用户一个「大概几百 MB」的量级感 */
function folderBytes(dir) {
  let total = 0;
  try {
    const file = folderDataPath(dir);
    if (fs.existsSync(file)) total += fs.statSync(file).size;
  } catch (err) {}
  try {
    const root = folderPhotoRoot(dir);
    if (fs.existsSync(root)) {
      for (const name of fs.readdirSync(root)) {
        try { total += fs.statSync(path.join(root, name)).size; } catch (err) {}
      }
    }
  } catch (err) {}
  return total;
}

function photoBytes(dir) {
  let total = 0;
  try {
    const root = folderPhotoRoot(dir);
    if (fs.existsSync(root)) {
      for (const name of fs.readdirSync(root)) {
        if (!/\.json$/i.test(name) || name === FOLDER_PHOTO_INDEX) continue;
        try { total += fs.statSync(path.join(root, name)).size; } catch (err) {}
      }
    }
  } catch (err) {}
  return total;
}

function folderStats(dir) {
  const data = readFolderData(dir);
  const photos = readPhotoIndex(dir);
  let records = 0;
  let days = 0;
  let actions = 0;
  if (data) {
    try {
      const db = JSON.parse(data.data["fitness-log-records-v2"] || "{}");
      Object.keys(db || {}).forEach(day => {
        const list = Array.isArray(db[day]) ? db[day] : [];
        if (list.length) {
          days += 1;
          records += list.length;
        }
      });
    } catch (err) {}
    try {
      const list = JSON.parse(data.data["fitness-log-custom-actions-v1"] || "[]");
      actions = Array.isArray(list) ? list.length : 0;
    } catch (err) {}
  }
  return {
    records,
    days,
    actions,
    photos: photos.length,
    bytes: folderBytes(dir),
    photoBytes: photoBytes(dir),
    device: data ? String(data.device || "") : "",
    savedAt: data ? String(data.savedAt || "") : "",
    version: data ? String(data.version || "") : ""
  };
}

/* 备份只留最近 10 份：照片占地方，攒多了会把盘吃满 */
function pruneBackups(keep) {
  try {
    const root = backupRoot();
    if (!fs.existsSync(root)) return;
    const dirs = fs.readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => {
        let time = 0;
        try { time = fs.statSync(path.join(root, entry.name)).mtimeMs; } catch (err) {}
        return { name: entry.name, time };
      })
      .sort((a, b) => b.time - a.time);
    dirs.slice(keep).forEach(entry => {
      try { fs.rmSync(path.join(root, entry.name), { recursive: true, force: true }); } catch (err) {}
    });
  } catch (err) {}
}

function makeBackupDir() {
  const name = stamp().replace(/[: ]/g, "-");
  let dir = path.join(backupRoot(), name);
  let index = 1;
  while (fs.existsSync(dir)) {
    index += 1;
    dir = path.join(backupRoot(), name + "-" + index);
  }
  fs.mkdirSync(dir, { recursive: true });
  pruneBackups(10);
  return dir;
}

function copyPhotoFiles(from, to, skipExisting) {
  const src = folderPhotoRoot(from);
  if (!fs.existsSync(src)) return 0;
  let count = 0;
  try {
    for (const name of fs.readdirSync(src)) {
      if (!/\.json$/i.test(name) || name === FOLDER_PHOTO_INDEX) continue;
      const dest = path.join(folderPhotoRoot(to), name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (skipExisting && fs.existsSync(dest)) continue;
      fs.copyFileSync(path.join(src, name), dest);
      count += 1;
    }
    const sourceIndex = readPhotoIndex(from);
    if (sourceIndex.length) {
      if (skipExisting) {
        const existing = readPhotoIndex(to);
        const seen = new Set(existing.map(item => item.id));
        const added = sourceIndex.filter(item => !seen.has(item.id));
        if (added.length) writePhotoIndex(to, existing.concat(added));
      } else {
        writePhotoIndex(to, sourceIndex);
      }
    }
  } catch (err) {
    mlog("folder:error", "copy photos " + err.message);
  }
  return count;
}

function writeFolderPayload(dir, raw) {
  if (!dir) return false;
  if (!fs.existsSync(dir)) return false;   /* 文件夹不在了就认输，别凭空造一个出来 */
  try {
    const savedAt = new Date().toISOString();
    atomicWrite(folderDataPath(dir), JSON.stringify({
      app: "repy",
      kind: "records-folder",
      schema: FOLDER_SCHEMA,
      version: app.getVersion(),
      device: os.hostname(),
      savedAt,
      data: raw || {}
    }, null, 2));
    /* 记下「这一笔是我们自己写的」，下次写之前就知道文件有没有被别人动过 */
    if (normalizeDir(readFolderConfig().recordsDir) === normalizeDir(dir)) lastWrittenAt = savedAt;
    return true;
  } catch (err) {
    mlog("folder:error", "write " + err.message);
    return false;
  }
}

function writeFolderPhoto(dir, meta, data) {
  if (!dir || !meta || !meta.id || !data) return false;
  if (!fs.existsSync(dir)) return false;
  try {
    fs.mkdirSync(folderPhotoRoot(dir), { recursive: true });
    atomicWrite(photoDataPath(dir, meta.id), JSON.stringify({ data: String(data) }));
    const index = readPhotoIndex(dir).filter(item => item.id !== meta.id);
    index.push(meta);
    writePhotoIndex(dir, index);
    return true;
  } catch (err) {
    mlog("folder:error", "photo write " + err.message);
    return false;
  }
}

function dropFolderPhoto(dir, id) {
  if (!dir || !id) return false;
  try {
    fs.rmSync(photoDataPath(dir, id), { force: true });
    writePhotoIndex(dir, readPhotoIndex(dir).filter(item => item.id !== id));
    return true;
  } catch (err) {
    mlog("folder:error", "photo drop " + err.message);
    return false;
  }
}

/* 只读文件头（设备名 / 时间 / 版本），不把整份 data 解析出来给外部 */
function folderHeader(dir) {
  try {
    const file = folderDataPath(dir);
    if (!fs.existsSync(file)) return null;
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!data || typeof data !== "object") return null;
    return {
      device: String(data.device || ""),
      savedAt: String(data.savedAt || ""),
      version: String(data.version || "")
    };
  } catch (err) {
    return null;
  }
}

/* 文件夹放网盘、两台机器先后用同一份，最容易出的事故是：
   A 还开着窗口（内存里是早上的数据）→ B 写了晚上的 → A 一保存，把 B 的全盖掉。
   所以每次写之前先看一眼文件头：时间不是我们认识的那个、又不是本机写的，就判定别人动过。 */
function detectForeignWrite(dir) {
  const head = folderHeader(dir);
  if (!head || !head.savedAt) return null;
  if (head.savedAt === folderSeenAt || head.savedAt === lastWrittenAt) return null;
  if (head.device === os.hostname()) return null;
  return { device: head.device || "另一台电脑", savedAt: head.savedAt };
}

/* 冲突时先把别人那份原样存进备份，再写本机的——任何一方都不许丢 */
function stashForeign(dir, info) {
  const sig = info.device + "|" + info.savedAt;
  if (sig === lastConflictSig) return { dir: "", repeated: true };
  lastConflictSig = sig;
  try {
    const target = makeBackupDir();
    const file = folderDataPath(dir);
    if (fs.existsSync(file)) fs.copyFileSync(file, folderDataPath(target));
    mlog("folder", `conflict device=${info.device} at=${info.savedAt} -> ${target}`);
    return { dir: target, repeated: false };
  } catch (err) {
    mlog("folder:error", "stash " + err.message);
    return { dir: "", repeated: false };
  }
}

function folderStatePayload() {
  const cfg = readFolderConfig();
  const dir = normalizeDir(cfg.recordsDir);
  const exists = dir ? fs.existsSync(dir) : false;
  const hasData = exists ? Boolean(readFolderData(dir)) : false;
  return {
    ok: true,
    configured: Boolean(dir),
    dir,
    exists,
    hasData,
    host: os.hostname(),          /* 本机叫什么：跟文件里的 device 一比就知道是谁写的 */
    fallback: Boolean(cfg.fallback),
    previousDir: normalizeDir(cfg.previousDir),
    canUndo: Boolean(cfg.lastBackup) && fs.existsSync(String(cfg.lastBackup || "")),
    lastBackup: String(cfg.lastBackup || ""),
    stats: exists && hasData
      ? folderStats(dir)
      : { records: 0, days: 0, actions: 0, photos: 0, bytes: 0, photoBytes: 0, device: "", savedAt: "", version: "" }
  };
}

/* ---------------- 本地只读接口（给 AI agent 用） ---------------- */

function sendJson(res, code, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function startAgentApi(port, attempt = 0) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const route = url.pathname.replace(/\/+$/, "") || "/";
    const snap = snapshotCache;

    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET,OPTIONS",
        "Access-Control-Allow-Headers": "*"
      });
      return res.end();
    }

    if (route === "/" || route === "/health") {
      return sendJson(res, 200, {
        ok: true,
        app: "fitness-log-generator",
        version: app.getVersion(),
        port: apiPort,
        ready: Boolean(snap),
        endpoints: ["/health", "/snapshot", "/records", "/records?date=YYYY-MM-DD", "/plan", "/actions"]
      });
    }

    if (!snap) {
      return sendJson(res, 503, { ok: false, message: "应用还在启动，稍后再试" });
    }

    if (route === "/snapshot") return sendJson(res, 200, snap);

    if (route === "/records") {
      const day = url.searchParams.get("date");
      if (day) {
        const list = (snap.records || {})[day] || [];
        return sendJson(res, 200, { date: day, count: list.length, records: list });
      }
      return sendJson(res, 200, { ok: true, records: snap.records || {} });
    }

    if (route === "/plan") return sendJson(res, 200, { ok: true, weekPlan: snap.weekPlan || {} });
    if (route === "/actions") return sendJson(res, 200, { ok: true, actions: snap.actions || [] });

    return sendJson(res, 404, { ok: false, message: "没有这个接口" });
  });

  server.on("error", err => {
    if (err.code === "EADDRINUSE" && attempt < 12) {
      startAgentApi(port + 1, attempt + 1);
      return;
    }
    console.warn("agent api failed:", err.message);
  });

  server.listen(port, "127.0.0.1", () => {
    apiPort = port;
    mlog("api", "agent api on http://127.0.0.1:" + port);
    console.log("agent api on http://127.0.0.1:" + port);
  });
}

/* ---------------- 更新：读取 update.json，比对版本，拉起安装包 ---------------- */

function versionParts(text) {
  return String(text || "")
    .split(/[.\-+]/)
    .map(piece => parseInt(piece, 10))
    .map(num => (Number.isFinite(num) ? num : 0));
}

function compareVersion(a, b) {
  const left = versionParts(a);
  const right = versionParts(b);
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (left[i] || 0) - (right[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function updateManifestPaths() {
  const list = [];
  if (isDev) list.push(path.join(__dirname, "update.json"));
  list.push(path.join(process.resourcesPath || __dirname, "update.json"));
  list.push(path.join(path.dirname(app.getPath("exe")), "update.json"));
  return list;
}

function readUpdateManifest() {
  for (const file of updateManifestPaths()) {
    try {
      if (!fs.existsSync(file)) continue;
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      if (data && typeof data === "object") return { file, data };
    } catch (err) {
      console.warn("update manifest invalid:", file, err.message);
    }
  }
  return null;
}

function launchInstaller(file) {
  // NSIS 静默安装只存在于 Windows；mac 的 dmg 是挂载 + 拖拽，走 openMacImage
  if (isMac) {
    mlog("update", "skip silent install on mac: " + file);
    return false;
  }
  try {
    const child = spawn(file, ["/S"], { detached: true, stdio: "ignore", windowsVerbatimArguments: true });
    child.unref();
    mlog("update", "launch installer: " + file);
    setTimeout(() => app.quit(), 700);
    return true;
  } catch (err) {
    mlog("update:error", err.message);
    return false;
  }
}

/* mac：把 dmg 用「磁盘映像」的方式打开，用户把 app 拖进 Applications */
async function openMacImage(file) {
  mlog("update", "open dmg: " + file);
  const error = await shell.openPath(file);
  return {
    ok: !error,
    path: file,
    mac: true,
    error: error || "",
    message: error
      ? "dmg 没能打开：" + error
      : "dmg 已打开：把「Repy」拖进 Applications，选「替换」就完成升级，记录不会丢。"
  };
}

function downloadInstaller(url, target) {
  return new Promise((resolve, reject) => {
    const request = (link, depth = 0) => {
      if (depth > 4) return reject(new Error("重定向次数过多"));
      /* update.json 允许 http 内网镜像，重定向也可能换协议，按当前链接选模块 */
      const mod = /^https:/i.test(link) ? https : http;
      mod
        .get(link, res => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume();
            return request(new URL(res.headers.location, link).toString(), depth + 1);
          }
          if (res.statusCode !== 200) {
            res.resume();
            return reject(new Error("下载失败，HTTP " + res.statusCode));
          }
          const out = fs.createWriteStream(target);
          res.pipe(out);
          out.on("finish", () => out.close(() => resolve(target)));
          out.on("error", reject);
        })
        .on("error", reject);
    };
    request(url);
  });
}

/* ---------------- 菜单 ---------------- */

/**
 * Windows 上直接去掉菜单栏，界面自带导航。
 * macOS 上不能没有菜单：Cmd+C / Cmd+V / Cmd+Z / Cmd+Q 全靠它，删掉输入框就没法复制粘贴了。
 */
function applyMenu() {
  if (!isMac) {
    Menu.setApplicationMenu(null);
    return;
  }
  const template = [
    {
      label: app.name,
      submenu: [
        { role: "about", label: "关于 Repy" },
        { type: "separator" },
        { role: "hide", label: "隐藏 Repy" },
        { role: "hideOthers", label: "隐藏其他" },
        { role: "unhide", label: "全部显示" },
        { type: "separator" },
        { role: "quit", label: "退出 Repy" }
      ]
    },
    {
      label: "编辑",
      submenu: [
        { role: "undo", label: "撤销" },
        { role: "redo", label: "重做" },
        { type: "separator" },
        { role: "cut", label: "剪切" },
        { role: "copy", label: "复制" },
        { role: "paste", label: "粘贴" },
        { role: "selectAll", label: "全选" }
      ]
    },
    {
      label: "显示",
      submenu: [
        { role: "reload", label: "重新载入" },
        { role: "toggleDevTools", label: "开发者工具" },
        { type: "separator" },
        { role: "resetZoom", label: "实际大小" },
        { role: "zoomIn", label: "放大" },
        { role: "zoomOut", label: "缩小" },
        { type: "separator" },
        { role: "togglefullscreen", label: "进入全屏" }
      ]
    },
    {
      label: "窗口",
      submenu: [
        { role: "minimize", label: "最小化" },
        { role: "zoom", label: "缩放" },
        { type: "separator" },
        { role: "front", label: "前置全部窗口" }
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* ---------------- 窗口 ---------------- */

function createWindow() {
  // 13 寸笔记本（尤其 mac）工作区只有 800 多高，按屏幕收一下，别让窗口顶出屏幕
  const work = screen.getPrimaryDisplay().workAreaSize;
  win = new BrowserWindow({
    width: Math.min(1280, work.width - 40),
    height: Math.min(920, work.height - 40),
    minWidth: 900,
    minHeight: 640,
    backgroundColor: "#f3f2ed",
    title: "Repy",
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      preload: PRELOAD
    }
  });

  applyMenu();
  win.loadFile(INDEX);

  win.once("ready-to-show", () => {
    win.show();
  });

  // F12 / Ctrl(Cmd)+Shift+I 打开 DevTools，Ctrl(Cmd)+R 刷新
  win.webContents.on("before-input-event", (event, input) => {
    const key = (input.key || "").toLowerCase();
    const mod = input.control || input.meta;
    if (key === "f12") {
      win.webContents.toggleDevTools();
      event.preventDefault();
    }
    if (mod && input.shift && key === "i") {
      win.webContents.toggleDevTools();
      event.preventDefault();
    }
    if (mod && key === "r") {
      win.webContents.reloadIgnoringCache();
      event.preventDefault();
    }
  });

  // 外部链接一律丢给系统浏览器，不在应用内跳走
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });

  win.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith("file://")) event.preventDefault();
  });

  win.on("closed", () => {
    win = null;
  });
}

// 开发模式：index.html 一存盘就自动刷新窗口
function watchSource() {
  if (!isDev) return;
  let timer = null;
  try {
    fs.watch(path.dirname(INDEX), (eventType, filename) => {
      if (filename !== "index.html") return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (win && !win.isDestroyed()) win.webContents.reloadIgnoringCache();
      }, 120);
    });
  } catch (err) {
    console.warn("watch failed:", err.message);
  }
}

/* ---------------- IPC ---------------- */

ipcMain.on("data:snapshot", (event, payload) => saveSnapshot(payload));

/* 启动时同步交付：preload 在页面脚本之前把它写进 localStorage，
   这样界面第一次渲染读到的就是文件夹里的数据，不会先闪一下旧内容。 */
ipcMain.on("folder:boot", event => {
  const cfg = readFolderConfig();
  const dir = normalizeDir(cfg.recordsDir);
  const base = { keys: DATA_KEYS };
  if (!dir) {
    event.returnValue = Object.assign(base, { ok: true, mode: "local" });
    return;
  }
  if (!fs.existsSync(dir)) {
    event.returnValue = Object.assign(base, { ok: false, mode: "fallback", dir, reason: "missing" });
    return;
  }
  const data = readFolderData(dir);
  if (!data) {
    event.returnValue = Object.assign(base, { ok: false, mode: "fallback", dir, reason: "empty" });
    return;
  }
  folderSeenAt = String(data.savedAt || "");
  event.returnValue = Object.assign(base, {
    ok: true,
    mode: "folder",
    dir,
    raw: data.data,
    savedAt: folderSeenAt,
    device: String(data.device || ""),
    host: os.hostname()
  });
});

ipcMain.handle("folder:state", () => folderStatePayload());

ipcMain.handle("folder:pick", async () => {
  const result = await dialog.showOpenDialog(win, {
    title: "选一个文件夹放训练记录",
    buttonLabel: "用这个文件夹",
    properties: ["openDirectory", "createDirectory"]
  });
  if (result.canceled || !result.filePaths.length) return { ok: false, canceled: true };
  lastPickedDir = normalizeDir(result.filePaths[0]);
  return { ok: true, dir: lastPickedDir };
});

ipcMain.handle("folder:read", (event, payload) => {
  const dir = normalizeDir(payload && payload.dir);
  if (!dir) return { ok: false, error: "没有文件夹路径" };
  if (!fs.existsSync(dir)) return { ok: false, reason: "missing", dir };
  const data = readFolderData(dir);
  const photos = readPhotoIndex(dir).map(item => ({
    id: item.id,
    date: item.date,
    ts: item.ts,
    w: item.w,
    h: item.h
  }));
  const stats = folderStats(dir);
  if (!data) {
    /* 没有数据文件，和「有文件但读坏了」要分开说：后者绝不能让人一键覆盖掉 */
    const broken = fs.existsSync(folderDataPath(dir));
    return { ok: false, reason: broken ? "broken" : "empty", dir, photos, stats };
  }
  return {
    ok: true,
    dir,
    raw: data.data,
    photos,
    stats,
    savedAt: String(data.savedAt || ""),
    version: String(data.version || ""),
    device: String(data.device || "")
  };
});

/* 只把缺的照片连数据一起交出去：已经有的不必再传一遍 */
ipcMain.handle("folder:photos", (event, payload) => {
  const dir = normalizeDir(payload && payload.dir);
  if (!dir || !fs.existsSync(dir)) return [];
  const want = Array.isArray(payload && payload.ids) ? payload.ids : null;
  const index = readPhotoIndex(dir);
  const items = want ? index.filter(meta => want.includes(meta.id)) : index;
  const out = [];
  items.forEach(meta => {
    try {
      const file = photoDataPath(dir, meta.id);
      if (!fs.existsSync(file)) return;
      const blob = JSON.parse(fs.readFileSync(file, "utf8"));
      out.push({ meta, data: String((blob && blob.data) || "") });
    } catch (err) {}
  });
  return out;
});

/* 每次保存（syncSnapshot 里带着叫）把全量数据写回当前文件夹。
   写之前先看文件有没有被别人动过：动过就先备份别人的，再写自己的，然后把冲突告诉界面。 */
ipcMain.handle("folder:save", (event, payload) => {
  const dir = normalizeDir(readFolderConfig().recordsDir);
  if (!dir) return { ok: false, reason: "no-folder" };
  const raw = (payload && payload.raw) || {};
  const foreign = detectForeignWrite(dir);
  if (foreign) {
    const stash = stashForeign(dir, foreign);
    const ok = writeFolderPayload(dir, raw);
    return {
      ok,
      dir,
      conflict: {
        device: foreign.device,
        savedAt: foreign.savedAt,
        stash: stash.dir,
        repeated: Boolean(stash.repeated)
      }
    };
  }
  return { ok: writeFolderPayload(dir, raw), dir };
});

/* 关窗口前的最后一笔：不等回执，写就是了。
   这里来不及弹窗，但别人的那份仍然先收进备份，不会被这一笔抹掉。 */
ipcMain.on("folder:saveNow", (event, payload) => {
  const dir = normalizeDir(readFolderConfig().recordsDir);
  if (!dir) return;
  const foreign = detectForeignWrite(dir);
  if (foreign) stashForeign(dir, foreign);
  writeFolderPayload(dir, (payload && payload.raw) || {});
});

ipcMain.handle("folder:photoPut", (event, payload) => {
  const dir = normalizeDir(readFolderConfig().recordsDir);
  return { ok: writeFolderPhoto(dir, payload && payload.meta, payload && payload.data) };
});

ipcMain.handle("folder:photoDrop", (event, payload) => {
  const dir = normalizeDir(readFolderConfig().recordsDir);
  return { ok: dropFolderPhoto(dir, payload && payload.id) };
});

/* 切换用：目标文件夹由用户刚选过，写之前先备份现在这份 */
ipcMain.handle("folder:backup", (event, payload) => {
  const dir = makeBackupDir();
  const raw = (payload && payload.raw) || {};
  const wrote = writeFolderPayload(dir, raw);
  const current = normalizeDir(readFolderConfig().recordsDir);
  let copied = 0;
  if (current && fs.existsSync(current)) copied = copyPhotoFiles(current, dir);
  mlog("folder", `backup -> ${dir} photos=${copied}`);
  return { ok: wrote, dir, photos: copied };
});

ipcMain.handle("folder:writeData", (event, payload) => {
  const dir = normalizeDir(payload && payload.dir);
  if (!allowDir(dir)) return { ok: false, error: "这个文件夹不在可写范围里" };
  return { ok: writeFolderPayload(dir, (payload && payload.raw) || {}), dir };
});

ipcMain.handle("folder:writePhoto", (event, payload) => {
  const dir = normalizeDir(payload && payload.dir);
  if (!allowDir(dir)) return { ok: false, error: "这个文件夹不在可写范围里" };
  return { ok: writeFolderPhoto(dir, payload && payload.meta, payload && payload.data) };
});

ipcMain.handle("folder:copyPhotos", (event, payload) => {
  const from = normalizeDir(payload && payload.from);
  const to = normalizeDir(payload && payload.to);
  if (!from || !to) return { ok: false, error: "缺少文件夹" };
  if (!allowDir(to)) return { ok: false, error: "这个文件夹不在可写范围里" };
  if (!fs.existsSync(from)) return { ok: false, error: "来源文件夹不在了" };
  const count = copyPhotoFiles(from, to, true);
  return { ok: true, count };
});

ipcMain.handle("folder:wipe", (event, payload) => {
  const dir = normalizeDir(payload && payload.dir);
  if (!allowDir(dir)) return { ok: false, error: "这个文件夹不在可写范围里" };
  try {
    if (payload && payload.data) fs.rmSync(folderDataPath(dir), { force: true });
    if (payload && payload.photos) fs.rmSync(folderPhotoRoot(dir), { recursive: true, force: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("folder:set", (event, payload) => {
  const dir = normalizeDir(payload && payload.dir);
  if (!dir) return { ok: false, error: "没有文件夹路径" };
  const cfg = readFolderConfig();
  const previous = normalizeDir(cfg.recordsDir);
  writeFolderConfig({
    recordsDir: dir,
    previousDir: previous,
    previousAt: new Date().toISOString(),
    lastBackup: String((payload && payload.backupDir) || cfg.lastBackup || ""),
    fallback: false
  });
  mlog("folder", `switch ${previous || "(local)"} -> ${dir}`);
  return { ok: true, dir, previousDir: previous };
});

ipcMain.handle("folder:undo", () => {
  const cfg = readFolderConfig();
  const backup = normalizeDir(cfg.lastBackup);
  if (!backup || !fs.existsSync(backup)) return { ok: false, error: "没有可撤销的备份" };
  const data = readFolderData(backup);
  if (!data) return { ok: false, error: "备份文件读不出来" };
  const restoreDir = normalizeDir(cfg.previousDir);
  writeFolderConfig({ recordsDir: restoreDir, previousDir: "", lastBackup: "", fallback: false });
  mlog("folder", `undo -> ${restoreDir || "(local)"} from ${backup}`);
  return { ok: true, dir: restoreDir, backup, raw: data.data, photos: readPhotoIndex(backup) };
});

/* 文件夹不见了：清掉配置，用本机缓存接着用 */
ipcMain.handle("folder:detach", () => {
  writeFolderConfig({ recordsDir: "", previousDir: "", fallback: false });
  mlog("folder", "detach -> local");
  return { ok: true };
});

ipcMain.handle("folder:open", async () => {
  const dir = normalizeDir(readFolderConfig().recordsDir);
  if (!dir) {
    const fallback = app.getPath("userData");
    try {
      fs.mkdirSync(fallback, { recursive: true });
    } catch (err) {}
    const error = await shell.openPath(fallback);
    return { ok: !error, error: error || "", dir: fallback };
  }
  if (!fs.existsSync(dir)) return { ok: false, dir, error: "这个文件夹找不到了，可能被挪走或改名了" };
  const error = await shell.openPath(dir);
  return { ok: !error, error: error || "", dir };
});


ipcMain.handle("app:info", () => ({
  ok: true,
  version: app.getVersion(),
  platform: process.platform,
  arch: process.arch,
  isPackaged: isDev === false,
  dataDir: app.getPath("userData"),
  snapshotPath: snapshotPath(),
  apiOrigin: apiPort ? "http://127.0.0.1:" + apiPort : "",
  exePath: app.getPath("exe")
}));

ipcMain.handle("app:copy", (event, text) => {
  clipboard.writeText(String(text || ""));
  return true;
});

ipcMain.handle("app:openDataDir", async () => {
  const dir = app.getPath("userData");
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (_) {}
  const error = await shell.openPath(dir);
  return { ok: !error, error: error || "" };
});

ipcMain.handle("app:openSite", async (event, url) => {
  const target = String(url || "").trim();
  if (!/^https?:\/\//i.test(target)) return { ok: false, error: "只接受 http(s) 地址" };
  try {
    await shell.openExternal(target);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("app:pickInstaller", async () => {
  const result = await dialog.showOpenDialog(win, {
    title: isMac ? "选择新版 dmg" : "选择新版安装包",
    buttonLabel: isMac ? "打开" : "覆盖安装",
    properties: ["openFile"],
    filters: isMac ? [{ name: "磁盘映像", extensions: ["dmg"] }] : [{ name: "安装包", extensions: ["exe"] }]
  });
  if (result.canceled || !result.filePaths.length) return { ok: false, canceled: true };
  const file = result.filePaths[0];
  if (isMac) return openMacImage(file);
  const started = launchInstaller(file);
  return { ok: started, path: file };
});

/* ---------------- 导出日志 ---------------- */

function buildLogText(payload) {
  const lines = [];
  lines.push("Repy · 运行日志");
  lines.push("=".repeat(52));
  lines.push(`导出时间：${stamp()}`);
  lines.push(`应用版本：${app.getVersion()}`);
  lines.push(`打包版本：${isDev ? "开发模式（electron .）" : isMac ? "macOS 应用（dmg 安装）" : "安装版 / 便携版"}`);
  lines.push(`Electron：${process.versions.electron}   Chromium：${process.versions.chrome}   Node：${process.versions.node}`);
  lines.push(`系统：${process.platform} ${process.arch} ${require("os").release()}`);
  lines.push(`安装目录：${path.dirname(app.getPath("exe"))}`);
  lines.push(`数据目录：${app.getPath("userData")}`);
  lines.push(`本地接口：${apiPort ? "http://127.0.0.1:" + apiPort : "未启动"}`);
  if (payload && payload.state) {
    lines.push("");
    lines.push("【应用状态】");
    Object.keys(payload.state).forEach(key => lines.push(`  ${key}: ${payload.state[key]}`));
  }
  lines.push("");
  lines.push("【主进程日志】");
  if (MAIN_LOGS.length) MAIN_LOGS.forEach(item => lines.push(item));
  else lines.push("  （无）");
  lines.push("");
  lines.push("【界面日志】");
  const rendererLogs = Array.isArray(payload && payload.logs) ? payload.logs : [];
  if (rendererLogs.length) rendererLogs.forEach(item => lines.push(String(item)));
  else lines.push("  （无）");
  lines.push("");
  lines.push("=".repeat(52));
  lines.push("反馈问题时把这份文件发给我就行，里面没有密码之类的敏感信息。");
  return lines.join("\r\n");
}

ipcMain.handle("app:saveLog", async (event, payload) => {
  const text = buildLogText(payload);
  const now = new Date();
  const p = n => String(n).padStart(2, "0");
  const name = `fitness-log-report-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}.txt`;
  const result = await dialog.showSaveDialog(win, {
    title: "导出日志",
    defaultPath: path.join(app.getPath("desktop"), name),
    filters: [{ name: "文本文件", extensions: ["txt"] }]
  });
  if (result.canceled || !result.filePath) return { ok: false, canceled: true };
  try {
    fs.writeFileSync(result.filePath, text, "utf8");
    mlog("log", "exported to " + result.filePath);
    return { ok: true, path: result.filePath };
  } catch (err) {
    mlog("log:error", err.message);
    return { ok: false, error: err.message };
  }
});

/* ---------------- 分享安装包：重新打包 + 用户自己选保存位置 ---------------- */

function shareCandidates(version) {
  const names = isMac
    ? [`FitnessLog-${version}-arm64.dmg`, `FitnessLog-${version}-x64.dmg`, `FitnessLog-${version}.dmg`, `Repy-${version}-arm64.dmg`]
    : [`FitnessLog-${version}-Setup.exe`, `Repy-${version}-Setup.exe`];
  const dirs = [path.join(__dirname, "dist"), app.getPath("desktop")];
  if (!isDev) dirs.unshift(path.dirname(app.getPath("exe")));
  const hits = [];
  for (const dir of dirs) {
    for (const name of names) {
      const file = path.join(dir, name);
      try { if (fs.existsSync(file)) hits.push({ file, mtime: fs.statSync(file).mtimeMs }); } catch (_) {}
    }
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!(isMac ? /\.dmg$/i : /-Setup\.exe$/i).test(name)) continue;
        const file = path.join(dir, name);
        hits.push({ file, mtime: fs.statSync(file).mtimeMs });
      }
    } catch (_) {}
  }
  hits.sort((a, b) => b.mtime - a.mtime);
  return hits.length ? hits[0].file : "";
}

function rebuildForShare() {
  return new Promise((resolve, reject) => {
    const script = path.join(__dirname, "scripts", "build-share.js");
    const cleanEnv = { ...process.env };
    delete cleanEnv.ELECTRON_RUN_AS_NODE;
    delete cleanEnv.NODE_OPTIONS;
    const child = spawn(process.platform === "win32" ? "node.exe" : "node", [script], {
      cwd: __dirname, env: cleanEnv, stdio: "ignore", shell: true, windowsHide: true
    });
    const timer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
      reject(new Error("打包超时（超过 6 分钟）"));
    }, 6 * 60 * 1000);
    child.on("error", err => { clearTimeout(timer); reject(err); });
    child.on("exit", code => {
      clearTimeout(timer);
      if (code === 0) resolve(true);
      else reject(new Error("打包脚本退出码 " + code));
    });
  });
}

ipcMain.handle("app:shareSetup", async (event, payload) => {
  const version = String((payload && payload.version) || app.getVersion());
  let source = shareCandidates(version);
  let rebuilt = false;
  const canRebuild = isDev && fs.existsSync(path.join(__dirname, "scripts", "build-share.js"));

  if (canRebuild) {
    mlog("share", "重新打包 v" + version);
    try {
      await rebuildForShare();
      rebuilt = true;
      source = shareCandidates(version) || source;
    } catch (err) {
      mlog("share:error", err.message);
      if (!source) return { ok: false, error: "重新打包失败：" + err.message };
    }
  }
  if (!source) {
    return {
      ok: false,
      error: isDev
        ? "dist/ 里没有安装包，重新打包也没成功。把报错发我看。"
        : "安装版里没有可复制的安装包文件，到开发目录打包一次就行。"
    };
  }

  const ext = isMac ? "dmg" : "exe";
  const defaultName = `Repy-${version}-${isMac ? "arm64" : "Setup"}.${ext}`;
  const result = await dialog.showSaveDialog(win, {
    title: "把安装包存到哪儿",
    buttonLabel: "保存安装包",
    defaultPath: path.join(app.getPath("desktop"), defaultName),
    filters: [{ name: isMac ? "磁盘映像" : "安装程序", extensions: [ext] }]
  });
  if (result.canceled || !result.filePath) return { ok: false, canceled: true };
  try {
    fs.copyFileSync(source, result.filePath);
    mlog("share", "saved " + result.filePath);
    return { ok: true, path: result.filePath, source, rebuilt, size: fs.statSync(result.filePath).size };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

/* ---------------- 卸载 ---------------- */

function findUninstaller() {
  if (isMac) return "";
  const dir = path.dirname(app.getPath("exe"));
  try {
    const files = fs.readdirSync(dir);
    const hit = files.find(name => /^uninstall.*\.exe$/i.test(name));
    return hit ? path.join(dir, hit) : "";
  } catch (err) {
    return "";
  }
}

ipcMain.handle("app:uninstallInfo", () => {
  if (isMac) {
    return {
      found: false,
      file: "",
      mac: true,
      dataDir: app.getPath("userData"),
      hint: "macOS 没有卸载程序：把「Repy」从「应用程序」拖进废纸篓就是卸载。"
    };
  }
  return {
    found: Boolean(findUninstaller()),
    file: findUninstaller(),
    dataDir: app.getPath("userData")
  };
});

ipcMain.handle("app:uninstall", async () => {
  if (isMac) {
    return {
      ok: false,
      mac: true,
      error: "macOS 上把「Repy.app」拖进废纸篓就是卸载；训练记录留在 ~/Library/Application Support 里。"
    };
  }
  const file = findUninstaller();
  if (!file) {
    return { ok: false, error: "没找到卸载程序；可能是便携版或开发模式，直接删掉程序文件夹就行。" };
  }
  try {
    const child = spawn(file, [], { detached: true, stdio: "ignore" });
    child.unref();
    mlog("uninstall", "launch " + file);
    setTimeout(() => app.quit(), 900);
    return { ok: true, file };
  } catch (err) {
    mlog("uninstall:error", err.message);
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("app:checkUpdate", async () => {
  const current = app.getVersion();
  const manifest = readUpdateManifest();
  if (!manifest) {
    return {
      ok: false,
      status: "no-source",
      current,
      message: "没找到 update.json，可以手动选择新版安装包。"
    };
  }

  const { data, file } = manifest;
  const latest = String(data.version || "").trim();
  if (!latest) {
    return { ok: false, status: "no-source", current, message: "update.json 缺少 version 字段。" };
  }
  if (compareVersion(latest, current) <= 0) {
    return { ok: true, status: "latest", current, latest, message: `已经是最新版 V${current}。` };
  }

  // mac 上不下载 exe：dmg 挂载后拖进 Applications 才是标准升级方式
  if (isMac) {
    const macUrl = String(data.mac || "").trim();
    return {
      ok: true,
      status: "manual",
      current,
      latest,
      notes: data.notes || "",
      message: macUrl
        ? `发现 V${latest}：下载 ${macUrl}，打开后把应用拖进「应用程序」覆盖即可。`
        : `发现 V${latest}：下载 mac 版 dmg，打开后把应用拖进「应用程序」覆盖即可。`
    };
  }

  const installer = String(data.installer || "").trim();
  if (!installer) {
    return {
      ok: false,
      status: "manual",
      current,
      latest,
      notes: data.notes || "",
      message: `发现 V${latest}，但没有配置下载地址，请手动选择安装包。`
    };
  }

  if (/^https?:\/\//i.test(installer)) {
    const target = path.join(app.getPath("temp"), `FitnessLog-${latest}-Setup.exe`);
    try {
      await downloadInstaller(installer, target);
      const started = launchInstaller(target);
      return started
        ? { ok: true, status: "installing", current, latest, message: `正在安装 V${latest}，应用会自行关闭。` }
        : { ok: false, status: "error", current, latest, message: "安装包下载好了，但启动失败。" };
    } catch (err) {
      return { ok: false, status: "error", current, latest, message: "下载失败：" + err.message };
    }
  }

  const local = path.isAbsolute(installer) ? installer : path.join(path.dirname(file), installer);
  if (!fs.existsSync(local)) {
    return {
      ok: false,
      status: "error",
      current,
      latest,
      message: "update.json 指向的安装包不存在：" + local
    };
  }
  const started = launchInstaller(local);
  return started
    ? { ok: true, status: "installing", current, latest, message: `正在安装 V${latest}，应用会自行关闭。` }
    : { ok: false, status: "error", current, latest, message: "安装包启动失败。" };
});

/* ---------------- 启动 ---------------- */

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  app.whenReady().then(() => {
    if (isMac) {
      app.setAboutPanelOptions({
        applicationName: "Repy",
        applicationVersion: app.getVersion(),
        version: `Electron ${process.versions.electron}`,
        copyright: "源子 · 自用工具"
      });
    }
    mlog("app", `start v${app.getVersion()} packaged=${isDev === false} exe=${app.getPath("exe")}`);
    createWindow();
    watchSource();
    startAgentApi(API_PORT_START);
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}
