/* 端到端测试 · 切换记录文件夹的主线（保留 → 并入 → 撤销 → 之后的保存要写回）。
   - 用临时 appData，绝不碰真实用户数据；dialog.showOpenDialog 打桩，直接返回准备好的文件夹
   - 跑法：npx electron scripts/test-folder.js（本机 bash 若带 ELECTRON_RUN_AS_NODE=1，先 env -u 掉）
   - 退出码 0 = 全过；日志里 [e2e] FAIL 那条就是断在哪 */
const { app, BrowserWindow, dialog } = require("electron");
const os = require("os");
const fs = require("fs");
const path = require("path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "repy-e2e-"));
app.setPath("appData", path.join(root, "appdata"));   // userData 落在临时目录里
const target = path.join(root, "我的记录");
const results = [];
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail: detail === undefined ? "" : detail });
  console.log(`[e2e] ${ok ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : " :: " + JSON.stringify(detail)}`);
}

function seedFolder() {
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, "repy-records.json"), JSON.stringify({
    app: "repy",
    kind: "records-folder",
    schema: 1,
    version: "2.1.4",
    savedAt: new Date().toISOString(),
    data: {
      "fitness-log-records-v2": JSON.stringify({
        "2026-11-20": [{ id: "rec-in-1", savedAt: 1763600001000, items: [], text: "来自文件夹" }],
        "2026-11-21": [{ id: "rec-in-2", savedAt: 1763600002000, items: [], text: "另一天" }]
      }),
      "fitness-log-custom-actions-v1": JSON.stringify([{ id: "custom-x", name: "外来的动作", group: "胸", custom: true }])
    }
  }, null, 2), "utf8");
}

seedFolder();

require(path.join(__dirname, "..", "main.js"));

app.whenReady().then(async () => {
  try {
    await wait(2600);
    const win = BrowserWindow.getAllWindows()[0];
    if (!win) throw new Error("没有窗口");
    const run = code => win.webContents.executeJavaScript(code, true);

    /* 种一条本机记录 + 一条本机自建动作，再看切过去并入对不对 */
    await run(`(() => {
      localStorage.setItem('fitness-log-records-v2', JSON.stringify({
        "2026-11-20": [{ id: "rec-local-1", savedAt: 1763600000000, items: [], text: "本机那条" }]
      }));
      localStorage.setItem('fitness-log-custom-actions-v1', JSON.stringify([
        { id: "custom-local", name: "本机动作", group: "背", custom: true }
      ]));
      return true;
    })()`);
    await run(`location.reload()`);
    await wait(2200);

    check("设置页有记录文件夹那一行", await run(`!!document.getElementById('setFolderPath')`));
    check("没设文件夹时显示本机", await run(`document.getElementById('setFolderPath').textContent.indexOf('本机') >= 0`),
      await run(`document.getElementById('setFolderPath').textContent`));

    /* 打开弹窗 → 保留 → 选文件夹（打桩）→ 并入 */
    await run(`document.getElementById('setFolderSwitch').click(); true`);
    await wait(300);
    check("弹窗打开在第一屏（保留 / 删去）",
      await run(`!document.getElementById('folderModal').hidden && !document.getElementById('folderPaneChoice').hidden`));

    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
    await run(`document.getElementById('folderKeep').click(); true`);
    await wait(1400);

    check("读完文件夹后停在概况页", await run(`!document.getElementById('folderPaneSummary').hidden`));
    check("概况里报出文件夹位置", await run(`document.getElementById('folderSummary').textContent.indexOf('我的记录') >= 0`),
      await run(`document.getElementById('folderSummary').textContent.replace(/\\s+/g,' ').slice(0,120)`));
    check("概况里报出本机 1 条", await run(`document.getElementById('folderSummary').textContent.indexOf('1 条记录') >= 0`));
    check("保留这条路给的是并入 / 覆盖",
      await run(`document.querySelectorAll('#folderSummaryActions [data-folder-go]').length === 2`));

    await run(`document.querySelector('[data-folder-go="merge"]').click(); true`);
    await wait(7000);   /* 备份 + 写数据 + 抄照片 + reload */

    /* 重启后：数据在文件夹里、localStorage 被文件夹接管 */
    const rawFile = JSON.parse(fs.readFileSync(path.join(target, "repy-records.json"), "utf8"));
    const records = JSON.parse(rawFile.data["fitness-log-records-v2"]);
    const day = records["2026-11-20"] || [];
    check("文件夹里 2026-11-20 有两条（本机 + 外来）", day.length === 2, day.map(r => r.id));
    check("文件夹里保留 2026-11-21", (records["2026-11-21"] || []).length === 1);
    check("文件夹里两个自建动作都在",
      JSON.parse(rawFile.data["fitness-log-custom-actions-v1"]).length === 2);

    check("重启后页面认了新文件夹",
      (await run(`document.getElementById('setFolderPath').textContent`)).indexOf("我的记录") >= 0,
      await run(`document.getElementById('setFolderPath').textContent`));
    check("重启后 localStorage 是文件夹里的数据",
      await run(`(JSON.parse(localStorage.getItem('fitness-log-records-v2'))['2026-11-21'] || []).length === 1`));
    check("撤销按钮露出来了", await run(`document.getElementById('setFolderUndo').hidden === false`));
    check("备份目录里有东西", fs.existsSync(path.join(app.getPath("userData"), "backups")),
      fs.readdirSync(path.join(app.getPath("userData"), "backups")));

    /* 再保存一次，确认写回路径通 */
    await run(`(() => {
      const db = JSON.parse(localStorage.getItem('fitness-log-records-v2'));
      db["2026-11-22"] = [{ id: "rec-after-switch", savedAt: 1763600003000, items: [], text: "切换后新记的" }];
      localStorage.setItem('fitness-log-records-v2', JSON.stringify(db));
      document.querySelector('[data-page="overview"]').click();
      return true;
    })()`);
    await wait(1400);
    const after = JSON.parse(JSON.parse(fs.readFileSync(path.join(target, "repy-records.json"), "utf8")).data["fitness-log-records-v2"]);
    check("之后的保存会写回文件夹", Boolean(after["2026-11-22"]), Object.keys(after));

    /* 撤销 */
    await run(`document.getElementById('setFolderUndo').click(); true`);
    await wait(5000);
    check("撤销后回到本机记录",
      (await run(`document.getElementById('setFolderPath').textContent`)).indexOf("本机") >= 0,
      await run(`document.getElementById('setFolderPath').textContent`));
    check("撤销后 2026-11-21 不在了",
      await run(`!JSON.parse(localStorage.getItem('fitness-log-records-v2'))['2026-11-21']`));
    check("撤销后本机那条还在",
      await run(`(JSON.parse(localStorage.getItem('fitness-log-records-v2'))['2026-11-20'] || []).some(r => r.id === 'rec-local-1')`));
  } catch (err) {
    check("流程没崩", false, String(err && err.stack || err));
  }

  const failed = results.filter(item => !item.ok);
  console.log("\n===E2E===\n" + JSON.stringify({ total: results.length, failed: failed.length, results }, null, 2));
  app.exit(failed.length ? 1 : 0);
});
