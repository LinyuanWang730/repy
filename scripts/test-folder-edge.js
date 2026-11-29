/* 端到端测试 · 切换记录文件夹的岔路：删去 → 直接导入、覆盖只挑某几块、
   身材照两个方向往返、文件夹被挪走时的提示与「切回本机记录」。
   - 跑法：npx electron scripts/test-folder-edge.js（退出码 0 = 全过） */
const { app, BrowserWindow, dialog } = require("electron");
const os = require("os");
const fs = require("fs");
const path = require("path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "repy-e2e2-"));
app.setPath("appData", path.join(root, "appdata"));
const results = [];
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const PX = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail: detail === undefined ? "" : detail });
  console.log(`[e2e] ${ok ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : " :: " + JSON.stringify(detail)}`);
}

function makeFolder(dir, days, photoId, startDate) {
  fs.mkdirSync(path.join(dir, "photos"), { recursive: true });
  const records = {};
  days.forEach(day => {
    records[day] = [{ id: "rec-" + day, savedAt: 1763600000000 + Number(day.slice(-2)), items: [], text: "来自 " + path.basename(dir) }];
  });
  const data = {
    "fitness-log-records-v2": JSON.stringify(records),
    "fitness-log-settings-v1": JSON.stringify({ startDate: startDate || "2026-01-05", setsPresets: [3, 4, 5], repsPresets: [8, 10, 12] })
  };
  fs.writeFileSync(path.join(dir, "repy-records.json"), JSON.stringify({
    app: "repy", kind: "records-folder", schema: 1, version: "2.1.4",
    savedAt: new Date().toISOString(), data
  }, null, 2), "utf8");
  if (photoId) {
    fs.writeFileSync(path.join(dir, "photos", encodeURIComponent(photoId) + ".json"), JSON.stringify({ data: PX }), "utf8");
    fs.writeFileSync(path.join(dir, "photos", "index.json"), JSON.stringify({
      photos: [{ id: photoId, date: "2026-11-19", ts: 1763550000000, w: 1, h: 1, thumb: PX }]
    }), "utf8");
  }
}

const B = path.join(root, "记录B");
const C = path.join(root, "记录C");
makeFolder(B, ["2026-11-10", "2026-11-11"], "photo-folder-1", "2025-06-01");
makeFolder(C, ["2026-11-12"], "", "2024-03-03");

require(path.join(__dirname, "..", "main.js"));

app.whenReady().then(async () => {
  try {
    await wait(2600);
    const win = BrowserWindow.getAllWindows()[0];
    const run = code => win.webContents.executeJavaScript(code, true);

    /* 本机：一天记录 + 一张身材照（直接种进 IndexedDB） */
    await run(`(() => {
      localStorage.setItem('fitness-log-records-v2', JSON.stringify({
        "2026-11-01": [{ id: "rec-local", savedAt: 1763600000000, items: [], text: "本机" }]
      }));
      localStorage.setItem('fitness-log-settings-v1', JSON.stringify({ startDate: "2020-01-01", setsPresets: [3], repsPresets: [10] }));
      return true;
    })()`);
    await run(`new Promise((resolve, reject) => {
      const req = indexedDB.open('repy-photos', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs', { keyPath: 'id' });
      };
      req.onsuccess = () => {
        const tx = req.result.transaction(['meta', 'blobs'], 'readwrite');
        tx.objectStore('meta').put({ id: "photo-local-1", date: "2026-11-01", ts: 1763600000000, w: 1, h: 1, thumb: "${PX}" });
        tx.objectStore('blobs').put({ id: "photo-local-1", data: "${PX}" });
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error);
      };
    })`);
    await run(`location.reload()`);
    await wait(2400);

    const photoIds = () => run(`new Promise(resolve => {
      const req = indexedDB.open('repy-photos', 1);
      req.onsuccess = () => {
        const out = [];
        const tx = req.result.transaction('meta', 'readonly');
        const cur = tx.objectStore('meta').openCursor();
        cur.onsuccess = () => { const c = cur.result; if (!c) return; out.push(c.value.id); c.continue(); };
        tx.oncomplete = () => resolve(out);
      };
      req.onerror = () => resolve([]);
    })`);

    check("本机先有一张身材照", (await photoIds()).indexOf("photo-local-1") >= 0, await photoIds());

    /* 删去 → 直接导入 B */
    await run(`document.getElementById('setFolderSwitch').click(); true`);
    await wait(250);
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [B] });
    await run(`document.getElementById('folderDrop').click(); true`);
    await wait(1400);
    check("删去这条路给的是「直接导入」",
      await run(`document.querySelectorAll('#folderSummaryActions [data-folder-go]').length === 2 && !!document.querySelector('[data-folder-go="import"]')`));
    await run(`document.querySelector('[data-folder-go="import"]').click(); true`);
    await wait(7000);

    const recB = await run(`Object.keys(JSON.parse(localStorage.getItem('fitness-log-records-v2')))`);
    check("删去后本机记录只剩文件夹里的", recB.length === 2 && recB.indexOf("2026-11-01") < 0, recB);
    const idsAfter = await photoIds();
    check("本机那张照片被清掉", idsAfter.indexOf("photo-local-1") < 0, idsAfter);
    check("文件夹里的照片补进了本机", idsAfter.indexOf("photo-folder-1") >= 0, idsAfter);
    check("设置也换成了文件夹里的",
      (await run(`JSON.parse(localStorage.getItem('fitness-log-settings-v1')).startDate`)) === "2025-06-01");

    /* 文件夹被挪走 → 启动提示 */
    fs.renameSync(B, B + "-挪走");
    await run(`location.reload()`);
    await wait(2400);
    check("找不到文件夹时弹提示", await run(`!document.getElementById('folderModal').hidden && !document.getElementById('folderPaneMissing').hidden`));
    check("提示里写明了原路径",
      (await run(`document.getElementById('folderMissingText').textContent`)).indexOf("记录B") >= 0);
    await run(`document.getElementById('folderMissingDetach').click(); true`);
    await wait(3000);
    check("切回本机后路径回到本机",
      (await run(`document.getElementById('setFolderPath').textContent`)).indexOf("本机") >= 0);
    check("切回本机后记录还在（用缓存）",
      (await run(`Object.keys(JSON.parse(localStorage.getItem('fitness-log-records-v2'))).length`)) === 2);

    /* 覆盖挑块：只覆盖训练记录 */
    await run(`document.getElementById('setFolderSwitch').click(); true`);
    await wait(250);
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [C] });
    await run(`document.getElementById('folderKeep').click(); true`);
    await wait(1400);
    await run(`document.querySelector('[data-folder-go="replace"]').click(); true`);
    await wait(400);
    check("覆盖页列出 6 块", await run(`document.querySelectorAll('[data-folder-cat]').length === 6`),
      await run(`document.querySelectorAll('[data-folder-cat]').length`));
    await run(`(() => {
      document.querySelectorAll('[data-folder-cat]').forEach(node => { if (node.dataset.folderCat !== 'records') node.checked = false; });
      return true;
    })()`);
    await run(`document.getElementById('folderPickGo').click(); true`);
    await wait(7000);

    const recC = await run(`Object.keys(JSON.parse(localStorage.getItem('fitness-log-records-v2')))`);
    check("只勾记录：记录换成了 C 的", recC.length === 1 && recC[0] === "2026-11-12", recC);
    check("只勾记录：设置没被动",
      (await run(`JSON.parse(localStorage.getItem('fitness-log-settings-v1')).startDate`)) === "2025-06-01");
    const idsC = await photoIds();
    check("只勾记录：照片没被动", idsC.indexOf("photo-folder-1") >= 0, idsC);
  } catch (err) {
    check("流程没崩", false, String((err && err.stack) || err));
  }

  const failed = results.filter(item => !item.ok);
  console.log("\n===E2E2===\n" + JSON.stringify({ total: results.length, failed: failed.length }, null, 2));
  app.exit(failed.length ? 1 : 0);
});
