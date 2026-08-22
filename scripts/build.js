// Packages the app into release/vX.Y.Z/<name>-win32-x64/ via
// @electron/packager, zips that folder, then compiles a tiny C# launcher
// stub (via the .NET Framework's built-in csc.exe — no extra tooling
// needed) with the zip embedded inside it as a managed resource. The result
// is a single .exe: on first run it unpacks itself into %LOCALAPPDATA% and
// launches the real app from there; later runs skip straight to launching.
//
// Why not just append the zip after the exe (the classic `copy /b` SFX
// trick)? Tested it here first — .NET's System.IO.Compression.ZipArchive
// does not correctly rebase the central-directory offsets when the archive
// isn't at byte 0 of the file, so it throws InvalidDataException reading a
// stub+zip concatenation. Compiling the zip in as a C# manifest resource
// (csc's /resource: switch) sidesteps that entirely: the archive stream
// handed to ZipArchive starts exactly at the zip's own byte 0.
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

function buildZip(appDir) {
  const zipPath = path.join(OUT_DIR, 'app-payload.zip');
  if (fs.existsSync(zipPath)) fs.rmSync(zipPath);
  execFileSync('powershell.exe', [
    '-NoProfile',
    '-Command',
    `Compress-Archive -Path '${appDir}\\*' -DestinationPath '${zipPath}' -CompressionLevel Optimal`
  ], { stdio: 'inherit' });
  return zipPath;
}

function findCsc() {
  const candidates = [
    'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
    'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe'
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function launcherSource(appVersion) {
  return `using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;

class Launcher {
    static int Main(string[] args) {
        try {
            string appVersion = "${appVersion}";
            string root = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "ClaudeMultiConsole");
            Directory.CreateDirectory(root);
            string versionMarker = Path.Combine(root, ".version");
            string exePath = Path.Combine(root, "${APP_NAME}.exe");
            string stateFile = Path.Combine(root, "claude-multi-console.state.json");

            bool needsExtract = !File.Exists(exePath)
                || !File.Exists(versionMarker)
                || File.ReadAllText(versionMarker).Trim() != appVersion;

            if (needsExtract) {
                // Keep the saved session/tab layout across version upgrades:
                // everything else in the extraction dir gets wiped and
                // replaced, but the state file is preserved around that.
                string savedState = File.Exists(stateFile) ? File.ReadAllText(stateFile) : null;

                foreach (var entryPath in Directory.GetFileSystemEntries(root)) {
                    try {
                        if (File.Exists(entryPath)) File.Delete(entryPath);
                        else Directory.Delete(entryPath, true);
                    } catch { }
                }

                var asm = Assembly.GetExecutingAssembly();
                using (var stream = asm.GetManifestResourceStream("app.zip"))
                using (var archive = new ZipArchive(stream, ZipArchiveMode.Read)) {
                    archive.ExtractToDirectory(root);
                }

                if (savedState != null) File.WriteAllText(stateFile, savedState);
                File.WriteAllText(versionMarker, appVersion);
            }

            var psi = new ProcessStartInfo(exePath, string.Join(" ", args)) {
                WorkingDirectory = root,
                UseShellExecute = true
            };
            Process.Start(psi);
            return 0;
        } catch (Exception ex) {
            try {
                File.WriteAllText(
                    Path.Combine(Path.GetTempPath(), "ClaudeMultiConsole-launch-error.log"),
                    ex.ToString());
            } catch { }
            return 1;
        }
    }
}
`;
}

function buildSingleExe(cscPath, zipPath) {
  const csPath = path.join(OUT_DIR, 'Launcher.cs');
  fs.writeFileSync(csPath, launcherSource(pkg.version), 'utf-8');

  const launcherExe = path.join(OUT_DIR, 'Launcher.exe');
  if (fs.existsSync(launcherExe)) fs.rmSync(launcherExe);

  execFileSync(cscPath, [
    '/nologo',
    '/target:winexe',
    `/out:${launcherExe}`,
    '/r:System.IO.Compression.dll',
    '/r:System.IO.Compression.FileSystem.dll',
    `/win32icon:${path.join(ROOT, 'build', 'icon.ico')}`,
    `/resource:${zipPath},app.zip`,
    csPath
  ], { stdio: 'inherit' });

  const finalExe = path.join(OUT_DIR, `${APP_NAME} v${pkg.version}.exe`);
  if (fs.existsSync(finalExe)) fs.rmSync(finalExe);
  fs.renameSync(launcherExe, finalExe);
  return finalExe;
}

(async () => {
  console.log('Packaging app...');
  const appDir = await packageApp();
  console.log('Packaged at', appDir);

  console.log('Zipping packaged app...');
  const zip = buildZip(appDir);

  const csc = findCsc();
  if (!csc) {
    console.warn('csc.exe not found — shipping the zip only, no single-file exe.');
    console.log('Portable archive written to', zip);
    return;
  }

  console.log('Compiling single-file launcher exe...');
  const singleExe = buildSingleExe(csc, zip);
  console.log('Single-file executable written to', singleExe);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
