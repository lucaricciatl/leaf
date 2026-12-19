'use strict';

// electron-builder skips code signing when mac.identity is null, but an Apple
// Silicon build that carries no signature at all is killed on launch
// ("Killed: 9"). Ad-hoc sign the packaged bundle here, while it is still on
// disk, so the dmg and zip targets are produced from a launchable app rather
// than from an unsigned one that we would have to patch afterwards.

const { execFileSync } = require('node:child_process');
const path = require('node:path');

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;

  const app = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`,
  );

  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
  console.log(`leaf: ad-hoc signed ${path.basename(app)}`);
};
