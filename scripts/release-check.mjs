#!/usr/bin/env node
// Runs before the package is packed (npm's prepack; also `npm run release-check`). The READMEs ship in the
// package and are what the plugin page shows (README.zh.md in a Chinese DSH UI, through locale/zh.json), so
// they must agree with the package: the DSH versions it supports, the Node.js those versions need, and
// where a user's messages can go. Exits 1 and says what to change when they do not.
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// The lowest Node.js major any supported DSH accepts: DSH 0.2.2 asks for >=24.9.0, 0.3 for ^24.22.3 || >=26.13.1
// (their package.json engines). The plugin's own engines (>=22) only matter for `npx … clawbot login`.
const NODE_FLOOR = 24;

const parts = (v) => v.split(/[.-]/).slice(0, 3).map((n) => Number.parseInt(n, 10) || 0);
const older = (a, b) => {
  for (let k = 0; k < 3; k += 1) if (a[k] !== b[k]) return a[k] < b[k];
  return false;
};
// Where messages may go besides the model: the embeddings API of search by meaning (semantic search), once the
// user sets one. The README may name it either way, in either language.
const EMBEDDINGS = /search by meaning|semantic search|按意思搜|语义搜索|embedding|嵌入/i;

/** What is wrong with one README's text, given package.json; empty when nothing is. */
export function readmeProblems(text, pkg) {
  const problems = [];
  const lines = text.split("\n");
  // The release lines the package declares for DSH (e.g. "^0.2.2-rc.1 || ^0.3.0-rc.1"): 0.2.2 and 0.3.
  const range = pkg.peerDependencies?.["@deepseek-ai/dsh-agent"] ?? "";
  const floors = [...range.matchAll(/\^(\d+\.\d+\.\d+)/g)].map((m) => m[1]);
  const lowest = floors.map(parts).sort((a, b) => (older(a, b) ? -1 : older(b, a) ? 1 : 0))[0];
  const req = lines.find((l) => /^- DSH\b/.test(l));
  if (req === undefined) problems.push("no `- DSH …` line under the requirements");
  else if (lowest !== undefined) {
    for (const floor of floors) {
      const name = floor.endsWith(".0") ? floor.slice(0, -2) : floor;
      if (!req.includes(name)) problems.push(`the DSH line does not name ${name} (package.json supports ${range})`);
    }
    // Older DSH may appear only in the sentence that sends them to an older plugin version.
    for (const sentence of req.split(/(?<=[.。])\s+|。/)) {
      if (/wechat-clawbot@/.test(sentence)) continue;
      const old = [...sentence.matchAll(/\b0\.\d+(?:\.\d+)?/g)].map((m) => m[0]).filter((v) => older(parts(v), lowest));
      if (old.length > 0) problems.push(`the DSH line still names DSH ${[...new Set(old)].join(", ")}, which ${pkg.version} does not support`);
    }
    for (const m of req.matchAll(/Node(?:\.js)?\s*(\d+)/g)) {
      if (Number(m[1]) < NODE_FLOOR) problems.push(`the DSH line asks for Node.js ${m[1]}; DSH itself needs ${NODE_FLOOR} or later (0.2.2: 24.9; 0.3: 24.22.3 or 26.13.1)`);
    }
  }
  const claim = lines.find((l) => /does not upload|不会上传/.test(l));
  if (claim !== undefined && !EMBEDDINGS.test(claim)) problems.push("it says nothing is uploaded, without the exception: search by meaning sends the chat to the embeddings API the user sets");
  const where = lines.find((l) => /^- \*\*(Where your messages go|消息去哪)/.test(l));
  if (where !== undefined && !EMBEDDINGS.test(where)) problems.push("where messages go leaves out the embeddings API of search by meaning");
  return problems;
}

// Run as a script, not imported (the tests import readmeProblems). Node gives import.meta.url as the file's real
// path and argv[1] as typed, so both go through realpath: a run through a linked folder (macOS /tmp, /var) would
// otherwise skip the check and exit 0.
const real = (p) => {
  try {
    return pathToFileURL(realpathSync(p)).href;
  } catch {
    return undefined;
  }
};
const invoked = process.argv[1] === undefined ? undefined : real(process.argv[1]);
if (invoked !== undefined && invoked === real(fileURLToPath(import.meta.url))) {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8"));
  const found = ["README.md", "README.zh.md"].flatMap((name) =>
    readmeProblems(readFileSync(join(ROOT, name), "utf-8"), pkg).map((problem) => `${name}: ${problem}`));
  if (found.length > 0) {
    console.error(`release check: the READMEs ship with wechat-clawbot ${pkg.version} and disagree with it:\n${found.map((f) => `  - ${f}`).join("\n")}`);
    process.exit(1);
  }
  console.log(`release check: README.md and README.zh.md agree with wechat-clawbot ${pkg.version}`);
}
