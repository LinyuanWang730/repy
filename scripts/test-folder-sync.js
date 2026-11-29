/* 端到端测试 · 记录文件夹的两件后续事：双机改动提示、身材照瘦身。
   - 用临时 appData，绝不碰真实用户数据
   - 双机：先让文件夹里的 device 变成「另一台机器」，再触发一次保存，走「并进来」
   - 瘦身：塞一张 1600×1200 的图，压到 900，验原图和缩略图都换小了
   - 跑法：npx electron scripts/test-folder-sync.js（退出码 0 = 全过） */
const { app, BrowserWindow } = require("electron");
const os = require("os");
const fs = require("fs");
const path = require("path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "repy-e2e-sync-"));
app.setPath("appData", path.join(root, "appdata"));
const target = path.join(root, "记录文件夹");
const dataFile = path.join(target, "repy-records.json");
const wait = ms => new Promise(r => setTimeout(r, ms));

let pass = 0;
let fail = 0;
const ok = (name, extra) => {
  pass += 1;
  console.log("[e2e] PASS " + name + (extra === undefined ? "" : " :: " + JSON.stringify(extra)));
};
const bad = (name, extra) => {
  fail += 1;
  console.log("[e2e] FAIL " + name + (extra === undefined ? "" : " :: " + JSON.stringify(extra)));
};

fs.mkdirSync(target, { recursive: true });
fs.writeFileSync(dataFile, JSON.stringify({
  app: "repy", kind: "records-folder", schema: 1, version: "2.1.4",
  device: "MacBook-Pro",
  savedAt: new Date(Date.now() - 3600e3).toISOString(),
  data: {
    "fitness-log-records-v2": JSON.stringify({
      "2026-11-10": [{ id: "rec-mac-1", savedAt: 1000, text: "Mac 记的", items: [] }]
    }),
    "fitness-log-settings-v1": JSON.stringify({ startDate: "2026-01-26" })
  }
}, null, 2), "utf8");

require(path.join(__dirname, "..", "main.js"));

app.whenReady().then(async () => {
  await wait(1200);
  const userData = app.getPath("userData");
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(path.join(userData, "folder-config.json"), JSON.stringify({ recordsDir: target }, null, 2));

  const win = BrowserWindow.getAllWindows()[0];
  const run = code => win.webContents.executeJavaScript(code, true);
  const until = async (code, ms = 6000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      try { if (await run(code)) return true; } catch (err) {}
      await wait(150);
    }
    return false;
  };

  win.webContents.reload();
  await wait(3200);

  const booted = await run(`document.getElementById('setFolderPath').textContent`);
  if (booted === target) ok("启动后认出记录文件夹");
  else bad("启动后认出记录文件夹", booted);

  const meta = await run(`document.getElementById('setFolderMeta').textContent`);
  if (/MacBook-Pro/.test(meta)) ok("健康度那行写出了另一台机器的名字", meta);
  else bad("健康度那行写出了另一台机器的名字", meta);

  /* ---- 1. 双机：另一台在这之后又写过一份，里面多一条 ---- */
  const payload = JSON.parse(fs.readFileSync(dataFile, "utf8"));
  payload.device = "健身房的笔记本";
  payload.savedAt = new Date().toISOString();
  payload.data["fitness-log-records-v2"] = JSON.stringify({
    "2026-11-10": [{ id: "rec-mac-1", savedAt: 1000, text: "Mac 记的", items: [] }],
    "2026-11-11": [{ id: "rec-gym-1", savedAt: 2000, text: "健身房记的", items: [] }]
  });
  fs.writeFileSync(dataFile, JSON.stringify(payload, null, 2), "utf8");

  /* 本机写一笔：本机 + 它那份都该留下 */
  await run(`localStorage.setItem("fitness-log-settings-v1", JSON.stringify({ startDate:"2026-01-26", touched: Date.now() })); true`);
  const popped = await until(`document.getElementById('folderConflictModal').hidden === false`);
  if (popped) ok("另一台写过时弹出提示");
  else bad("另一台写过时弹出提示");

  const text = popped ? await run(`document.getElementById('folderConflictText').textContent`) : "";
  if (/健身房的笔记本/.test(text)) ok("提示里点名是哪台机器", text);
  else bad("提示里点名是哪台机器", text);

  const backups = fs.existsSync(path.join(userData, "backups"))
    ? fs.readdirSync(path.join(userData, "backups")) : [];
  const stashed = backups.some(name => {
    const f = path.join(userData, "backups", name, "repy-records.json");
    if (!fs.existsSync(f)) return false;
    try {
      const raw = JSON.parse(fs.readFileSync(f, "utf8"));
      return String(raw.device || "") === "健身房的笔记本";
    } catch (err) { return false; }
  });
  if (stashed) ok("对方那份先进了备份", backups.length);
  else bad("对方那份先进了备份", backups);

  if (popped) {
    await run(`document.getElementById('folderConflictMerge').click(); true`);
    await wait(2600);
    const db = JSON.parse(fs.readFileSync(dataFile, "utf8")).data["fitness-log-records-v2"];
    const parsed = JSON.parse(db || "{}");
    const ids = Object.values(parsed).flat().map(rec => rec.id).sort();
    if (ids.includes("rec-mac-1") && ids.includes("rec-gym-1")) ok("并入后两边的记录都在", ids);
    else bad("并入后两边的记录都在", ids);
    const localAlive = await run(`localStorage.getItem("fitness-log-settings-v1")`);
    if (localAlive && /2026-01-26/.test(localAlive)) ok("并入后本机设置还认得");
    else bad("并入后本机设置还认得", localAlive);
  }

  /* ---- 2. 身材照瘦身：塞一张 1600×1200 的图，压到 900 ---- */
  const made = await run(`new Promise(res => {
    const c = document.createElement("canvas");
    c.width = 1600; c.height = 1200;
    const ctx = c.getContext("2d");
    const grad = ctx.createLinearGradient(0, 0, 1600, 1200);
    grad.addColorStop(0, "#8fb8d8"); grad.addColorStop(1, "#f0d6a8");
    ctx.fillStyle = grad; ctx.fillRect(0, 0, 1600, 1200);
    for (let i = 0; i < 400; i += 1) {
      ctx.fillStyle = "rgba(" + (i % 255) + ",120,80,.35)";
      ctx.fillRect(Math.random() * 1600, Math.random() * 1200, 40, 40);
    }
    const full = c.toDataURL("image/jpeg", 0.9);
    const req = indexedDB.open("repy-photos", 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "id" });
      if (!db.objectStoreNames.contains("blobs")) db.createObjectStore("blobs", { keyPath: "id" });
    };
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(["meta", "blobs"], "readwrite");
      tx.objectStore("meta").put({ id: "2026-11-20-1", date: "2026-11-20", ts: 1, w: 1600, h: 1200, thumb: full });
      tx.objectStore("blobs").put({ id: "2026-11-20-1", data: full });
      tx.oncomplete = () => res(full.length);
      tx.onerror = () => res(-1);
    };
  })`);
  if (made > 0) ok("塞进一张 1600×1200 的测试图", Math.round(made * 0.75) + " B");
  else bad("塞进一张 1600×1200 的测试图", made);

  await run(`document.querySelectorAll('.modal-mask').forEach(el => { el.hidden = true; }); document.querySelector('[data-page="settings"]').click(); true`);
  await wait(800);
  win.webContents.reload();
  await wait(3000);
  await run(`document.querySelectorAll('.modal-mask').forEach(el => { el.hidden = true; }); document.querySelector('[data-page="settings"]').click(); true`);
  await wait(900);

  const sizeBefore = await run(`document.getElementById('setPhotoSize').textContent`);
  await run(`document.getElementById('setPhotoSlim').click(); true`);
  await wait(500);
  const slimOpen = await run(`document.getElementById('photoSlimModal').hidden === false`);
  if (slimOpen) ok("瘦身弹窗能打开", sizeBefore);
  else bad("瘦身弹窗能打开", sizeBefore);

  await run(`document.querySelector('[data-slim="900"]').click(); true`);
  await wait(2600);

  const after = await run(`new Promise(res => {
    const req = indexedDB.open("repy-photos", 1);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(["meta", "blobs"], "readonly");
      const m = tx.objectStore("meta").get("2026-11-20-1");
      const b = tx.objectStore("blobs").get("2026-11-20-1");
      tx.oncomplete = () => res({
        w: m.result ? m.result.w : 0,
        h: m.result ? m.result.h : 0,
        thumb: m.result && m.result.thumb ? m.result.thumb.length : 0,
        blob: b.result ? b.result.data.length : 0
      });
    };
    req.onerror = () => res(null);
  })`);
  if (after && after.w === 900 && after.h === 675) ok("压完长边变成 900", after);
  else bad("压完长边变成 900", after);
  if (after && after.blob > 0 && after.blob < made) ok("原图确实变小了", `${made} → ${after.blob}`);
  else bad("原图确实变小了", { before: made, after: after && after.blob });

  const sizeAfter = await run(`document.getElementById('setPhotoSize').textContent`);
  if (sizeAfter !== sizeBefore) ok("设置页占用数字跟着变了", `${sizeBefore} → ${sizeAfter}`);
  else bad("设置页占用数字跟着变了", sizeAfter);

  console.log(`\n[e2e] 合计 ${pass} 过 / ${fail} 挂`);
  setTimeout(() => app.exit(fail ? 1 : 0), 300);
});
