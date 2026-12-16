// Export the SVG master as transparent PNGs for hosts that only accept raster MCP icons.
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const assets = path.resolve(__dirname, "../plugins/codex-chat-bridge/assets");
if (!process.versions.electron) {
  const temp = fs.realpathSync(os.tmpdir()), profile = fs.mkdtempSync(path.join(temp, "bridge-icon-"));
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  try {
    const run = require("node:child_process").spawnSync(require("electron"), [__filename, profile], {env, windowsHide:true, stdio:"inherit", timeout:30000});
    if (run.error) throw run.error; process.exitCode = run.status ?? 1;
  } finally {
    if (path.dirname(profile) === temp && path.basename(profile).startsWith("bridge-icon-")) fs.rmSync(profile, {recursive:true,force:true,maxRetries:5,retryDelay:150});
  }
} else {
  const { app, BrowserWindow } = require("electron");
  app.setPath("userData", process.argv[2]); app.disableHardwareAcceleration();
  app.whenReady().then(async () => {
    const win = new BrowserWindow({show:false, webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}});
    try {
      await win.loadURL("about:blank");
      const master = fs.readFileSync(path.join(assets, "bridge.svg"), "utf8");
      const source = "data:image/svg+xml;base64," + Buffer.from(master).toString("base64");
      const variants = await win.webContents.executeJavaScript("(" + (async function(src) {
        const image = new Image(); image.src = src; await image.decode();
        const c = document.createElement("canvas"); c.width = c.height = 96;
        const ctx = c.getContext("2d"); ctx.drawImage(image,0,0,c.width,c.height);
        const pixels = ctx.getImageData(0,0,c.width,c.height), variants = {};
        // Only alpha describes the shape. Intermediate grays can make Codex treat it as a luminance mask.
        for (const [theme, ink] of [["light",0],["dark",255]]) {
          for (let i=0;i<pixels.data.length;i+=4) pixels.data.fill(ink,i,i+3);
          ctx.putImageData(pixels,0,0);
          variants[theme] = c.toDataURL("image/png").split(",")[1];
        }
        return variants;
      }).toString() + ")(" + JSON.stringify(source) + ")");
      for (const [theme, png] of Object.entries(variants)) {
        fs.writeFileSync(path.join(assets, "bridge-" + theme + ".png"), Buffer.from(png,"base64"));
      }
    } finally { win.destroy(); }
  }).then(()=>app.exit(0), error=>{console.error(error); app.exit(1);});
}
