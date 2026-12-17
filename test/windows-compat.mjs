#!/usr/bin/env node
/**
 * Windows and DSH Desktop compatibility, checked from this Mac — no DSH, no model, no WeChat.
 *
 * Code that only runs on Windows can't execute here, so these checks drive the
 * platform-specific branches with an injected platform, environment and file
 * layout, and run the off-macOS image path on the DSH host's own sharp.
 *
 *   node test/windows-compat.mjs        (DSH_NPX=<bucket>/node_modules picks the host)
 */
import { execFileSync } from "node:child_process";
import fs, { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LIB = (name) => join(ROOT, "lib", name);

/**
 * Run `code` in a fresh Node that believes it is on Windows (and, with
 * electron, inside DSH Desktop). Modules read process.platform when they load,
 * so this has to be a new process; node:path stays POSIX there, so paths in
 * these checks are POSIX paths. Prints whatever the code returns, as JSON.
 */
function asWindows(code, { env = {}, cwd, electron = false } = {}) {
  const prelude = `Object.defineProperty(process, "platform", { value: "win32" });`
    + (electron ? `Object.defineProperty(process.versions, "electron", { value: "38.0.0", enumerable: true });` : "");
  const out = execFileSync(process.execPath, ["--input-type=module", "-e",
    `${prelude} const run = async () => { ${code} }; process.stdout.write(JSON.stringify(await run()));`], {
    env: { ...process.env, ...env }, cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(out);
}

let pass = 0;
let fail = 0;
const lines = [];
const check = (name, ok, detail) => {
  if (ok) { pass += 1; lines.push(`  ✓ ${name}`); }
  else { fail += 1; lines.push(`  ✗ ${name}${detail ? `\n      ${detail}` : ""}`); }
};

// Same rule as test/regression.mjs and the menu-bar whale: the bucket whose .bin/dsh is newest.
function currentHostModules() {
  if (process.env.DSH_NPX) return process.env.DSH_NPX;
  const root = join(homedir(), ".npm/_npx");
  let best;
  for (const bucket of existsSync(root) ? readdirSync(root) : []) {
    try {
      const mtime = lstatSync(join(root, bucket, "node_modules/.bin/dsh")).mtimeMs;
      if (!best || mtime > best.mtime) best = { mtime, dir: join(root, bucket, "node_modules") };
    } catch { /* not a dsh bucket */ }
  }
  return best?.dir;
}

const work = mkdtempSync(join(tmpdir(), "clawbot-wincompat-"));
// The fake programs below (taskkill.exe, powershell.exe) are plain scripts: under a TMPDIR inside a
// "type": "module" package Node would refuse their .exe name, so this folder is CommonJS of its own.
writeFileSync(join(work, "package.json"), '{ "type": "commonjs" }\n');
// A stand-in Windows program: big enough, and starting with "MZ", like a real one.
const fakeExe = (file) => writeFileSync(file, Buffer.concat([Buffer.from("MZ"), Buffer.alloc(8192)]));
try {
  // ---- images off macOS: sharp instead of sips ----
  {
    const host = currentHostModules();
    const sharp = createRequire(join(host, "noop.js"))("sharp");
    check("the DSH host ships sharp for plugins to borrow", typeof sharp === "function", `host: ${host}`);
    const { compressWithSharp, previewWithSharp, previewImage } = await import(LIB("image-compress.js"));
    const { sniffImageMediaType } = await import(LIB("inbound-media.js"));
    const opts = { maxImageEdge: 2048, imageQuality: 80, compressThresholdBytes: 1024 * 1024 };

    // A noisy 3000x2000 "camera photo" that no JPEG setting gets under the threshold.
    const photo = join(work, "photo.jpg");
    await sharp({ create: { width: 3000, height: 2000, channels: 3, background: { r: 128, g: 128, b: 128 }, noise: { type: "gaussian", mean: 128, sigma: 40 } } })
      .jpeg({ quality: 95 }).toFile(photo);
    const big = await compressWithSharp(photo, opts, sharp);
    const bigMeta = big.temp ? await sharp(big.path).metadata() : {};
    check("a large photo is downscaled to the long-edge cap and re-encoded smaller",
      big.temp && big.bytes < statSync(photo).size && Math.max(bigMeta.width, bigMeta.height) === 2048
        && sniffImageMediaType(readFileSync(big.path)) === "image/jpeg" && /3000x2000 .* → 2048x1365 /.test(big.note ?? ""),
      JSON.stringify({ ...big, bigMeta }));
    if (big.temp) rmSync(big.path, { force: true });

    const small = join(work, "small.jpg");
    await sharp({ create: { width: 800, height: 600, channels: 3, background: { r: 10, g: 120, b: 200 } } }).jpeg().toFile(small);
    const kept = await compressWithSharp(small, opts, sharp);
    check("an image already within the limits goes out untouched", kept.temp === false && kept.path === small);

    // Transparent pixels must come out white, not black.
    const clear = join(work, "clear.png");
    await sharp({ create: { width: 2600, height: 1600, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toFile(clear);
    const flat = await compressWithSharp(clear, { ...opts, compressThresholdBytes: 1 }, sharp);
    const corner = flat.temp ? await sharp(flat.path).extract({ left: 0, top: 0, width: 1, height: 1 }).raw().toBuffer() : Buffer.alloc(0);
    check("a transparent PNG is flattened onto white", flat.temp && corner[0] > 250 && corner[1] > 250 && corner[2] > 250, `corner=${[...corner]}`);
    if (flat.temp) rmSync(flat.path, { force: true });

    const gif = join(work, "sticker.gif");
    writeFileSync(gif, Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "binary"));
    const gifPrep = await compressWithSharp(gif, opts, sharp);
    check("GIFs are never re-encoded (animation would be lost)", gifPrep.temp === false && gifPrep.path === gif);

    // Real HEIC and BMP files, made by macOS itself: prebuilt sharp reads a HEIC's header but has
    // no HEVC decoder, and has no BMP loader at all. Both go out as the original.
    const heic = join(work, "phone.heic");
    const bmp = join(work, "scan.bmp");
    let madeByMac = true;
    try {
      execFileSync("sips", ["-s", "format", "heic", photo, "--out", heic], { stdio: "ignore" });
      execFileSync("sips", ["-s", "format", "bmp", small, "--out", bmp], { stdio: "ignore" });
    } catch {
      madeByMac = false;
      writeFileSync(heic, Buffer.alloc(4096, 7));
      writeFileSync(bmp, Buffer.concat([Buffer.from("BM"), Buffer.alloc(4096, 7)]));
    }
    const heicPrep = await compressWithSharp(heic, opts, sharp);
    const bmpPrep = await compressWithSharp(bmp, opts, sharp);
    check(`HEIC is not even tried off macOS, and a BMP sharp cannot read goes out as the original, marked as such${madeByMac ? "" : " (fake files: no sips here)"}`,
      heicPrep.temp === false && heicPrep.path === heic && heicPrep.unreadable === undefined
        && bmpPrep.temp === false && bmpPrep.path === bmp && bmpPrep.unreadable === true);

    // A temp folder that cannot be written means sending the original, as before, not an error.
    const realWrite = fs.writeFileSync;
    fs.writeFileSync = (file, ...rest) => {
      if (String(file).includes("clawbot-send-")) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      return realWrite(file, ...rest);
    };
    let unwritten;
    try { unwritten = await compressWithSharp(photo, opts, sharp); } finally { fs.writeFileSync = realWrite; }
    check("a compressed copy that cannot be written falls back to the original", unwritten.temp === false && unwritten.path === photo);

    const preview = await previewWithSharp(photo, opts, sharp);
    check("look_at_image's text-only fallback gets a small JPEG copy, not the original",
      preview !== photo && sniffImageMediaType(readFileSync(preview)) === "image/jpeg");
    if (preview !== photo) rmSync(preview, { force: true });
    check("a small image is previewed as itself", (await previewWithSharp(small, opts, sharp)) === small);

    // Previews are read after the tool returns, so they stay; an hour later the next look clears them.
    const stale = join(tmpdir(), `clawbot-preview-test-${process.pid}-old.jpg`);
    const fresh = join(tmpdir(), `clawbot-preview-test-${process.pid}-new.jpg`);
    writeFileSync(stale, "x");
    writeFileSync(fresh, "x");
    const hoursAgo = new Date(Date.now() - 2 * 3600_000);
    utimesSync(stale, hoursAgo, hoursAgo);
    await previewImage(small, opts);
    check("old preview copies are cleared from the temp folder, recent ones kept", !existsSync(stale) && existsSync(fresh));
    rmSync(fresh, { force: true });

    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "#fff" } }).png().toBuffer();
    const webp = await sharp({ create: { width: 2, height: 2, channels: 3, background: "#fff" } }).webp().toBuffer();
    check("attachments are typed by their bytes (PNG, JPEG, GIF, WebP; anything else is skipped)",
      sniffImageMediaType(png) === "image/png" && sniffImageMediaType(readFileSync(small)) === "image/jpeg"
        && sniffImageMediaType(readFileSync(gif)) === "image/gif" && sniffImageMediaType(webp) === "image/webp"
        && sniffImageMediaType(Buffer.from("BM6\0\0\0")) === undefined);

    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    check("sharp is an optional peer, so nothing extra is installed",
      typeof pkg.peerDependencies?.sharp === "string" && pkg.peerDependenciesMeta?.sharp?.optional === true
        && pkg.dependencies?.sharp === undefined);
    const code = readFileSync(join(ROOT, "src/image-compress.ts"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    check("sharp's global cache and concurrency (shared with the host) are left alone",
      !/\bsharp\.(cache|concurrency)\(/.test(code));

    // Through DSH's own plugin resolution: a copy of the plugin installed in a profile where another
    // package hoisted a different sharp still gets the host's (a second libvips build in one process
    // can clash), and compresses with it.
    let probe;
    try {
      probe = JSON.parse(execFileSync(process.execPath, [join(ROOT, "test/host-sharp-probe.mjs"), host, join(work, "probe"), ROOT, photo], {
        encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      }));
    } catch (err) {
      lines.push(`  ⚠ skipped the host-resolution check (this DSH's dsh-app-boot differs): ${String(err.message).split("\n")[0]}`);
    }
    if (probe !== undefined) {
      check("inside a profile with another sharp hoisted, the plugin still uses the host's sharp",
        probe.bareIsProfileCopy === true && probe.compressed === true && probe.otherUsed === false, JSON.stringify(probe));
    }
  }

  // ---- starting Claude Code and Codex: shims resolved, never a shell ----
  {
    const { launchSpec, shimTarget, windowsCandidates, closeChild } = await import(LIB("launch.js"));
    const npm = join(work, "npm");
    const pkg = join(npm, "node_modules", "@openai", "codex", "bin");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "codex.js"), "// entry\n");
    const exeDir = join(npm, "node_modules", "@anthropic-ai", "claude-code", "bin");
    mkdirSync(exeDir, { recursive: true });
    fakeExe(join(exeDir, "claude.exe"));
    // What npm's cmd-shim writes: for a JS bin (the .cmd starts it with node.exe when there is one,
    // the sh one with $basedir or $basedir_win), and for a native bin.
    const header = '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n';
    writeFileSync(join(npm, "codex.cmd"), header + '\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
    writeFileSync(join(npm, "codex"), '#!/bin/sh\nbasedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")\nif [ -x "$basedir/node" ]; then\n  exec "$basedir/node"  "$basedir/node_modules/@openai/codex/bin/codex.js" "$@"\nelse\n  exec node  "$basedir/node_modules/@openai/codex/bin/codex.js" "$@"\nfi\n');
    writeFileSync(join(npm, "codex-wsl"), '#!/bin/sh\nbasedir_win="$basedir"\nexec node  "$basedir_win/node_modules/@openai/codex/bin/codex.js" "$@"\n');
    writeFileSync(join(npm, "claude.cmd"), header + '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n');
    writeFileSync(join(npm, "broken.cmd"), "@ECHO off\r\nnode %~dp0\\somewhere-else.js %*\r\n");
    // pnpm's global shims point into its own store folder.
    const pnpmTarget = join(npm, "global", "5", "node_modules", "@openai", "codex", "bin", "codex.js");
    mkdirSync(dirname(pnpmTarget), { recursive: true });
    writeFileSync(pnpmTarget, "// entry\n");
    writeFileSync(join(npm, "pnpm-codex.cmd"), '@SETLOCAL\r\n@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\global\\5\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n) ELSE (\r\n  node  "%~dp0\\global\\5\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n)\r\n');

    check("an npm .cmd shim and its sh twins resolve to the JS entry they run, never to node.exe",
      shimTarget(join(npm, "codex.cmd")) === join(pkg, "codex.js") && shimTarget(join(npm, "codex")) === join(pkg, "codex.js")
        && shimTarget(join(npm, "codex-wsl")) === join(pkg, "codex.js"));
    check("a shim for a native bin resolves to the .exe", shimTarget(join(npm, "claude.cmd")) === join(exeDir, "claude.exe"));
    check("a pnpm global shim resolves into pnpm's store folder", shimTarget(join(npm, "pnpm-codex.cmd")) === pnpmTarget);
    // Yarn's global shim runs the .cmd in Yarn's own global .bin, which cmd-shim wrote.
    const yarn = join(work, "Yarn");
    const yarnBin = join(yarn, "Data", "global", "node_modules", ".bin");
    const yarnTarget = join(yarn, "Data", "global", "node_modules", "@openai", "codex", "bin", "codex.js");
    mkdirSync(dirname(yarnTarget), { recursive: true });
    mkdirSync(yarnBin, { recursive: true });
    mkdirSync(join(yarn, "bin"), { recursive: true });
    writeFileSync(yarnTarget, "// entry\n");
    writeFileSync(join(yarnBin, "codex.cmd"), header + '"%_prog%"  "%dp0%\\..\\@openai\\codex\\bin\\codex.js" %*\r\n');
    writeFileSync(join(yarn, "bin", "codex.cmd"), '@"%~dp0\\..\\Data\\global\\node_modules\\.bin\\codex.cmd"   %*\r\n');
    check("a Yarn global shim is followed through Yarn's own .bin to the JS entry", shimTarget(join(yarn, "bin", "codex.cmd")) === yarnTarget);

    // npm without its postinstall leaves bin\claude.exe as a short text placeholder.
    const stubRoot = join(work, "stub");
    const stubExe = join(stubRoot, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
    mkdirSync(dirname(stubExe), { recursive: true });
    writeFileSync(stubExe, "#!/bin/sh\necho \"Error: claude native binary not installed.\"\n");
    writeFileSync(join(stubRoot, "claude.cmd"), header + '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n');
    fakeExe(join(work, "claude-native.exe"));
    const nativeDir = join(work, "native");
    mkdirSync(nativeDir);
    fakeExe(join(nativeDir, "claude.exe"));
    check("npm's placeholder claude.exe (postinstall never ran) is not taken for a program",
      shimTarget(join(stubRoot, "claude.cmd")) === undefined
        && windowsCandidates("claude", [stubRoot, nativeDir], { PATH: "" }).join() === join(nativeDir, "claude.exe"));

    const env = { PATH: "/x", ELECTRON_RUN_AS_NODE: "1" };
    const js = launchSpec(join(npm, "codex.cmd"), ["app-server"], env, "win32");
    check("a shim to a JS entry runs it with this process's own Node, arguments untouched",
      js.command === process.execPath && js.args[0] === join(pkg, "codex.js") && js.args[1] === "app-server");
    const exe = launchSpec(join(npm, "claude.cmd"), ["-p", 'say "hi" & del x'], env, "win32");
    check("a shim to a native bin starts the .exe directly, and a native program loses ELECTRON_RUN_AS_NODE",
      exe.command === join(exeDir, "claude.exe") && exe.args[1] === 'say "hi" & del x' && exe.env.ELECTRON_RUN_AS_NODE === undefined && exe.env.PATH === "/x");
    check("a bare name is left to Windows' own PATH search (it finds .exe files, never shims)",
      launchSpec("codex", [], env, "win32").command === "codex");
    let refused = "";
    try { launchSpec(join(npm, "broken.cmd"), [], env, "win32"); } catch (err) { refused = String(err); }
    check("a shim that cannot be resolved is refused with a message, not handed to cmd.exe", /命令行外壳/.test(refused), refused);
    const mac = launchSpec(join(npm, "codex.cmd"), ["a"], env, "darwin");
    const plainEnv = { PATH: "/x" };
    check("off Windows the program and arguments are untouched; only DSH Desktop's ELECTRON_RUN_AS_NODE is dropped",
      mac.command === join(npm, "codex.cmd") && mac.args.join() === "a" && mac.env.ELECTRON_RUN_AS_NODE === undefined
        && mac.env.PATH === "/x" && launchSpec("claude", [], plainEnv, "darwin").env === plainEnv);

    const found = windowsCandidates("claude", [npm], { PATH: `"${nativeDir}"` });
    check("candidates: PATH first (quotes stripped), then the extra folders; .exe and resolved .cmd only",
      found.length === 2 && found[0] === join(nativeDir, "claude.exe") && found[1] === join(exeDir, "claude.exe"), JSON.stringify(found));
    check("the extension-less sh shim is never a candidate",
      !windowsCandidates("codex", [npm], { PATH: "" }).some((f) => f === join(npm, "codex")));

    const events = [];
    const fake = { exitCode: null, signalCode: null, stdin: { end: () => events.push("end") }, kill: () => events.push("kill") };
    closeChild(fake, "win32");
    check("stopping a stdio child on Windows closes its input first, so Codex can shut down", events.join() === "end");
    closeChild(fake, "darwin");
    check("off Windows a child is simply killed", events.join() === "end,kill");

    const findCodex = (extraEnv = {}) => asWindows(`
      const { findCodexBinary } = await import(${JSON.stringify(LIB("codex-rpc.js"))});
      return findCodexBinary();`, { env: { PATH: "/nonexistent", APPDATA: join(work, "appdata"), LOCALAPPDATA: join(work, "local"), ...extraEnv } });
    const none = findCodex();
    const appNpm = join(work, "appdata", "npm");
    mkdirSync(join(appNpm, "node_modules", "@openai", "codex", "bin"), { recursive: true });
    writeFileSync(join(appNpm, "node_modules", "@openai", "codex", "bin", "codex.js"), "// entry\n");
    writeFileSync(join(appNpm, "codex.cmd"), readFileSync(join(npm, "codex.cmd")));
    // The desktop app's copies sit in folders named by content id, not version; .staging-… is a copy
    // in progress; bin\ itself comes last.
    const bundled = join(work, "local", "OpenAI", "Codex", "bin");
    const copies = { e78bad9887fa50cf: 90 * 86400_000, a7c12ebff69fb123: 60_000, ".staging-4242": 1_000 };
    for (const [name, age] of Object.entries(copies)) {
      mkdirSync(join(bundled, name), { recursive: true });
      fakeExe(join(bundled, name, "codex.exe"));
      const at = new Date(Date.now() - age);
      utimesSync(join(bundled, name, "codex.exe"), at, at);
    }
    fakeExe(join(bundled, "codex.exe"));
    const withNpm = findCodex();
    rmSync(appNpm, { recursive: true, force: true });
    const appOnly = findCodex();
    check("Codex on Windows: npm's global install first, else the desktop app's most recently written copy (never .staging), else codex.exe on PATH",
      none === "codex.exe" && withNpm === join(appNpm, "node_modules", "@openai", "codex", "bin", "codex.js")
        && appOnly === join(bundled, "a7c12ebff69fb123", "codex.exe"), JSON.stringify([none, withNpm, appOnly]));

    // 派活给 Codex (codex-tasks.ts) starts its runs the same way: npm's shim to its JS entry, run with this Node.
    {
      const taskWork = join(work, "codex-task");
      const npm2 = join(work, "npm2");
      const entry = join(npm2, "node_modules", "@openai", "codex", "bin");
      mkdirSync(entry, { recursive: true });
      mkdirSync(taskWork, { recursive: true });
      const seen = join(taskWork, "seen.json");
      // Plain script either way (CommonJS or ESM): records what it was started with, its stdin included.
      writeFileSync(join(entry, "codex.js"), `let input = ""; process.stdin.on("data", (c) => { input += c; });
process.stdin.on("end", () => { import("node:fs").then((fs) => fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ argv: process.argv.slice(2), input }))); });\n`);
      writeFileSync(join(npm2, "codex.cmd"), readFileSync(join(npm, "codex.cmd")));
      const started = asWindows(`
        const { startCodexRun, runFiles } = await import(${JSON.stringify(LIB("codex-tasks.js"))});
        const r = startCodexRun({ dir: ${JSON.stringify(join(taskWork, "t1"))}, n: 1, cwd: ${JSON.stringify(taskWork)}, prompt: "做这件事", binary: ${JSON.stringify(join(npm2, "codex.cmd"))} });
        return { ok: r.ok, message: r.ok ? undefined : r.message, last: runFiles(${JSON.stringify(join(taskWork, "t1"))}, 1).last };`);
      for (let i = 0; i < 100 && !existsSync(seen); i++) await new Promise((resolve) => setTimeout(resolve, 50));
      const ran = existsSync(seen) ? JSON.parse(readFileSync(seen, "utf8")) : undefined;
      check("a Codex task on Windows starts npm's codex.cmd through its JS entry with this Node, the prompt on stdin",
        started.ok === true && ran?.input === "做这件事" && ran.argv[0] === "exec" && ran.argv.includes("--approve-for-me")
          && ran.argv[ran.argv.indexOf("-C") + 1] === taskWork && ran.argv[ran.argv.indexOf("-o") + 1] === started.last,
        JSON.stringify({ started, ran }));

      // Still going, or another program with the same pid (Windows hands pids out again quickly)? Windows has
      // no ps: Windows PowerShell 5.1 (by its full path) reads the process's command line, which names the run's
      // output file. Only a run it confirms is stopped, with taskkill /T for the whole tree.
      const sysRoot = join(work, "sysroot");
      const psDir = join(sysRoot, "System32", "WindowsPowerShell", "v1.0");
      mkdirSync(psDir, { recursive: true });
      const killed = join(work, "taskkill.log");
      writeFileSync(join(sysRoot, "System32", "taskkill.exe"),
        `#!${process.execPath}\nimport("node:fs").then((fs) => fs.appendFileSync(${JSON.stringify(killed)}, process.argv.slice(2).join(" ") + "\\n"));\n`, { mode: 0o755 });
      // The fake PowerShell answers from a table: pid → its command line (null: unreadable) and creation time.
      const psTable = join(work, "processes.json");
      const psLog = join(work, "powershell.log");
      writeFileSync(join(psDir, "powershell.exe"), `#!${process.execPath}
import("node:fs").then((fs) => {
  const script = process.argv[process.argv.length - 1];
  const p = JSON.parse(fs.readFileSync(${JSON.stringify(psTable)}, "utf8"))[String(Number(process.env.CLAWBOT_PID))];
  const asks = script.includes("CLAWBOT_NEEDLE") ? "cmd" : "start";
  fs.appendFileSync(${JSON.stringify(psLog)}, asks + " " + process.argv.slice(2, 4).join(" ") + "\\n");
  if (asks === "cmd") {
    const needle = process.env.CLAWBOT_NEEDLE ?? "";
    process.stdout.write((p === undefined ? "gone" : p.cmd === null ? "unknown" : p.cmd.includes(needle) ? "same" : "other") + "\\r\\n");
  } else if (p?.created !== undefined) {
    process.stdout.write(String(p.created) + "\\r\\n");
  }
});
`, { mode: 0o755 });
      const runPid = process.pid; // alive; the fake table says what it "is"
      writeFileSync(psTable, JSON.stringify({
        [runPid]: { cmd: "C:\\node.exe C:\\codex.js exec --json -o /runs/t9/run-1.last.txt -", created: 1 },
        [process.ppid]: { cmd: null },
      }));
      const winRun = asWindows(`
        const { checkRun, stopRunChecked } = await import(${JSON.stringify(LIB("codex-tasks.js"))});
        const pid = ${runPid};
        return {
          same: await checkRun(pid, "/runs/t9/run-1.last.txt"),
          reused: await checkRun(pid, "/runs/t9/run-2.last.txt"),
          unreadable: await checkRun(${process.ppid}, "/runs/t9/run-1.last.txt"),
          gone: await checkRun(2 ** 22 + 12345, "/x"),
          stopReused: await stopRunChecked(pid, "/runs/t9/run-2.last.txt"),
          stopUnreadable: await stopRunChecked(${process.ppid}, "/runs/t9/run-1.last.txt"),
          stopSame: await stopRunChecked(pid, "/runs/t9/run-1.last.txt"),
        };`,
        { env: { SystemRoot: sysRoot } });
      for (let i = 0; i < 100 && !existsSync(killed); i++) await new Promise((resolve) => setTimeout(resolve, 50));
      await new Promise((resolve) => setTimeout(resolve, 100));
      const kills = existsSync(killed) ? readFileSync(killed, "utf8").trim().split("\n") : [];
      const psCalls = existsSync(psLog) ? readFileSync(psLog, "utf8").trim().split("\n") : [];
      check("on Windows a Codex run is known by its command line (PowerShell 5.1 by its full path), not by its pid alone",
        winRun.same === "same" && winRun.reused === "other" && winRun.unreadable === "unknown" && winRun.gone === "gone"
          && psCalls.length > 0 && psCalls.every((l) => l.startsWith("cmd -NoProfile -NonInteractive")),
        JSON.stringify({ winRun, psCalls }));
      check("cancel_task on Windows ends a confirmed run's whole tree with taskkill /T, and never a pid that is another program now or cannot be read",
        winRun.stopReused === "ended" && winRun.stopUnreadable === "unsure" && winRun.stopSame === "stopped"
          && kills.length === 1 && kills[0] === `/PID ${runPid} /T /F`,
        JSON.stringify({ winRun, kills }));
      // No PowerShell to ask (or it fails): unknown, so nothing is stopped.
      const noPs = asWindows(`
        const { stopRunChecked } = await import(${JSON.stringify(LIB("codex-tasks.js"))});
        return await stopRunChecked(${runPid}, "/runs/t9/run-1.last.txt");`,
        { env: { SystemRoot: join(work, "no-sysroot") } });
      const killsAfter = existsSync(killed) ? readFileSync(killed, "utf8").trim().split("\n") : [];
      check("…without a PowerShell to ask, a run left by a restart is not stopped (unsure)", noPs === "unsure" && killsAfter.length === kills.length, String(noPs));

      // A lock left by a DSH that is gone, whose pid Windows handed to another program since (after a
      // Fast Startup the boot time does not change): the creation time tells, and the bot starts at once.
      const lockDirW = join(work, "lock-win");
      mkdirSync(lockDirW, { recursive: true });
      const startedThen = Date.now() - 3 * 3600_000;
      writeFileSync(join(lockDirW, "monitor.lock"), JSON.stringify({ pid: process.ppid, instance: "gone-1", host: "dsh web", since: startedThen, started: startedThen }));
      writeFileSync(psTable, JSON.stringify({ [process.ppid]: { cmd: "C:\\Windows\\explorer.exe", created: Date.now() - 600_000 } }));
      const winLock = asWindows(`
        const { MonitorLock } = await import(${JSON.stringify(LIB("monitor-lock.js"))});
        const lock = new MonitorLock(${JSON.stringify(join(lockDirW, "monitor.lock"))}, "dsh web");
        return { elsewhere: lock.heldElsewhere() ?? null, acquired: lock.acquire().ok };`,
        { env: { SystemRoot: sysRoot } });
      check("on Windows a lock whose pid now belongs to a program started later is taken over at once (creation time via PowerShell)",
        winLock.elsewhere === null && winLock.acquired === true
          && readFileSync(psLog, "utf8").split("\n").filter((l) => l.startsWith("start -NoProfile -NonInteractive")).length === 1,
        JSON.stringify(winLock));
    }

    const transport = asWindows(`
      const { DEFAULT_CONFIG, normalizeConfig } = await import(${JSON.stringify(LIB("config.js"))});
      return [DEFAULT_CONFIG.codexTransport, normalizeConfig({}).codexTransport, normalizeConfig({ codexTransport: "socket" }).codexTransport];`);
    const { DEFAULT_CONFIG } = await import(LIB("config.js"));
    check("Codex connects over stdio by default on Windows (its control socket is out of Node's reach there); socket stays the default elsewhere",
      transport.join() === "stdio,stdio,socket" && DEFAULT_CONFIG.codexTransport === "socket", JSON.stringify(transport));
    const socketErr = asWindows(`
      const { CodexAppServer } = await import(${JSON.stringify(LIB("codex-rpc.js"))});
      const rpc = new CodexAppServer({ socketPath: "/home/u/.codex/app-server-control/app-server-control.sock", timeoutMs: 2000 });
      try { await rpc.request("thread/list"); return "connected?"; } catch (err) { return String(err.message); } finally { rpc.close(); }`);
    check("socket mode on Windows says to use stdio instead of failing obscurely", /codexTransport to stdio/.test(socketErr), socketErr);

    const { CodexAppServer } = await import(LIB("codex-rpc.js"));
    let lookups = 0;
    const lazy = new CodexAppServer({ command: () => { lookups += 1; return join(work, "no-such-codex"); }, args: [], timeoutMs: 2000 });
    for (let i = 0; i < 2; i++) { try { await lazy.request("thread/list"); } catch { /* not installed */ } }
    lazy.close();
    check("Codex's program is looked up at every launch, so one installed after DSH started is found", lookups === 2, `lookups=${lookups}`);

    const { CodexPeer } = await import(LIB("codex-peer.js"));
    const peer = new CodexPeer({ codexPeer: true, codexTransport: "stdio", codexBinary: join(work, "no-codex.exe") }, {});
    const first = peer.rpc;
    peer.suspend();
    check("switching Codex off and on again gives a working connection, not a disposed one",
      first.closed === true && peer.rpc !== first && peer.rpc.closed === false);
    peer.close();
  }

  // ---- DSH Desktop and other set-ups: home folder, working folder, address, logs, one bot ----
  {
    const fakeHome = join(work, "home");
    mkdirSync(join(fakeHome, ".dsh", "profiles", "desktop"), { recursive: true });
    const r = asWindows(`
      const os = await import("node:os");
      const { resolveStateDir } = await import(${JSON.stringify(LIB("ilink/storage/state-dir.js"))});
      const { defaultSessionCwd } = await import(${JSON.stringify(LIB("config.js"))});
      const inside = defaultSessionCwd();
      process.chdir(${JSON.stringify(work)});
      return { state: resolveStateDir(), inside, outside: defaultSessionCwd(), home: os.homedir() };`,
    { env: { HOME: fakeHome, USERPROFILE: fakeHome, DSH_HOME: "~/.dsh", CLAWBOT_STATE_DIR: "" }, cwd: join(fakeHome, ".dsh", "profiles", "desktop") });
    check("DSH_HOME=~/.dsh is expanded the way the host expands it (Windows leaves ~ to the program)",
      r.state === join(r.home, ".dsh", "clawbot"), JSON.stringify(r));
    check("a session started by DSH Desktop (host working in its profile folder) begins in the home folder; any other folder is kept",
      r.inside === r.home && r.outside === fs.realpathSync(work), JSON.stringify(r));

    const { resolveToolPath } = await import(LIB("tool.js"));
    const ctxWith = (service) => ({ get: (name) => (name === "workingDirectory" ? service : undefined) });
    const agent = { session: { header: { cwd: "/created/here" } } };
    const viaService = await resolveToolPath(ctxWith({ ensure: async () => "/now/here" }), "pic.png", { cwd: undefined }, { agent });
    const viaHeader = await resolveToolPath(ctxWith({ ensure: async () => { throw new Error("gone"); } }), "pic.png", { cwd: undefined }, { agent });
    const viaCommitted = await resolveToolPath(ctxWith({ ensure: async () => { throw new Error("gone"); }, get: () => "/committed" }), "pic.png", { cwd: undefined }, { agent });
    const oldHost = await resolveToolPath(ctxWith(undefined), "pic.png", { cwd: undefined }, { agent });
    const noSession = await resolveToolPath(ctxWith(undefined), "pic.png", { cwd: "/configured" }, undefined);
    const absolute = await resolveToolPath(ctxWith(undefined), "/abs/../abs/pic.png", { cwd: "/configured" }, { agent });
    check("relative file paths resolve against the session's working folder, found the way the host's file tools find it",
      viaService === join("/now/here", "pic.png") && viaHeader === join("/created/here", "pic.png") && viaCommitted === join("/committed", "pic.png")
        && oldHost === join("/created/here", "pic.png")
        && noSession === join("/configured", "pic.png") && absolute === join("/abs", "pic.png"),
      JSON.stringify({ viaService, viaHeader, viaCommitted, oldHost, noSession, absolute }));

    const state = join(work, "state");
    mkdirSync(state, { recursive: true });
    const { ClawbotMcpClient } = await import(LIB("mcp-server.js"));
    const saved = { url: process.env.CLAWBOT_DSH_URL, dir: process.env.CLAWBOT_STATE_DIR };
    try {
      delete process.env.CLAWBOT_DSH_URL;
      process.env.CLAWBOT_STATE_DIR = state;
      const client = new ClawbotMcpClient();
      const before = client.base.href;
      writeFileSync(join(state, "mcp-url"), `http://127.0.0.1:49731\n${process.pid}-ab12cd34\n`);
      const recorded = client.base.href;
      writeFileSync(join(state, "mcp-url"), `http://127.0.0.1:51888\n${process.pid}-ef56ab78\n`);
      const restarted = client.base.href;
      writeFileSync(join(state, "mcp-url"), `http://127.0.0.1:51999\n${process.pid + 100000}-deadbeef\n`);
      const exited = client.base.href;
      writeFileSync(join(state, "mcp-url"), "http://evil.example:80\n");
      const ignored = client.base.href;
      process.env.CLAWBOT_DSH_URL = "http://127.0.0.1:5000";
      const fromEnv = new ClawbotMcpClient().base.href;
      check("clawbot-mcp finds the host at the address the plugin wrote down, read again for every request (DSH Desktop takes a new port at each launch); one left by an exited DSH or a bad file is ignored; CLAWBOT_DSH_URL wins",
        before === "http://127.0.0.1:3080/" && recorded === "http://127.0.0.1:49731/" && restarted === "http://127.0.0.1:51888/"
          && exited === "http://127.0.0.1:3080/" && ignored === "http://127.0.0.1:3080/" && fromEnv === "http://127.0.0.1:5000/",
        JSON.stringify({ before, recorded, restarted, exited, ignored, fromEnv }));
      // The inbox tools (dsh_inbox_post / dsh_inbox_status) find the host the same way, with the inbox's own token.
      delete process.env.CLAWBOT_DSH_URL;
      const { createServer } = await import("node:http");
      const seen = [];
      const server = createServer((req, res) => {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
          seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ ok: true, id: "job-1" }));
        });
      });
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        writeFileSync(join(state, "mcp-url"), `http://127.0.0.1:${server.address().port}\n${process.pid}-0badc0de\n`);
        writeFileSync(join(state, "inbox-token"), "inbox-secret\n");
        const posted = await new ClawbotMcpClient().inbox({ text: "hi" });
        const listed = await new ClawbotMcpClient().inbox(undefined, new URLSearchParams({ id: "job-1" }));
        check("the inbox tools reach the host at the address the plugin wrote down, with the inbox token",
          posted.ok === true && listed.ok === true && seen.length === 2
            && seen[0].method === "POST" && seen[0].url === "/plugins/clawbot/inbox" && seen[0].auth === "Bearer inbox-secret" && JSON.parse(seen[0].body).text === "hi"
            && seen[1].method === "GET" && seen[1].url === "/plugins/clawbot/inbox?id=job-1",
          JSON.stringify(seen));
      } finally {
        server.close();
      }
    } finally {
      if (saved.url === undefined) delete process.env.CLAWBOT_DSH_URL; else process.env.CLAWBOT_DSH_URL = saved.url;
      if (saved.dir === undefined) delete process.env.CLAWBOT_STATE_DIR; else process.env.CLAWBOT_STATE_DIR = saved.dir;
    }

    const logState = join(work, "logstate");
    const logged = asWindows(`
      const { logger } = await import(${JSON.stringify(LIB("ilink/util/logger.js"))});
      logger.info("hello from desktop");
      return true;`, { electron: true, env: { CLAWBOT_STATE_DIR: logState } });
    const logText = existsSync(join(logState, "clawbot.log")) ? readFileSync(join(logState, "clawbot.log"), "utf8") : "";
    check("under DSH Desktop the log is also written to <state>/clawbot.log", logged === true && /INFO \[clawbot\] hello from desktop/.test(logText), logText);
    // A full log whose rotation fails (clawbot.log.1 cannot be replaced) keeps taking lines.
    const stuck = join(work, "stuckstate");
    mkdirSync(join(stuck, "clawbot.log.1", "in-the-way"), { recursive: true });
    writeFileSync(join(stuck, "clawbot.log"), Buffer.alloc(2 * 1024 * 1024 + 10, 0x41));
    asWindows(`const { logger } = await import(${JSON.stringify(LIB("ilink/util/logger.js"))}); logger.info("after a failed rotation"); return true;`,
      { electron: true, env: { CLAWBOT_STATE_DIR: stuck } });
    check("when the log cannot be rotated, lines are still written to it",
      readFileSync(join(stuck, "clawbot.log"), "utf8").includes("after a failed rotation"));
    const quiet = join(work, "quietstate");
    asWindows(`const { logger } = await import(${JSON.stringify(LIB("ilink/util/logger.js"))}); logger.info("x"); return true;`, { env: { CLAWBOT_STATE_DIR: quiet } });
    check("under plain Node (dsh web) there is no extra log file", !existsSync(join(quiet, "clawbot.log")));
    // Client tests B4: the start-up line on voice said "this Mac: unsupported" on Windows.
    const voiceState = join(work, "voicestate");
    asWindows(`
      const { logVoiceSetup } = await import(${JSON.stringify(LIB("voice-setup.js"))});
      await logVoiceSetup({ ctx: { get: () => undefined }, config: { voiceTranscribe: true, voiceLanguage: "zh-CN" } });
      return true;`, { electron: true, env: { CLAWBOT_STATE_DIR: voiceState } });
    const voiceLine = (existsSync(join(voiceState, "clawbot.log")) ? readFileSync(join(voiceState, "clawbot.log"), "utf8") : "").split("\n").find((l) => l.includes("voice:")) ?? "";
    check("client tests B4: on Windows the voice line at start says this machine, not this Mac (and the helper is not asked)",
      /this machine: unsupported/.test(voiceLine) && /nothing can transcribe/.test(voiceLine) && !/Mac/.test(voiceLine), voiceLine);

    // One WeChat bot per state folder across processes (DSH Desktop and dsh web on one computer).
    const { MonitorLock, LOCK_STALE_CHECKS } = await import(LIB("monitor-lock.js"));
    const lockFile = join(work, "lockstate", "monitor.lock");
    const otherPid = process.pid + 100000;
    const writeHolder = (pid, instance = `${pid}-other`, ageMs = 0) => {
      mkdirSync(dirname(lockFile), { recursive: true });
      writeFileSync(lockFile, JSON.stringify({ pid, instance, host: "DSH 桌面版", since: 0 }));
      const at = new Date(Date.now() - ageMs);
      utimesSync(lockFile, at, at);
    };
    const touchHolder = (secondsLater) => {
      const at = new Date(Date.now() + secondsLater * 1000);
      utimesSync(lockFile, at, at);
    };
    let clock = 0;
    const alive = (pid) => pid === process.pid || pid === otherPid;
    // No boot time and no start times to go by here: only the waiter's own checks (the start-time rules come below).
    const blind = { bootAt: () => 0, startedAt: () => undefined };
    const mine = new MonitorLock(lockFile, "dsh web", alive, () => clock, blind);

    // A live holder whose lock looks hours old (the computer slept) is not taken over on sight.
    writeHolder(otherPid, `${otherPid}-other`, 5 * 3600_000);
    const afterSleep = mine.acquire();
    // Seen unchanged on enough checks, each at least 12 s apart, it is.
    let checks = 1;
    let taken;
    for (; checks < 20; checks++) {
      clock += 15_000;
      taken = mine.acquire();
      if (taken.ok) break;
    }
    const tookAt = checks + 1;
    // A burst of checks close together counts once; a holder that touches the lock resets the count.
    writeHolder(otherPid);
    const waiter = new MonitorLock(lockFile, "dsh web", alive, () => clock, blind);
    for (let i = 0; i < 10; i++) { clock += 1_000; waiter.acquire(); }
    const burstBlocked = waiter.acquire().ok === false;
    for (let i = 0; i < LOCK_STALE_CHECKS - 2; i++) { clock += 15_000; waiter.acquire(); }
    touchHolder(1);
    clock += 15_000;
    const resetBlocked = waiter.acquire().ok === false;
    writeHolder(otherPid + 1);
    const deadTaken = waiter.acquire().ok === true;
    check("a live DSH running the bot is not taken over because the computer slept; only after the waiter's own checks find its lock untouched, and at once when it has exited",
      afterSleep.ok === false && afterSleep.holder.pid === otherPid && taken?.ok === true && tookAt === LOCK_STALE_CHECKS
        && burstBlocked && resetBlocked && deadTaken,
      JSON.stringify({ afterSleep, tookAt, burstBlocked, resetBlocked, deadTaken }));

    const newer = new MonitorLock(lockFile, "dsh web", alive, undefined, blind);
    const takeover = newer.acquire();
    mine.release();
    const keptByNewer = JSON.parse(readFileSync(lockFile, "utf8")).instance === newer.instance;
    const stillOurs = newer.beat();
    writeHolder(otherPid);
    const yields = newer.beat() === false;
    writeHolder(otherPid + 1);
    const notToTheDead = newer.beat() === true && JSON.parse(readFileSync(lockFile, "utf8")).instance === newer.instance;
    check("a newer plugin instance in the same process takes over; the old one's release leaves it alone; a live DSH taking over stops this one, a dead one does not",
      takeover.ok === true && keptByNewer && stillOurs === true && yields && notToTheDead,
      JSON.stringify({ takeover, keptByNewer, stillOurs, yields, notToTheDead }));
    writeHolder(otherPid);
    newer.release();
    const leftAlone = existsSync(lockFile);
    rmSync(lockFile, { force: true });
    const rewritten = newer.beat() === true && existsSync(lockFile);
    newer.release();
    check("release never removes another process's lock; a lock that vanished is written again", leftAlone && rewritten && !existsSync(lockFile));
    // Work that belongs to the DSH running the bot (the tasks it dispatched) is left to that DSH.
    writeHolder(otherPid);
    const otherLive = newer.heldElsewhere();
    writeHolder(otherPid + 1);
    const otherDead = newer.heldElsewhere();
    newer.acquire();
    const ownHeld = newer.heldElsewhere();
    newer.release();
    const noLock = newer.heldElsewhere();
    check("another live DSH running the bot is named; a dead one, this process, or no lock at all is not",
      otherLive?.pid === otherPid && otherLive.host === "DSH 桌面版" && otherDead === undefined && ownHeld === undefined && noLock === undefined,
      JSON.stringify({ otherLive, otherDead, ownHeld, noLock }));

    // DSH never unloads the plugin, so every restart leaves the lock behind, naming a pid that may live on as
    // another program (pids are handed out again). Such a lock is taken over at once, not after the checks.
    {
      const factsWith = (bootAt, starts) => {
        const asked = [];
        return { asked, bootAt: () => bootAt, startedAt: (pid) => { asked.push(pid); return starts[pid]; } };
      };
      const writeLock = (fields, ageMs = 0) => {
        writeFileSync(lockFile, JSON.stringify({ pid: otherPid, instance: "gone-1", host: "dsh web", since: 0, ...fields }));
        const at = new Date(Date.now() - ageMs);
        utimesSync(lockFile, at, at);
      };
      const t = Date.now();
      // Last touched before this computer booted.
      writeLock({ started: t - 10 * 3600_000 }, 2 * 3600_000);
      const beforeBoot = new MonitorLock(lockFile, "dsh web", alive, () => 0, factsWith(t - 3600_000, {}));
      const bootTaken = beforeBoot.heldElsewhere() === undefined && beforeBoot.acquire().ok === true;
      // Its pid is now a process that started at another time than the holder did.
      writeLock({ started: t - 3600_000 });
      const f1 = factsWith(0, { [otherPid]: t - 60_000 });
      const reused = new MonitorLock(lockFile, "dsh web", alive, () => 0, f1);
      const reusedTaken = reused.heldElsewhere() === undefined && reused.acquire().ok === true && f1.asked.length === 1;
      // The holder itself (its start as the lock says, to the second): it keeps the bot, and is asked about once.
      writeLock({ started: t - 3600_000 });
      const f2 = factsWith(0, { [otherPid]: t - 3600_000 + 900 });
      const genuine = new MonitorLock(lockFile, "dsh web", alive, () => 0, f2);
      const g1 = genuine.acquire();
      const g2 = genuine.acquire();
      const gh = genuine.heldElsewhere();
      const genuineKept = g1.ok === false && g2.ok === false && gh?.pid === otherPid && f2.asked.length === 1;
      // A lock from 1.5.0 or before (no start in it): a process that started after the lock was last touched is another program.
      writeLock({}, 120_000);
      const oldReused = new MonitorLock(lockFile, "dsh web", alive, () => 0, factsWith(0, { [otherPid]: t - 30_000 })).acquire().ok === true;
      writeLock({}, 120_000);
      const oldGenuine = new MonitorLock(lockFile, "dsh web", alive, () => 0, factsWith(0, { [otherPid]: t - 3 * 3600_000 })).acquire().ok === false;
      // Nothing to tell by: the waiter's own checks, as before.
      writeLock({ started: t - 3600_000 });
      const unknownKept = new MonitorLock(lockFile, "dsh web", alive, () => 0, factsWith(0, {})).acquire().ok === false;
      check("a lock left by a DSH that is gone is taken over at once: touched before this boot, or its pid now a process started at another time (old locks too); the real holder keeps it",
        bootTaken && reusedTaken && genuineKept && oldReused && oldGenuine && unknownKept,
        JSON.stringify({ bootTaken, reusedTaken, genuineKept, oldReused, oldGenuine, unknownKept }));
      rmSync(lockFile, { force: true });
      const fresh = new MonitorLock(lockFile, "dsh web");
      fresh.acquire();
      const written = JSON.parse(readFileSync(lockFile, "utf8"));
      check("the lock records when the holder's process started",
        written.pid === process.pid && Math.abs(written.started - performance.timeOrigin) < 2, JSON.stringify(written));
      fresh.release();
      // This computer for real (ps): pid 1 lives (not ours to signal), but it started at boot, not when this lock says.
      writeFileSync(lockFile, JSON.stringify({ pid: 1, instance: "gone-2", host: "dsh web", since: Date.now(), started: Date.now() - 5_000 }));
      const real = new MonitorLock(lockFile, "dsh web");
      check("…on this computer: a lock naming a live pid that started at another time is not another DSH",
        real.heldElsewhere() === undefined && real.acquire().ok === true);
      real.release();
    }

    const { writeMcpAddress, removeMcpAddress } = await import(LIB("mcp-address.js"));
    const addrState = join(work, "addrstate");
    const keepDir = process.env.CLAWBOT_STATE_DIR;
    process.env.CLAWBOT_STATE_DIR = addrState;
    try {
      writeMcpAddress("http://127.0.0.1:41000", "111-aaaa");
      writeMcpAddress("http://127.0.0.1:42000", "222-bbbb");
      removeMcpAddress("111-aaaa");
      const kept = readFileSync(join(addrState, "mcp-url"), "utf8");
      removeMcpAddress("222-bbbb");
      check("the MCP address is removed only by the instance that wrote it",
        kept === "http://127.0.0.1:42000\n222-bbbb\n" && !existsSync(join(addrState, "mcp-url")));
    } finally {
      if (keepDir === undefined) delete process.env.CLAWBOT_STATE_DIR; else process.env.CLAWBOT_STATE_DIR = keepDir;
    }
    const index = readFileSync(join(ROOT, "src/index.ts"), "utf8");
    check("only the DSH running the bot records its address for clawbot-mcp (or any DSH when no account is bound)",
      /if \(monitorTask !== null \|\| !pickAccount\(\)\?\.configured\) writeMcpAddress\(hostOrigin, monitorLock\.instance\)/.test(index)
        // A stopped listener takes its address away at once, and gives the lock back unless it restarts in place.
        && /lockBeat = undefined;\n\s+removeMcpAddress\(monitorLock\.instance\);\n\s+\}\n\s+\}\)\(\)\.finally/.test(index)
        && /const releaseLock = \(\): void => \{\n\s+if \(monitorTask !== null \|\| stopping !== null\) return;\n\s+try \{\n\s+monitorLock\.release\(\);/.test(index));
  }

  // ---- small things Windows is stricter about, and two found on the way ----
  {
    const { renameSyncRetry } = await import(LIB("fs-retry.js"));
    const from = join(work, "a.tmp");
    const to = join(work, "a.json");
    const real = fs.renameSync;
    let fails = 0;
    fs.renameSync = (a, b) => {
      if (fails > 0) { fails -= 1; throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" }); }
      return real(a, b);
    };
    try {
      writeFileSync(from, "{}");
      fails = 2;
      renameSyncRetry(from, to, "win32");
      const retried = existsSync(to) && !existsSync(from);
      writeFileSync(from, "{}");
      fails = 1;
      let thrown = "";
      try { renameSyncRetry(from, to, "darwin"); } catch (err) { thrown = err.code; }
      check("a save that a virus scanner briefly locks is retried on Windows (only there)", retried && thrown === "EPERM");
    } finally {
      fs.renameSync = real;
    }

    const { rotateRawLog, savedImagePath } = await import(LIB("inbound.js"));
    const raw = join(work, "rot", "inbound-raw.jsonl");
    mkdirSync(dirname(raw), { recursive: true });
    for (const [suffix, text] of [["", "live"], [".1", "one"], [".2", "two"], [".3", "three"]]) writeFileSync(raw + suffix, text);
    rotateRawLog(raw);
    const rotated = ["", ".1", ".2", ".3"].map((x) => (existsSync(raw + x) ? readFileSync(raw + x, "utf8") : null));
    writeFileSync(raw, "live2");
    fs.renameSync = (a, b) => {
      if (a === raw) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      return real(a, b);
    };
    let lockedThrew = false;
    try { rotateRawLog(raw); } catch { lockedThrew = true; } finally { fs.renameSync = real; }
    const afterLocked = ["", ".1", ".2", ".3"].map((x) => (existsSync(raw + x) ? readFileSync(raw + x, "utf8") : null));
    // A rotation that stopped half way left the live log as .0: the next one moves it up first.
    writeFileSync(raw + ".0", "half");
    rotateRawLog(raw);
    const afterHalf = ["", ".1", ".2", ".3"].map((x) => (existsSync(raw + x) ? readFileSync(raw + x, "utf8") : null));
    check("the raw inbound log keeps three old copies; one that cannot be moved costs none of them; a half-done rotation is finished first",
      rotated.join() === ",live,one,two" && lockedThrew && afterLocked.join() === "live2,live,one,two"
        && afterHalf.join() === ",live2,half,live" && !existsSync(raw + ".0"),
      JSON.stringify({ rotated, afterLocked, afterHalf }));

    const winNote = "（用户发送了一张图片，已保存到 C:\\Users\\Mei Lin\\.dsh\\clawbot\\inbound\\1-ab.jpg。）";
    check("a picture's saved path is read whole (a user folder with a space) and without the closing 。; its own picture before a quoted one; never a file",
      savedImagePath(winNote) === "C:\\Users\\Mei Lin\\.dsh\\clawbot\\inbound\\1-ab.jpg"
        && savedImagePath("[引用: 用户引用了一张图片，已保存到 /tmp/inbound/a.jpg]") === "/tmp/inbound/a.jpg"
        && savedImagePath(`[引用: 用户引用了一张图片，已保存到 /tmp/q.jpg]\n看这个${winNote}`) === "C:\\Users\\Mei Lin\\.dsh\\clawbot\\inbound\\1-ab.jpg"
        && savedImagePath("x\n（用户发送了一个文件，已保存到 /tmp/doc.pdf。请查看内容并回应。）") === undefined);

    const peer = readFileSync(join(ROOT, "src/claude-peer.ts"), "utf8");
    check("a WeChat message too long for a Windows command line is refused with a clear reply",
      /process\.platform === "win32" && commandLineLength > WIN_MESSAGE_CAP/.test(peer) && /const WIN_MESSAGE_CAP = 24_000;/.test(peer));
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log(lines.join("\n"));
console.log(`\n${pass} 通过, ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
