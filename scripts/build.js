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
  // Each version extracts into its own subfolder rather than wiping and
  // reusing one shared folder. Wiping-in-place turned out to be unreliable:
  // if the previously installed version is still running (very plausible
  // now that the app minimizes to tray instead of quitting), Windows won't
  // let a locked exe/asar be deleted or overwritten, and the "upgrade"
  // fails outright with nothing launched. A fresh, never-before-used folder
  // has no locks to fight. The one-time cost is old version folders lying
  // around, so a leftover one is opportunistically (best-effort) deleted
  // whenever it's not locked; the saved session state is carried forward
  // by copying it into the new folder rather than sharing it in place, so
  // main.js's normal "state lives next to the exe" logic needs no changes.
  return `using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;

class Launcher {
    static int Main(string[] args) {
        try {
            string appVersion = "${appVersion}";
            string baseDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "ClaudeMultiConsole");
            Directory.CreateDirectory(baseDir);
            string versionDir = Path.Combine(baseDir, "v" + appVersion);
            string exePath = Path.Combine(versionDir, "${APP_NAME}.exe");

            if (!File.Exists(exePath)) {
                // A folder from a previous failed/partial extraction attempt at
                // this same version has no running process yet, so it's always
                // safe to clear before retrying.
                if (Directory.Exists(versionDir)) {
                    try { Directory.Delete(versionDir, true); } catch { }
                }
                Directory.CreateDirectory(versionDir);

                var asm = Assembly.GetExecutingAssembly();
                using (var stream = asm.GetManifestResourceStream("app.zip"))
                using (var archive = new ZipArchive(stream, ZipArchiveMode.Read)) {
                    archive.ExtractToDirectory(versionDir);
                }

                try {
                    string newStateFile = Path.Combine(versionDir, "claude-multi-console.state.json");
                    string latestOldState = null;
                    DateTime latestTime = DateTime.MinValue;
                    foreach (var dir in Directory.GetDirectories(baseDir, "v*")) {
                        if (string.Equals(dir, versionDir, StringComparison.OrdinalIgnoreCase)) continue;
                        string candidate = Path.Combine(dir, "claude-multi-console.state.json");
                        if (File.Exists(candidate)) {
                            DateTime t = File.GetLastWriteTimeUtc(candidate);
                            if (t > latestTime) { latestTime = t; latestOldState = candidate; }
                        }
                    }
                    // Pre-versioning installs (v1.3.1 and earlier) kept their state file
                    // directly under baseDir instead of a "v*" subfolder — check there too
                    // so upgrading from one of those doesn't drop the user's saved sessions.
                    string legacyState = Path.Combine(baseDir, "claude-multi-console.state.json");
                    if (File.Exists(legacyState)) {
                        DateTime t = File.GetLastWriteTimeUtc(legacyState);
                        if (t > latestTime) { latestTime = t; latestOldState = legacyState; }
                    }
                    if (latestOldState != null) File.Copy(latestOldState, newStateFile, true);
                } catch { }
            }

            foreach (var dir in Directory.GetDirectories(baseDir, "v*")) {
                if (string.Equals(dir, versionDir, StringComparison.OrdinalIgnoreCase)) continue;
                try { Directory.Delete(dir, true); } catch { }
            }

            // Best-effort cleanup of a pre-versioning (v1.3.1 and earlier) flat
            // install's leftovers, now that its state has been migrated above.
            // Every "v*" subfolder is skipped; everything else directly under
            // baseDir is old-scheme debris (its exe, resources, state file, ...).
            foreach (var dir in Directory.GetDirectories(baseDir)) {
                if (Path.GetFileName(dir).StartsWith("v", StringComparison.OrdinalIgnoreCase)) continue;
                try { Directory.Delete(dir, true); } catch { }
            }
            foreach (var file in Directory.GetFiles(baseDir)) {
                try { File.Delete(file); } catch { }
            }

            var psi = new ProcessStartInfo(exePath, string.Join(" ", args)) {
                WorkingDirectory = versionDir,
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
