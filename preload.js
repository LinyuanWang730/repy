const { contextBridge, ipcRenderer } = require("electron");

/**
 * 渲染层唯一能碰到的主进程能力。
 * 全部走 IPC，不开放 node 环境。
 */

/* ---- 记录文件夹：页面脚本执行之前先把文件夹里的数据灌进 localStorage ----
   顺序很要紧：这一步必须同步做完，界面第一次渲染读到的才是文件夹里的内容，
   不会先闪一下本机缓存（或者干脆读到空的）。配置里没有文件夹时什么都不做。 */
let folderBoot = { mode: "local" };
try {
  const boot = ipcRenderer.sendSync("folder:boot");
  if (boot && boot.mode === "folder" && boot.raw) {
    const keys = Array.isArray(boot.keys) ? boot.keys : [];
    keys.forEach(key => {
      if (Object.prototype.hasOwnProperty.call(boot.raw, key)) localStorage.setItem(key, boot.raw[key]);
      else localStorage.removeItem(key);
    });
    folderBoot = { mode: "folder", dir: boot.dir, savedAt: boot.savedAt || "" };
  } else if (boot && boot.mode === "fallback") {
    folderBoot = { mode: "fallback", dir: boot.dir || "", reason: boot.reason || "missing" };
  }
} catch (err) {
  folderBoot = { mode: "local", error: String((err && err.message) || err) };
}

contextBridge.exposeInMainWorld("desktop", {
  info: () => ipcRenderer.invoke("app:info"),
  copy: text => ipcRenderer.invoke("app:copy", text),
  openDataDir: () => ipcRenderer.invoke("app:openDataDir"),
  openSite: url => ipcRenderer.invoke("app:openSite", url),
  pickInstaller: () => ipcRenderer.invoke("app:pickInstaller"),
  checkUpdate: () => ipcRenderer.invoke("app:checkUpdate"),
  syncSnapshot: payload => ipcRenderer.send("data:snapshot", payload),
  saveLog: payload => ipcRenderer.invoke("app:saveLog", payload),
  shareSetup: payload => ipcRenderer.invoke("app:shareSetup", payload),
  uninstallInfo: () => ipcRenderer.invoke("app:uninstallInfo"),
  uninstall: () => ipcRenderer.invoke("app:uninstall"),
  folderBoot,
  folder: {
    state: () => ipcRenderer.invoke("folder:state"),
    pick: () => ipcRenderer.invoke("folder:pick"),
    read: dir => ipcRenderer.invoke("folder:read", { dir }),
    photos: (dir, ids) => ipcRenderer.invoke("folder:photos", { dir, ids }),
    save: raw => ipcRenderer.invoke("folder:save", { raw }),
    saveNow: raw => ipcRenderer.send("folder:saveNow", { raw }),
    photoPut: (meta, data) => ipcRenderer.invoke("folder:photoPut", { meta, data }),
    photoDrop: id => ipcRenderer.invoke("folder:photoDrop", { id }),
    backup: raw => ipcRenderer.invoke("folder:backup", { raw }),
    writeData: (dir, raw) => ipcRenderer.invoke("folder:writeData", { dir, raw }),
    writePhoto: (dir, meta, data) => ipcRenderer.invoke("folder:writePhoto", { dir, meta, data }),
    copyPhotos: (from, to) => ipcRenderer.invoke("folder:copyPhotos", { from, to }),
    wipe: (dir, what) => ipcRenderer.invoke("folder:wipe", Object.assign({ dir }, what || {})),
    set: (dir, backupDir) => ipcRenderer.invoke("folder:set", { dir, backupDir }),
    undo: () => ipcRenderer.invoke("folder:undo"),
    detach: () => ipcRenderer.invoke("folder:detach"),
    open: () => ipcRenderer.invoke("folder:open")
  }
});
