#!/usr/bin/env node
/**
 * Run by windows-compat.mjs in a child process: does the plugin get the DSH host's own sharp
 * when it is installed INSIDE a profile where another package hoisted a different sharp?
 *
 * Builds a throwaway profile holding that other sharp and a copy of the plugin, installs DSH's
 * real plugin module resolution (dsh-app-boot), then compresses a photo through the plugin's
 * prepareForUpload with process.platform faked as win32. Prints JSON.
 *
 *   node host-sharp-probe.mjs <host node_modules> <scratch dir> <plugin root> <photo>
 */
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setEnvironmentData } from "node:worker_threads";

const [nm, scratch, pluginRoot, photo] = process.argv.slice(2);
const home = join(scratch, "home", ".dsh");
const profileDir = join(home, "profiles", "test");
const modules = join(profileDir, "node_modules");
mkdirSync(profileDir, { recursive: true });
writeFileSync(join(profileDir, "package.json"), JSON.stringify({ name: "test-profile", private: true, dependencies: {} }));

// Another sharp, hoisted into the profile by some other package; it notes when it is used.
mkdirSync(join(modules, "sharp"), { recursive: true });
writeFileSync(join(modules, "sharp", "package.json"), JSON.stringify({ name: "sharp", version: "0.0.1-other", main: "index.js" }));
writeFileSync(join(modules, "sharp", "index.js"),
  "module.exports = function () { globalThis.__otherSharpUsed = true; throw new Error('the profile copy'); };\n");

// The plugin, installed in the profile the way `dsh plugin add` from npm would put it.
const plugin = join(modules, "wechat-clawbot");
cpSync(join(pluginRoot, "lib"), join(plugin, "lib"), { recursive: true });
cpSync(join(pluginRoot, "package.json"), join(plugin, "package.json"));
writeFileSync(join(plugin, "lib", "bare-sharp-probe.mjs"), "export const where = import.meta.resolve(\"sharp\");\n");

const appBoot = join(nm, "@deepseek-ai", "dsh-app-boot", "lib", "index.js");
const { createRuntimeResolution } = await import(pathToFileURL(appBoot).href);
const res = await createRuntimeResolution({
  installAnchor: join(nm, "@deepseek-ai", "dsh", "package.json"),
  home,
  profile: { dir: profileDir, skippedBundles: [], layers: [] },
});
setEnvironmentData("@deepseek-ai/dsh-app-boot/profile-resolution", {
  resolution: {
    profilesDir: res.profilesDir,
    profileDir: res.profileDir,
    localPackageNames: [...res.localPackageNames],
    linkedRoots: res.linkedRoots.map((r) => ({ ...r })),
    entries: res.entries.map((e) => ({ ...e })),
  },
});
await import(pathToFileURL(join(nm, "@deepseek-ai", "dsh-app-boot", "lib", "worker", "profile-resolution-bootstrap.js")).href);

// What a bare import("sharp") would have given this plugin.
const { where: bare } = await import(pathToFileURL(join(plugin, "lib", "bare-sharp-probe.mjs")).href);
const ic = await import(pathToFileURL(join(plugin, "lib", "image-compress.js")).href);
// In a real host the attachment store has loaded sharp long before; do the same here, while the
// platform is still the real one (sharp picks its native build by process.platform).
createRequire(join(nm, "@deepseek-ai", "dsh-attachment", "lib", "index.js"))("sharp");
Object.defineProperty(process, "platform", { value: "win32" });
const prep = await ic.prepareForUpload(photo, { maxImageEdge: 2048, imageQuality: 80, compressThresholdBytes: 1024 * 1024 });
if (prep.temp) rmSync(prep.path, { force: true });
process.stdout.write(JSON.stringify({
  bareIsProfileCopy: bare.includes("/profiles/test/node_modules/sharp/"),
  compressed: prep.temp === true,
  noCompressor: prep.noCompressor === true,
  otherUsed: globalThis.__otherSharpUsed === true,
}));
