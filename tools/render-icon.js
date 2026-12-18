/* Render build/icon.svg to a transparent 1024px PNG using Chromium. */
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fss = require('node:fs');

app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const svg = path.join(__dirname, '..', 'build', 'icon.svg');
  const out = path.join(__dirname, '..', 'build', 'icon-1024.png');
  const win = new BrowserWindow({
    width: 1024, height: 1024, show: false,
    transparent: true, backgroundColor: '#00000000',
    frame: false, hasShadow: false,
    webPreferences: { offscreen: true },
  });
  await win.loadFile(svg);
  await new Promise((r) => setTimeout(r, 800));
  const img = await win.webContents.capturePage({ x: 0, y: 0, width: 1024, height: 1024 });
  fss.writeFileSync(out, img.toPNG());
  console.log('[icon]', out, img.getSize());
  app.exit(0);
});
