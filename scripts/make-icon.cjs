/* Render the shared SVG identity with the project's Electron; no image/font dependency. */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const root = path.resolve(__dirname, '..');

if (!process.versions.electron) {
  const { spawnSync } = require('node:child_process');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  // The parent owns cleanup after Electron and its profile writers have exited.
  // Removing the profile inside Electron's quit event can throw ENOTEMPTY and
  // open an invisible native exception dialog that prevents build completion.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-icon-render-'));
  env.OPENBOT_ICON_RENDER_SCRATCH = scratch;
  const run = spawnSync(require('electron'), [__filename], { env, stdio: 'inherit', timeout: 60000, killSignal: 'SIGKILL' });
  try { fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  catch (error) { console.warn('Icon temporary profile retained after child exit:', error.code); }
  if (run.error) console.error(run.error.message);
  process.exit(run.error || run.status === null ? 1 : run.status);
}

const { app, BrowserWindow } = require('electron');
const brand = require('../renderer/openbot-brand');
// A direct Electron invocation keeps its private scratch for later cleanup.
const scratch = process.env.OPENBOT_ICON_RENDER_SCRATCH || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-icon-render-'));
app.setPath('userData', scratch);
app.disableHardwareAcceleration();
if (process.platform === 'darwin') app.setActivationPolicy('prohibited');
app.on('window-all-closed', () => {});

function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const stage = file + '.tmp-' + process.pid;
  fs.writeFileSync(stage, data);
  fs.renameSync(stage, file);
}

async function render(svg, width, height) {
  const win = new BrowserWindow({ width, height, show: false, frame: false, transparent: true,
    backgroundColor: '#00000000', webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  try {
    const html = '<!doctype html><meta charset="utf-8"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent}svg{display:block;width:100%;height:100%}</style>' + svg;
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    await win.webContents.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    const image = await win.webContents.capturePage(undefined, { stayHidden: true });
    if (image.isEmpty()) throw new Error('Empty icon render');
    return image.resize({ width, height, quality: 'best' }).toPNG();
  } finally { win.destroy(); }
}

app.whenReady().then(async () => {
  const assets = path.join(root, 'renderer', 'assets');
  for (const variant of ['blue', 'white', 'ink']) {
    write(path.join(assets, 'openbot-mark' + (variant === 'blue' ? '' : '-' + variant) + '.svg'), brand.svg(variant, false));
  }
  const icon = brand.iconSvg();
  write(path.join(assets, 'openbot-icon.svg'), icon);
  const png = await render(icon, 1024, 1024);
  write(path.join(root, 'build', 'icon.png'), png);
  write(path.join(assets, 'openbot-icon.png'), png);
  write(path.join(assets, 'openbot-mark.png'), await render(brand.svg('blue', false), 1050, 660));
  console.log('OpenBot OB identity: SVG variants, transparent PNG and 1024px application icon ready');
}).catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  app.exit(process.exitCode || 0);
});
