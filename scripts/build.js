// Packages the app into release/vX.Y.Z/<name>-win32-x64/ via
// @electron/packager, then zips that folder into a single portable archive.
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { packager } = require('@electron/packager');
const pkg = require('../package.json');

const ROOT = path.join(__dirname, '..');
const APP_NAME = 'Claude Multi Console';
// A previous build's exe may still be running (locking its folder), so each
// build goes into its own versioned output directory rather than fighting
// over a shared "release/" folder.
const OUT_DIR = path.join(ROOT, 'release', `v${pkg.version}`);

async function packageApp() {
  const [appPath] = await packager({
    dir: ROOT,
    name: APP_NAME,
    platform: 'win32',
    arch: 'x64',
    icon: path.join(ROOT, 'build', 'icon.ico'),
    out: OUT_DIR,
    overwrite: true,
    prune: true,
    appVersion: pkg.version,
    ignore: [/^\/release($|\/)/, /^\/scripts($|\/)/, /^\/\.git($|\/)/],
    win32metadata: {
      CompanyName: 'kms6402',
      FileDescription: 'Claude Multi Console — Claude Code CLI multi-session GUI',
      OriginalFilename: `${APP_NAME}.exe`,
      ProductName: APP_NAME,
      InternalName: 'ClaudeMultiConsole'
    }
  });
  return appPath;
}

// A true single .exe with zero companion files isn't practically achievable
// for an Electron app in this environment: Chromium's runtime is inherently
// many files (locales/, resources/, several DLLs), so "single file" has to
// mean self-extracting. The two normal ways to build that on Windows —
// electron-builder's NSIS target, and IExpress with per-file directives —
// both hit walls here: NSIS's winCodeSign step needs to create symlinks,
// which Windows refuses without Developer Mode or admin; IExpress's SED
// format only extracts flat file lists and doesn't preserve the subfolder
// structure Electron needs. A zip is the closest reliable equivalent — one
// file to download, standard for portable Windows apps — built with
// PowerShell's Compress-Archive so no extra tooling is required.
function buildZip(appDir) {
  const zipPath = path.join(OUT_DIR, `${APP_NAME} v${pkg.version} (portable).zip`);
  if (fs.existsSync(zipPath)) fs.rmSync(zipPath);
  execFileSync('powershell.exe', [
    '-NoProfile',
    '-Command',
    `Compress-Archive -Path '${appDir}\\*' -DestinationPath '${zipPath}' -CompressionLevel Optimal`
  ], { stdio: 'inherit' });
  return zipPath;
}

(async () => {
  console.log('Packaging app...');
  const appDir = await packageApp();
  console.log('Packaged at', appDir);

  console.log('Zipping into a single portable archive...');
  const zip = buildZip(appDir);
  console.log('Portable archive written to', zip);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
