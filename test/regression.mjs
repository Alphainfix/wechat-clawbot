#!/usr/bin/env node
/**
 * Offline regression checks for the settings/vision/emoji work.
 *
 * Everything here runs against the built `lib/` and the host's own packages —
 * no model calls, no network, no WeChat. That is the point: the parts of this
 * plugin that used to break silently (a schema that rejects a field the
 * attachment store just added, a strip rule that eats a markdown link, a
 * "hot" setting that is actually read once at boot) are all checkable without
 * spending a token.
 *
 *   node test/regression.mjs
 *
 * Exits non-zero when any check fails, so it can gate a build.
 */
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, existsSync, unlinkSync, statSync, lstatSync, readdirSync, rmSync, symlinkSync, chmodSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
// The fixtures are written for one time zone (dates and offsets at UTC−4/−5): pin it, so the
// suite gives the same answers on any machine. Set before any of the plugin's modules load.
process.env.TZ = "America/New_York";
// The bot's state folder is a fresh one, never this machine's own ~/.dsh/clawbot: memory.md rides in
// every prompt, so the prompt checks read the template a new install starts from, and nothing private
// can make them pass or fail. Also set before the plugin's modules load; seeded once check() exists.
const STATE = mkdtempSync(join(tmpdir(), "clawbot-regression-"));
process.env.CLAWBOT_STATE_DIR = STATE;
// The host these checks compare against. Used to be a hard-coded bucket, which
// quietly kept testing 0.1.1-rc.2 through three upgrades. Now: the bucket whose
// `.bin/dsh` is newest — the same rule the menu-bar whale boots by — or
// DSH_NPX=<bucket>/node_modules to test a host before cutting over to it.
function currentHostModules() {
  if (process.env.DSH_NPX) return process.env.DSH_NPX;
  const root = join(homedir(), ".npm/_npx");
  let best;
  for (const bucket of existsSync(root) ? readdirSync(root) : []) {
    const bin = join(root, bucket, "node_modules/.bin/dsh");
    try {
      const mtime = lstatSync(bin).mtimeMs;
      if (!best || mtime > best.mtime) best = { mtime, dir: join(root, bucket, "node_modules") };
    } catch { /* not a dsh bucket */ }
  }
  return best?.dir ?? join(root, "missing/node_modules");
}
const NPX = currentHostModules();
const HOST_VERSION = (() => {
  try { return JSON.parse(readFileSync(join(NPX, "@deepseek-ai/dsh/package.json"), "utf-8")).version; }
  catch { return "?"; }
})();

let pass = 0;
let fail = 0;
const results = [];

function check(name, ok, detail) {
  if (ok) { pass += 1; results.push(`  ✓ ${name}`); }
  else { fail += 1; results.push(`  ✗ ${name}${detail ? `\n      ${detail}` : ""}`); }
}

{
  const { ensureMemoryFile, memoryFilePath } = await import(join(ROOT, "lib/memory.js"));
  ensureMemoryFile();
  check("the suite's state folder is its own, seeded with the template memory.md",
    memoryFilePath() === join(STATE, "memory.md") && existsSync(memoryFilePath()), memoryFilePath());
}

// ---------------------------------------------------------------- emoji rules
{
  const { stripEmoji, stripWechatCodes } = await import(join(ROOT, "lib/emoji.js"));
  const cases = [
    // [input, expected-changed?, why]
    ["好的 [捂脸] 明天见", true, "WeChat bracket code must go — it renders literally"],
    ["收到 [好的]", true, "same"],
    ["[定时任务触发] 提醒内容:交学费", false, "our own inbound marker must survive"],
    ["看这个 [图片: /Users/a/b.jpg] 行吗", false, "inbound media marker must survive"],
    ["参考 [引用: 明天晴] 那条", false, "quote marker must survive"],
    ["点 [这里](https://x.com) 看", false, "markdown link label must survive"],
    ["地图 [City Library](https://maps.example/x)", false, "latin markdown label"],
  ];
  for (const [input, shouldChange, why] of cases) {
    const out = stripWechatCodes(input);
    const changed = out !== input.replace(/[ \t]+/g, " ").trim();
    check(`bracket strip: ${JSON.stringify(input.slice(0, 24))} (${why})`, changed === shouldChange,
      `got ${JSON.stringify(out)}`);
  }
  check("stripEmoji removes unicode emoji", stripEmoji("收到 😊 好") === "收到 好");
  check("stripWechatCodes keeps unicode emoji", stripWechatCodes("收到 😊 好") === "收到 😊 好");
}

// -------------------------------------------------------------- config schema
{
  const cfg = await import(join(ROOT, "lib/config.js"));
  const { Config, DEFAULT_CONFIG, HOT_FIELDS, normalizeConfig } = cfg;

  // The schema must cover every field, or `Schema.object()` silently drops the
  // ones it does not declare — deleting them from the composed cordis row the
  // first time the settings page writes the section back.
  const resolved = Config({});
  const declared = new Set(Object.keys(resolved));
  const missing = Object.keys(DEFAULT_CONFIG).filter(
    (k) => DEFAULT_CONFIG[k] !== undefined && !declared.has(k));
  check("schema declares every defaulted field", missing.length === 0, `missing: ${missing.join(", ")}`);

  // Explicit values in the cordis row must survive schema resolution.
  const row = { autoStart: true, sessionId: "wechat-main", forwardQuestions: false };
  const out = Config(row);
  check("schema preserves explicit row values",
    out.autoStart === true && out.sessionId === "wechat-main" && out.forwardQuestions === false);

  for (const bad of [{ imageQuality: 500 }, { logLevel: "chatty" }, { maxImageEdge: -1 }]) {
    let threw = false;
    try { Config(bad); } catch { threw = true; }
    check(`schema rejects ${JSON.stringify(bad)}`, threw);
  }

  // A hot field is one the running plugin can adopt WITHOUT a restart, which
  // means the code must read it at the moment it is used. Grep the sources for
  // each: a field only ever read inside apply() is not hot, whatever the set says.
  // Every source that reads config at a call site. claude-peer.ts joined the
  // list in 2026-09 with claudeResumePermissionMode — the suite caught its
  // absence, which is the check working: a field can only be called hot if some
  // file here reads it live.
  const sources = ["src/index.ts", "src/bridge.ts", "src/inbound.ts", "src/tool.ts", "src/approvals.ts",
    "src/prompt.ts", "src/mcp-route.ts", "src/claude-peer.ts", "src/codex-peer.ts", "src/mac-calendar.ts", "src/pet-route.ts",
    // tasks.ts (11-21): dispatch_task reads taskProvider / taskModel / taskEffort at each dispatch.
    "src/tasks.ts",
    // client.js: the 微信 Bot page reads chatName from the live form when its chat view opens.
    "src/client.js",
    // inbox.ts: each round reads inbox / inboxParallel / inboxPerRound / inboxVaults / inboxName, and a flip of
    // inbox or inboxEvery re-times the rounds; inbox-route.ts checks inbox on every request.
    "src/inbox.ts", "src/inbox-route.ts"]
    .filter((f) => existsSync(join(ROOT, f)))
    .map((f) => readFileSync(join(ROOT, f), "utf-8")).join("\n");
  for (const field of HOT_FIELDS) {
    // Reading through `config.X` / `this.config.X` / `deps.config.X` at a call
    // site is what makes in-place mutation visible.
    const read = new RegExp(`config\\.${field}\\b`).test(sources);
    check(`hot field is read at use time: ${field}`, read,
      "declared hot but never read through a live config reference");
  }
  check("cold fields are not in HOT_FIELDS",
    !HOT_FIELDS.has("sessionId") && !HOT_FIELDS.has("apiBaseUrl") && !HOT_FIELDS.has("autoStart"));

  // Empty strings must normalize to undefined, or an empty box in the settings
  // card would pin the model to "" instead of following the deployment default.
  const blanked = normalizeConfig({ provider: "  ", model: "", reasoningEffort: "" });
  check("blank model fields normalize to undefined",
    blanked.provider === undefined && blanked.model === undefined && blanked.reasoningEffort === undefined);
}

// ------------------------------------------- attachment ref vs output schema
{
  // The real reason this file exists. dsh-attachment 0.1.1-rc.2 added
  // `originalDimensions` to the ref, and `look_at_image` declares its image
  // object with `additionalProperties: false` — so an undeclared field fails
  // the whole tool call. Save an oversized image through the host's own store
  // and assert every key it returns is one the schema knows.
  const attachmentPath = join(NPX, "@deepseek-ai/dsh-attachment-local/lib/index.js");
  if (!existsSync(attachmentPath)) {
    check("attachment ref keys are all declared (host package present)", false, "host dsh-attachment-local not found");
  } else {
    const A = await import(attachmentPath);
    const sharp = (await import(join(NPX, "sharp/dist/index.cjs"))).default;
    const limits = {
      maxImageBytes: A.DEFAULT_MAX_IMAGE_BYTES,
      maxImageDimension: A.DEFAULT_MAX_IMAGE_DIMENSION,
      maxImagePixels: A.DEFAULT_MAX_IMAGE_PIXELS,
      maxImagesPerMessage: A.DEFAULT_MAX_IMAGES_PER_MESSAGE,
      maxMessageImageBytes: A.DEFAULT_MAX_MESSAGE_IMAGE_BYTES,
      mediaTypes: ["image/png", "image/jpeg", "image/webp", "image/gif"],
    };
    const policy = {
      maxDimension: A.DEFAULT_NORMALIZED_IMAGE_MAX_DIMENSION,
      maxBytes: A.DEFAULT_NORMALIZED_IMAGE_MAX_BYTES,
      // 0.1.7-rc.2 added a pixel-count ceiling and raised the per-side one to 8192.
      ...(A.DEFAULT_NORMALIZED_IMAGE_MAX_PIXELS !== undefined
        ? { maxPixels: A.DEFAULT_NORMALIZED_IMAGE_MAX_PIXELS } : {}),
    };
    // Deliberately larger than the normalization ceiling, which is what makes
    // the store record `originalDimensions`. This is reachable in production
    // now that 图片长边上限 is a user-settable field. Sized from whichever
    // ceiling binds first, so it still passes source admission (twice the
    // per-side ceiling is 16384×8192 on rc.2 — over the 64 MP admission limit).
    const side = policy.maxPixels !== undefined
      ? Math.min(policy.maxDimension, Math.floor(Math.sqrt(policy.maxPixels)))
      : policy.maxDimension;
    const big = await sharp({
      create: { width: side * 2, height: side, channels: 3,
                background: { r: 200, g: 120, b: 60 } },
    }).jpeg({ quality: 85 }).toBuffer();

    const root = join(tmpdir(), `clawbot-regression-${process.pid}`);
    mkdirSync(root, { recursive: true });
    const ref = await A.saveImageFile(root, { data: new Uint8Array(big), mediaType: "image/jpeg", name: "big.jpg" }, limits, policy);

    check("store downscales and records originalDimensions", ref.originalDimensions !== undefined,
      `ref = ${JSON.stringify(Object.keys(ref))}`);

    // The declared property names, read straight out of the built tool so the
    // assertion cannot drift from the shipped schema. Indentation in the
    // compiled output does not match the source, so this brace-matches from
    // `image: {` instead of anchoring on column counts (which is exactly how
    // the first version of this check produced a false failure).
    const toolSrc = readFileSync(join(ROOT, "lib/tool.js"), "utf-8");
    const declaredKeys = new Set();
    const start = toolSrc.indexOf("look_at_image");
    const imageAt = toolSrc.indexOf("image: {", start);
    if (imageAt >= 0) {
      let depth = 0;
      let end = imageAt;
      for (let i = toolSrc.indexOf("{", imageAt); i < toolSrc.length; i += 1) {
        if (toolSrc[i] === "{") depth += 1;
        else if (toolSrc[i] === "}") { depth -= 1; if (depth === 0) { end = i; break; } }
      }
      const body = toolSrc.slice(imageAt, end);
      // Direct children of `properties:` are the declared field names; nested
      // ones (originalDimensions' own width/height) are matched too, which is
      // harmless for a superset check.
      for (const m of body.matchAll(/^\s*(\w+):\s*\{/gm)) declaredKeys.add(m[1]);
      for (const m of body.matchAll(/^\s*(\w+):\s*\{ type:/gm)) declaredKeys.add(m[1]);
    }
    check("could read look_at_image's declared image keys", declaredKeys.size > 0,
      `parsed: ${[...declaredKeys].join(", ")}`);
    const undeclared = Object.keys(ref).filter((k) => !declaredKeys.has(k));
    check("every attachment-ref key is declared in look_at_image's schema", undeclared.length === 0,
      `undeclared: ${undeclared.join(", ")} — additionalProperties:false would reject the tool result`);
  }
}

// ----------------------------------------------------- prompt / emoji setting
{
  const { buildWechatSystemPrompt } = await import(join(ROOT, "lib/prompt.js"));
  const strict = buildWechatSystemPrompt(false);
  const loose = buildWechatSystemPrompt(true);
  check("prompt forbids emoji when stripEmoji is on", /绝不使用 Unicode emoji/.test(strict));
  check("prompt allows emoji when stripEmoji is off", /可以偶尔用一个 Unicode emoji/.test(loose));
  check("prompt never tells the bot to send bracket codes", !/偶尔一个 \[/.test(strict) && !/想表达情绪时用微信原生表情代码/.test(strict));
  check("prompt explains why bracket codes are banned", /方括号表情代码/.test(strict) && /方括号表情代码/.test(loose));
  check("prompt names look_at_image, not the retired preview tool",
    /look_at_image/.test(strict) && !/preview_wechat_image/.test(strict));
}

// ---------------------------------------- the prompt is what it was, but for what was meant to change
// The fixture is the WeChat guidance section rendered by native-vision bb9c040's own build (both
// emoji settings), dates normalised. The live section must match it byte for byte once the parts
// meant to change are set aside: audit B1's rule edits, and the rules for messages typed on this
// computer (rule A0-PC, rule R and their clauses), which are built in like the 微信 Bot page (A7) and
// do not follow 「桌宠连接」.
{
  const prompt = await import(join(ROOT, "lib/prompt.js"));
  const { registerWechatGuidanceGlobal } = prompt;
  const fixture = JSON.parse(readFileSync(join(ROOT, "test/fixtures/wechat-guidance-native-vision.json"), "utf-8"));
  // Audit B1 changed rules A.1, A.4, B, C and H.1 on purpose (replies that feel quick): those edits, each
  // found exactly once, are applied to the fixture; everything else must still be native-vision's.
  const quickReply = (text) => {
    const edits = [
      [/1\. 慢任务——先确认:[\s\S]*?之后静默工作,最后发一条总结\(规则 B\)。/g, prompt.RULE_A1_HEAD],
      ["3. 无论哪种情况,每条消息都必须通过发送工具(规则 A0)——绝不能在图形界面里只确认不发送。",
        `3. 无论哪种情况,每条消息都必须通过发送工具(规则 A0)——绝不能在图形界面里只确认不发送。\n${prompt.RULE_A4_BACKGROUND}`],
      ["不要叙述你接下来要做什么。", `不要叙述你接下来要做什么。${prompt.RULE_B_CONFIRM}`],
      ["如果你的工作涉及多个步骤,用户仍然只看到一条消息。", `如果你的工作涉及多个步骤,用户仍然只看到一条消息。${prompt.RULE_C_CONFIRM}`],
      ["不需要单独的确认(规则 A.2)。", prompt.RULE_H1_CONFIRM],
    ];
    let out = text;
    let applied = 0;
    for (const [from, to] of edits) {
      const found = typeof from === "string" ? out.split(from).length - 1 : (out.match(from) ?? []).length;
      if (found === 1) applied += 1;
      out = typeof from === "string" ? out.split(from).join(to) : out.replace(from, () => to);
    }
    return { text: out, applied, all: edits.length };
  };
  const strictFixture = quickReply(fixture.strict);
  const looseFixture = quickReply(fixture.loose);
  check("B1: each change to rules A, B, C and H is found exactly once in the native-vision text",
    strictFixture.applied === strictFixture.all && looseFixture.applied === looseFixture.all
      && typeof prompt.RULE_A1_HEAD === "string" && /要调第二个工具/.test(prompt.RULE_A1_HEAD),
    `${strictFixture.applied}/${strictFixture.all}, ${looseFixture.applied}/${looseFixture.all}`);
  const sections = new Map();
  const config = { stripEmoji: true, petBridge: false };
  registerWechatGuidanceGlobal({ systemPrompt: { section: (s) => sections.set(s.name, s) } }, "wechat-main", config);
  const render = () => sections.get("wechat-guidance").text({ agent: { session: { id: "wechat-main" } } });
  const normalize = (text) => text
    .replace(/\d{4}-\d{2}-\d{2}\(周[一二三四五六日]\)/g, "YYYY-MM-DD(周X)")
    .replace(/\d{4}-\d{2}-\d{2}/g, "YYYY-MM-DD");
  const firstDiff = (a, b) => {
    let i = 0;
    while (i < a.length && a[i] === b[i]) i += 1;
    return `first difference at ${i}: ${JSON.stringify(a.slice(i, i + 40))} vs ${JSON.stringify(b.slice(i, i + 40))}`;
  };
  const strictOff = normalize(render());
  config.stripEmoji = false;
  const looseOff = normalize(render());
  config.petBridge = true;
  const looseOn = normalize(render());
  config.stripEmoji = true;
  const strictOn = normalize(render());
  // Each of the computer's four parts, found exactly once and set aside.
  const withoutComputer = (text) => {
    const parts = [
      "(在这台电脑上打字发来的是 `[电脑消息 MM-DD HH:mm]`,一样)",
      " 或 `[电脑消息 …]`",
      /规则 A0-PC — [\s\S]*?\n\n(?=规则 A0-CHECK)/g,
      "回的是 [电脑消息] 的,这里的 send_wechat_text 都换成 send_desktop_text(规则 A0-PC)。",
    ];
    let out = text;
    let found = 0;
    for (const part of parts) {
      const n = typeof part === "string" ? out.split(part).length - 1 : (out.match(part) ?? []).length;
      if (n === 1) found += 1;
      out = typeof part === "string" ? out.split(part).join("") : out.replace(part, "");
    }
    return { text: out, found };
  };
  const strictBare = withoutComputer(strictOff);
  const looseBare = withoutComputer(looseOff);
  check("the WeChat guidance is byte for byte native-vision's, but for audit B1 and the computer's rules (emoji stripped)",
    fixture.timeZone === "America/New_York" && strictBare.found === 4 && strictBare.text === strictFixture.text,
    `${strictBare.found}/4 parts; ${firstDiff(strictBare.text, strictFixture.text)}`);
  check("…and with emoji allowed", looseBare.found === 4 && looseBare.text === looseFixture.text, firstDiff(looseBare.text, looseFixture.text));
  check("rule A0-PC and rule R are in the guidance with 「桌宠连接」 off, and the switch changes nothing (A7)",
    /规则 A0-PC/.test(strictOff) && /规则 R — /.test(strictOff) && /search_chat_history/.test(strictOff)
      && strictOn === strictOff && looseOn === looseOff);
  check("the desktop = false prompt (scripts, fixtures) has none of the computer's rules",
    !/电脑消息|send_desktop_text|A0-PC/.test(prompt.buildWechatSystemPrompt(false, false)));
}

// ------------------------------------------------------- vision probe honesty
// The vision line exists so a photo that was not attached can be diagnosed
// without asking for another photo. It reads `currentRoute()`, whose first
// source is the LAST request's header — so right after a model change, before
// any turn has run under it, it names the OLD model. That once made a freshly
// switched bot log the previous provider/model while the selection log on the
// line above already said `deepseek-official/deepseek-flash`. Reporting where
// the number came from is what turns that from misleading into merely stale.
{
  const bridge = readFileSync(join(ROOT, "lib/bridge.js"), "utf-8");
  check("currentRoute reports which source it read",
    /source: string/.test(readFileSync(join(ROOT, "src/bridge.ts"), "utf-8"))
    && /"上一轮请求头"/.test(bridge) && /"部署默认"/.test(bridge)
    && /"agent options"/.test(bridge),
    "the three sources have different authority and different staleness");
  const labelled = (bridge.match(/按\$\{route\.source\}/g) ?? []).length;
  check(`every route-naming log line says its source (${labelled} of 4)`,
    labelled >= 4,
    "a line that names a model without saying where it came from is the bug this fixes");
}

// ------------------------------------------------------------ local wall clock
// Every one of these pins a bug that actually shipped. The reminder failures
// were never "the model was not told the time" — the session log proves the
// right time was in the prompt — they were the prompt asking for arithmetic a
// no-reasoning route cannot do (reasoningEffort forced off), and the history
// offering a stale date as the only alternative.
{
  const lt = await import(join(ROOT, "lib/localtime.js"));
  const { buildWechatSystemPrompt } = await import(join(ROOT, "lib/prompt.js"));
  const prompt = buildWechatSystemPrompt(false);

  // 22:31 at UTC−4 on Aug 31 is already Sep 1 in UTC. A memory entry stamped
  // then read `[2026-09-01]`, so the agent saw a fact dated in the future.
  const lateEvening = new Date("2026-08-31T22:31:00-04:00");
  const utcWouldSay = lateEvening.toISOString().slice(0, 10);
  const zoned = lt.zonedDate(lateEvening);
  check("zonedDate does not drift to the UTC date late in the evening",
    zoned === "2026-08-31" && utcWouldSay === "2026-09-01",
    `zoned=${zoned} utc=${utcWouldSay}`);
  check("no source file stamps dates from toISOString",
    ["lib/memory.js", "lib/prompt.js", "lib/bridge.js"].every(
      (f) => !/toISOString\(\)\.slice\(0, ?10\)/.test(readFileSync(join(ROOT, f), "utf-8"))));

  // Stepping the calendar, not adding 24h: 2026-03-08 is a DST spring-forward
  // date in the suite's zone, where +24h would land on the same date at 23:00.
  check("zonedDatePlus steps whole calendar days across a DST boundary",
    lt.zonedDatePlus(1, new Date("2026-03-07T20:00:00-05:00")) === "2026-03-08"
    && lt.zonedDatePlus(2, new Date("2026-03-07T20:00:00-05:00")) === "2026-03-09");
  check("zonedWeekday reads the right day", lt.zonedWeekday("2026-08-31") === "周一",
    lt.zonedWeekday("2026-08-31"));
  check("zonedStamp is MM-DD HH:mm", /^\d{2}-\d{2} \d{2}:\d{2}$/.test(lt.zonedStamp()),
    lt.zonedStamp());

  // The clock section has to make the decision, not delegate it. Each of these
  // is a thing the model got wrong when it had to work it out itself.
  check("clock section spells out today, tomorrow and the day after",
    /今天:\d{4}-\d{2}-\d{2}\(周./.test(prompt) && /明天:\d{4}-\d{2}-\d{2}\(周./.test(prompt)
    && /后天:\d{4}-\d{2}-\d{2}\(周./.test(prompt));
  check("clock section forbids copying dates out of the chat history",
    /绝不要从聊天记录里抄日期/.test(prompt));

  // 记忆文件每轮整份进提示词,所以"别写什么"和"写什么"一样重要:
  // 2026-09-12 清理时它攒了 26 条过期的一次性提醒 + 6 份目录结构罗列,
  // 2681 tok 里约 1950 是垃圾 —— 而且满是旧日期,正是模型抄错日期的土壤。
  check("memory rules forbid one-off reminders (those belong to schedule_create)",
    /一次性的提醒/.test(prompt) && /schedule_create/.test(prompt));
  check("memory rules forbid directory listings",
    /文件\/目录结构/.test(prompt));
  check("memory rules state the whole file rides in every prompt",
    /每一轮都整份进提示词/.test(prompt));
  check("clock section resolves today-vs-tomorrow without arithmetic",
    /钟点晚于这条消息的 HH:mm/.test(prompt));
  // 「现在」来自正在回的那条消息,不是提示词。**提示词里不能有钟点** ——
  // deepseek-flash 声明了 systemPromptUpdate: "in-history",宿主的实现是
  // 「渲染结果和上一份不一样就把整份追加进历史」,所以一个带秒的时钟 = 每一步
  // 往历史里塞一份 24KB 的提示词。2026-09-12 实测:14 轮 35 步塞了 35 份,
  // 上下文 519k tok 而真实对话只有 54k,累计输入 7.3M。
  check("clock section takes \"now\" from the message being answered",
    /\[微信消息 MM-DD HH:mm\]/.test(prompt) && /历史消息里的时间戳都是过去的/.test(prompt));
  check("the prompt carries no wall clock at all (it must be stable all day)",
    !/现在:\d|\d{2}:\d{2}:\d{2}/.test(prompt),
    "带钟点的提示词每一步都会被整份追加进历史");
  check("a turn without a message stamp is told to run `date` instead of guessing",
    /跑一下 `date`/.test(prompt));

  // 这条是上面那些规则的**执行检查**:提示词必须一天之内逐字节不变。
  // 宿主对 systemPromptUpdate:"in-history" 的实现是「和上一份不一样就把整份
  // 追加进历史」,所以任何每轮会变的字符(时钟、随机 id、计数器)都会让历史
  // 每一步长出一份完整提示词。渲染两次比对是能抓住这件事的最便宜的办法。
  // 隔 1.1 秒再渲染一次:带秒的时钟会在这里露馅,同一毫秒内比对则抓不到。
  // 这 1.1 秒是这个套件里唯一的等待,买的是本插件最贵的一类 bug。
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const again = buildWechatSystemPrompt(false);
  check("the prompt renders byte-identical 1.1s later",
    again === prompt,
    "任何每轮变化的内容都会被整份追加进历史 —— 一步一份 24KB");

  // The 08-31 failure ended with the bot telling the user "it is already past
  // 11pm" at 22:30, because that is how it read the tool's `not_future` error.
  check("rule G5 explains not_future as a wrong date, not a passed time",
    /not_future/.test(prompt) && /不要把它转述成/.test(prompt));
  check("rule G5 warns that scheduledAt comes back in UTC",
    /scheduledAt/.test(prompt) && /UTC/.test(prompt));

  // DSH 0.2.2 renamed the tools and rebuilt the parameters; the guidance has to
  // follow the Host the plugin runs on, not the one it was written against.
  const modern = buildWechatSystemPrompt(false, false, 2, "wechat-main");
  check("0.2.2 guidance teaches the two-line rrule form",
    /DTSTART;TZID=时区:YYYYMMDDTHHMMSS/.test(modern) && /RRULE:FREQ=DAILY;COUNT=1/.test(modern) && /RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR/.test(modern));
  check("0.2.2 guidance requires target this_session, for reminders and tasks",
    (modern.match(/target 填 "this_session"|target 照样填 "this_session"/g) ?? []).length === 2);
  check("0.2.2 guidance reads scheduledAtLocal (no weekday in it) instead of the UTC scheduledAt",
    /scheduledAtLocal` 是本地时间\(如 2026-11-27T15:00:00-05:00,不带星期\)/.test(modern) && !/填 `at` 的日期/.test(modern)
      && !/after_seconds/.test(modern) && !/"当前时刻"/.test(modern.slice(modern.indexOf("G5 — "), modern.indexOf("G6 — "))));
  check("0.2.2 guidance: the list shows this session's own reminders (the ones targeting it) and the ones made here that deliver elsewhere now (view, pause, delete only), schedule_edit changes its own, other sessions' are changed in the web UI",
    /schedule_edit\(action "delete"\)/.test(modern) && /schedule_list 列出回到这个微信对话的提醒\(target\.sessionId 是 `wechat-main` 的\),也会列出在这里建、后来改投到别处的任务\(target 是别的会话的\):后一种只能看、暂停或删除,改不了内容、时间,也改不了投到哪里;/.test(modern)
      && /别的会话的定时任务在这里看不到、也改不了,用户要动那些,告诉他到 DSH 网页上改/.test(modern) && !/用户明确问起或要你改时才看、才动/.test(modern) && !/只列出回到这个微信对话/.test(modern));
  {
    const g5 = (text) => text.slice(text.indexOf("G5 — "), text.indexOf("G6 — "));
    const item = (text, n) => g5(text).split("\n").find((line) => line.startsWith(`${n}. `));
    check("0.2.2 guidance keeps the confirmation and delivery rules (items 4, 5) word for word",
      item(modern, 4) === item(prompt, 4) && item(modern, 5) === item(prompt, 5) && item(modern, 4)?.includes("绝对日期+星期"));
  }
  check("0.2.1 guidance keeps the selector-based form",
    /填 `at` 的日期/.test(prompt) && /after_seconds/.test(prompt) && !/RRULE:FREQ=DAILY;COUNT=1/.test(prompt));
}

// ------------------------------------------------------- inbound marker format
{
  const bridgeSrc = readFileSync(join(ROOT, "lib/bridge.js"), "utf-8");
  check("inbound messages carry a local timestamp",
    /\[微信消息 \$\{zonedStamp\(\)\}\]/.test(bridgeSrc));

  // The marker is stripped before the memory heuristics see it. A regex that
  // only matched the old bare form would feed "08-31 22:30" into the fact text.
  const autoSrc = readFileSync(join(ROOT, "lib/memory-auto.js"), "utf-8");
  const { extractMemoryCandidates } = await import(join(ROOT, "lib/memory-auto.js"));
  const strip = /\[微信消息(?: [\d-]+ [\d:]+)?\]\s*/;
  check("memory-auto strips both marker shapes",
    autoSrc.includes("[微信消息(?: [\\d-]+ [\\d:]+)?\\]"),
    "regex not found in built lib");
  check("...and that regex actually strips both",
    "[微信消息 08-31 22:30] 我是大学生".replace(strip, "") === "我是大学生"
    && "[微信消息] 我是大学生".replace(strip, "") === "我是大学生");

  // 一句「你知道吗,我**其实**可以吃辣」曾被预筛整条挡掉 ——
  // 老正则要求「我」和动词紧挨着,中间夹一个副词就漏判。
  // 这几条钉住「副词可以夹在中间」,同时钉住不能因此把「我们…」放进来。
  const shouldPass = [
    "你知道吗，我其实可以吃辣，只是家里人不太能吃。",
    "我真的不喜欢香菜",
    "我平时都喝美式",
    "我不能喝酒",
  ];
  const shouldBlock = ["帮我查一下明天的天气", "哈哈哈那太好了", "我们公司可以报销"];
  check("预筛允许「我」和动词之间夹语气副词",
    shouldPass.every((t) => extractMemoryCandidates(t)),
    shouldPass.filter((t) => !extractMemoryCandidates(t)).join(" / ") || "");
  check("放宽之后仍然挡住任务请求和「我们…」",
    shouldBlock.every((t) => !extractMemoryCandidates(t)),
    shouldBlock.filter((t) => extractMemoryCandidates(t)).join(" / ") || "");
}

// ------------------------------------------------------------- mcp bridge
{
  // The bridge routes let an outside process drive sessions and reach the
  // owner's phone, so the properties worth pinning are the ones that keep that
  // narrow: who can be messaged, and which channel a session message goes out on.
  const routeSrc = readFileSync(join(ROOT, "lib/mcp-route.js"), "utf-8");

  check("all four bridge routes are registered",
    ["/plugins/clawbot/mcp/sessions", "/plugins/clawbot/mcp/read",
     "/plugins/clawbot/mcp/send", "/plugins/clawbot/mcp/notify"]
      .every((p) => routeSrc.includes(p)));

  // Structural, not advisory: with no `to` read from the body, "message someone
  // other than the owner" cannot be expressed at all.
  const notifyAt = routeSrc.indexOf("async notify(");
  const notifyBody = notifyAt < 0 ? "" : routeSrc.slice(notifyAt, notifyAt + 1200);
  // The send itself moved to owner-notify.ts (shared with notify_wechat).
  const ownerSrc = readFileSync(join(ROOT, "lib/owner-notify.js"), "utf-8");
  const ownerAt = ownerSrc.indexOf("async function notifyOwner(");
  const ownerBody = ownerAt < 0 ? "" : ownerSrc.slice(ownerAt, ownerAt + 1500);
  check("notify sends only to account.userId",
    /account\.userId/.test(ownerBody) && /deps\.sendText\(owner, text\)/.test(ownerBody)
      && /notifyOwner\(ctx, deps,/.test(notifyBody),
    "the recipient must come from the QR-linked account, never from the request");
  check("notify reads no recipient from the request body",
    notifyAt >= 0 && !/requireString\(body,\s*"(to|recipient|userId)"/.test(notifyBody),
    "a `to` parameter would make messaging a third party representable");

  // The WeChat/GUI split hangs on this exact string: the bridge's session
  // listener forwards to WeChat only for its own inbound turns and `schedule`.
  // Tag an injected message as "wechat-clawbot" and it would start reaching
  // the phone, which is the one thing the owner asked never to happen.
  // DSH 0.1.7 (session format v4) retired the `{ kind: "plugin", plugin }`
  // wrapper and REJECTS it on append; the producer's own kind is now the
  // tag — `plugin:clawbot-mcp`, the exact string the v3→v4 converter gives
  // this producer's history. The invariant is unchanged: MCP-injected turns
  // carry clawbot-mcp, never the plugin's own inbound tag.
  check("injected session messages use the clawbot-mcp source tag",
    /kind:\s*"plugin:clawbot-mcp"/.test(routeSrc),
    "GUI-only isolation for dsh_send_to_session depends on this source tag");
  check("injected session messages are NOT tagged as the plugin's own inbound",
    !/kind:\s*"plugin:wechat-clawbot"/.test(routeSrc),
    "tagging an MCP message as inbound would start forwarding it to the phone");
  // Comments are stripped first: the explanation of WHY the wrapper is gone
  // quotes it, and a check fooled by its own documentation proves nothing.
  const codeOnly = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  check("no source still uses the retired v3 plugin wrapper (v4 rejects it)",
    ["lib/mcp-route.js", "lib/bridge.js", "lib/inbound.js", "lib/tool.js"]
      .every((f) => !/kind:\s*"plugin"\s*,/.test(codeOnly(readFileSync(join(ROOT, f), "utf-8")))),
    "a v4 session throws on { kind: \"plugin\" } — every such append would fail");

  // The status route is intentionally NOT behind the token — the settings card
  // is a browser page and cannot hold a secret. That makes "does it leak the
  // token" the question worth pinning, not "is it authenticated".
  const statusAt = routeSrc.indexOf('path: "/plugins/clawbot/mcp/status"');
  const statusBody = statusAt < 0 ? "" : routeSrc.slice(statusAt, statusAt + 900);
  check("a status route exists for the settings card", statusAt >= 0);
  check("status reports the token's path but never its value",
    /tokenPath\(\)/.test(statusBody) && !/\btoken,/.test(statusBody) && !/token:\s*token\b/.test(statusBody),
    "an unauthenticated route must not echo the secret");
  check("status is outside the mcpBridge gate",
    statusAt >= 0 && statusAt < routeSrc.indexOf("deps.config.mcpBridge !== true"),
    "\"is it off?\" is the question you ask when it is off, so the gate must not hide it");

  check("every bridge route is behind the bearer check",
    /secretEquals\(bearer\(req\), token\)/.test(routeSrc));

  // 0600 on create is not enough: `mode` is ignored when the file already
  // exists, so a token left world-readable by an older build would stay that way.
  check("the token file is chmodded unconditionally",
    (routeSrc.match(/chmodSync\([^)]*0o600\)/g) ?? []).length >= 2,
    "chmod must run on the read path too, not only at creation");

  // Real behaviour, not just a grep: minting into a temp state dir must produce
  // a 32-byte hex secret in a 0600 file.
  const tmpState = join(tmpdir(), `clawbot-mcp-token-${process.pid}`);
  mkdirSync(tmpState, { recursive: true });
  process.env.CLAWBOT_STATE_DIR = tmpState;
  const { ensureMcpToken } = await import(join(ROOT, "lib/mcp-route.js"));
  const minted = ensureMcpToken();
  const tokenFile = join(tmpState, "mcp-token");
  check("minted token is 64 hex chars", /^[0-9a-f]{64}$/.test(minted), `got ${minted.slice(0, 12)}…`);
  check("token file is 0600",
    (statSync(tokenFile).mode & 0o777) === 0o600,
    `mode ${(statSync(tokenFile).mode & 0o777).toString(8)}`);
  check("a second call returns the same token", ensureMcpToken() === minted);
  unlinkSync(tokenFile);
  // Back to the suite's own state folder — never unset: what follows would read and write the real one.
  process.env.CLAWBOT_STATE_DIR = STATE;
}

// ------------------------------------------------------- reset script hygiene
{
  const script = readFileSync(join(ROOT, "scripts/reset-wechat-session.sh"), "utf-8");
  // 桶名必须从 $HOME 推导:写死任何 /Users/<name>/ 字面路径都过不了这一关,
  // 也因此不会把作者的用户名带进仓库。
  check("reset script derives the session bucket from $HOME", !/\/Users\//.test(script));
  check("reset script finds node instead of pinning an nvm version", !/versions\/node\/v\d/.test(script));
  check("reset script still refuses to run while dsh is up",
    /if lsof -nP -iTCP:3080 -sTCP:LISTEN[^\n]*then[\s\S]{0,200}?exit 1/.test(script));
  // 会话文件名带格式版本号(0.1.5 起是 session.v3.jsonl.zstd)。写死其中一个,
  // 换版本之后脚本会「完成」却什么都没删 —— 最坏的一种失败:看起来成功了。
  check("reset script globs session files instead of pinning one name",
    /session\*\.jsonl\.zstd/.test(script) && !/\/session\.jsonl\.zstd"/.test(script),
    "DSH renamed it to session.v3.jsonl.zstd in 0.1.5");
}

// -------------------------------------------------------------- no PII in git
{
  const files = ["scripts/bot-sim-scenarios.mjs", "scripts/reset-wechat-session.sh", "test/memory-eval-cases.ts"];
  for (const f of files) {
    const p = join(ROOT, f);
    if (!existsSync(p)) continue;
    const text = readFileSync(p, "utf-8");
    // bot-sim 的 stub 里约定用 "/Users/you/…" 作占位;任何**别的**真实用户名的
    // 绝对路径都不该出现。
    check(`no personal paths in ${f}`, !/\/Users\/(?!you\b)[A-Za-z0-9._-]+(\/|$)/.test(text),
      "a shared plugin should not carry the author's home directory");
  }
}

// --------------------------------- 路由自检:插件钉的模型比「上一轮」更权威
{
  const bridge = readFileSync(join(ROOT, "src/bridge.ts"), "utf-8");
  // 请求头记的是上一轮的模型。刚在设置页换完模型、还没跑过一轮时,两者不一致 ——
  // 而 routeTakesImages() 也读这个函数来决定附不附图,读错就可能把图挡掉。
  check("the pinned config outranks the last request header",
    /const provider = pinned\?\.provider \?\? routed\?\.provider/.test(bridge)
    && /const model = pinned\?\.model \?\? routed\?\.model/.test(bridge),
    "settings-page provider+model is installed onto the agent, so it is what the next turn uses");
  check("the route reports 插件配置 as its own source", /"插件配置"/.test(bridge));
}

// ------------------------------- 自动记忆是"第二个数据去向",必须默认关 + 披露
{
  const cfg = readFileSync(join(ROOT, "src/config.ts"), "utf-8");
  // 它会把像个人信息的消息**原文**发到 api.deepseek.com,用的还是插件自己从
  // 凭证文件里读出来的 key。自用没问题,发布出去就必须是"用户自己选择开启"。
  // 0.9.4: flipped to ON at the owner's call — the classifier has used the
  // session's own route since 0.9.3, so there is no second destination left.
  check("autoMemory defaults to on", /autoMemory: true/.test(cfg),
    "默认值是机主定的(0.9.4):开。判定走会话自己的模型,没有第二家;要改回关先问机主");
  const bridge = readFileSync(join(ROOT, "src/bridge.ts"), "utf-8");
  check("the classifier is actually gated on the flag",
    /if \(this\.config\.autoMemory\)/.test(bridge));
  for (const doc of ["README.md", "README.zh.md"]) {
    const text = readFileSync(join(ROOT, doc), "utf-8");
    check(`${doc} 说明了自动记忆的数据去向`,
      /autoMemory/.test(text) && /(follows your bot|跟着 bot|本\n?会话的路由|session's route|session's own route|the same model|同一个模型)/.test(text),
      "未披露的数据去向是发布前必须拦住的东西");
  }

  // 0.9.3 起判定走宿主 llm 服务。这三条是防回退:任何人把厂商 URL / 密钥名 /
  // 模型名写回 memory-auto.ts,就等于重新造出那个「第二数据去向」。
  const auto = readFileSync(join(ROOT, "lib/memory-auto.js"), "utf-8");
  const code = auto.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  check("分类器不再硬编码任何厂商 endpoint",
    !/https?:\/\/[^"'`\s]*api\./.test(code),
    "memory-auto 的代码里不该出现任何 vendor URL");
  check("分类器不再自己读 API key",
    !/DEEPSEEK_API_KEY|credentials\.yaml/.test(code),
    "密钥解析是宿主 llm 服务的事");
  check("分类器改成注入式判定函数",
    /MemoryJudge/.test(auto) && /judge/.test(code),
    "judge 注入是「跟着 bot 路由走」的实现方式");
  const bridgeSrc = readFileSync(join(ROOT, "lib/bridge.js"), "utf-8");
  check("judge 绑定到当前会话的路由",
    /memoryJudge/.test(bridgeSrc) && /currentRoute\(\)/.test(bridgeSrc),
    "judge 必须用 currentRoute(),否则又会发去别的模型");
  // 只看 memoryJudge 自己:resolveModelInfo(route.provider, route.model) 在识图那几处也有,查全文盯不住它。
  const judgeSrc = bridgeSrc.slice(bridgeSrc.indexOf("memoryJudge() {"), bridgeSrc.indexOf("currentRoute() {"));
  check("judge 按路由报的思考档位选(能关就关,关不掉用最低一档)",
    judgeSrc.length > 0 && /judgeCallControls\(model\?\.reasoning, model\?\.defaultMaxTokens\)/.test(judgeSrc)
      && /resolveModelInfo\(route\.provider, route\.model\)/.test(judgeSrc)
      && /maxTokens: controls\.maxTokens/.test(judgeSrc)
      && !/reasoningEffort:\s*"off"/.test(bridgeSrc),
    "以前写死 \"off\":OpenCode Go 的 DSF 没有这一档,宿主直接拒绝,自动记忆一条都记不上");
}

// ------------------------------- 自动记忆的判定调用:思考档位按路由选(2026-11-05)
{
  const { judgeCallControls: pick } = await import(join(ROOT, "lib/memory-auto.js"));
  const efforts = (...ids) => ({ efforts: ids.map((id) => ({ id, name: id })) });
  const dsf = efforts("low", "high", "max"); // OpenCode Go 的 DeepSeek V4.1 Flash,关不掉思考
  const official = efforts("off", "low", "high", "max"); // DeepSeek 官方 deepseek-flash
  const responses = efforts("off", "low", "medium", "high", "xhigh", "max"); // OpenAI Responses 那种,off 发成 none
  const argon = efforts("low", "medium", "high");
  check("判定:能关思考的路由照旧关掉、上限 400",
    JSON.stringify(pick(official)) === JSON.stringify({ reasoningEffort: "off", maxTokens: 400 })
      && pick(responses).reasoningEffort === "off");
  check("判定:关不掉思考的路由用最低一档、放宽上限",
    pick(dsf).reasoningEffort === "low" && pick(dsf).maxTokens >= 2000
      && pick(argon).reasoningEffort === "low" && pick(efforts("high", "max")).reasoningEffort === "high"
      && pick(efforts("max", "minimal", "low")).reasoningEffort === "minimal",
    JSON.stringify(pick(dsf)));
  check("判定:没有思考档位信息的模型不指定档位(宿主对它拒绝任何档位,off 也不行)",
    pick(undefined).reasoningEffort === undefined && pick(undefined).maxTokens >= 2000
      && pick({}).reasoningEffort === undefined);
  check("判定:不认识的档位名按路由自己的顺序取第一个",
    pick(efforts("auto", "deep")).reasoningEffort === "auto");
  check("判定:名单里有 none(OpenAI 的「不思考」)就用它",
    pick(efforts("none", "low", "high")).reasoningEffort === "none");
  check("判定:输出上限不超过模型自己声明的(defaultMaxTokens)",
    pick(dsf, 8192).maxTokens === 8192 && pick(official, 32768).maxTokens === 400
      && pick(dsf, 0).maxTokens === pick(dsf).maxTokens && pick(undefined, 1000).maxTokens === 1000);
  check("判定:关不掉思考时的上限够按档位预留思考预算的适配器(Antigravity 要大于约 1 万)",
    pick(dsf).maxTokens > 10001, String(pick(dsf).maxTokens));

  // 拿宿主自己的校验跑一遍:2026-10-19 起每次判定都失败在这一步。
  const llmHost = await import(join(NPX, "@deepseek-ai/dsh-llm/lib/index.js")).catch(() => ({}));
  const validate = llmHost.LlmRuntime?.prototype?.resolveCallWithInfo;
  if (typeof validate === "function") {
    const passes = (reasoning, controls) => {
      const info = reasoning === undefined ? {} : { reasoning };
      try { validate.call({}, { provider: "p", model: "m", ...controls }, info); return true; }
      catch { return false; }
    };
    const routes = [dsf, official, responses, argon, undefined];
    check("宿主校验:按新规则选的档位,每种路由都收",
      routes.every((r) => passes(r, pick(r))),
      routes.map((r) => JSON.stringify(pick(r))).join(" "));
    check("宿主校验:旧写法的 off 在 DSF 和没有档位信息的模型上被拒(复现那个 bug)",
      !passes(dsf, { reasoningEffort: "off" }) && !passes(undefined, { reasoningEffort: "off" }));
  }

  // 真目录(0.2.1 起才有 OpenCode Go):DSF 的 off 是 null,适配器报的档位里没有 off,新规则选 low。
  // 档位表照 dsh-llm-pi-ai 的 reasoningInfo() 算:model.reasoning 为真时用 getSupportedThinkingLevels。
  const piDist = join(NPX, "@earendil-works/pi-ai/dist");
  const goCatalog = join(piDist, "providers/data/opencode-go.json");
  if (existsSync(goCatalog) && existsSync(join(piDist, "models.js"))) {
    const { getSupportedThinkingLevels } = await import(join(piDist, "models.js"));
    const catalog = JSON.parse(readFileSync(goCatalog, "utf-8"));
    const model = Object.values(catalog).flatMap((byKey) => Object.values(byKey))
      .find((m) => m?.id === "deepseek-v4.1-flash");
    if (model !== undefined && typeof getSupportedThinkingLevels === "function") {
      const reasoning = model.reasoning
        ? { efforts: getSupportedThinkingLevels(model).map((id) => ({ id, name: id })) }
        : undefined;
      check("真目录:OpenCode Go 的 DSF 没有 off,判定改用 low",
        reasoning !== undefined && !reasoning.efforts.some((e) => e.id === "off")
          && pick(reasoning).reasoningEffort === "low",
        JSON.stringify(reasoning));
    }
  }

  // 真的 bridge:判定调用交给宿主 llm.stream 的参数。只查源码文字盯不住这一处(2026-11-05 审查指出)。
  {
    const { WechatBridge } = await import(join(ROOT, "lib/bridge.js"));
    const { PendingRegistry } = await import(join(ROOT, "lib/pending.js"));
    const { DEFAULT_CONFIG } = await import(join(ROOT, "lib/config.js"));
    const config = {
      ...DEFAULT_CONFIG, sessionId: "sim-judge", autoMemory: false, idleCompaction: false,
      provider: "opencode-go", model: "deepseek-v4.1-flash",
    };
    const deps = {
      getAccount: () => ({ configured: true, userId: "owner@im.wechat" }),
      getContextToken: () => "",
      pending: new PendingRegistry(),
    };
    const bridge = new WechatBridge({ agents: { get: () => undefined }, get: () => undefined }, config, async () => {}, deps);
    let info = { reasoning: dsf };
    const calls = [];
    bridge.useVisionServices({
      llm: {
        async resolveModelInfo() {
          if (info instanceof Error) throw info;
          return info;
        },
        async *stream(options) {
          calls.push(options);
          yield { type: "text-delta", text: "null" };
          yield { type: "finish", reason: { kind: "stop" } };
        },
      },
    });
    const judgeOnce = async () => {
      const judge = bridge.memoryJudge();
      return judge === undefined ? "no judge" : judge("p");
    };
    const r1 = await judgeOnce();
    const c1 = calls.at(-1);
    check("bridge 判定:DSF 这种关不掉思考的路由发 low、上限放宽,走的是 bot 自己的路由",
      r1 === "null" && c1?.reasoningEffort === "low" && c1?.maxTokens > 10001
        && c1?.provider === "opencode-go" && c1?.model === "deepseek-v4.1-flash",
      JSON.stringify({ r1, effort: c1?.reasoningEffort, max: c1?.maxTokens, provider: c1?.provider }));
    info = { reasoning: official, defaultMaxTokens: 32768 };
    await judgeOnce();
    const c2 = calls.at(-1);
    check("bridge 判定:能关思考的路由发 off、上限 400",
      c2?.reasoningEffort === "off" && c2?.maxTokens === 400);
    info = { defaultMaxTokens: 8192 };
    await judgeOnce();
    const c3 = calls.at(-1);
    check("bridge 判定:没有思考档位的模型不带档位,上限按模型自己声明的",
      c3 !== undefined && !("reasoningEffort" in c3) && c3.maxTokens === 8192);
    info = new Error("unknown model");
    const before = calls.length;
    const r4 = await judgeOnce();
    check("bridge 判定:解析不了模型就不判定,也不白发一次请求",
      r4 === null && calls.length === before);
    await bridge.dispose();
  }
}

// ------------------------------------------- 自动记忆不收一次性提醒(2026-09-23)
{
  const auto = await import(join(ROOT, "lib/memory-auto.js"));
  const { extractMemoryCandidates: pre, confirmWithLLM } = auto;
  // 预筛选:明确的定时请求、「提醒词 + 具体时间」直接挡掉;提醒词单独出现不挡。
  check("预筛选挡掉明确的定时请求", !pre("三分钟后提醒我来找你") && !pre("到点提醒我喝水"));
  check("预筛选挡掉「别忘了 + 具体时间」", !pre("别忘了明天上午十点开会"));
  check("「请记得 + 事实」照常送判定", pre("请记得我对花生过敏"));
  check("带时间的习惯照常送判定", pre("我习惯晚上十点睡觉") && pre("我每周三下午都有例会"));

  // 兜底:模型被告知不要,仍然偶尔会把提醒归档。用假判定函数模拟它不听话。
  const say = (out) => async () => out;
  const r1 = await confirmWithLLM("我每周三下午都有例会", say('{"section":"提醒事项","fact":"用户每周三下午有例会"}'));
  check("兜底:模型返回「提醒事项」就丢弃，而不是改塞进别的分类", r1 === null);
  const r2 = await confirmWithLLM("我喜欢喝茶", say('{"section":"重要事实","fact":"用户明天上午十点有会议"}'));
  check("兜底:事实里带「明天」这类相对时间就丢弃", r2 === null);
  const r3 = await confirmWithLLM("今天开始我戒奶茶了", say('{"section":"偏好与习惯","fact":"用户戒了奶茶"}'));
  check("兜底:改写后不带相对时间的事实照常保留", r3?.fact === "用户戒了奶茶" && r3?.section === "偏好与习惯");
  const src = readFileSync(join(ROOT, "lib/memory-auto.js"), "utf-8");
  check("分类器的可选分类里没有「提醒事项」",
    !/SECTIONS\s*=\s*\[[^\]]*提醒事项/.test(src));

  // 写入口把关:分类器和 remember_user_info 最终都走 appendMemoryEntry,
  // 两条路当初各自写进过过期提醒(16 + 2 条),所以在这一个地方统一拦。
  // 只测纯函数 —— appendMemoryEntry 会写真实的 memory.md。
  const mem = await import(join(ROOT, "lib/memory.js"));
  const why = mem.oneOffReminderReason;
  check("写入口:「提醒事项」分类一律拒收", why("提醒事项", "用户要记得交作业") !== null && why("remind", "x") !== null);
  check("写入口:带相对时间的条目拒收", why("重要事实", "用户明天上午十点有会议") !== null);
  check("写入口:长期事实照常放行",
    why("重要事实", "用户每周三下午有例会") === null && why("偏好与习惯", "用户喜欢喝茶") === null);
  check("写入口:拒收理由指向 schedule_create（模型读得到，才知道该换工具）",
    /schedule_create/.test(why("提醒事项", "x") ?? ""));
  const memSrc = readFileSync(join(ROOT, "lib/memory.js"), "utf-8");
  check("新建记忆文件的模板里没有「提醒事项」一节", !/## 提醒事项/.test(memSrc));
  const toolSrc = readFileSync(join(ROOT, "lib/tool.js"), "utf-8");
  check("remember_user_info 的说明不再邀请它记提醒", !/reminders for later/.test(toolSrc) && /schedule_create/.test(toolSrc));
}

// ------------------------------------------------ DSH 0.1.7 settings / session v4
{
  const cfg = await import(join(ROOT, "lib/config.js"));
  const { Config, BaseConfig, HOT_FIELDS, snapshotConfig, liveValue, normalizeConfig } = cfg;
  const dict = Config.dict ?? {};
  const hotVolatile = [...HOT_FIELDS].every((k) => dict[k]?.meta?.volatile === true);
  const coldPlain = Object.keys(dict).filter((k) => !HOT_FIELDS.has(k)).every((k) => !dict[k]?.meta?.volatile);
  check("0.1.7: every HOT field is .volatile() in the exported Config", hotVolatile);
  check("0.1.7: no COLD field is volatile (a cold edit must restart the fiber)", coldPlain);
  check("0.1.7: BaseConfig stays plain values", !Object.values(BaseConfig.dict ?? {}).some((f) => f?.meta?.volatile));

  // The host hands hot fields over as live `{ get() }` references. Normalising
  // one directly would fall back to the default — the bot would boot on the
  // harness model with none of its settings. snapshotConfig must unwrap first.
  const raw = { provider: { get: () => "zhipu" }, model: { get: () => "glm-5.3-flash" }, autoStart: true };
  const norm = normalizeConfig(snapshotConfig(raw));
  check("0.1.7: live references are unwrapped before normalising",
    norm.provider === "zhipu" && norm.model === "glm-5.3-flash" && norm.autoStart === true);
  check("0.1.7: liveValue passes plain values through", liveValue("x") === "x" && liveValue(undefined) === undefined);

  const codeOnly = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const idx = codeOnly(readFileSync(join(ROOT, "lib/index.js"), "utf-8"));
  const brg = codeOnly(readFileSync(join(ROOT, "lib/bridge.js"), "utf-8"));
  const rte = codeOnly(readFileSync(join(ROOT, "lib/mcp-route.js"), "utf-8"));
  check("0.1.7: no import of the removed installSettingsSection", !/installSettingsSection/.test(idx));
  check("0.1.7: live edits are adopted on loader/volatile-update", /loader\/volatile-update/.test(idx));
  check("0.1.7: no import of the deleted dsh-agent-presets package",
    !/dsh-agent-presets/.test(brg) && !/dsh-agent-presets/.test(idx));
  // Only `Session.events` was removed (→ `snapshotEvents()`). `sessionQuery
  // .readSurface()` still returns `{ events }`, and mcp-route reads that — a
  // bare /\.events/ would flag a correct call.
  check("0.1.7: nothing reads the removed Session.events",
    !/\bsession\.events\b/.test(brg) && !/\bsession\.events\b/.test(rte));
  // Without this, every reminder is answered in the web UI and never reaches
  // WeChat — silently, because the old `source.plugin === "schedule"` is just false.
  check("0.1.7: scheduled reminders are recognised by kind === \"schedule\"",
    /kind\s*===\s*"schedule"/.test(brg));
}

// ------------------------------------------- 宿主改名不能把整份限制/整页打掉
{
  const bridge = readFileSync(join(ROOT, "src/bridge.ts"), "utf-8");
  // DSH 0.1.5 把 subagent 改名成 subagent_fork。restrict() 遇到不认识的名字会抛,
  // 而原来是一次性传整份 deny —— 于是**一条都没生效**,send_message 又回到了
  // bot 的工具表里(那正是 158 步烧掉 4.5M token 的触发器)。
  check("deny list no longer names the renamed tool \"subagent\"",
    !/^\s+"subagent",$/m.test(bridge) && !/^\s+"subagent",$/m.test(readFileSync(join(ROOT, "src/tool-fence.ts"), "utf-8")),
    "the host renamed it to subagent_fork; an unknown name throws");
  const fenceSrc = readFileSync(join(ROOT, "src/tool-fence.ts"), "utf-8");
  check("tools are restricted one name at a time",
    /tools\.restrict\(\{ deny: \[name\] \}\)/.test(fenceSrc) && !/tools\.restrict\(/.test(bridge),
    "one unknown name must not take the whole deny list down with it");

  const client = readFileSync(join(ROOT, "lib/client.js"), "utf-8");
  // 客户端模块表里查不到的名字会抛,而客户端 bundle 没有隔离:一抛就是整页
  // 「Failed to load plugins」。0.1.5 把 createSnapshotStore 搬了家,所以两个
  // 名字都要试。
  check("client bundle tries the 0.1.5 snapshot-store name first",
    /"@deepseek-ai\/dsh-client-store"/.test(client));
  check("client bundle still falls back to the pre-0.1.5 name",
    /"@deepseek-ai\/dsh-client-runtime\/client"/.test(client));
  check("the snapshot-store lookup is wrapped so a miss cannot blank the page",
    /try \{[\s\S]{0,200}createSnapshotStore[\s\S]{0,80}\} catch/.test(client));
}

// ------------------------------- 0.1.7-rc.2:旧提醒不会自己搬进宿主任务表
{
  const M = await import(join(ROOT, "lib/schedule-migrate.js"));
  const NOW = Date.parse("2026-01-10T12:00:00.000Z");
  const ev = (data) => ({ type: "schedule/change", data });
  const create = (schedule) => ev({ version: 1, operation: "create", schedule });
  const events = [
    { type: "user/message", data: {} },
    create({ id: "schedule-1", kind: "at", prompt: "提醒:交房租", scheduledAt: "2026-01-11T14:00:00.000Z" }),
    create({ id: "schedule-2", kind: "at", prompt: "提醒:取快递", scheduledAt: "2026-01-09T10:00:00.000Z" }),
    ev({ version: 1, operation: "dispatch", id: "schedule-2" }),
    create({ id: "schedule-3", kind: "after", prompt: "提醒:关烤箱", afterSeconds: 600, scheduledAt: "2026-01-10T11:30:00.000Z" }),
    create({ id: "schedule-4", kind: "at", prompt: "提醒:旧事", scheduledAt: "2026-01-01T09:00:00.000Z" }),
    create({ id: "schedule-5", kind: "at", prompt: "提醒:删掉的", scheduledAt: "2026-02-01T09:00:00.000Z" }),
    ev({ version: 1, operation: "delete", id: "schedule-5" }),
    create({ id: "schedule-6", kind: "every", prompt: "喝水", everySeconds: 3600, scheduledAt: "2026-01-10T10:00:00.000Z" }),
    ev({ version: 1, operation: "dispatch", id: "schedule-6", acceptedAt: "2026-01-10T10:00:05.000Z" }),
    ev({ version: 2, operation: "create", schedule: { id: "schedule-9" } }),
  ];
  const active = M.foldLegacyReminders(events);
  const ids = active.map((r) => r.id).sort().join(",");
  check("legacy fold: dispatched one-shots and deletes drop out, the rest stay",
    ids === "schedule-1,schedule-3,schedule-4,schedule-6", `got ${ids}`);
  check("legacy fold: an every reminder advances past its accepted dispatch",
    active.find((r) => r.id === "schedule-6")?.scheduledAt === "2026-01-10T11:00:00.000Z");

  check("title drops the 提醒: lead-in", M.reminderTitle("提醒:交房租") === "交房租");
  check("title never comes out empty", M.reminderTitle("提醒：") === "提醒");
  check("title stays within the host's 120-char limit", [...M.reminderTitle("长".repeat(500))].length <= 120);

  const plan = M.planLegacyMigration(active, [], new Set(), NOW);
  const by = Object.fromEntries(plan.map((step) => [step.legacy.id, step]));
  check("future one-shot is recreated at the same instant",
    by["schedule-1"]?.action === "create" && by["schedule-1"].timing.kind === "at"
      && by["schedule-1"].timing.at === "2026-01-11T14:00:00.000Z"
      && by["schedule-1"].title === "交房租");
  check("one-shot that came due within a day is delivered late, like rc.1's catch-up",
    by["schedule-3"]?.action === "create" && by["schedule-3"].timing.kind === "after"
      && by["schedule-3"].timing.after_seconds === 60);
  check("one-shot overdue by more than a day is skipped, not fired",
    by["schedule-4"]?.action === "skip");
  check("every reminder is recreated with its interval",
    by["schedule-6"]?.action === "create" && by["schedule-6"].timing.kind === "every"
      && by["schedule-6"].timing.every_seconds === 3600);
  check("a create step carries a typed timing kind, not flat selectors",
    plan.filter((s) => s.action === "create").every((s) => typeof s.timing.kind === "string"));
  const again = M.planLegacyMigration(active,
    [{ prompt: "提醒:交房租", scheduledAt: "2026-01-11T14:00:00.000Z" }], new Set(["schedule-3"]), NOW);
  check("already-handled ids and hand-made duplicates are not created again",
    !again.some((s) => s.legacy.id === "schedule-3")
      && again.find((s) => s.legacy.id === "schedule-1")?.action === "present");

  check("a Host without a schedule service is never mistaken for one",
    M.resolveHostSchedule(undefined) === undefined && M.resolveHostSchedule({ create() {} }) === undefined);
  check("pre-0.2.2's service resolves to generation 1",
    M.resolveHostSchedule({ create() {}, list() {}, catalog() {} })?.generation === 1);
  check("0.2.2's service is recognised by edit/view",
    M.resolveHostSchedule({ create() {}, list() {}, catalog() {}, edit() {}, view() {} })?.generation === 2);

  const dir = join(tmpdir(), `clawbot-migrate-${process.pid}`);
  rmSync(dir, { recursive: true, force: true });
  const markerPath = join(dir, "schedule-migration.json");

  // 0.1.7-rc.2 … 0.2.1: create(sessionId, request) over a Session-scoped list.
  const madeV1 = [];
  const hostV1 = M.resolveHostSchedule({
    async create(sessionId, request) {
      madeV1.push({ sessionId, request });
      return { id: `schedule-host-${madeV1.length}`, scheduledAt: request.at ?? "2026-01-10T12:01:00.000Z" };
    },
    async list() { return []; },
    async catalog() { return []; },
  });
  const first = await M.migrateLegacyReminders({ schedule: hostV1, sessionId: "wechat-test", events, markerPath, now: () => NOW });
  check("old Host: first start recreates the three live reminders in their own session",
    first.created.length === 3 && madeV1.every((m) => m.sessionId === "wechat-test")
      && madeV1.some((m) => m.request.at === "2026-01-11T14:00:00.000Z")
      && madeV1.some((m) => m.request.every_seconds === 3600),
    JSON.stringify(first));
  const second = await M.migrateLegacyReminders({ schedule: hostV1, sessionId: "wechat-test", events, markerPath, now: () => NOW });
  check("old Host: second start creates nothing (marker file)",
    madeV1.length === 3 && second.created.length === 0, JSON.stringify(second));
  const marker = JSON.parse(readFileSync(markerPath, "utf-8"));
  check("marker keeps the skip reason for the stale one",
    marker.sessions["wechat-test"]["schedule-4"]?.status === "skipped");

  // 0.2.2+: create(request, actorSessionId) with timing/target over a Host-wide list.
  rmSync(dir, { recursive: true, force: true });
  const markerV2 = join(dir, "schedule-migration.json");
  const madeV2 = [];
  const seenListV2 = [];
  const hostV2 = M.resolveHostSchedule({
    async create(request, actorSessionId) {
      madeV2.push({ request, actorSessionId });
      return { id: `schedule-v2-${madeV2.length}`, scheduledAt: request.timing.at ?? "2026-01-10T12:01:00.000Z" };
    },
    async list(request) {
      seenListV2.push(request);
      return {
        items: [{
          prompt: "提醒:交房租",
          scheduledAt: "2026-01-11T14:00:00.000Z",
          target: { kind: "session", sessionId: "other-session" },
        }],
        total: 1,
      };
    },
    async catalog() { return []; },
    async edit() { return {}; },
    async view() { return {}; },
  });
  const migrated = await M.migrateLegacyReminders({ schedule: hostV2, sessionId: "wechat-test", events, markerPath: markerV2, now: () => NOW });
  check("0.2.2: a task belonging to another Session is neither deduped nor touched",
    migrated.created.length === 3 && migrated.present.length === 0, JSON.stringify(migrated));
  check("0.2.2: create receives typed timing, this Session target and the acting Session",
    madeV2.length === 3 && madeV2.every((m) => m.actorSessionId === "wechat-test"
      && m.request.target.kind === "session" && m.request.target.sessionId === "wechat-test"
      && !("at" in m.request) && !("every_seconds" in m.request))
      && madeV2.some((m) => m.request.timing.kind === "at")
      && madeV2.some((m) => m.request.timing.kind === "after" && m.request.timing.after_seconds === 60)
      && madeV2.some((m) => m.request.timing.kind === "every" && m.request.timing.every_seconds === 3600),
    JSON.stringify(madeV2.map((m) => m.request)));
  check("0.2.2: the list is asked for active tasks from the start of the first page",
    seenListV2.length === 1 && seenListV2[0].active === true && seenListV2[0].limit === 500 && seenListV2[0].offset === 0,
    JSON.stringify(seenListV2));

  const paged = [];
  const paging = M.resolveHostSchedule({
    async create() { throw new Error("unused"); },
    async list(request) {
      paged.push(request.offset);
      if (request.offset === 0) {
        return { items: Array.from({ length: 500 }, (_, i) => ({ prompt: `p${i}`, scheduledAt: "2026-01-01T00:00:00.000Z", target: { kind: "new" } })), total: 501 };
      }
      return { items: [{ prompt: "提醒:交房租", scheduledAt: "2026-01-11T14:00:00.000Z", target: { kind: "session", sessionId: "wechat-test" } }], total: 501 };
    },
    async catalog() { return []; },
    async edit() { return {}; },
    async view() { return {}; },
  });
  const pagedTasks = await paging.listSessionTasks("wechat-test");
  check("0.2.2: a Host-wide list is paged to its end and filtered to this Session",
    paged.join(",") === "0,500" && pagedTasks.length === 1 && pagedTasks[0].prompt === "提醒:交房租",
    JSON.stringify({ paged, pagedTasks }));

  const againV2 = await M.migrateLegacyReminders({ schedule: hostV2, sessionId: "wechat-test", events, markerPath: markerV2, now: () => NOW });
  check("0.2.2: second start creates nothing (marker file)",
    madeV2.length === 3 && againV2.created.length === 0, JSON.stringify(againV2));

  rmSync(dir, { recursive: true, force: true });

  // The loader half: with no host `schedule` service the callback never fires.
  const index = readFileSync(join(ROOT, "src/index.ts"), "utf-8");
  check("carry-over is gated on the optional schedule service, not a hard inject",
    /ctx\.inject\(\["schedule"\]/.test(index) && !/export const inject = \[[^\]]*"schedule"/.test(index));
}

// ------------------------------------------- 重置脚本:判活看端口,提醒不进记忆
{
  const reset = readFileSync(join(ROOT, "scripts/reset-wechat-session.sh"), "utf-8");
  const code = reset.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
  check("reset script checks the port, not pgrep -f (self-match trap)",
    !/pgrep\s+-f/.test(code) && /lsof -nP -iTCP:3080 -sTCP:LISTEN/.test(code));
  check("reset script never writes reminders into memory.md",
    !/appendMemoryEntry/.test(code));
  check("reset script never spills the decompressed chat log into /tmp",
    !/\/tmp\//.test(code));
}

// ------------------------------------ 子代理不钉模型：跟着小bot 的模型（audit SEC-09 / REL-10）
{
  const index = readFileSync(join(ROOT, "src/index.ts"), "utf-8");
  check("subagents are not pinned to another provider's model (they follow the bot's)",
    !/registerSubagentModelPolicy|subagent-model/.test(index) && !existsSync(join(ROOT, "src/subagent-model.ts")));
}

// ---------------------------------------------------- 「对方正在输入…」
{
  const { TypingIndicator } = await import(join(ROOT, "lib/typing.js"));
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const make = (overrides = {}) => {
    const calls = [];
    const state = { configCalls: 0, waiting: false, fail: false };
    const typing = new TypingIndicator({
      getAccount: () => ({ baseUrl: "http://127.0.0.1:9", token: "t" }),
      getContextToken: () => "ctx",
      isWaitingFor: () => state.waiting,
      keepaliveMs: 40,
      api: {
        getConfig: async () => { state.configCalls += 1; return { ret: 0, typing_ticket: "ticket" }; },
        sendTyping: async ({ body }) => {
          if (state.fail) throw new Error("offline");
          calls.push(`${body.ilink_user_id}:${body.status}`);
        },
      },
      ...overrides,
    });
    return { typing, calls, state };
  };
  {
    const h = make();
    h.typing.start("u1"); await sleep(10);
    check("typing shows as soon as a turn starts", h.calls.join() === "u1:1", h.calls.join());
    await sleep(95);
    check("typing is kept alive while the turn runs", h.calls.filter((c) => c === "u1:1").length >= 3, h.calls.join());
    check("the typing ticket is fetched once and reused", h.state.configCalls === 1);
    h.typing.stop(); await sleep(10);
    check("stop cancels the indicator", h.calls.at(-1) === "u1:2", h.calls.join());
    const n = h.calls.length; await sleep(90);
    check("nothing is sent after stop", h.calls.length === n);
  }
  {
    // 2026-10-10: a reply takes the indicator down at once; the wrap-up model
    // call that follows every reply must not keep it up or bring it back.
    const h = make({ quietMs: 120 });
    h.typing.start("u1"); await sleep(10);
    h.typing.noteDelivered("u1"); await sleep(5);
    check("a reply takes typing down at once", h.calls.at(-1) === "u1:2", h.calls.join());
    const n = h.calls.length; await sleep(70);
    check("…and keeps it down through a short wrap-up (no flash after the answer)", h.calls.length === n, h.calls.join());
    await sleep(80);
    check("a long think after a reply brings it back once the quiet window ends", h.calls.slice(n).includes("u1:1"), h.calls.join());
    h.typing.stop();
  }
  {
    const h = make({ quietMs: 500 });
    h.typing.start("u1"); await sleep(10);
    h.typing.noteDelivered("u1"); await sleep(5);
    const n = h.calls.length;
    h.typing.noteWorking("u1"); await sleep(10);
    check("real work after a reply (a tool call) brings typing back right away", h.calls.slice(n).join() === "u1:1", h.calls.join());
    h.typing.noteDelivered("u1"); await sleep(5);
    const m = h.calls.length;
    h.typing.start("u1"); await sleep(10);
    check("a new message from the user after a reply brings it back right away", h.calls.slice(m).join() === "u1:1", h.calls.join());
    h.typing.noteWorking("u1"); await sleep(10);
    check("noteWorking while typing already shows sends nothing extra", h.calls.slice(m).join() === "u1:1", h.calls.join());
    h.typing.stop();
  }
  {
    // 2026-10-20: getconfig turned down requests carrying the context token
    // (ret=-1 "invalid request", no ticket) but answers without it, so typing
    // had silently stopped. The ticket request never carries the token now.
    const asked = [];
    const calls = [];
    const typing = new TypingIndicator({
      getAccount: () => ({ baseUrl: "http://127.0.0.1:9", token: "t" }),
      isWaitingFor: () => false,
      keepaliveMs: 40,
      api: {
        getConfig: async ({ contextToken }) => {
          asked.push(contextToken ?? "none");
          return contextToken ? { ret: -1, errmsg: "invalid request" } : { ret: 0, typing_ticket: "ticket" };
        },
        sendTyping: async ({ body }) => { calls.push(`${body.ilink_user_id}:${body.status}:${body.typing_ticket}`); },
      },
    });
    typing.start("u1"); await sleep(10);
    check("the typing ticket is asked for without the context token (iLink rejects it with one)",
      calls.join() === "u1:1:ticket" && asked.join() === "none", `${asked.join()} | ${calls.join()}`);
    typing.stop();
  }
  {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const calls = [];
    const typing = new TypingIndicator({
      getAccount: () => ({ baseUrl: "http://127.0.0.1:9", token: "t" }),
      getContextToken: () => "ctx",
      isWaitingFor: () => false,
      keepaliveMs: 40,
      quietMs: 500,
      api: {
        getConfig: async () => ({ ret: 0, typing_ticket: "ticket" }),
        sendTyping: async ({ body }) => {
          if (body.status === 1) await gate;
          calls.push(`${body.ilink_user_id}:${body.status}`);
        },
      },
    });
    typing.start("u1"); await sleep(10);
    typing.noteDelivered("u1");
    release(); await sleep(10);
    check("a TYPING still in flight when the reply lands is taken back down", calls.at(-1) === "u1:2", calls.join());
    typing.stop();
  }
  {
    const h = make();
    h.typing.start("u1"); await sleep(10);
    h.state.waiting = true; await sleep(50);
    check("waiting for the user's answer takes typing down", h.calls.at(-1) === "u1:2", h.calls.join());
    const n = h.calls.length; await sleep(90);
    check("no typing while the bot waits on the user", h.calls.slice(n).every((c) => c !== "u1:1"));
    h.state.waiting = false; await sleep(50);
    check("typing comes back once the user has answered", h.calls.at(-1) === "u1:1", h.calls.join());
    h.typing.stop();
  }
  {
    const h = make();
    h.state.fail = true;
    h.typing.start("u1"); await sleep(250);
    check("repeated failures give up instead of retrying forever",
      h.calls.length === 0 && h.state.configCalls <= 3, `configCalls=${h.state.configCalls}`);
    h.typing.stop();
  }
  {
    const h = make();
    h.typing.start("u1"); await sleep(10);
    h.typing.start("u2"); await sleep(10);
    check("a new sender takes over and the old one is cancelled first",
      h.calls.includes("u1:2") && h.calls.at(-1) === "u2:1", h.calls.join());
    h.typing.stop();
  }
  {
    const h = make({ getAccount: () => null });
    h.typing.start("u1"); await sleep(60);
    check("without a bound account nothing is sent and nothing throws", h.calls.length === 0);
    h.typing.stop();
  }
  const bridgeSrc = readFileSync(join(ROOT, "src/bridge.ts"), "utf-8");
  check("typing starts for queued turns, steered messages and reminder turns",
    (bridgeSrc.match(/this\.typing\.start\(/g) ?? []).length >= 3);
  check("a tool call other than a reply brings typing back (noteWorking)",
    /event\.type === "tool\/call" && this\.currentSender[\s\S]{0,200}!REPLY_TOOLS\.has\(name\)\) this\.typing\.noteWorking/.test(bridgeSrc));
  // send_desktop_text joined with the desktop pet: a reply in the pet is talking too, not work.
  check("talking to the user is not work: text, files, questions and desktop replies keep typing down",
    /REPLY_TOOLS = new Set\(\["send_wechat_text", "send_wechat_file", "ask_user_question", "send_desktop_text"\]\)/.test(bridgeSrc));
  check("typing stops when the queue drains and when a turn nobody drives ends",
    /if \(this\.queue\.length === 0\) \{?\s*this\.typing\.stop\(\)/.test(bridgeSrc)
      && /event\.type === "turn\/end" && !this\.worker\) \{?\s*this\.typing\.stop\(\)/.test(bridgeSrc));
}

// ------------------------------- 宿主的版本门禁(0.1.7 起):peer 范围要放行宿主
// 范围不含宿主时,门禁把整个 bundle 跳过——微信监听、MCP 路由、提醒那一行全没了,
// 只在 stderr 留一行 `skipping profile bundle`,dsh 本身照常运行。
// 这里直接调宿主自己的 evaluatePluginCompatibility。检查的是一张**固定的**版本表
// (README 和 INSTALL 写的支持范围:2.0.0 起是 0.2.2 到 0.3.x)加上当前宿主——只看当前宿主的话,
// 别的支持版本上会被跳过的 manifest 也能过。不再支持的版本(0.2.1 及更早)要被挡下:
// 2.0.0 用到了 0.2.2 才有的接口(会话里的模型选择、新的定时任务工具)。
{
  const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8"));
  const SUPPORTED = ["0.2.2-rc.1", "0.2.2", "0.3.0-rc.2", "0.3.0-rc.3", "0.3.0", "0.3.1"];
  const DROPPED = ["0.1.7-rc.2", "0.2.0-rc.2", "0.2.1-rc.3", "0.2.1"];
  let gate;
  let importError;
  try {
    ({ evaluatePluginCompatibility: gate } = await import(join(NPX, "@deepseek-ai/dsh-app-boot/lib/index.js")));
  } catch (error) { importError = error; }
  check(`the host's plugin version gate is importable (host ${HOST_VERSION})`, typeof gate === "function",
    importError ? String(importError.message ?? importError) : "no evaluatePluginCompatibility export");
  if (typeof gate === "function") {
    for (const runtime of new Set([HOST_VERSION, ...SUPPORTED])) {
      const issue = gate(manifest, {}, runtime);
      check(`peerDependencies pass the host's version gate on dsh ${runtime}`, issue === undefined,
        issue && JSON.stringify(issue.requirements ?? issue.peers));
    }
    const letIn = DROPPED.filter((runtime) => gate(manifest, {}, runtime) === undefined);
    check(`the host's version gate keeps 2.0.0 off the DSH versions it no longer supports (${DROPPED.join(", ")})`,
      letIn.length === 0, letIn.join(", "));
    check("…and off a DSH it was never tested on (0.4.0-rc.1)", gate(manifest, {}, "0.4.0-rc.1") !== undefined);
  }
}

// ------------------------- 等回答的那一条不能比等它的人活得久(否则吞下一条消息)
// 回合被停掉/超时之后,登记的问题要从队列里撤掉;不然用户下一条微信会被当成
// 「那个问题的回答」吃掉,既到不了 agent,审批还会多回一句「已批准/已拒绝」。
{
  const { PendingRegistry } = await import(join(ROOT, "lib/pending.js"));
  const { WechatBridge } = await import(join(ROOT, "lib/bridge.js"));
  const { ApprovalRelay } = await import(join(ROOT, "lib/approvals.js"));
  const { InboundRouter } = await import(join(ROOT, "lib/inbound.js"));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // A pending wait must not hold the suite open when a broken build ignores it.
  const within = (promise, ms) => Promise.race([promise, sleep(ms).then(() => "still waiting")]);
  // How the question went out decides the rest (audit B5): `delivery` is what sendTextTo resolves to.
  const fakeBridge = (pending, sent, delivery = { ok: true }) => ({
    currentSender: "u1",
    deps: { pending, getAccount: () => ({ userId: "u1" }) },
    sendTextTo: (_to, text) => { sent.push(text); return delivery instanceof Promise ? delivery : Promise.resolve(delivery); },
  });

  {
    const pending = new PendingRegistry();
    const sent = [];
    const stop = new AbortController();
    const asked = WechatBridge.prototype.askWechat.call(fakeBridge(pending, sent), "去哪?", 3_000, stop.signal);
    await sleep(0);
    check("a question the bot asks is registered for the sender once it is delivered", pending.hasFor("u1") && sent.length === 1);
    stop.abort();
    // Abort listeners run before abort() returns, so this is synchronous.
    check("stopping the turn withdraws the question at once (the next message is a new turn)", !pending.hasFor("u1"));
    const first = await within(asked, 50);
    check("stopping the turn resolves the question as stopped right away", first?.status === "stopped", JSON.stringify(first));
  }
  {
    const pending = new PendingRegistry();
    const approval = { tag: "approval", sender: "u1", resolve: () => {} };
    pending.push(approval);
    const asked = WechatBridge.prototype.askWechat.call(fakeBridge(pending, []), "去哪?", 20);
    check("an unanswered question times out", (await within(asked, 500))?.status === "timeout");
    check("a timed-out question withdraws only itself, not the sender's other pending items",
      pending.popFor("u1") === approval && !pending.hasFor("u1"));
  }
  // B5: a question that never went out waits for nothing, and the next message is a message, not its answer.
  {
    const pending = new PendingRegistry();
    const started = Date.now();
    const asked = WechatBridge.prototype.askWechat.call(
      fakeBridge(pending, [], { ok: false, kept: false, unsure: false, reason: "连不上微信的服务器" }), "要不要删掉?", 300_000);
    const got = await within(asked, 200);
    check("B5: an undelivered question returns at once, saying why, and registers nothing",
      got?.status === "undelivered" && /连不上微信的服务器/.test(got.detail) && Date.now() - started < 200 && !pending.hasFor("u1"),
      JSON.stringify(got));
  }
  {
    // Until WeChat has the question nothing waits: what they write meanwhile goes to the bot as a message.
    const pending = new PendingRegistry();
    let deliver;
    const delivery = new Promise((resolve) => { deliver = resolve; });
    const asked = WechatBridge.prototype.askWechat.call(fakeBridge(pending, [], delivery), "去哪?", 3_000);
    await sleep(0);
    const meanwhile = pending.popFor("u1", Date.now());
    deliver({ ok: true });
    await sleep(0);
    const deliveredAt = Date.now();
    const before = pending.popFor("u1", deliveredAt - 10_000);
    const answer = pending.popFor("u1", deliveredAt + 1);
    answer?.resolve("海边");
    const got = await within(asked, 100);
    check("B5: a question waits only once delivered, and takes only what was written after it reached them",
      meanwhile === undefined && before === undefined && answer !== undefined && got?.status === "answered" && got.reply === "海边",
      JSON.stringify({ meanwhile: meanwhile !== undefined, before: before !== undefined, got }));
  }
  {
    const { askedOnWechat } = await import(join(ROOT, "lib/tool.js"));
    const lost = askedOnWechat({ status: "undelivered", detail: "连不上微信的服务器" });
    check("B5: ask_user_question tells the bot an undelivered question was not seen and its next message is not the answer",
      lost.ok === false && /没有发出去/.test(lost.message) && /他没看到/.test(lost.message) && /不是这个问题的回答/.test(lost.message)
        && askedOnWechat({ status: "answered", reply: "好" }).answer === "好"
        && /撤回/.test(askedOnWechat({ status: "stopped" }).message) && /超时/.test(askedOnWechat({ status: "timeout" }).message),
      JSON.stringify(lost));
  }
  const relayWith = (pending, sendText) => new ApprovalRelay({
    config: { approvalTimeoutMs: 0 },
    getBridge: () => ({ isWechatSession: () => true, activeSender: "u1", ownerId: () => "u1" }),
    pending,
    sendText,
  });
  const approvalRequest = (signal) => ({ agent: { id: "a1" }, toolName: "bash", reason: "测试", signal });
  {
    const pending = new PendingRegistry();
    const sent = [];
    const relay = relayWith(pending, async (_to, text) => { sent.push(text); });
    const stop = new AbortController();
    const outcome = relay.answer(approvalRequest(stop.signal), async () => "allowed-once");
    await sleep(5);
    check("an approval request waits on the WeChat sender", pending.hasFor("u1"));
    stop.abort();
    check("an aborted approval settles as cancelled", (await within(outcome, 500)) === "cancelled");
    check("an aborted approval leaves the queue", !pending.hasFor("u1"));
    const late = pending.popFor("u1");
    check("no stray 已批准/已拒绝 is sent for a withdrawn approval",
      late === undefined && !sent.some((t) => /已批准|已拒绝/.test(t)), sent.join(" | "));
  }
  {
    // The iLink send can take seconds; a turn stopped meanwhile has already
    // fired its abort, and a listener added after that never runs.
    const pending = new PendingRegistry();
    const relay = relayWith(pending, () => sleep(40));
    const stop = new AbortController();
    const outcome = relay.answer(approvalRequest(stop.signal), async () => "allowed-once");
    await sleep(10);
    stop.abort();
    check("an approval stopped while its question is still being sent settles as cancelled",
      (await within(outcome, 500)) === "cancelled");
    check("…and never enters the queue", !pending.hasFor("u1"));
  }

  // 每轮 10 条的上限:提醒那一轮也是新的一轮;被丢掉的那条要让调用方知道。
  {
    const fake = {
      sessionId: "S", worker: undefined, turnMessageCount: 10, currentSender: undefined, unansweredReminders: new Map(), noteReminder() {},
      typing: { start() {}, stop() {} },
      deps: { getAccount: () => ({ userId: "owner" }) },
      ctx: { agents: { get: () => undefined } },
      installSelection() {}, ensureTools() {}, trackDesktop() {},
    };
    WechatBridge.prototype.onSessionEvent.call(fake, { id: "S" },
      { type: "user/message", seq: 1, data: { source: { kind: "schedule" } } });
    check("a reminder turn goes to the owner with a fresh 10-message budget",
      fake.currentSender === "owner" && fake.turnMessageCount === 0, `count=${fake.turnMessageCount}`);
  }
  {
    const out = [];
    const fake = {
      turnMessageCount: 10, sendChain: Promise.resolve(), unansweredReminders: new Map(),
      deps: { getAccount: () => ({ userId: "owner" }) },
      sendText: async (_to, text) => { out.push(text); },
      typing: { noteDelivered() {} },
      noteNetUp() {},
    };
    const dropped = WechatBridge.prototype.sendTextTo.call(fake, "u1", "第 11 条");
    const asked = WechatBridge.prototype.sendTextTo.call(fake, "u1", "要继续吗?", { uncapped: true });
    await fake.sendChain;
    check("past the per-turn cap a message is dropped and the caller is told so", dropped === false);
    check("a question the bot then waits on is never dropped by the cap",
      asked !== false && typeof asked.then === "function" && out.join() === "要继续吗?", out.join());
  }
  const toolSrc = readFileSync(join(ROOT, "src/tool.ts"), "utf-8");
  check("send_wechat_text reports a capped message as not sent, and waits for the rest to go out",
    /const delivery = bridge\.sendTextTo\(sender, finalText\);\s*if \(!delivery\) \{\s*return \{ ok: false/.test(toolSrc)
      && /await settleDelivery\(delivery, exec\?\.signal\)/.test(toolSrc));

  // issue #10: send_wechat_text said 「已发送」 as soon as the text was queued, and a failed send reached
  // the log alone; Node gave up on each address after 250 ms while connecting, so on a slow network
  // every reply was lost and nobody knew.
  {
    const api = await import(join(ROOT, "lib/ilink/api/api.js"));
    const failed = (cause) => Object.assign(new TypeError("fetch failed"), { cause });
    const connect = (code, address = "1.2.3.4") => Object.assign(new Error(`connect ${code} ${address}:443`), { code, syscall: "connect", address });
    const several = (...errors) => Object.assign(new AggregateError(errors), { code: errors[0].code });
    check("issue #10: a fetch that never connected (refused, every address timed out, DNS, undici's connect timeout) is told apart",
      api.neverConnected(failed(connect("ECONNREFUSED")))
        && api.neverConnected(failed(several(connect("ETIMEDOUT", "240e::7"), connect("ETIMEDOUT"))))
        && api.neverConnected(failed(Object.assign(new Error("getaddrinfo ENOTFOUND x"), { code: "ENOTFOUND", syscall: "getaddrinfo" })))
        && api.neverConnected(failed(Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" }))));
    const abort = Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
    check("…from one that may have reached WeChat (timed out or broke after connecting, or WeChat said no)",
      !api.neverConnected(abort) && !api.neverConnected(failed(Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" })))
        && !api.neverConnected(failed(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", syscall: "read" })))
        && !api.neverConnected(failed(several(connect("ETIMEDOUT"), Object.assign(new Error("x"), { code: "ECONNRESET", syscall: "read" }))))
        && !api.neverConnected(new Error("sendMessage ret=-2 errmsg=prepare failed")));
    // The real thing: a port just let go of, through Node's own fetch; "localhost" has two addresses
    // here (::1 and 127.0.0.1), so this is the several-addresses error as Node makes it.
    const { createServer } = await import("node:net");
    const freed = await new Promise((resolve) => { const srv = createServer().listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => resolve(port)); }); });
    let real;
    try { await fetch(`http://localhost:${freed}/`); } catch (err) { real = err; }
    check("…and Node's own fetch to a port nobody listens on reads as never connected", real !== undefined && api.neverConnected(real),
      `${String(real?.cause ?? real)} ${JSON.stringify((real?.cause?.errors ?? [real?.cause]).map((e) => [e?.code, e?.syscall]))}`);

    const realFetch = globalThis.fetch;
    let calls = 0;
    const body = { msg: {} };
    try {
      globalThis.fetch = async () => {
        calls += 1;
        if (calls < 3) throw failed(connect("ECONNREFUSED"));
        return new Response(JSON.stringify({ ret: 0, message_id: 7 }), { status: 200 });
      };
      const sent = await api.sendMessage({ baseUrl: "http://wechat.invalid/", token: "t", body });
      check("issue #10: sendMessage tries again when it could not connect at all, and gets through", calls === 3 && sent.messageId === 7, `calls=${calls}`);
      calls = 0;
      globalThis.fetch = async () => { calls += 1; throw failed(Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" })); };
      let err;
      try { await api.sendMessage({ baseUrl: "http://wechat.invalid/", token: "t", body }); } catch (e) { err = e; }
      check("…but never once a connection was made (it may have arrived)", calls === 1 && err !== undefined, `calls=${calls}`);
      calls = 0;
      globalThis.fetch = async () => { calls += 1; throw failed(connect("ECONNREFUSED")); };
      err = undefined;
      try { await api.getConfig({ baseUrl: "http://wechat.invalid/", token: "t", ilinkUserId: "u" }); } catch (e) { err = e; }
      check("…and only sendMessage does: the other calls keep their own pace", calls === 1 && err !== undefined, `calls=${calls}`);
    } finally {
      globalThis.fetch = realFetch;
    }

    const net = await import("node:net");
    const was = net.getDefaultAutoSelectFamilyAttemptTimeout();
    try {
      net.setDefaultAutoSelectFamilyAttemptTimeout(250);
      const up = api.raiseConnectAttemptTimeout();
      net.setDefaultAutoSelectFamilyAttemptTimeout(5000);
      const kept = api.raiseConnectAttemptTimeout();
      check("issue #10: the wait per address while connecting goes up to 2 s, and is never lowered (it is the whole DSH's)",
        up.before === 250 && up.after === 2000 && kept.before === 5000 && kept.after === 5000 && net.getDefaultAutoSelectFamilyAttemptTimeout() === 5000,
        JSON.stringify({ up, kept }));
    } finally {
      net.setDefaultAutoSelectFamilyAttemptTimeout(was);
    }

    const run = async (err, opts, keeps = true) => {
      const kept = [];
      const fake = {
        turnMessageCount: 0, sendChain: Promise.resolve(), unansweredReminders: new Map(),
        deps: { getAccount: () => ({ userId: "owner" }) },
        sendText: async () => { if (err) throw err; },
        typing: { noteDelivered() {} },
        keep: (_s, item) => { if (!keeps) return undefined; kept.push(item); return item; },
        noteSendFailure() {}, noteNetUp() {},
      };
      return { d: await WechatBridge.prototype.sendTextTo.call(fake, "u1", "在吗", opts), kept };
    };
    const windowShut = new Error("sendMessage ret=-2 errmsg=prepare failed");
    const fine = await run(undefined);
    const closed = await run(windowShut);
    const closedQuestion = await run(windowShut, { transient: true });
    const down = await run(failed(connect("ECONNREFUSED")));
    const timedOut = await run(abort);
    const noToken = await run(new Error("sendMessageWeixin: contextToken missing — refusing to send to avoid silent-drop"));
    const lost = await run(failed(connect("ECONNREFUSED")), undefined, false);
    check("issue #10 + audit A6: sendTextTo answers how the send went: delivered; kept whatever stopped it, with why (window, no network, maybe sent, no token yet); a question is not kept",
      fine.d.ok === true
        && closed.d.ok === false && closed.d.kept === true && closed.d.why === "window" && closed.kept.length === 1 && closed.kept[0].why === "window"
        && closedQuestion.d.kept === false && closedQuestion.kept.length === 0 && /ret=-2/.test(closedQuestion.d.reason)
        && down.d.kept === true && down.d.why === "offline" && down.kept[0].why === "offline" && /连不上微信的服务器/.test(down.d.reason)
        && timedOut.d.kept === true && timedOut.d.why === "unsure"
        && noToken.d.kept === true && noToken.d.why === "token" && /还没收到过对方的消息/.test(noToken.d.reason),
      JSON.stringify([fine.d, closed.d, closedQuestion.d, down.d, timedOut.d, noToken.d]));
    const tooLong = await run(new Error('sendMessage 400: {"errcode":40001}'));
    check("a text WeChat refused as such (HTTP 400) is not kept (it would fail the same way every time) and says so",
      tooLong.d.ok === false && tooLong.d.kept === false && tooLong.d.refused === true && tooLong.kept.length === 0
        && /HTTP 400/.test(tooLong.d.reason), JSON.stringify(tooLong));
    check("audit A6: a text the backlog could not keep is reported as not sent, never as kept",
      lost.d.ok === false && lost.d.kept === false && lost.d.unsure === false && /连不上微信的服务器（ECONNREFUSED）/.test(lost.d.reason), JSON.stringify(lost.d));

    const tool = await import(join(ROOT, "lib/tool.js"));
    const tools = new Map();
    let next;
    const fakeBridge = { activeSender: "u1", holdReply: async () => false, holdMessage: "", sendTextTo: () => next };
    tool.registerSendFileTool({ tools: { register: (t) => tools.set(t.name, t) } }, {
      getBridge: () => fakeBridge, getAccount: () => ({ configured: true, userId: "u1" }), config: { stripEmoji: false },
    });
    const send = tools.get("send_wechat_text");
    const say = async (outcome, exec = {}) => { next = outcome; return send.execute({ text: "好的" }, exec); };
    const r1 = await say(Promise.resolve({ ok: true }));
    const r2 = await say(Promise.resolve({ ok: false, kept: false, unsure: false, reason: "连不上微信的服务器（ETIMEDOUT）" }));
    const r3 = await say(Promise.resolve({ ok: false, kept: false, unsure: true, reason: "微信的服务器一直没有回应" }));
    const r4 = await say(Promise.resolve({ ok: false, kept: true, reason: "微信现在不让 bot 主动发消息（对方一段时间没说话）" }));
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 30);
    const r5 = await say(new Promise(() => {}), { signal: stop.signal });
    const r6 = await say(false);
    const r7 = await say(Promise.resolve({ ok: false, kept: false, unsure: false, refused: true, reason: "微信没有收下这一条（HTTP 400）" }));
    check("issue #10: send_wechat_text says 「已发送」 only once WeChat has it; otherwise why, and whether to send it again",
      r1.ok === true && r2.ok === false && /没有发出去，对方收不到这一条：连不上微信的服务器/.test(r2.message)
        && r3.ok === false && /不确定发出去没有/.test(r3.message) && /不要再发这一条/.test(r3.message)
        && r4.ok === false && r4.kept === true && /对方下次发消息后会自动补发/.test(r4.message)
        && r5.ok === false && /可能已经发出/.test(r5.message) && r6.ok === false && /发满 10 条/.test(r6.message)
        && r7.ok === false && /HTTP 400/.test(r7.message) && /换个说法/.test(r7.message),
      JSON.stringify([r1, r2, r3, r4, r5, r6, r7]));
  }
  check("the WeChat ask_user_question forwards the turn's abort signal",
    /askWechat\(q, undefined, exec\.signal\)/.test(toolSrc));

  // 等回答时,语音回复也算回答;没有文字的(视频、图片)不算回答,但也不能被吃掉。
  {
    const state = join(tmpdir(), `clawbot-inbound-${process.pid}`);
    mkdirSync(state, { recursive: true });
    const prevState = process.env.CLAWBOT_STATE_DIR;
    process.env.CLAWBOT_STATE_DIR = state;
    try {
      const make = () => {
        const pending = new PendingRegistry();
        const notices = [];
        const enqueued = [];
        const router = new InboundRouter({
          config: { allowFrom: [] },
          account: { accountId: "acc", userId: "u1", cdnBaseUrl: "http://127.0.0.1:9" },
          bridge: { enqueueMessage: async (...args) => { enqueued.push(args); }, noteIncoming: () => {} },
          pending,
          sendText: async (_to, text) => { notices.push(text); },
        });
        const answers = [];
        pending.push({ tag: "question", sender: "u1", resolve: (reply) => answers.push(reply) });
        return { router, pending, notices, enqueued, answers };
      };
      {
        const h = make();
        await h.router.handle({ from_user_id: "u1", item_list: [{ type: 3, voice_item: { text: "去北京。" } }] });
        check("a voice reply answers the pending question with WeChat's transcript",
          h.answers.length === 1 && h.answers[0] === "去北京。" && h.enqueued.length === 0, JSON.stringify(h.answers));
      }
      {
        const h = make();
        await h.router.handle({ from_user_id: "u1", item_list: [{ type: 5 }] });
        check("a reply with no text withdraws the question as unanswered", h.answers.length === 1 && h.answers[0] === null
          && !h.pending.hasFor("u1"));
        check("…and the message itself still goes through the normal path (not swallowed)",
          h.notices.some((t) => /视频/.test(t)), h.notices.join(" | "));
      }
    } finally {
      if (prevState === undefined) delete process.env.CLAWBOT_STATE_DIR; else process.env.CLAWBOT_STATE_DIR = prevState;
      rmSync(state, { recursive: true, force: true });
    }
  }
}

// ------------------------------------------------ 空闲时整理对话(2026-10-04)
// 宿主的自动压缩挂在 agent/pre-step:机主的消息一来就先压,回复要等(那天等了 17 秒)。
// clawbot 改成回复结束、安静一段时间后,趁空闲用宿主自己的 /compact 压掉。
{
  const { IdleCompactor, hostCompactionThreshold } = await import(join(ROOT, "lib/idle-compact.js"));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  check("host threshold, 400k window: 301,696 (why 296k never compacted)", hostCompactionThreshold(400000, 32768) === 301696);
  check("host threshold, 340k window: 241,696", hostCompactionThreshold(340000, 32768) === 241696);
  check("host threshold, 1M window: capped at 80%", hostCompactionThreshold(1000000, 32768) === 800000);
  check("host threshold: none when the window leaves no budget", hostCompactionThreshold(64000, 32768) === undefined);

  const make = (over = {}) => {
    const calls = [];
    const compactor = new IdleCompactor({
      enabled: () => true,
      isBusy: () => false,
      lastRequestTokens: () => 230000,
      hostThreshold: async () => 241696,
      compact: async () => { calls.push(1); return { ok: true, text: "Compacted 10 history items" }; },
      delayMs: 20,
      ...over,
    });
    return { compactor, calls };
  };
  {
    const h = make();
    h.compactor.noteIdle(); await sleep(5);
    check("idle compaction waits for the quiet period", h.calls.length === 0);
    await sleep(40);
    check("after the quiet period a session near the threshold is compacted once", h.calls.length === 1);
  }
  {
    const h = make({ lastRequestTokens: () => 150000 });
    h.compactor.noteIdle(); await sleep(40);
    check("a session well below the threshold is left alone", h.calls.length === 0);
  }
  {
    const h = make();
    h.compactor.noteIdle(); await sleep(5); h.compactor.noteActivity(); await sleep(40);
    check("a message during the quiet period cancels the check", h.calls.length === 0);
  }
  {
    const h = make({ isBusy: () => true });
    h.compactor.noteIdle(); await sleep(40);
    check("a busy session (turn running, queued, or waiting on an answer) is not compacted", h.calls.length === 0);
  }
  {
    const h = make({ enabled: () => false });
    h.compactor.noteIdle(); await sleep(40);
    check("the idleCompaction switch turns it off", h.calls.length === 0);
  }
  {
    const h = make();
    h.compactor.noteIdle(); await sleep(5); h.compactor.noteIdle(); await sleep(5); h.compactor.noteIdle(); await sleep(40);
    check("several turns ending in a row compact at most once", h.calls.length === 1);
  }
  {
    let used = 230000;
    const h = make({ lastRequestTokens: () => used, onCompacted: () => { used = undefined; } });
    await h.compactor.check(); await h.compactor.check();
    check("after compacting, the stale size is forgotten (no second compaction)", h.calls.length === 1);
  }
  {
    const h = make({ compact: async () => { throw new Error("boom"); } });
    let threw = false;
    try { await h.compactor.check(); } catch { threw = true; }
    check("a failing compaction never throws into the bridge", !threw);
  }
  // idleCompactionTokens (2026-10-19): the bot's own trigger, so the model's window — shared with the
  // web UI — can stay large. A model with a 1M window and 384K output → host threshold 550,464.
  check("host threshold, 1M window with 384K output: 550,464", hostCompactionThreshold(1000000, 384000) === 550464);
  {
    const h = make({ lastRequestTokens: () => 310000, hostThreshold: async () => 550464, fixedTrigger: () => 300000 });
    await h.compactor.check();
    check("a configured trigger compacts at its own size, well below 85% of a large host threshold", h.calls.length === 1);
  }
  {
    const h = make({ lastRequestTokens: () => 230000, hostThreshold: async () => 241696, fixedTrigger: () => 300000 });
    await h.compactor.check();
    check("a configured trigger above the size leaves the session alone even when 85% of the host threshold would compact",
      h.calls.length === 0);
  }
  {
    const h = make({ lastRequestTokens: () => 310000, hostThreshold: async () => { throw new Error("no route"); }, fixedTrigger: () => 300000 });
    await h.compactor.check();
    check("a configured trigger still works when the host threshold cannot be read", h.calls.length === 1);
  }
  {
    const h = make({ lastRequestTokens: () => 230000, fixedTrigger: () => undefined });
    await h.compactor.check();
    check("without a configured trigger it stays 85% of the host threshold", h.calls.length === 1);
  }
  const bridgeSrc = readFileSync(join(ROOT, "src/bridge.ts"), "utf-8");
  check("the quiet-period clock starts when the queue drains and when a turn nobody drives ends",
    (bridgeSrc.match(/this\.idleCompact\.noteIdle\(\)/g) ?? []).length >= 2);
  check("an inbound message or a new turn cancels the pending check",
    /async enqueueMessage\([^)]*\)[^{]*\{\s*this\.idleCompact\.noteActivity\(\)/.test(bridgeSrc)
      && /"turn\/start"\) this\.idleCompact\.noteActivity\(\)/.test(bridgeSrc));
  check("it runs the host's own /compact through the command registry",
    /commands\.execute\(agent, "\/compact", \[\], signal\)/.test(bridgeSrc));
  check("the request size is the provider-reported usage", /usage\?: \{ totalTokens\?/.test(bridgeSrc));
  const clientSrc = readFileSync(join(ROOT, "src/client.js"), "utf-8");
  check("the settings card has the switch", /set\("idleCompaction", next\)/.test(clientSrc));
  const cfgMod = await import(join(ROOT, "lib/config.js"));
  check("idleCompaction is on by default and takes effect without a restart",
    cfgMod.DEFAULT_CONFIG.idleCompaction === true && cfgMod.HOT_FIELDS.has("idleCompaction"));
  const norm = (v) => cfgMod.normalizeConfig({ ...cfgMod.DEFAULT_CONFIG, idleCompactionTokens: v }).idleCompactionTokens;
  check("idleCompactionTokens: unset by default, hot, on the card, and 0 / junk mean \"automatic\"",
    cfgMod.DEFAULT_CONFIG.idleCompactionTokens === undefined && cfgMod.HOT_FIELDS.has("idleCompactionTokens")
      && /num\("idleCompactionTokens", e\.target\.value, 10000\)/.test(clientSrc)
      && norm(300000) === 300000 && norm(0) === undefined && norm(-5) === undefined && norm("300000") === undefined,
    JSON.stringify([norm(300000), norm(0), norm(-5), norm("300000")]));
  check("the bridge hands the configured trigger to the compactor", /fixedTrigger: \(\) => this\.config\.idleCompactionTokens/.test(bridgeSrc));
}

// ------------------------------------------- 宿主的时钟读数不进微信会话(DSH 0.2.1,2026-10-17)
// 0.2.1 把 dsh-time-context 放进了标准预设:微信消息没有浏览器时区,读数永远写着
// 「unavailable. Ask the user to clarify」,bot 会反问时区。它是 prepend 的 pre-step 监听器,
// 挂在 agent 自己的作用域里;cordis 的 waterfall 从外往里调、prepend 插到最前面,
// 所以只有在预设挂好之后才挂的过滤器在它外面。
{
  const tc = await import(join(ROOT, "lib/time-context.js"));
  const reading = { id: "r1", role: "user", source: { kind: "time-context" }, content: [{ type: "text", text: "2026-10-17T15:00 … unavailable. Ask the user to clarify" }] };
  const wechat = { id: "w1", role: "user", source: { kind: "plugin:wechat-clawbot" }, content: [{ type: "text", text: "[微信消息] 明天下午三点提醒我" }] };
  const kept = tc.stripClockReadings({ kind: "continue", messages: [wechat, reading] });
  check("clock readings: only the reading is dropped", kept.dropped === 1 && kept.decision.messages.length === 1 && kept.decision.messages[0] === wechat);
  const reject = { kind: "reject", messages: [reading] };
  check("clock readings: a rejected step is left as it is", tc.stripClockReadings(reject).decision === reject);

  // cordis semantics, as read in its source: listeners run in list order, the
  // first one outermost; `prepend` unshifts.
  const bus = () => {
    const list = [];
    const ctx = { on: (name, listener, options) => { const entry = { name, listener }; options?.prepend ? list.unshift(entry) : list.push(entry); return () => list.splice(list.indexOf(entry), 1); } };
    const run = async (args) => {
      const queue = list.filter((e) => e.name === "agent/pre-step").map((e) => e.listener);
      const next = () => (queue.shift() ?? (async () => ({ kind: "continue", messages: [wechat] })))(args, next);
      return next();
    };
    return { ctx, run };
  };
  const clock = async (_args, next) => { const d = await next(); return { ...d, messages: [...d.messages, reading] }; };
  const isWechat = (id) => id === "wechat-main";
  {
    const { ctx, run } = bus();
    ctx.on("agent/pre-step", clock, { prepend: true });            // the preset mounts first …
    tc.registerClockReadingFilter(ctx, isWechat);                    // … ensureTools afterwards
    const d = await run({ agent: { id: "wechat-main" } });
    check("clock readings: registered after the preset, the filter keeps the reading out of the WeChat step",
      d.messages.length === 1 && d.messages[0] === wechat);
    const web = await run({ agent: { id: "session-web" } });
    check("clock readings: other sessions keep them", web.messages.some((m) => m.source.kind === "time-context"));
  }
  {
    const { ctx, run } = bus();
    tc.registerClockReadingFilter(ctx, isWechat);                    // registered first (as at plugin start) …
    ctx.on("agent/pre-step", clock, { prepend: true });            // … the clock ends up outside it
    const d = await run({ agent: { id: "wechat-main" } });
    check("clock readings: a filter registered before the preset cannot see them (why it lives in ensureTools)",
      d.messages.some((m) => m.source.kind === "time-context"));
  }
  const bridgeSrc = readFileSync(join(ROOT, "src/bridge.ts"), "utf-8");
  check("clock readings: ensureTools registers the filter on the agent's scope, after the preset mount, and takes it back on dispose",
    /await agentPresets\.mount\(agentCtx\);[\s\S]{0,1200}this\.ensureTools\(agentCtx\);/.test(bridgeSrc)
    && /const offClock = registerClockReadingFilter\(target, \(id\) => this\.isWechatSession\(id\)\);\s*if \(typeof offClock === "function"\) this\.toolDisposers\.push/.test(bridgeSrc));
  const hostClock = join(NPX, "@deepseek-ai/dsh-time-context/lib/index.js");
  if (existsSync(hostClock)) {
    const { name } = await import(hostClock);
    check(`clock readings: the host's dsh-time-context still tags its readings "${tc.TIME_CONTEXT_KIND}"`, name === tc.TIME_CONTEXT_KIND, `host says ${name}`);
  }
}

// ------------------------------- 工作目录说明文件不进微信会话(可选,2026-10-04)
// DSH 的 agent-instructions:工具碰过某个目录,就把那里的 CLAUDE.md / AGENTS.md 塞进对话,
// 之后文件每改一次再塞一整份。一份常改的长说明文件,几次下来微信会话里就攒了好几份全文(~14 万字)。
{
  const { stripWorkspaceInstructions, registerWorkspaceInstructionsFilter, isWorkspaceInstructions } =
    await import(join(ROOT, "lib/workspace-instructions.js"));
  const instr = (id, scope) => ({ id, role: "user", content: [{ type: "text", text: "<system-reminder>…" }],
    source: { kind: "agent-instructions", form: "instructions", changes: [{ action: "replace", scope }] } });
  const userMsg = { id: "u1", role: "user", content: [{ type: "text", text: "[微信消息] 你好" }], source: { kind: "plugin:wechat-clawbot" } };
  const makeAgent = (id, parked = []) => {
    const nextStep = [...parked];
    return { id, inbox: { get nextStep() { return [...nextStep]; }, remove: (mid) => { const i = nextStep.findIndex((m) => m.id === mid); if (i >= 0) nextStep.splice(i, 1); }, _list: nextStep } };
  };
  {
    const agent = makeAgent("wechat-main", [instr("p1", "project\u0000CLAUDE.md")]);
    const { decision, dropped } = stripWorkspaceInstructions(agent,
      { kind: "continue", messages: [userMsg, instr("m1", "project\u0000CLAUDE.md")] });
    check("instruction files spliced into the step are dropped", decision.messages.length === 1 && decision.messages[0] === userMsg);
    check("instruction files parked in the next-step inbox are dropped", agent.inbox._list.length === 0);
    check("the log names the files, not their content", dropped.length === 2 && dropped.every((s) => s === "project/CLAUDE.md"));
  }
  {
    const d = { kind: "reject" };
    check("a rejected step is left exactly as the host decided", stripWorkspaceInstructions(makeAgent("wechat-main"), d).decision === d);
    const plain = { kind: "continue", messages: [userMsg] };
    check("a step without instruction files keeps the same decision object", stripWorkspaceInstructions(makeAgent("wechat-main"), plain).decision === plain);
    check("only agent-instructions messages count", isWorkspaceInstructions(instr("x", "a")) && !isWorkspaceInstructions(userMsg));
  }
  {
    let registered;
    const fakeCtx = { on(name, listener, options) { registered = { name, listener, options }; } };
    let strip = true;
    registerWorkspaceInstructionsFilter(fakeCtx, (id) => strip && id === "wechat-main");
    check("the filter hooks agent/pre-step as the outermost listener (prepend)",
      registered.name === "agent/pre-step" && registered.options?.prepend === true);
    const hostDecision = () => Promise.resolve({ kind: "continue", messages: [userMsg, instr("m2", "project\u0000CLAUDE.md")] });
    const mine = await registered.listener({ agent: makeAgent("wechat-main") }, hostDecision);
    check("the WeChat session's step goes out without the instruction file", mine.messages.length === 1);
    const web = await registered.listener({ agent: makeAgent("session-web-1") }, hostDecision);
    check("any other session keeps it (web, subagents)", web.messages.length === 2);
    strip = false;
    const on = await registered.listener({ agent: makeAgent("wechat-main") }, hostDecision);
    check("with workspaceInstructions on (the default) nothing is filtered", on.messages.length === 2);
    strip = true;
    const broken = await registered.listener({ agent: { id: "wechat-main", inbox: { get nextStep() { throw new Error("boom"); }, remove() {} } } }, hostDecision);
    check("a surprise inside the filter leaves the host's decision untouched", broken.messages.length === 2);
  }
  const cfgMod2 = await import(join(ROOT, "lib/config.js"));
  check("workspaceInstructions defaults to the host's behaviour and is hot",
    cfgMod2.DEFAULT_CONFIG.workspaceInstructions === true && cfgMod2.HOT_FIELDS.has("workspaceInstructions"));
  const indexSrc = readFileSync(join(ROOT, "src/index.ts"), "utf-8");
  check("only the WeChat session is filtered, and only when the owner turned it off",
    /config\.workspaceInstructions === false && \(bridge\?\.isWechatSession\(agentId\)/.test(indexSrc));
  check("the settings card has the switch", /set\("workspaceInstructions", next\)/.test(readFileSync(join(ROOT, "src/client.js"), "utf-8")));
}

// ----------------------------------------- Codex 联动默认关、关着不占 token(0.9.9)
// PR #1 把 5 个 Codex 工具和一条 G14 规则无条件塞进每次微信请求(~3.35k 字),开关只拦调用。
// 现在:默认关;关着时工具不注册、提示词里没有 Codex 规则;开关是冷字段(改动重启监听、重建工具表)。
{
  const cfgMod3 = await import(join(ROOT, "lib/config.js"));
  check("codexPeer is off by default", cfgMod3.DEFAULT_CONFIG.codexPeer === false && cfgMod3.normalizeConfig({}).codexPeer === false);
  // Hot since 2026-10-14: the card can only write volatile fields (as a cold
  // field the switch silently did nothing), and a flip restarts the WeChat
  // listener in place, which rebuilds the tool list.
  check("codexPeer flips rebuild the tool list (hot field + listener restart)",
    cfgMod3.HOT_FIELDS.has("codexPeer") && /key === "macCalendar" \|\| key === "codexPeer"/.test(readFileSync(join(ROOT, "src/index.ts"), "utf-8")));
  const bridgeSrc = readFileSync(join(ROOT, "src/bridge.ts"), "utf-8");
  check("Codex tools are registered only when the switch is on",
    /const codex = this\.deps\.codexPeer !== undefined && this\.config\.codexPeer === true;\s*if \(codex\) registerCodexPeerTools/.test(bridgeSrc));
  const promptSrc = readFileSync(join(ROOT, "src/prompt.ts"), "utf-8");
  check("the system prompt carries no Codex rule (guidance lives in the tool descriptions)",
    !/G14|codex_session|codex_progress|list_codex/.test(promptSrc));
  const peerSrc = readFileSync(join(ROOT, "src/codex-peer.ts"), "utf-8");
  check("the folded guidance is in the tool descriptions",
    /never guess/.test(peerSrc) && /before reporting a result/.test(peerSrc) && /when each report was updated/.test(peerSrc));
  check("the settings card shows the switch as default-off", /on: v\.codexPeer === true/.test(readFileSync(join(ROOT, "src/client.js"), "utf-8")));
  const rpcSrc = readFileSync(join(ROOT, "src/codex-rpc.ts"), "utf-8");
  check("ws is not a value import on the plugin's load path (a missing ws cannot take the bot down)",
    !/^import WebSocket from "ws"/m.test(rpcSrc) && /import\("ws"\)/.test(rpcSrc));
  const mcpSrc = readFileSync(join(ROOT, "src/mcp-server.ts"), "utf-8");
  check("clawbot-mcp: driving a DSH session is marked destructive + open-world (Codex asks first)",
    /const drives = \{[^}]*destructiveHint: true[^}]*openWorldHint: true/.test(mcpSrc) && /annotations: drives/.test(mcpSrc));
  check("clawbot-mcp: the WeChat notification is marked open-world", /const messages = \{[^}]*openWorldHint: true/.test(mcpSrc) && /annotations: messages/.test(mcpSrc));
}

// ------------------------------- 同一进程只留一个 clawbot 实例(2026-10-08)
// DSH 就地重载插件(改冷字段 / 热重载代码)时从来没调用过我们的卸载函数:10-07 改了两次设置,
// 三套微信长轮询同时在跑,每条消息被处理三遍,旧实例的「正在输入」永远停不下来。
{
  const { claimInstance } = await import(join(ROOT, "lib/instance-guard.js"));
  claimInstance(async () => {}).release(); // start from an empty slot
  const stopped = [];
  const first = claimInstance(async (reason) => { stopped.push(["first", reason]); });
  await first.ready;
  check("the first instance starts without waiting for anyone", stopped.length === 0 && first.isCurrent());
  let releaseThirdStop;
  const slowStop = new Promise((resolve) => { releaseThirdStop = resolve; });
  const second = claimInstance(async (reason) => { stopped.push(["second", reason]); });
  check("a newer instance takes the slot at once", second.isCurrent() && !first.isCurrent());
  await second.ready;
  check("…and retires the older one before it may start", stopped.length === 1 && stopped[0][0] === "first"
    && stopped[0][1] === `superseded by instance #${second.id}`);
  const third = claimInstance(async () => { await slowStop; throw new Error("boom"); });
  const fourth = claimInstance(async () => {});
  let fourthReady = false;
  void fourth.ready.then(() => { fourthReady = true; });
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  check("the second one was retired too", stopped.length === 2 && stopped[1][0] === "second");
  check("a newer instance waits until the older one has actually stopped", fourthReady === false);
  releaseThirdStop();
  await fourth.ready;
  check("a stop that throws still lets the new instance start", fourthReady === true && third.id < fourth.id);
  third.release();
  check("releasing a slot you no longer hold changes nothing", fourth.isCurrent());
  fourth.release();
  const fifth = claimInstance(async () => {});
  await fifth.ready;
  check("after our own unload the next instance starts fresh", fifth.isCurrent());
  fifth.release();
  // An instance started by a version whose slot key carried the package name
  // (the dev name, or the public one) is retired too.
  const legacyStopped = [];
  for (const name of [["dsh", "plugin", "clawbot"].join("-"), "wechat-clawbot"]) {
    globalThis[Symbol.for(`${name}/active-instance`)] = { seq: 7, active: { id: 7, stop: async (reason) => { legacyStopped.push([name, reason]); } } };
  }
  const sixth = claimInstance(async () => {});
  await sixth.ready;
  check("an instance left under an old package-name key is retired as well",
    legacyStopped.length === 2 && legacyStopped.every(([, reason]) => reason === `superseded by instance #${sixth.id}`)
    && globalThis[Symbol.for("wechat-clawbot/active-instance")].active === undefined);
  sixth.release();
  const indexSrc = readFileSync(join(ROOT, "src/index.ts"), "utf-8");
  check("the monitor starts only after the older instance stopped, and only while current",
    /void claim\.ready\.then\(\(\) => \{\s*if \(claim\.isCurrent\(\)\) startMonitor\(\);/.test(indexSrc));
  check("a retired or unloaded instance never starts a monitor again", /if \(monitorTask \|\| superseded\) return;/.test(indexSrc));
  check("retiring stops the monitor, the Codex peer and the account watcher",
    /claimInstance\(async \(reason\) => \{\s*superseded = true;[\s\S]{0,200}watcher\.close\(\);\s*codexPeer\.close\(\);\s*await stopMonitor\(reason\);/.test(indexSrc));
  check("our own unload gives the slot up", /claim\.release\(\);/.test(indexSrc));
}

// ----------------------------- 连着发的几条一起回复(机主选的混合方式,参照 Claude Code)
// 先发图再打字时,bot 4 秒内就回了图(字一般 7 秒后才到),再单独回字。所以定下:图片马上处理、
// 不等;bot 还在第一次思考(没调工具、没发东西)时来了新消息,立刻打断重想(Claude Code 的 Ctrl+Enter);
// 已经在干活就等这一步做完再读(Claude Code 的回车);要发回复时先读完新消息。
{
  const { mayRestartTurn, shouldHoldReply, MAX_RESTARTS, MAX_HOLDS, TOGETHER_HINT, HOLD_MESSAGE } = await import(join(ROOT, "lib/coalesce.js"));
  const base = { wechatTurn: true, turnSender: "u1", sender: "u1", recorded: true, toolCalls: 0, restarts: 0 };
  check("still on its first thought: a newer message restarts the turn", mayRestartTurn(base));
  check("…only once the host has written the first message into the history (else it is lost)", !mayRestartTurn({ ...base, recorded: false }));
  check("once the bot has called a tool (work or a reply) it is steered in instead", !mayRestartTurn({ ...base, toolCalls: 1 }));
  check("a message from someone else never restarts the turn", !mayRestartTurn({ ...base, sender: "u2" }));
  check("reminder and web-UI turns are never restarted", !mayRestartTurn({ ...base, wechatTurn: false }));
  check("restarts are capped so a long burst still gets answered", !mayRestartTurn({ ...base, restarts: MAX_RESTARTS }));
  check("a reply waits while the recipient has a message the next step will read", shouldHoldReply({ unread: true, holds: 0 }));
  check("nothing unread: the reply goes out", !shouldHoldReply({ unread: false, holds: 0 }));
  check("holds are capped too", !shouldHoldReply({ unread: true, holds: MAX_HOLDS }));
  check("the hint asks for one answer; a held reply says not to resend it as is",
    /一次回复/.test(TOGETHER_HINT) && /别把这条原样重发/.test(HOLD_MESSAGE));
  const bridgeSrc = readFileSync(join(ROOT, "src/bridge.ts"), "utf-8");
  const toolSrc = readFileSync(join(ROOT, "src/tool.ts"), "utf-8");
  const cancelAt = bridgeSrc.indexOf("live.cancel({ kind: \"hook\"");
  const followAt = bridgeSrc.indexOf("live.followup(restart)");
  check("restart cancels with the inbox kept, as a plugin (hook) cancellation",
    cancelAt > 0 && /keepInbox: true/.test(bridgeSrc.slice(cancelAt, cancelAt + 200)));
  check("…and follows up only after cancelling (the other order leaves the message unwoken)", followAt > cancelAt);
  check("merge into a waiting message is tried before a restart",
    bridgeSrc.indexOf("this.mergeIntoWaitingTurn(live, sender, parts, text)") > 0
      && bridgeSrc.indexOf("this.mergeIntoWaitingTurn(live, sender, parts, text)") < bridgeSrc.indexOf("mayRestartTurn({"));
  check("the turn's message counts as recorded only when the host writes it, pinned to that turn and step",
    /event\.type === "user\/message" && this\.turnMessage !== undefined[\s\S]{0,120}=== this\.turnMessage\.id\)/.test(bridgeSrc)
      && /recordedAt: \{ turn: this\.hostTurn, step: this\.hostStep \}/.test(bridgeSrc)
      && /this\.turnMessage\.recordedAt\.turn === this\.hostTurn && this\.turnMessage\.recordedAt\.step === this\.hostStep/.test(bridgeSrc));
  check("no waiting for a caption any more", !/CaptionHold|mediaCaptionWaitMs|mediaOnly/.test(bridgeSrc)
    && !/mediaOnly/.test(readFileSync(join(ROOT, "src/inbound.ts"), "utf-8"))
    && !/mediaCaptionWaitMs/.test(readFileSync(join(ROOT, "src/config.ts"), "utf-8")));
  check("all three reply tools read before replying",
    (toolSrc.match(/if \(await bridge\.holdReply\(sender, exec\?\.signal\)\) return \{ ok: false, held: true, message: bridge\.holdMessage \};/g) ?? []).length === 2
      && /if \(recipient && await bridge\.holdReply\(recipient, exec\.signal\)\) return \{ ok: false, message: bridge\.holdMessage \};/.test(toolSrc));
  // Three: send_wechat_text once, send_wechat_file before and after finding the session's folder.
  check("…and send nothing once the turn has been stopped while they waited",
    (toolSrc.match(/if \(exec\?\.signal\?\.aborted\) return \{ ok: false, message: "这一轮已经停止/g) ?? []).length === 3
      && /if \(exec\.signal\?\.aborted\) return \{ ok: false, message: "这一轮已经停止，没有提问。" \};/.test(toolSrc));
  check("unread = waiting for the next step (a message queued for a later turn does not hold a reply)",
    /const waiting = new Set<string>\(\(inbox\?\.nextStep \?\? \[\]\)\.map\(\(m\) => m\.id\)\);/.test(bridgeSrc));
  // A desktop message waiting in the queue (the desktop pet) keeps a turn of its own.
  check("queued messages from one sender go into one turn",
    /while \(this\.queue\.length > 0 && this\.queue\[0\]\.sender === first\.sender && !first\.desktop && !this\.queue\[0\]\.desktop\) batch\.push/.test(bridgeSrc));
  // The host behaviour this relies on, read from dsh-agent-loop / dsh-agent.
  const loopPath = join(NPX, "@deepseek-ai/dsh-agent-loop/lib/index.js");
  const loopSrc = existsSync(loopPath) ? readFileSync(loopPath, "utf-8") : "";
  check("host: a wake after an abort opens the next turn (cancel → followup restarts)",
    /wakingAfterAbort/.test(loopSrc) && /keepInbox/.test(loopSrc) && /wakeRequested = true/.test(loopSrc));
  check("host: a claimed message is written into the history only when its step starts (why a restart waits)",
    /this\.inbox\.claim\(target, position\.turn\)/.test(loopSrc) && /if \(firstAttempt\) for \(const message of decision\.messages\)/.test(loopSrc));
  check("host: steer goes to the next step, and a step boundary takes every steered message at once",
    /steer\(input\) \{\s*this\.send\(input, "next-step", true\);/.test(loopSrc)
      && /const claimed = this\.mutate\("next-step", 0, this\.nextStep\.length, \[\], false\);/.test(loopSrc));
  check("host: a turn goes on while steered input waits (it does not end with it unread)",
    /if \(turnEnds && this\.inbox\.nextStep\.length === 0\) break;/.test(loopSrc));
  const agentTypesPath = join(NPX, "@deepseek-ai/dsh-agent/lib/types/runtime-types.d.ts");
  const agentTypes = existsSync(agentTypesPath) ? readFileSync(agentTypesPath, "utf-8") : "";
  check("host: agents expose the inbox (nextStep, replace)",
    /readonly inbox: Inbox;/.test(agentTypes) && /readonly nextStep: readonly UserMessage\[\];/.test(agentTypes)
      && /replace\(messageId: MessageId, newMessage: UserMessage\): boolean;/.test(agentTypes));
}

// ------------------------- 同一套路由,接一个照宿主语义写的假 agent 整条跑一遍
// 宿主 0.2.0 的 agent-loop:一轮开始就把消息从 inbox 里取走,到这一步真正开始才写进历史;steer 进 next-step,
// 下一步开始时连同其他 steer 一起取走;cancel 中止当前活动,中止后再 wake 的消息排到下一轮并被记住;whenIdle
// 跟到接替的那一轮;维护任务(压缩)期间 wake 进来的消息先等着。假 agent 的「回复」走真 bridge 的 holdReply。
{
  const { WechatBridge } = await import(join(ROOT, "lib/bridge.js"));
  const { Backlog } = await import(join(ROOT, "lib/backlog.js"));
  const { setLogLevel } = await import(join(ROOT, "lib/ilink/util/logger.js"));
  const { DEFAULT_CONFIG } = await import(join(ROOT, "lib/config.js"));
  const { TOGETHER_HINT, MAX_HOLDS, MAX_RESTARTS } = await import(join(ROOT, "lib/coalesce.js"));
  setLogLevel("error");
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const abortableSleep = (ms, signal) => new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  // The note a message from someone other than the owner carries (audit C5) is read by the model, not repeated.
  const textOf = (m) => m.content.filter((b) => b.type === "text").map((b) => b.text.replace(/^\[微信消息 [^\]]*\] /, "").replace(/\n（这条来自白名单里的别人[^）]*）/, "")).join(" ");

  class HostLikeAgent {
    constructor(bridge, sessionId, { recordDelayMs = 5, thinkMs = 80, workMs = 0, sender = "u1", failAfterWork = false, textOnlyFirstStep = false } = {}) {
      Object.assign(this, { bridge, sessionId, recordDelayMs, thinkMs, workMs, sender, failAfterWork, textOnlyFirstStep });
      this.turnNo = 0;
      this.failNext = false;
      this.phase = { kind: "idle" };
      this.lists = { "next-turn": [], "next-step": [] };
      this.activityDone = Promise.resolve();
      this.recorded = [];
      this.replies = [];
      this.unread = [];
      this.held = 0;
      this.aborts = 0;
      this.sentTo = [];
      this.onReply = undefined;
      const lists = this.lists;
      this.inbox = {
        get nextStep() { return lists["next-step"]; },
        get nextTurn() { return lists["next-turn"]; },
        replace(id, message) {
          for (const list of Object.values(lists)) {
            const i = list.findIndex((m) => m.id === id);
            if (i >= 0) { list[i] = message; return true; }
          }
          return false;
        },
        remove(id) {
          for (const list of Object.values(lists)) {
            const i = list.findIndex((m) => m.id === id);
            if (i >= 0) { list.splice(i, 1); return true; }
          }
          return false;
        },
      };
    }
    get status() { return this.phase.kind === "running" ? "running" : "idle"; }
    get hasPending() { return this.lists["next-turn"].length + this.lists["next-step"].length > 0; }
    emit(type, data) { this.bridge.onSessionEvent({ id: this.sessionId }, { type, data, seq: 0 }); }
    followup(m) { this.send(m, "next-turn", true); }
    steer(m) { this.send(m, "next-step", true); }
    inject(m) { this.send(m, "next-step", false); }
    send(m, target, wake) {
      const afterAbort = wake && this.phase.kind === "running" && this.phase.abort.signal.aborted;
      this.lists[afterAbort ? "next-turn" : target].push(m);
      if (wake) this.wakeDriver(afterAbort);
    }
    cancel(cause, opts = {}) {
      if (!opts.keepInbox) {
        this.lists["next-turn"].length = 0;
        this.lists["next-step"].length = 0;
        if (this.phase.kind !== "idle") this.phase.wakeRequested = false;
      }
      if (this.phase.kind !== "idle") this.phase.abort.abort(cause);
    }
    wakeDriver(afterAbort = false) {
      if (this.phase.kind !== "idle") {
        if (this.phase.kind === "maintenance" || afterAbort) this.phase.wakeRequested = true;
        return;
      }
      const driver = Promise.withResolvers();
      this.activityDone = driver.promise;
      this.phase = { kind: "running", abort: new AbortController(), wakeRequested: false };
      this.kick().then(driver.resolve, driver.reject);
    }
    async whenIdle() { let a; do await (a = this.activityDone); while (a !== this.activityDone); }
    /** A between-turn task (compaction) holding the agent for `ms`. */
    maintain(ms) {
      const done = Promise.withResolvers();
      const phase = { kind: "maintenance", abort: new AbortController(), wakeRequested: false };
      this.phase = phase;
      this.activityDone = done.promise;
      setTimeout(() => {
        this.phase = { kind: "idle" };
        if (phase.wakeRequested && this.hasPending) this.wakeDriver();
        done.resolve();
      }, ms);
    }
    async kick() {
      try { while (await this.turn()); } catch { /* contained, like the host */ } finally {
        const { wakeRequested } = this.phase;
        this.phase = { kind: "idle" };
        if (wakeRequested && this.hasPending) this.wakeDriver();
      }
    }
    async turn() {
      const phase = this.phase;
      const { signal } = phase.abort;
      signal.throwIfAborted();
      const turnNo = ++this.turnNo;
      this.emit("turn/start", { turn: turnNo });
      let claimed = [...this.lists["next-step"].splice(0), ...this.lists["next-turn"].splice(0, 1)];
      let worked = false;
      let step = 0;
      try {
        while (true) {
          step += 1;
          this.emit("step/start", { turn: turnNo, step });
          await abortableSleep(this.recordDelayMs, signal); // pre-step hooks, request preparation
          for (const m of claimed) { this.recorded.push(textOf(m)); this.unread.push(textOf(m)); this.emit("user/message", m); }
          await abortableSleep(this.thinkMs, signal); // the model's request
          if (this.failNext) { this.failNext = false; throw new Error("llm request failed"); }
          if (step === 1 && this.textOnlyFirstStep) {
            // The model answered in plain text, no tool call: the step ends, and
            // the host goes on only because steered input is waiting.
            if (this.lists["next-step"].length === 0) break;
          } else if (this.unread.length > 0 && this.workMs > 0 && !worked) {
            this.emit("tool/call", { name: "read" }); // work the model chose: it runs to the end
            await sleep(this.workMs);
            this.emit("tool/result", {});
            worked = true;
            if (this.failAfterWork) { this.failAfterWork = false; throw new Error("llm request failed"); }
          } else if (this.unread.length > 0) {
            this.emit("tool/call", { name: "send_wechat_text" });
            const to = this.bridge.activeSender ?? this.sender; // how the reply tools address it
            if (await this.bridge.holdReply(to)) {
              this.held += 1; // not sent; the next step reads what came in
            } else {
              const text = this.unread.splice(0).join(" + ");
              this.replies.push(text);
              this.sentTo.push({ to, text });
              this.bridge.noteAnswered(); // what send_wechat_text's sendTextTo does
              this.onReply?.(text);
            }
            this.emit("tool/result", {});
          } else if (this.lists["next-step"].length === 0) break;
          claimed = this.lists["next-step"].splice(0);
        }
      } catch (error) {
        if (signal.aborted) this.aborts += 1;
        this.emit("turn/end", {});
        throw error;
      }
      this.emit("turn/end", {});
      if (!this.hasPending) return false;
      phase.abort = new AbortController();
      phase.wakeRequested = false;
      return true;
    }
  }

  const setup = (agentOpts, { sendText = async () => {}, backlog } = {}) => {
    const config = { ...DEFAULT_CONFIG, sessionId: "sim-wechat", autoMemory: false, idleCompaction: false };
    let agent;
    const deps = { getAccount: () => null, getContextToken: () => "", pending: { hasFor: () => false, size: 0, popFor: () => undefined }, backlog };
    const bridge = new WechatBridge({ agents: { get: () => agent } }, config, sendText, deps);
    agent = new HostLikeAgent(bridge, "sim-wechat", agentOpts);
    bridge.ensureAgent = async () => agent;
    const settle = async () => {
      for (let i = 0; i < 400; i++) {
        await sleep(10);
        if (agent.phase.kind === "idle" && bridge.worker === null) return;
      }
    };
    const say = (text, sender = "u1") => bridge.enqueueMessage(sender, text, undefined);
    return { bridge, agent, settle, say };
  };
  const show = (a) => JSON.stringify({ replies: a.replies, recorded: a.recorded, held: a.held, aborts: a.aborts });
  const covers = (reply, ...parts) => reply !== undefined && parts.every((p) => reply.includes(p));

  {
    const { agent, settle, say, bridge } = setup();
    await say("[图1]");
    await sleep(40);
    await say("这是什么");
    await settle();
    check("flow: a photo is taken up at once; its text arrives during the first thought → restarted, one reply",
      agent.replies.length === 1 && covers(agent.replies[0], "图1", "这是什么") && agent.aborts === 1 && agent.held === 0, show(agent));
    check("flow: …and the text is marked to be answered together", agent.recorded.some((t) => /这是什么/.test(t) && t.includes(TOGETHER_HINT)), show(agent));
    await bridge.dispose();
  }
  {
    const { agent, settle, say, bridge } = setup();
    const t0 = Date.now();
    await say("[图1]");
    await settle();
    check("flow: a lone photo is answered without waiting for a caption",
      agent.replies.length === 1 && agent.aborts === 0 && Date.now() - t0 < 600, show(agent));
    await bridge.dispose();
  }
  {
    const { agent, settle, say, bridge } = setup({ recordDelayMs: 60 });
    await say("问题一");
    await sleep(20);
    await say("补充二");
    await settle();
    check("flow: a message before the host recorded the first → no cancel (nothing lost), read before the reply",
      agent.aborts === 0 && agent.held === 1 && agent.replies.length === 1 && covers(agent.replies[0], "问题一", "补充二"), show(agent));
    await bridge.dispose();
  }
  {
    const { agent, settle, say, bridge } = setup();
    await say("问题一");
    await sleep(40);
    void say("补充二");
    void say("补充三");
    await settle();
    check("flow: two arriving together during the first thought → one restart, merged, one reply covering all",
      agent.aborts === 1 && agent.replies.length === 1 && covers(agent.replies[0], "问题一", "补充二", "补充三"), show(agent));
    check("flow: …with the hint once", agent.recorded.join(" ").split("一次回复").length === 2, show(agent));
    await bridge.dispose();
  }
  {
    const { agent, settle, say, bridge } = setup();
    agent.maintain(150);
    await say("问题一");
    await sleep(40);
    await say("补充二");
    await settle();
    check("flow: compaction holding the agent → the next message merges into the waiting one, one reply",
      agent.aborts === 0 && agent.replies.length === 1 && agent.recorded.length === 1 && covers(agent.replies[0], "问题一", "补充二"), show(agent));
    await bridge.dispose();
  }
  {
    const { agent, settle, say, bridge } = setup({ workMs: 120 });
    await say("[文件 report.pdf]");
    await sleep(110);
    await say("帮我看看第三页");
    await settle();
    check("flow: a message while the bot's own work runs is not cut short: read after that tool, one reply",
      agent.aborts === 0 && agent.replies.length === 1 && covers(agent.replies[0], "report.pdf", "第三页"), show(agent));
    await bridge.dispose();
  }
  {
    const { agent, settle, say, bridge } = setup({ workMs: 40, thinkMs: 80 });
    await say("[文件 report.pdf]");
    await sleep(150);
    await say("还有第五页");
    await settle();
    check("flow: after the work, while the bot is thinking up its reply → read before replying, one reply",
      agent.aborts === 0 && agent.held === 1 && agent.replies.length === 1 && covers(agent.replies[0], "report.pdf", "第五页"), show(agent));
    await bridge.dispose();
  }
  {
    const { agent, settle, say, bridge } = setup({ thinkMs: 60 });
    await say("问题一");
    await sleep(100);
    await say("补充二");
    await settle();
    check("flow: after the bot has replied, a newer message is a follow-up: no hint, its own reply",
      agent.aborts === 0 && agent.replies.length === 2 && covers(agent.replies[0], "问题一") && covers(agent.replies[1], "补充二")
        && !agent.recorded.some((t) => t.includes(TOGETHER_HINT)), show(agent));
    await bridge.dispose();
  }
  {
    const { agent, settle, say, bridge } = setup();
    await say("[图1]");
    await sleep(25);
    await say("[图2]");
    await sleep(25);
    await say("[图3]");
    await sleep(25);
    await say("这三张哪张好");
    await settle();
    check("flow: three photos then the text → one reply covering all four",
      agent.replies.length === 1 && covers(agent.replies[0], "图1", "图2", "图3", "哪张好"), show(agent));
    await bridge.dispose();
  }
  {
    const { agent, settle, say, bridge } = setup({ thinkMs: 50 });
    await say("一");
    for (const t of ["二", "三", "四", "五", "六", "七"]) { await sleep(30); await say(t); }
    await settle();
    check(`flow: someone who keeps typing still gets answered (≤${MAX_RESTARTS} restarts, ≤${MAX_HOLDS} holds); nothing lost`,
      agent.aborts <= MAX_RESTARTS && agent.held <= MAX_HOLDS && agent.replies.length >= 1
        && covers(agent.replies.join(" | "), "一", "二", "三", "四", "五", "六", "七"), show(agent));
    await bridge.dispose();
  }
  {
    const { agent, settle, say, bridge } = setup();
    await say("我的消息", "u1");
    await sleep(20);
    await say("别人的消息", "u2");
    await settle();
    check("flow: another sender's message waits for its own turn: each answer goes to the right person, nothing held",
      agent.aborts === 0 && agent.held === 0 && JSON.stringify(agent.sentTo) === JSON.stringify([{ to: "u1", text: "我的消息" }, { to: "u2", text: "别人的消息" }]),
      JSON.stringify(agent.sentTo));
    await bridge.dispose();
  }
  {
    const { agent, settle, say, bridge } = setup({ thinkMs: 60 });
    await say("看看这个");
    bridge.noteIncoming("u1", 1); // the photo reached clawbot and is still downloading
    await sleep(150); // the bot has thought it over and wants to reply meanwhile
    await say("[图1]");
    bridge.noteIncoming("u1", -1);
    await settle();
    check("flow: text, then a photo still downloading when the bot wants to reply → it waits for the photo, one reply",
      agent.replies.length === 1 && covers(agent.replies[0], "看看这个", "图1") && agent.held === 1, show(agent));
    await bridge.dispose();
  }
  {
    const { agent, settle, say, bridge } = setup({ workMs: 120, failAfterWork: true });
    await say("[文件 report.pdf]");
    await sleep(140); // the bot is already reading the file (its first tool) when this arrives
    await say("帮我看看第三页");
    await settle();
    check("flow: a turn that fails with a steered message still unread → that message is answered next, not left behind",
      agent.aborts === 0 && agent.lists["next-step"].length === 0 && covers(agent.replies.join(" | "), "第三页"), show(agent));
    await bridge.dispose();
  }
  {
    // Timeline (thinkMs 120): the worker's turn records 问题一 at 5 ms, replies at ~125, its closing
    // step thinks until ~250; the reminder turn then records at ~255 and thinks until ~375.
    const { agent, settle, say, bridge } = setup({ thinkMs: 120 });
    await say("问题一");
    await sleep(40);
    const { createUserMessage } = await import(join(NPX, "@deepseek-ai/dsh-llm/lib/index.js")).catch(() => ({}));
    const reminder = createUserMessage
      ? createUserMessage({ content: [{ type: "text", text: "提醒：10 点去取快递" }], source: { kind: "schedule" } })
      : { id: "rem-1", role: "user", content: [{ type: "text", text: "提醒：10 点去取快递" }], source: { kind: "schedule" } };
    agent.followup(reminder); // dsh-schedule follows up while the worker's turn runs: the host runs it next, same driver
    await sleep(270); // ~310 ms: the reminder turn is on its first thought
    await say("谢谢");
    await settle();
    check("flow: a reminder the host runs next in the worker's driver is never cancelled by a newer message",
      agent.aborts === 0 && agent.recorded.some((t) => /取快递/.test(t)) && covers(agent.replies.join(" | "), "取快递", "谢谢"), show(agent));
    await bridge.dispose();
  }
  {
    const { agent, settle, say, bridge } = setup({ recordDelayMs: 60, textOnlyFirstStep: true });
    await say("问题一");
    await sleep(20);
    await say("补充二"); // inside step 1's claim window: steered
    await sleep(140); // step 1 ended with no tool call; step 2 has claimed 补充二 but not recorded it yet
    await say("补充三");
    await settle();
    check("flow: no restart while a later step holds a claimed message (nothing lost)",
      agent.aborts === 0 && covers(agent.recorded.join(" "), "问题一", "补充二", "补充三") && covers(agent.replies.join(" | "), "问题一", "补充二", "补充三"), show(agent));
    await bridge.dispose();
  }
  {
    const { bridge } = setup();
    bridge.noteIncoming("u1", 1);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 50);
    const t0 = Date.now();
    const held = await bridge.holdReply("u1", stop.signal);
    check("flow: a reply waiting for a download stops waiting the moment the turn is stopped", held === false && Date.now() - t0 < 1_000);
    bridge.noteIncoming("u1", -1);
    await bridge.dispose();
  }
  {
    const { agent, settle, say, bridge } = setup({ thinkMs: 80 });
    agent.failNext = true;
    agent.followup({ id: "web-1", role: "user", content: [{ type: "text", text: "网页上的问题" }], source: { kind: "user" } }); // a web turn the worker does not drive
    await sleep(40);
    await say("微信里补一句");
    await settle();
    await sleep(100);
    await settle();
    check("flow: a web or reminder turn that fails with a WeChat message unread → that message is still answered",
      agent.aborts === 0 && covers(agent.replies.join(" | "), "微信里补一句"), show(agent));
    await bridge.dispose();
  }
  {
    // A reminder while WeChat will not let the bot write first; the owner writes again later.
    const sent = [];
    let windowOpen = false;
    const sendText = async (_to, text) => {
      if (!windowOpen) throw new Error("sendMessage ret=-2 errmsg=prepare failed");
      sent.push(text);
    };
    const dir = join(tmpdir(), `clawbot-flow-backlog-${process.pid}`);
    rmSync(dir, { recursive: true, force: true });
    const backlog = new Backlog(join(dir, "backlog.json"));
    const { agent, settle, say, bridge } = setup({}, { sendText, backlog });
    agent.onReply = (text) => bridge.sendTextTo("u1", `回复：${text}`);
    bridge.sendTextTo("u1", "记得 10 点去取快递。");
    bridge.sendTextTo("u1", "要回答的问题？", { uncapped: true, transient: true });
    await sleep(30);
    check("flow: a reminder WeChat refused is kept (a transient question is not)",
      backlog.peek("u1").length === 1 && backlog.peek("u1")[0].text === "记得 10 点去取快递。" && sent.length === 0);
    bridge.onSessionEvent({ id: "sim-wechat" }, { type: "turn/end", data: {}, seq: 0 });
    await sleep(30);
    check("flow: nothing is retried before they write again", sent.length === 0 && backlog.peek("u1").length === 1);
    windowOpen = true;
    await say("早");
    await settle();
    await sleep(50);
    check("flow: they write again → the reply first, then one digest with the kept reminder and when it was due",
      sent.length === 2 && sent[0].startsWith("回复：") && sent[1].startsWith("有 1 条消息当时没能发出")
        && /〔\d\d-\d\d 周. \d\d:\d\d〕\n记得 10 点去取快递。/.test(sent[1]), JSON.stringify(sent));
    check("flow: delivered → the backlog is empty, and the bot is told what went out late",
      backlog.peek("u1").length === 0 && agent.lists["next-step"].some((m) => /\[补发\]/.test(textOf(m))));
    await bridge.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
  setLogLevel("info");
}

// ------------------------- 微信不让 bot 先开口时,消息先存着,对方下次发消息、回复完之后合并补发
// 2026-10-12:iLink 只在对方最后一条消息之后约 24 小时内让 bot 主动发(日志:失败全在 24.8–53 小时,
// 成功的提醒全在 20.5 小时以内)。以前 send_wechat_text 先说「已发送」,真发失败只进日志,提醒等于丢了。
{
  const bl = await import(join(ROOT, "lib/backlog.js"));
  check("closed window: ret=-2 with or without errmsg",
    bl.isSendWindowClosed(new Error("sendMessage ret=-2 errmsg=prepare failed"))
      && bl.isSendWindowClosed("sendMessage ret=-2 errmsg=(empty); context_token was included …")
      && !bl.isSendWindowClosed(new Error("sendMessage ret=-14 errmsg=session expired"))
      && !bl.isSendWindowClosed(new Error("CDN upload server error: 500")));
  check("due time reads like 10-13 周一 09:00", /^\d\d-\d\d 周[日一二三四五六] \d\d:\d\d$/.test(bl.dueStamp(new Date())));
  check("one sentence: the first line, without its trailing colon",
    bl.oneSentence("【clawbot】已部署到本机（还没发布）：\n1. 先发图再打字…") === "【clawbot】已部署到本机（还没发布）");
  check("one sentence: cut at the first sentence end", bl.oneSentence("全部测试通过。顺带修了两个问题。") === "全部测试通过。");
  check("one sentence: a long line is capped with …", bl.oneSentence("很".repeat(200), 60).length === 60 && bl.oneSentence("很".repeat(200), 60).endsWith("…"));
  const at = (iso) => new Date(iso).toISOString();
  const items = [
    { id: "b", kind: "notice", at: at("2026-10-13T20:40:00Z"), source: "Claude", summary: "连发合并已部署到本机。" },
    { id: "a", kind: "text", at: at("2026-10-13T13:00:00Z"), text: "记得 10 点去取快递。" },
    { id: "c", kind: "file", at: at("2026-10-14T13:00:00Z"), path: "/tmp/x/photo.png", caption: "今天拍的照片" },
    { id: "d", kind: "file", at: at("2026-10-14T13:05:00Z"), path: "/tmp/x/report.pdf", caption: "季度报告" },
  ];
  const digest = bl.formatDigest(items, { fileExists: (p) => p.endsWith(".png") });
  const one = digest.join("\n\n");
  check("digest: one message, the reason first, the owner's chosen wording",
    digest.length === 1 && one.startsWith("有 4 条消息当时没能发出（微信不允许 bot 在你一段时间没说话时主动发消息），按原定时间补上："));
  check("digest: items in time order, each with when it was due",
    one.indexOf("取快递") < one.indexOf("连发合并") && one.indexOf("连发合并") < one.indexOf("photo.png")
      && (one.match(/〔\d\d-\d\d 周. \d\d:\d\d〕/g) ?? []).length === 4);
  check("digest: a text entry is its due time, then the text on the next line", /〔[^〕]+〕\n记得 10 点去取快递。/.test(one));
  check("digest: a notification keeps who sent it and one sentence", /〔[^〕]+〕Claude 的通知\n连发合并已部署到本机。/.test(one));
  check("digest: files say they follow, or that they are gone",
    /图片 photo\.png（随后补发）/.test(one) && /文件 report\.pdf（文件已经不在了，没法补发）/.test(one));
  check("digest: a file that follows carries its own caption; a gone file's caption is kept in the digest",
    !one.includes("今天拍的照片") && /文件 report\.pdf（文件已经不在了，没法补发）\n季度报告/.test(one));
  const long = Array.from({ length: 6 }, (_, i) => ({ id: String(i), kind: "text", at: at(`2026-10-1${i}T13:00:00Z`), text: "字".repeat(300) }));
  const parts = bl.formatDigest(long, { fileExists: () => true, maxChars: 800 });
  check("digest: a long one splits between entries, the header only once",
    parts.length > 1 && parts.every((p) => p.length <= 800) && parts.filter((p) => p.startsWith("有 6 条")).length === 1
      && parts.join("").split("字".repeat(300)).length === 7);
  check("digest: a file an earlier digest announced is not announced again",
    bl.digestChunks([{ id: "f", kind: "file", at: at("2026-10-13T13:00:00Z"), path: "/tmp/x/a.png", announced: true }], { fileExists: () => true }).length === 0);
  const chunks = bl.digestChunks(long, { fileExists: () => true, maxChars: 800 });
  check("digest: each part knows which items it carries (forgotten as it goes out)",
    chunks.length === parts.length && chunks.flatMap((c) => c.ids).join() === long.map((i) => i.id).join());
  const dir = join(tmpdir(), `clawbot-backlog-${process.pid}`);
  rmSync(dir, { recursive: true, force: true });
  const file = join(dir, "backlog.json");
  const store = new bl.Backlog(file);
  const kept = store.add("u1", { kind: "text", at: at("2026-10-13T13:00:00Z"), text: "一" });
  store.add("u1", { kind: "text", at: at("2026-10-13T14:00:00Z"), text: "二" });
  store.add("u2", { kind: "text", at: at("2026-10-13T15:00:00Z"), text: "别人的" });
  check("backlog: kept per recipient, oldest first, on disk with mode 0600",
    store.peek("u1").map((i) => i.text).join() === "一,二" && new bl.Backlog(file).peek("u2").length === 1
      && (statSync(file).mode & 0o777) === 0o600);
  store.remove("u1", [kept.id]);
  check("backlog: removing by id leaves what came in meanwhile", store.peek("u1").map((i) => i.text).join() === "二");
  for (let i = 0; i < bl.BACKLOG_LIMIT + 5; i++) store.add("u3", { kind: "text", at: at("2026-10-13T13:00:00Z"), text: String(i) });
  check("backlog: capped, dropping the oldest", store.peek("u3").length === bl.BACKLOG_LIMIT && store.peek("u3")[0].text === "5");
  rmSync(dir, { recursive: true, force: true });
  const bridgeSrc = readFileSync(join(ROOT, "src/bridge.ts"), "utf-8");
  check("a reply that did not go out is kept whatever stopped it (audit A6); a question or upload notice is not, nor a text WeChat refused as such",
    /const refused = refusedMessage\(err\);\s*if \(!opts\?\.transient && !refused\) \{\s*const why = keepWhy\(err\);\s*if \(this\.keep\(sender, \{ kind: "text", at: due, text, why \}, origin\) !== undefined\)/.test(bridgeSrc)
      && /this\.sendTextTo\(sender, question, \{ uncapped: true, transient: true \}\)/.test(bridgeSrc)
      && /bridge\.sendTextTo\(sender, label, \{ transient: true \}\)/.test(readFileSync(join(ROOT, "src/tool.ts"), "utf-8")));
  check("what WeChat's window kept goes out only after they wrote again, and after the reply",
    /return trigger === "reply" && Date\.parse\(item\.keptAt \?\? item\.at\) <= wrote;/.test(bridgeSrc)
      && /this\.typing\.stop\(\);\s*this\.idleCompact\.noteIdle\(\);\s*\/\/ Answered[^\n]*\n\s*this\.deliverBacklog\(first\.sender\);/.test(bridgeSrc));
  const toolSrc = readFileSync(join(ROOT, "src/tool.ts"), "utf-8");
  check("send_wechat_file keeps a file that did not go out for a passing reason and tells the model not to retry",
    /if \(!upload\.permanent\) \{[\s\S]{0,400}bridge\.keepFile\(sender, \{ path: resolved, caption, original \}, why\)[\s\S]{0,400}不用重试/.test(toolSrc));
  const notifySrc = readFileSync(join(ROOT, "src/owner-notify.ts"), "utf-8");
  check("an MCP notification that did not go out is kept as one sentence and reported as deferred (any reason, audit A6)",
    /if \(deps\.backlog === undefined\) throw err;\s*const why = keepWhy\(err\);/.test(notifySrc)
      && /kind: "notice"/.test(notifySrc) && /deferred: true/.test(notifySrc)
      && /await notifyOwner\(ctx, deps,/.test(readFileSync(join(ROOT, "src/mcp-route.ts"), "utf-8")));
}

// ------------------------- 补发的几处边界(2026-10-12 审查):一次只补发一份;文件失败分「永远不行」和「下次再试」
{
  const { WechatBridge } = await import(join(ROOT, "lib/bridge.js"));
  const { Backlog, FILE_ATTEMPTS } = await import(join(ROOT, "lib/backlog.js"));
  const { setLogLevel } = await import(join(ROOT, "lib/ilink/util/logger.js"));
  const { DEFAULT_CONFIG } = await import(join(ROOT, "lib/config.js"));
  setLogLevel("error");
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const dir = join(tmpdir(), `clawbot-backlog-edges-${process.pid}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const photo = join(dir, "photo.png");
  writeFileSync(photo, "png");
  const make = ({ sendText, sendFile }) => {
    const backlog = new Backlog(join(dir, `backlog-${Math.random().toString(36).slice(2)}.json`));
    const injected = [];
    const agent = { inbox: { nextStep: [], nextTurn: [] }, inject: (m) => injected.push(m), status: "idle" };
    const config = { ...DEFAULT_CONFIG, sessionId: "sim-wechat", autoMemory: false, idleCompaction: false };
    const deps = { getAccount: () => null, getContextToken: () => "", pending: { hasFor: () => false, size: 0, popFor: () => undefined }, backlog, sendFile };
    const bridge = new WechatBridge({ agents: { get: () => agent } }, config, sendText, deps);
    return { bridge, backlog, injected };
  };
  const past = new Date(Date.now() - 60_000).toISOString();
  {
    const sent = [];
    const { bridge, backlog } = make({ sendText: async (_to, t) => { await sleep(40); sent.push(t); } });
    backlog.add("u1", { kind: "text", at: past, text: "一" });
    bridge.lastInbound.set("u1", Date.now());
    bridge.deliverBacklog("u1");
    bridge.deliverBacklog("u1");
    await sleep(150);
    check("backlog: two triggers while one delivery runs → the digest goes out once", sent.length === 1 && backlog.peek("u1").length === 0, JSON.stringify(sent));
    await bridge.dispose();
  }
  {
    let calls = 0;
    const sent = [];
    const { bridge, backlog, injected } = make({
      sendText: async (_to, t) => { sent.push(t); },
      sendFile: async () => { calls += 1; return { ok: false, windowClosed: false, permanent: false, message: "CDN upload server error: 500" }; },
    });
    backlog.add("u1", { kind: "file", at: past, path: photo });
    for (let i = 0; i < FILE_ATTEMPTS; i++) {
      bridge.lastInbound.set("u1", Date.now() + i);
      bridge.deliverBacklog("u1");
      await sleep(30);
      if (i === 0) check("backlog: a file that fails for a passing reason is kept for the next message, marked as announced",
        backlog.peek("u1").length === 1 && backlog.peek("u1")[0].attempts === 1 && backlog.peek("u1")[0].announced === true);
    }
    const digests = sent.filter((t) => t.startsWith("有 "));
    check("backlog: a retried file is announced once, not in a new digest every time", digests.length === 1, JSON.stringify(sent));
    check(`backlog: …given up after ${FILE_ATTEMPTS} tries with one line to the user and a note to the bot`,
      calls === FILE_ATTEMPTS && backlog.peek("u1").length === 0
        && sent.some((t) => /图片 photo\.png 补发了 3 次都没发出去，没能补发。/.test(t))
        && injected.length === 1 && /没能补发/.test(JSON.stringify(injected[0].content)), JSON.stringify(sent));
    await bridge.dispose();
  }
  {
    const { bridge, backlog } = make({
      sendText: async () => {},
      sendFile: async () => ({ ok: false, windowClosed: false, permanent: true, message: "too big" }),
    });
    backlog.add("u1", { kind: "file", at: past, path: photo });
    bridge.lastInbound.set("u1", Date.now());
    bridge.deliverBacklog("u1");
    await sleep(30);
    check("backlog: a file WeChat will never take (over the CDN ceiling) is dropped at once", backlog.peek("u1").length === 0);
    await bridge.dispose();
  }
  {
    const sent = [];
    const { bridge, backlog } = make({ sendText: async (_to, t) => { sent.push(t); } });
    backlog.add("u1", { kind: "text", at: new Date().toISOString(), text: "一" });
    bridge.lastInbound.set("u1", Date.now() - 120_000);
    bridge.deliverBacklog("u1");
    await sleep(30);
    check("backlog: nothing is sent unless they wrote after the last refusal", sent.length === 0 && backlog.peek("u1").length === 1);
    await bridge.dispose();
  }
  {
    const sent = [];
    const { bridge, backlog } = make({ sendText: async (_to, t) => { sent.push(t); } });
    backlog.add("u1", { kind: "text", at: past, text: "一" });
    bridge.lastInbound.set("u1", Date.now());
    await bridge.dispose();
    bridge.deliverBacklog("u1");
    await sleep(30);
    check("backlog: a disposed (superseded) bridge leaves the delivery to the new one", sent.length === 0 && backlog.peek("u1").length === 1);
  }
  const bridgeSrc = readFileSync(join(ROOT, "src/bridge.ts"), "utf-8");
  const { occurrenceAt } = await import(join(ROOT, "lib/backlog.js"));
  check("backlog: a reminder's own due time is read from dsh-schedule's message (even if it fired late)",
    occurrenceAt("[SCHEDULE REMINDER]\nThis is a scheduled message from the user\noccurrence_at: 2026-10-06T17:30:00.000Z\nreminder_prompt_json: \"x\"") === "2026-10-06T17:30:00.000Z"
      && occurrenceAt("没有时间") === undefined && occurrenceAt("occurrence_at: 不是时间") === undefined);
  check("backlog: a refused reminder is stamped with that due time",
    /this\.reminderDueAt = occurrenceAt\(messageText\(event\.data\)\) \?\? new Date\(\)\.toISOString\(\);/.test(bridgeSrc) && /const due = this\.reminderDueAt \?\? new Date\(this\.deps\.now\?\.\(\) \?\? Date\.now\(\)\)\.toISOString\(\);/.test(bridgeSrc));
  check("backlog: a message counts as received once it reaches the bot (not while an image still downloads)",
    bridgeSrc.indexOf("this.lastInbound.set(sender, this.now());") > bridgeSrc.indexOf("const task: QueuedMessage = { sender, text, message, parts };"));
  check("backlog: after a reminder or web turn, unread messages are answered first, then the backlog goes out",
    /if \(senders\.length > 0\) this\.afterOtherTurn\(senders\);/.test(bridgeSrc) && /this\.requeueUnread\(live\);\s*if \(this\.queue\.length > 0\) \{\s*this\.runWorker\(\);/.test(bridgeSrc));
  check("backlog: detached work never leaves a rejection unhandled (DSH exits on one)",
    /void this\.sendKeptFiles\(to, items\)\s*\.catch\(/.test(bridgeSrc) && /\.catch\(\(err: unknown\) => logger\.warn\(`afterOtherTurn: /.test(bridgeSrc));
  rmSync(dir, { recursive: true, force: true });
  setLogLevel("info");
}

// ------------------------- bot 看得到 DSH 会话、DSH 会话能发微信(2026-10-13)
{
  const { setLogLevel } = await import(join(ROOT, "lib/ilink/util/logger.js"));
  setLogLevel("error");
  const ds = await import(join(ROOT, "lib/dsh-sessions.js"));
  const on = await import(join(ROOT, "lib/owner-notify.js"));
  const bl = await import(join(ROOT, "lib/backlog.js"));

  // A host with three conversations: the WeChat one, one running, one closed.
  const steered = [], followed = [], appended = [], woken = [];
  const mkAgent = (id, status, cwd) => ({
    status,
    session: { id, seq: 7, header: { cwd }, append: (type, msg) => appended.push({ id, type, msg }) },
    steer: (m) => steered.push({ id, m }),
    followup: (m) => followed.push({ id, m }),
  });
  const agents = new Map([
    ["wechat-main", mkAgent("wechat-main", "idle", "/work")],
    ["s-run-1111", mkAgent("s-run-1111", "running", "/work/plugin")],
  ]);
  const records = [
    { header: { id: "wechat-main", createdAt: 1, cwd: "/work" }, live: true, persisted: true },
    { header: { id: "s-run-1111", createdAt: 3, cwd: "/work/plugin" }, live: true, persisted: true },
    { header: { id: "s-old-2222", createdAt: 2, cwd: "/work/weather" }, live: false, persisted: true },
  ];
  const titles = { "wechat-main": "微信", "s-run-1111": "插件发布", "s-old-2222": "天气预报" };
  const services = {
    sessionQuery: {
      listSessions: async () => records,
      readTitleSnapshots: async (ids) => ids.map((id) => ({ status: "fulfilled", value: { title: { title: titles[id] } } })),
      readSurface: async (id) => ({ capturedThroughSeq: null, events: [
        { type: "user/message", seq: 1, time: Date.parse("2026-10-13T14:00:00Z"), data: { content: [{ type: "text", text: `问 ${id}` }] } },
        { type: "assistant/message", seq: 2, time: Date.parse("2026-10-13T14:01:00Z"), data: { message: { content: [{ type: "text", text: "答好了" }] } } },
      ] }),
    },
    sessionController: {
      resolveAgent: async (id) => {
        woken.push(String(id));
        const a = mkAgent(String(id), "idle", "/work/weather");
        agents.set(String(id), a);
        return { agent: a };
      },
    },
  };
  const globalTools = new Map();
  const rootCtx = {
    agents: { list: () => [...agents.values()], get: (id) => agents.get(String(id)) },
    get: (name) => services[name],
    tools: { register: (t) => globalTools.set(t.name, t) },
  };
  const botTools = new Map();
  ds.registerDshSessionTools({ tools: { register: (t) => botTools.set(t.name, t) } }, rootCtx, "wechat-main");
  check("the bot gets list/read/send for DSH conversations",
    ["list_dsh_sessions", "read_dsh_session", "send_to_dsh_session"].every((n) => botTools.has(n)));
  const listed = await botTools.get("list_dsh_sessions").execute({});
  check("the list covers every folder, running first, and leaves out the WeChat conversation",
    /2 个会话\(1 个正在运行\)/.test(listed.summary) && listed.summary.indexOf("插件发布") < listed.summary.indexOf("天气预报")
      && !listed.summary.includes("微信 —") && /weather/.test(listed.summary), listed.summary);
  const read = await botTools.get("read_dsh_session").execute({ session: "天气" });
  check("a conversation is found by title words and read as user/DSH lines",
    read.ok && /会话「天气预报」/.test(read.summary) && /用户:问 s-old-2222/.test(read.summary) && /DSH:答好了/.test(read.summary), read.summary);
  const sentRun = await botTools.get("send_to_dsh_session").execute({ session: "s-run", text: "用户在微信里说:继续" });
  check("a running conversation is steered", sentRun.ok && steered.length === 1 && steered[0].id === "s-run-1111", sentRun.summary);
  const sentOld = await botTools.get("send_to_dsh_session").execute({ session: "weather", text: "用户在微信里说:跑一下" });
  check("…a closed one is woken through the host's session controller, then followed up",
    sentOld.ok && woken.join() === "s-old-2222" && followed.length === 1 && /已唤醒/.test(sentOld.summary), sentOld.summary);
  check("…with a plugin source the WeChat listener does not forward", followed[0]?.m?.source?.kind === "plugin:clawbot-wechat",
    JSON.stringify(followed[0]?.m?.source));
  const ambiguous = await botTools.get("read_dsh_session").execute({ session: "s-" });
  check("an ambiguous name comes back with the candidates", !ambiguous.ok && /对上了 2 个会话/.test(ambiguous.summary), ambiguous.summary);

  // notify_wechat: global, refuses the WeChat conversation, names its sender, waits when WeChat refuses.
  const dir = join(tmpdir(), `clawbot-notify-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  const backlog = new bl.Backlog(join(dir, "backlog.json"));
  const sentTexts = [];
  let refuse = false;
  on.registerOwnerNotifyTool(rootCtx, {
    config: { sessionId: "wechat-main" },
    sendText: async (to, text) => {
      if (refuse) throw new Error("sendMessage ret=-2 errmsg=prepare failed");
      sentTexts.push({ to, text });
    },
    getAccount: () => ({ configured: true, userId: "owner@im.wechat" }),
    backlog,
  });
  const notify = globalTools.get("notify_wechat");
  check("notify_wechat is registered on the root context, so every DSH conversation gets it", notify !== undefined);
  const self = await notify.execute({ text: "hi" }, { agent: { session: { id: "wechat-main" } } });
  check("…the WeChat conversation itself is refused (it has send_wechat_text)", !self.ok && sentTexts.length === 0);
  const ok = await notify.execute({ text: "插件 2.0 打包好了" }, { agent: { session: { id: "s-run-1111" } } });
  check("…another conversation's message goes to the QR-linked owner only",
    ok.ok && sentTexts.length === 1 && sentTexts[0].to === "owner@im.wechat", ok.summary);
  check("…and the bot's history gets a copy naming the sending conversation",
    appended.some((a) => a.id === "wechat-main" && /\[DSH 会话「插件发布」发给用户的\] 插件 2\.0 打包好了/.test(a.msg.content?.[0]?.text ?? "")));
  // B7: WeChat shows Markdown as typed, so a notice loses its ** # and backticks (a masked address and a #3 stay).
  await notify.execute({ text: "## 结果\n**插件** 打包好了，跑 `npm test` 通过。\n```\nok\n```\n邮箱 a***@x.example，第 #3 条" },
    { agent: { session: { id: "s-run-1111" } } });
  check("…a notice goes out without Markdown marks (WeChat would show them as symbols)",
    sentTexts.at(-1)?.text === "结果\n插件 打包好了，跑 npm test 通过。\nok\n邮箱 a***@x.example，第 #3 条", JSON.stringify(sentTexts.at(-1)));
  const withDetail = await on.notifyOwner(rootCtx, { config: { sessionId: "wechat-main" }, sendText: async (to, text) => { sentTexts.push({ to, text }); },
    getAccount: () => ({ configured: true, userId: "owner@im.wechat" }) },
    { text: "话已经送到。", source: "Claude", origin: "网站", detail: "急着打开就在终端跑 claude stop job1" });
  check("…details for the bot (commands, error text) reach only the bot's copy, never the owner",
    withDetail.ok && !/claude stop/.test(sentTexts.at(-1)?.text ?? "")
      && appended.some((a) => a.id === "wechat-main" && /\[Claude 会话「网站」发给用户的\] 话已经送到。\n（细节，用户那条里没有：急着打开就在终端跑 claude stop job1）/.test(a.msg.content?.[0]?.text ?? "")),
    JSON.stringify(sentTexts.at(-1)));
  refuse = true;
  const kept = await notify.execute({ text: "天气预报跑完了，明天晴。明细见网页。", summary: "天气预报:明天晴" },
    { agent: { session: { id: "s-old-2222" } } });
  const item = backlog.peek("owner@im.wechat")[0];
  check("…a message WeChat refuses is kept with its sender and one sentence",
    kept.ok && /已存下/.test(kept.summary) && item?.kind === "notice" && item.source === "DSH" && item.origin === "天气预报"
      && item.summary === "天气预报:明天晴", JSON.stringify(item));
  check("…and the digest says which conversation it came from",
    /DSH 会话「天气预报」的通知\n天气预报:明天晴/.test(bl.formatDigest([item], { fileExists: () => true })[0] ?? ""));
  rmSync(dir, { recursive: true, force: true });
  const bridgeSrc = readFileSync(join(ROOT, "src/bridge.ts"), "utf-8");
  check("the WeChat conversation hides notify_wechat and gets the DSH session tools",
    (await import(join(ROOT, "lib/tool-fence.js"))).WECHAT_HIDDEN_TOOLS.includes("notify_wechat")
      && /fenceAgent\(agent, WECHAT_HIDDEN_TOOLS, "WeChat session", String\(this\.sessionId\)\)/.test(bridgeSrc)
      && /registerDshSessionTools\(agentCtx, this\.ctx, this\.config\.sessionId, \(\) => this\.relayRefusal\(\)\);/.test(bridgeSrc));
  const indexSrc = readFileSync(join(ROOT, "src/index.ts"), "utf-8");
  check("notify_wechat is registered before the bridge exists (so the deny list knows the name)",
    indexSrc.indexOf("registerOwnerNotifyTool(ctx,") > 0
      && indexSrc.indexOf("registerOwnerNotifyTool(ctx,") < indexSrc.indexOf("bridge = new WechatBridge("));
  setLogLevel("info");
}

// ------------------------- bot 给 Claude 会话发消息:用最新的 claude、拉活失败要收拾、干完交还桌面版(2026-10-13)
{
  const { setLogLevel } = await import(join(ROOT, "lib/ilink/util/logger.js"));
  setLogLevel("error");
  // A fake home with an OLD npm install under nvm (found first) and a NEW native install.
  const home = join(tmpdir(), `clawbot-claude-home-${process.pid}`);
  rmSync(home, { recursive: true, force: true });
  const pkg = join(home, ".nvm/versions/node/v22.1.0/lib/node_modules/@anthropic-ai/claude-code");
  mkdirSync(join(pkg, "bin"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-code", version: "2.1.229" }));
  writeFileSync(join(pkg, "bin/claude.exe"), "#!/bin/sh\n", { mode: 0o755 });
  mkdirSync(join(home, ".nvm/versions/node/v22.1.0/bin"), { recursive: true });
  symlinkSync(join(pkg, "bin/claude.exe"), join(home, ".nvm/versions/node/v22.1.0/bin/claude"));
  mkdirSync(join(home, ".local/share/claude/versions"), { recursive: true });
  // Newer than any real install (the candidates include /opt/homebrew/bin and /usr/local/bin).
  writeFileSync(join(home, ".local/share/claude/versions/99.0.1"), "#!/bin/sh\n", { mode: 0o755 });
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  symlinkSync(join(home, ".local/share/claude/versions/99.0.1"), join(home, ".local/bin/claude"));
  const saved = { HOME: process.env.HOME, PATH: process.env.PATH };
  process.env.HOME = home;
  process.env.PATH = "/usr/bin:/bin";
  let chosen;
  try {
    const fresh = await import(`${pathToFileURL(join(ROOT, "lib/claude-peer.js")).href}?newest=${process.pid}`);
    chosen = fresh.resolveClaudeBinaryForTest();
  } finally {
    process.env.HOME = saved.HOME;
    process.env.PATH = saved.PATH;
  }
  check("the newest claude wins over the first one found (an old nvm install sorts first)",
    chosen === join(home, ".local/bin/claude"), `got ${chosen}`);
  rmSync(home, { recursive: true, force: true });

  const { strayJobs, releaseStep } = await import(join(ROOT, "lib/claude-peer.js"));
  const target = { sessionId: "11112222-x", cwd: "/w/manual" };
  const before = [{ id: "aaaa1111", sessionId: "aaaa1111-x", cwd: "/w/other" }];
  const after = [...before,
    { id: "33334444", sessionId: "33334444-x", cwd: "/w/manual" },   // forked by an old CLI
    { id: "11112222", sessionId: "11112222-x", cwd: "/w/manual" },   // the conversation itself
    { id: "bbbb2222", sessionId: "bbbb2222-x", cwd: "/w/elsewhere" }];
  check("a revive that never registered: its leftovers (same id, or forked in its folder) are stopped, others are not",
    strayJobs(before, after, target).map((j) => j.id).join() === "33334444,11112222");
  check("…and without a before-picture only the conversation itself is stopped (the rest may be the owner's)",
    strayJobs(undefined, after, target).map((j) => j.id).join() === "11112222"
      && strayJobs(before, after, { sessionId: "11112222-x" }).map((j) => j.id).join() === "11112222");

  const t0 = 1_000_000;
  let st = { sawBusy: false };
  let r = releaseStep(st, "busy", t0, t0); st = r.state;
  r = releaseStep(st, "idle", t0 + 5_000, t0); st = r.state;
  const early = r.release;
  r = releaseStep(st, "idle", t0 + 36_000, t0);
  check("a woken conversation is handed back once it has worked and then stayed idle for 30 s",
    early === false && r.release === true);
  let quick = releaseStep({ sawBusy: false }, "idle", t0 + 10_000, t0);
  quick = releaseStep(quick.state, "idle", t0 + 95_000, t0);
  check("…one that answered between two looks is handed back after 90 s of quiet",
    quick.release === true && releaseStep({ sawBusy: false }, "idle", t0 + 40_000, t0).release === false);
  check("…and one still busy is left alone", releaseStep({ sawBusy: true }, "busy", t0 + 9_000_000, t0).release === false);
  const peerSrc = readFileSync(join(ROOT, "src/claude-peer.ts"), "utf-8");
  check("a relay that fails after a revive stops the background session again",
    /wokenByUs\.delete\(live\.sessionId\);\s*const stopped = await stopBackground\(bin, job, "the relay into it failed"\);/.test(peerSrc));
  check("one revive per conversation at a time",
    /const prior = reviving\.get\(target\.sessionId\);/.test(peerSrc) && /reviving\.set\(target\.sessionId, run\);/.test(peerSrc));
  setLogLevel("info");
}

// ------------------------- Mac 日历:读全部、专用日历自主、别的日历先问、只对机主(2026-10-14)
{
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const { setLogLevel } = await import(join(ROOT, "lib/ilink/util/logger.js"));
  setLogLevel("error");
  const cal = await import(join(ROOT, "lib/mac-calendar.js"));
  const cfgMod = await import(join(ROOT, "lib/config.js"));
  {
    // PR 3: the Claude Code tools ride along on every request. On by default, but
    // registered only when Claude Code is on this computer; off never registers them.
    const peer = await import(join(ROOT, "lib/claude-peer.js"));
    const bridgeSrc = readFileSync(join(ROOT, "src/bridge.ts"), "utf-8");
    check("Claude Code tools: on by default, the card can flip it, and they register only when Claude Code is here",
      cfgMod.DEFAULT_CONFIG.claudePeer === true && cfgMod.normalizeConfig({ claudePeer: false }).claudePeer === false
        && typeof peer.claudeCodePresent === "function"
        && /const claude = this\.config\.claudePeer !== false && claudeCodePresent\(\);[\s\S]{0,400}?if \(claude\) \{?\s*registerClaudePeerTools\(/.test(bridgeSrc)
        && /set\("claudePeer", next\)/.test(readFileSync(join(ROOT, "src/client.js"), "utf-8")));
    const home = mkdtempSync(join(tmpdir(), "clawbot-noclaude-"));
    const none = peer.claudeCodePresent(home, () => undefined);
    const withProgram = peer.claudeCodePresent(home, () => "/somewhere/claude");
    mkdirSync(join(home, ".claude", "projects"), { recursive: true });
    const withSessions = peer.claudeCodePresent(home, () => undefined);
    rmSync(home, { recursive: true, force: true });
    check("Claude Code tools: no ~/.claude and no claude program = not here; either one = here",
      none === false && withProgram === true && withSessions === true, JSON.stringify({ none, withProgram, withSessions }));
  }
  check("calendar: off by default, with no name",
    cfgMod.DEFAULT_CONFIG.macCalendar === false && cfgMod.DEFAULT_CONFIG.macCalendarName === "");
  check("calendar: the tool switches are hot (the card can only write volatile fields), and flipping one restarts the listener",
    cfgMod.HOT_FIELDS.has("macCalendar") && cfgMod.HOT_FIELDS.has("codexPeer") && cfgMod.HOT_FIELDS.has("macCalendarName")
      && cfgMod.HOT_FIELDS.has("claudePeer")
      && /const toolSwitches = hot\.filter\(\(key\) => key === "macCalendar" \|\| key === "codexPeer" \|\| key === "claudePeer"\);[\s\S]{0,1000}await stopMonitor\([^\n]*\{ keepLock: true \}\);\s*if \(!superseded\) startMonitor\(\);/
        .test(readFileSync(join(ROOT, "src/index.ts"), "utf-8")));
  {
    // The host's settings form refuses writes to non-volatile fields (silently,
    // for the card): every field the card writes must be hot.
    const clientSrc = readFileSync(join(ROOT, "src/client.js"), "utf-8");
    const written = [...new Set([...clientSrc.matchAll(/\b(?:set|clear|num)\("([A-Za-z]+)"/g)].map((m) => m[1]))];
    const cold = written.filter((f) => !cfgMod.HOT_FIELDS.has(f));
    check("settings card: every field it writes is volatile (the host drops the rest without a word)",
      written.length > 10 && cold.length === 0, `cold: ${cold.join(", ")}`);
  }

  // A fake helper with EventKit's own conventions: an all-day event ends at
  // 23:59:59 of its LAST day.
  const calls = [];
  const work = { id: "c-work", title: "工作", account: "iCloud", accountType: "caldav", writable: true };
  const hol = { id: "c-hol", title: "节假日", account: "订阅", accountType: "subscribed", writable: false };
  const planCal = { id: "c-planCal", title: "规划", account: "iCloud", accountType: "caldav", writable: true };
  const gPlanCal = { id: "c-gplanCal", title: "规划", account: "Google", accountType: "caldav", writable: true };
  let calendars = [work, hol];
  const events = [
    { id: "ev-meet", calendarId: "c-work", calendar: "工作", account: "iCloud", title: "例会", start: "2026-10-15T14:00:00-04:00",
      end: "2026-10-15T15:00:00-04:00", allDay: false, recurring: true, occurrence: "2026-10-15T14:00:00-04:00",
      location: "会议室 A", notes: "带上周的图\n链接 https://example.com/zoom", attendees: 5, organizerIsMe: true },
    { id: "ev-block", calendarId: "c-planCal", calendar: "规划", account: "iCloud", title: "写报告", start: "2026-10-15T09:00:00-04:00",
      end: "2026-10-15T10:30:00-04:00", allDay: false, recurring: false },
    { id: "ev-hol", calendarId: "c-hol", calendar: "节假日", account: "订阅", title: "重阳节", start: "2026-10-16T00:00:00-04:00",
      end: "2026-10-16T23:59:59-04:00", allDay: true, recurring: false },
    { id: "ev-trip", calendarId: "c-work", calendar: "工作", account: "iCloud", title: "开会出差", start: "2026-10-17T00:00:00-04:00",
      end: "2026-10-18T23:59:59-04:00", allDay: true, recurring: false },
    { id: "ev-g", calendarId: "c-gplanCal", calendar: "规划", account: "Google", title: "同名日历里的事", start: "2026-10-15T20:00:00-04:00",
      end: "2026-10-15T21:00:00-04:00", allDay: false, recurring: false },
  ];
  let authorization = "fullAccess";
  const runner = async (req) => {
    calls.push(req);
    if (authorization !== "fullAccess" && req.cmd !== "status" && req.cmd !== "request") return { ok: false, code: "not_authorized", error: authorization };
    switch (req.cmd) {
      case "status": return { ok: true, authorization };
      case "request": return { ok: true, authorization };
      case "calendars": return { ok: true, calendars };
      case "events": return { ok: true, events, calendars };
      case "ensureCalendar": {
        if (req.knownId && calendars.some((c) => c.id === req.knownId)) return { ok: true, calendar: calendars.find((c) => c.id === req.knownId), created: false };
        if (req.adoptId) return { ok: true, calendar: calendars.find((c) => c.id === req.adoptId), created: false };
        const same = calendars.filter((c) => c.title === req.name && c.writable);
        if (same.length > 0) return { ok: false, code: "name_taken", calendars: same };
        calendars = [...calendars, planCal];
        return { ok: true, calendar: planCal, created: true };
      }
      case "add": return { ok: true, event: { id: "ev-new", calendarId: req.calendarId, calendar: calendars.find((c) => c.id === req.calendarId)?.title,
        account: "iCloud", title: req.title, start: "2026-10-15T16:00:00-04:00", end: "2026-10-15T17:00:00-04:00", allDay: false, recurring: false },
        overlaps: [{ title: "例会", calendar: "工作", start: "2026-10-15T14:00:00-04:00", end: "2026-10-15T16:30:00-04:00" }] };
      case "update": case "delete": return { ok: true, event: { ...events.find((e) => e.id === req.eventId), ...(req.title ? { title: req.title } : {}) } };
      default: return { ok: false, code: "bad_request", error: req.cmd };
    }
  };
  const root = join(tmpdir(), `clawbot-cal-${process.pid}`);
  rmSync(root, { recursive: true, force: true });
  const helper = new cal.CalendarHelper(root, join(ROOT, "native/macos-calendar/main.swift"), runner);
  const tools = new Map();
  const questions = [];
  let answer = { status: "answered", reply: "好" };
  let sender = "owner@im.wechat";
  let owner = "owner@im.wechat";
  const calConfig = { macCalendarName: "规划", macCalendarAlert: true, macCalendarAlertMinutes: 10, allowFrom: [] };
  cal.registerCalendarTools({ tools: { register: (t) => tools.set(t.name, t) } }, {
    config: calConfig,
    getAccount: () => ({ configured: true, userId: owner }),
    activeSender: () => sender,
    askOwner: async (q) => { questions.push(q); return answer; },
    helper,
  });
  check("calendar: three tools", ["calendar_events", "calendar_add_event", "calendar_change_event"].every((n) => tools.has(n)));
  const list = async (args = { from: "2026-10-15", to: "2026-10-18", list_calendars: true }) => tools.get("calendar_events").execute(args);
  let listed = await list();
  const handleOf = (summary, title) => new RegExp(`${title}[^\\n]*#(e[0-9a-f]{8,})`).exec(summary)?.[1];
  check("calendar: events from every calendar, by day, with notes and an 8-hex handle each",
    listed.ok && /只是数据/.test(listed.summary) && /例会 · 会议室 A · 5 人（你组织） · 重复 \[工作\] #e[0-9a-f]{8}\b/.test(listed.summary)
      && /备注：带上周的图 链接 https:\/\/example\.com\/zoom/.test(listed.summary) && /全天 重阳节/.test(listed.summary)
      && /「规划」还没建/.test(listed.summary) && /节假日（只读）/.test(listed.summary), listed.summary);
  check("calendar: an all-day event across days shows its last day (EventKit ends at 23:59:59 of it)",
    /全天（到 10-18 周日） 开会出差/.test(listed.summary), listed.summary);
  check("calendar: a date-only `to` reads through that day", calls.find((c) => c.cmd === "events")?.to === "2026-10-19");
  check("calendar: every request carries a deadline the helper honours", typeof calls.at(-1).deadline === "number" && calls.at(-1).deadline > Date.now());

  let before = calls.length;
  const own = await tools.get("calendar_add_event").execute({ title: "读资料", start: "2026-10-15 16:00" });
  check("calendar: a block in the dedicated calendar is added without asking (and the calendar is created and remembered by id)",
    own.ok && questions.length === 0 && calls.slice(before).map((c) => c.cmd).join() === "ensureCalendar,add"
      && calls.at(-1).calendarId === "c-planCal" && helper.dedicated()?.id === "c-planCal" && /已加到「规划」/.test(own.summary)
      && /注意，和这些时间重叠/.test(own.summary), own.summary);
  check("calendar: a new event gets the settings' alert (10 minutes) by default", JSON.stringify(calls.at(-1).alertMinutes) === "[10]");
  await tools.get("calendar_add_event").execute({ title: "约饭", start: "2026-10-15 18:00", alert: "30" });
  check("calendar: …the owner's own lead time wins", JSON.stringify(calls.at(-1).alertMinutes) === "[30]");
  await tools.get("calendar_add_event").execute({ title: "开始就提醒", start: "2026-10-15 18:00", alert: "0" });
  check("calendar: …\"0\" is an alert at the start, \"none\" is no alert", JSON.stringify(calls.at(-1).alertMinutes) === "[0]");
  await tools.get("calendar_add_event").execute({ title: "不提醒", start: "2026-10-15 18:00", alert: "none" });
  check("calendar: …none", calls.at(-1).alertMinutes === undefined);
  // The kind of call some models make: every optional parameter
  // filled with an empty value. alert_minutes: 0 then meant "at the start" and
  // overrode the setting; now nothing empty may change anything.
  calConfig.macCalendarAlertMinutes = 15;
  await tools.get("calendar_add_event").execute({ title: "示例日程", start: "2026-10-15 10:00", end: "2026-10-15 11:00",
    all_day: false, location: "", notes: "", calendar: "", alert: "", alert_minutes: 0 });
  check("calendar: a model that fills every optional field with an empty value still gets the setting's alert (15)",
    JSON.stringify(calls.at(-1).alertMinutes) === "[15]" && calls.at(-1).location === undefined && calls.at(-1).notes === undefined
      && calls.at(-1).allDay === undefined && calls.at(-1).calendarId === "c-planCal", JSON.stringify(calls.at(-1)));
  await tools.get("calendar_add_event").execute({ title: "请假", start: "2026-10-16", all_day: false, alert: "" });
  check("calendar: …and a date-only start with a filled all_day:false is still all-day", calls.at(-1).allDay === undefined && calls.at(-1).alertMinutes === undefined);
  calConfig.macCalendarAlertMinutes = 10;
  await tools.get("calendar_add_event").execute({ title: "假期", start: "2026-10-16" });
  check("calendar: …an all-day event gets no default alert", calls.at(-1).cmd === "add" && calls.at(-1).alertMinutes === undefined);
  calConfig.macCalendarAlert = false;
  await tools.get("calendar_add_event").execute({ title: "跑步", start: "2026-10-15 07:00" });
  check("calendar: …and with alerts switched off, none (read live: no restart)", calls.at(-1).alertMinutes === undefined);
  calConfig.macCalendarAlert = true;
  check("calendar: the add tool tells the model a calendar alert does not replace its WeChat reminder",
    /still create one with schedule_create; both firing is fine/.test(tools.get("calendar_add_event").description));
  check("calendar: …and that a plain reminder stays a WeChat reminder, out of the calendar",
    /A plain reminder[\s\S]{0,300}do NOT put it in the calendar/.test(tools.get("calendar_add_event").description));

  // Another calendar: asked first; the answer decides; a non-yes reaches the model word for word.
  answer = { status: "answered", reply: "不，改到周五下午三点" };
  before = calls.length;
  const refusedAdd = await tools.get("calendar_add_event").execute({ title: "评审彩排", start: "2026-10-15 16:00", calendar: "工作" });
  check("calendar: another calendar asks the owner first; a no adds nothing and passes their words on",
    !refusedAdd.ok && questions.length === 1 && /加到你的「工作」日历（iCloud）吗/.test(questions[0])
      && /机主回复「不，改到周五下午三点」/.test(refusedAdd.summary) && !calls.slice(before).some((c) => c.cmd === "add"), refusedAdd.summary);
  answer = { status: "timeout" };
  const silent = await tools.get("calendar_add_event").execute({ title: "评审彩排", start: "2026-10-15 16:00", calendar: "工作" });
  check("calendar: silence is reported as silence, not as a refusal", !silent.ok && /10 分钟没回复/.test(silent.summary));
  answer = { status: "undelivered", detail: "微信现在不让 bot 主动发消息" };
  const undelivered = await tools.get("calendar_add_event").execute({ title: "评审彩排", start: "2026-10-15 16:00", calendar: "工作" });
  check("calendar: a question that never arrived executes nothing", !undelivered.ok && /问题没发到机主微信/.test(undelivered.summary));
  answer = { status: "answered", reply: "好的。" };
  const okAdd = await tools.get("calendar_add_event").execute({ title: "评审彩排", start: "2026-10-15 16:00", calendar: "工作" });
  check("calendar: …and a yes adds it there", okAdd.ok && calls.at(-1).cmd === "add" && calls.at(-1).calendarId === "c-work");
  const asked = questions.length;
  const readOnly = await tools.get("calendar_add_event").execute({ title: "x", start: "2026-10-15 16:00", calendar: "节假日" });
  check("calendar: a read-only calendar is refused before asking", !readOnly.ok && /只读/.test(readOnly.summary) && questions.length === asked);

  // Changes.
  listed = await list();
  const block = handleOf(listed.summary, "写报告");
  const moved = await tools.get("calendar_change_event").execute({ event: `#${block}`, action: "update", start: "2026-10-15 11:00" });
  check("calendar: moving its own block needs no question, and the helper is told where the event should be",
    moved.ok && questions.length === asked && calls.at(-1).cmd === "update" && calls.at(-1).expectCalendarId === "c-planCal"
      && calls.at(-1).currentStart === "2026-10-15T09:00:00-04:00", moved.summary);
  const sameName = handleOf(listed.summary, "同名日历里的事");
  const other = await tools.get("calendar_change_event").execute({ event: sameName, action: "delete" });
  check("calendar: a different calendar that merely shares the name is not the bot's: it asks",
    questions.length === asked + 1 && /删掉你「规划」日历里的「同名日历里的事」/.test(questions.at(-1)), other.summary);
  // 例会 has other people on it: only an approval word goes ahead (telling them cannot be taken back).
  // A 好 deletes nothing, and the bot is told in so many words that it takes 「同意」.
  for (const reply of ["好", "可以", "ok"]) {
    answer = { status: "answered", reply };
    before = calls.length;
    const soft = await tools.get("calendar_change_event").execute({ event: handleOf(listed.summary, "例会"), action: "delete" });
    check(`calendar: 「${reply}」 to a change other people are told about changes nothing, and the bot is told it takes 「同意」`,
      !soft.ok && !calls.slice(before).some((c) => c.cmd === "delete") && /回「同意」就执行/.test(questions.at(-1))
        && new RegExp(`机主回复「${reply}」，没有执行：会通知到别人的改动要回「同意」才算，「好」「可以」这类不算。他要是想做，再调一次这个工具`).test(soft.summary)
        && !/按这句话再处理/.test(soft.summary), soft.summary);
  }
  answer = { status: "answered", reply: "同意" };
  await tools.get("calendar_change_event").execute({ event: handleOf(listed.summary, "例会"), action: "delete" });
  check("calendar: deleting one occurrence says only this one, and deletes it at its own occurrence",
    /（只这一次）/.test(questions.at(-1)) && /5 位参与者/.test(questions.at(-1))
      && calls.at(-1).cmd === "delete" && calls.at(-1).span === "this" && calls.at(-1).occurrence === "2026-10-15T14:00:00-04:00", questions.at(-1));
  listed = await list();
  await tools.get("calendar_change_event").execute({ event: handleOf(listed.summary, "例会"), action: "delete", scope: "future" });
  check("calendar: …deleting the series says so in the question",
    /连同之后的每一次一起删掉/.test(questions.at(-1)) && calls.at(-1).span === "future", questions.at(-1));
  listed = await list();
  const meeting2 = handleOf(listed.summary, "例会");
  const replace = await tools.get("calendar_change_event").execute({ event: meeting2, action: "update", notes: "带电脑" });
  check("calendar: shortened notes are not replaced wholesale by accident", !replace.ok && /add_notes/.test(replace.summary));
  await tools.get("calendar_change_event").execute({ event: meeting2, action: "update", add_notes: "带电脑" });
  check("calendar: …adding a line is appended by the helper", calls.at(-1).addNotes === "带电脑" && calls.at(-1).notes === undefined
    && /备注里加一句「带电脑」/.test(questions.at(-1)));
  listed = await list();
  await tools.get("calendar_change_event").execute({ event: handleOf(listed.summary, "写报告"), action: "update", scope: "this",
    title: "写报告第二章", start: "", end: "", all_day: false, location: "", clear_location: false, notes: "", clear_notes: false,
    add_notes: "", replace_notes: false, calendar: "", alert: "" });
  {
    const c = calls.at(-1);
    check("calendar: a change filled with empty values changes only what was asked (no wiped location, notes or alert, no all-day flip)",
      c.cmd === "update" && c.title === "写报告第二章" && !("location" in c) && !("notes" in c) && !("allDay" in c) && !("alertMinutes" in c) && !("start" in c),
      JSON.stringify(c));
  }
  listed = await list();
  await tools.get("calendar_change_event").execute({ event: handleOf(listed.summary, "写报告"), action: "update", clear_location: true, alert: "none" });
  check("calendar: removing a location or the alert takes an explicit clear_location / alert:none",
    calls.at(-1).location === "" && JSON.stringify(calls.at(-1).alertMinutes) === "[]");
  check("calendar: parseAlert", cal.parseAlert("") === undefined && cal.parseAlert(0) === undefined && cal.parseAlert("0") === 0
    && cal.parseAlert("15") === 15 && cal.parseAlert("30分钟") === 30 && cal.parseAlert("none") === "none" && cal.parseAlert("不要") === "none"
    && cal.parseAlert("soon") === undefined && cal.parseAlert(20) === 20);
  const unknown = await tools.get("calendar_change_event").execute({ event: "#e00000000", action: "delete" });
  check("calendar: an unknown handle says to look again", !unknown.ok && /先用 calendar_events/.test(unknown.summary));

  // The owner can switch the asking off (macCalendarAsk, read live): their
  // writable calendars are then changed directly, a change other attendees
  // would be told about still asks, and read-only calendars stay refused.
  calConfig.macCalendarAsk = false;
  listed = await list();
  {
    const askedBefore = questions.length;
    const add = await tools.get("calendar_add_event").execute({ title: "评审彩排", start: "2026-10-15 16:00", calendar: "工作" });
    check("calendar: with asking off, another calendar gets the event without a question",
      add.ok && questions.length === askedBefore && calls.at(-1).cmd === "add" && calls.at(-1).calendarId === "c-work", add.summary);
    const change = await tools.get("calendar_change_event").execute({ event: handleOf(listed.summary, "开会出差"), action: "update", title: "出差" });
    const drop = await tools.get("calendar_change_event").execute({ event: handleOf(listed.summary, "同名日历里的事"), action: "delete" });
    check("calendar: …and its events are changed or deleted without one",
      change.ok && drop.ok && questions.length === askedBefore && calls.at(-1).cmd === "delete", `${change.summary} / ${drop.summary}`);
    await tools.get("calendar_change_event").execute({ event: handleOf(listed.summary, "例会"), action: "update", start: "2026-10-15 15:00" });
    check("calendar: …but a change other attendees would be told about still asks",
      questions.length === askedBefore + 1 && /5 位参与者/.test(questions.at(-1)), questions.at(-1));
    const readOnly2 = await tools.get("calendar_add_event").execute({ title: "x", start: "2026-10-15 16:00", calendar: "节假日" });
    check("calendar: …and a read-only calendar is still refused", !readOnly2.ok && /只读/.test(readOnly2.summary));
    check("calendar: the tools tell the model never to ask on its own (the tool asks when it has to)",
      /never ask separately/.test(tools.get("calendar_add_event").description) && /never ask separately/.test(tools.get("calendar_change_event").description));
  }
  delete calConfig.macCalendarAsk;

  // A calendar with the chosen name that the bot did not create: asked once, remembered by id.
  {
    const root2 = join(tmpdir(), `clawbot-cal2-${process.pid}`);
    rmSync(root2, { recursive: true, force: true });
    const helper2 = new cal.CalendarHelper(root2, join(ROOT, "native/macos-calendar/main.swift"), runner);
    const tools2 = new Map();
    const q2 = [];
    let reply2 = { status: "answered", reply: "不要" };
    calendars = [work, hol, gPlanCal];
    cal.registerCalendarTools({ tools: { register: (t) => tools2.set(t.name, t) } }, {
      config: { macCalendarName: "规划" }, getAccount: () => ({ configured: true, userId: "owner@im.wechat" }),
      activeSender: () => "owner@im.wechat", askOwner: async (q) => { q2.push(q); return reply2; }, helper: helper2,
    });
    const no = await tools2.get("calendar_add_event").execute({ title: "a", start: "2026-10-15 16:00" });
    check("calendar: an existing calendar with the chosen name is not adopted silently; a no leaves it alone",
      !no.ok && /已经有一个叫「规划」的日历（Google）/.test(q2[0]) && helper2.dedicated() === null && /换个没用过的名字/.test(no.summary), no.summary);
    reply2 = { status: "answered", reply: "好" };
    const yes = await tools2.get("calendar_add_event").execute({ title: "a", start: "2026-10-15 16:00" });
    check("calendar: …a yes adopts it, remembered by its id", yes.ok && helper2.dedicated()?.id === "c-gplanCal" && calls.at(-1).calendarId === "c-gplanCal");
    rmSync(root2, { recursive: true, force: true });
    calendars = [work, hol, planCal];
  }

  sender = "friend@im.wechat";
  before = calls.length;
  const friend = await tools.get("calendar_events").execute({});
  check("calendar: only the owner — a friend is refused before anything is read",
    !friend.ok && /只对机主开放/.test(friend.summary) && calls.length === before);
  sender = undefined;
  const gui = await tools.get("calendar_events").execute({ from: "2026-10-15" });
  check("calendar: the owner using the bot's session from the web UI is allowed", gui.ok);
  calConfig.allowFrom = ["owner@im.wechat", "friend@im.wechat"];
  const shared = await tools.get("calendar_events").execute({});
  check("calendar: with others on the allow list (one shared conversation) the tools refuse", !shared.ok && /白名单里还有别人/.test(shared.summary));
  calConfig.allowFrom = [];
  owner = undefined;
  const nobody = await tools.get("calendar_events").execute({});
  check("calendar: with no known owner id the tools fail closed", !nobody.ok && /不知道机主是谁/.test(nobody.summary));
  owner = "owner@im.wechat";
  sender = "owner@im.wechat";

  authorization = "denied";
  const denied = await tools.get("calendar_events").execute({});
  check("calendar: a refusal says where to turn it on", !denied.ok && /系统设置 → 隐私与安全 → 日历/.test(denied.summary) && /Clawbot-Calendar/.test(denied.summary));
  authorization = "notDetermined";
  before = calls.length;
  const undecided = await tools.get("calendar_events").execute({});
  await sleep(20);
  check("calendar: not authorized yet: it points at 一键授权 at the Mac, and puts up no prompt by itself (nobody may be there)",
    !undecided.ok && /一键授权/.test(undecided.summary) && /Mac 前/.test(undecided.summary)
      && !calls.slice(before).some((c) => c.cmd === "request" || c.cmd === "status"), undecided.summary);
  authorization = "fullAccess";

  check("calendar: a yes is a clear yes; silence and maybes are no",
    cal.isYes("好") && cal.isYes("好的。") && cal.isYes("OK") && !cal.isYes(null) && !cal.isYes("不要") && !cal.isYes("好吧不行") && !cal.isYes("等一下"));
  check("calendar: when() reads EventKit's inclusive all-day end as that same day",
    cal.when("2026-10-15T00:00:00-04:00", "2026-10-15T23:59:59-04:00", true).endsWith("全天")
      && !cal.when("2026-10-15T00:00:00-04:00", "2026-10-15T23:59:59-04:00", true).includes("至"));
  const bridgeSrc = readFileSync(join(ROOT, "src/bridge.ts"), "utf-8");
  check("calendar: the tools exist only when switched on, on a Mac, and use the owner-only question",
    /this\.config\.macCalendar === true\s*&& process\.platform === "darwin"/.test(bridgeSrc)
      && /askOwner: \(question, signal, what\) => this\.askOwner\(question, 600_000, signal, what === undefined \? \{\} : \{ what \}\)/.test(bridgeSrc));
  check("calendar: every tool the bridge registers is taken back when it goes (so a switched-off tool really goes)",
    /this\.releaseTools\(\);\s*\/\/ Dispose the agent first/.test(bridgeSrc) && /const agentCtx = this\.trackingTools\(target\);/.test(bridgeSrc));
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8"));
  check("calendar: the Swift source ships in the npm package", pkg.files.includes("native")
    && existsSync(join(ROOT, "native/macos-calendar/main.swift")));
  rmSync(root, { recursive: true, force: true });

  // ------------------------- 日历邀请:看参与者、照上次的人发邀请、发之前一定问机主
  {
    const icloud = { id: "c-ical", title: "Calendar", account: "iCloud", accountType: "caldav", writable: true };
    const office = { id: "c-office", title: "Calendar", account: "Work Exchange", accountType: "exchange", writable: true };
    const mine = { id: "c-mine", title: "规划", account: "iCloud", accountType: "caldav", writable: true };
    const local = { id: "c-local", title: "本地", account: "", accountType: "local", writable: true };
    const cals = [icloud, office, mine, local];
    const ME = { name: "我", email: "me@icloud.example", isMe: true, status: "accepted", type: "person" };
    const A = { name: "Alice", email: "alice@college.example", status: "accepted", type: "person" };
    const B = { name: "Bob", email: "bob@mail.example", status: "pending", type: "person" };
    const ROOM = { name: "Room 1", email: "room1@resource.example", status: "accepted", type: "room" };
    const dinner = { id: "ev-dinner", calendarId: "c-office", calendar: "Calendar", account: "Work Exchange", title: "周四聚餐",
      start: "2026-10-08T19:30:00-04:00", end: "2026-10-08T21:00:00-04:00", allDay: false, recurring: false,
      attendees: 4, organizerIsMe: true, organizer: { ...ME }, people: [ME, A, B, ROOM], peopleTotal: 4 };
    const copy = { id: "ev-copy", calendarId: "c-mine", calendar: "规划", account: "iCloud", title: "周四聚餐",
      start: "2026-11-19T19:30:00-05:00", end: "2026-11-19T21:00:00-05:00", allDay: false, recurring: false, notes: "参考上次" };
    const theirs = { id: "ev-theirs", calendarId: "c-ical", calendar: "Calendar", account: "iCloud", title: "别人的会",
      start: "2026-11-18T10:00:00-05:00", end: "2026-11-18T11:00:00-05:00", allDay: false, recurring: false,
      attendees: 2, organizerIsMe: false, organizer: { ...A }, people: [A, ME] };
    const planned = { id: "ev-planned", calendarId: "c-mine", calendar: "规划", account: "iCloud", title: "周会",
      start: "2026-11-17T15:00:00-05:00", end: "2026-11-17T16:00:00-05:00", allDay: false, recurring: false,
      attendees: 2, organizerIsMe: true, organizer: { ...ME }, people: [ME, A] };
    const noorg = { id: "ev-noorg", calendarId: "c-ical", calendar: "Calendar", account: "iCloud", title: "无主的会",
      start: "2026-11-18T13:00:00-05:00", end: "2026-11-18T14:00:00-05:00", allDay: false, recurring: false,
      attendees: 2, people: [A, B] };
    const solo = { id: "ev-solo", calendarId: "c-ical", calendar: "Calendar", account: "iCloud", title: "自习",
      start: "2026-11-21T10:00:00-05:00", end: "2026-11-21T12:00:00-05:00", allDay: false, recurring: false };
    const all = [dinner, copy, theirs, planned, noorg, solo];
    const invCalls = [];
    let protocol = 4;
    const stampP = (o) => (protocol >= 4 ? { ...o, protocol } : o);
    const support = (c) => ({ ...c, canInvite: c.accountType !== "local",
      ...(c.accountType === "local" ? { why: "local" } : { sender: c.id === "c-office" ? "me@office.example" : "me@icloud.example" }) });
    const strip = (e, people) => (people ? e : Object.fromEntries(Object.entries(e).filter(([k]) => !["organizer", "people", "peopleTotal"].includes(k))));
    const invRunner = async (req) => {
      invCalls.push(req);
      switch (req.cmd) {
        case "calendars": return stampP({ ok: true, calendars: cals });
        case "events": return stampP({ ok: true, events: all.map((e) => strip(e, req.people === true && protocol >= 4)), calendars: cals });
        case "ensureCalendar": return stampP({ ok: true, calendar: mine, created: false });
        case "eventDetail": {
          if (protocol < 4) return { ok: false, code: "bad_request", error: "unknown command eventDetail" };
          const e = all.find((x) => x.id === req.eventId);
          return stampP({ ok: true, event: e, calendar: support(cals.find((c) => c.id === e.calendarId)) });
        }
        case "invite": {
          if (protocol < 4) return { ok: false, code: "bad_request", error: "unknown command invite" };
          const existing = req.eventId ? all.find((x) => x.id === req.eventId) : undefined;
          if ((existing?.people ?? []).length > 0 && existing.organizer?.isMe !== true) return { ok: false, code: "not_organizer", error: "x" };
          const c = cals.find((x) => x.id === (existing ? existing.calendarId : req.calendarId));
          const current = (existing?.people ?? []).map((p) => p.email).sort();
          const adding = req.people.filter((p) => !current.includes(p.email)).map((p) => p.email);
          const event = existing ? { ...existing, ...(req.fields?.notes ? { notes: req.fields.notes } : {}) } : {
            id: "ev-made", calendarId: c.id, calendar: c.title, account: c.account, title: req.fields.title,
            start: "2026-11-19T19:30:00-05:00", end: "2026-11-19T21:00:00-05:00", allDay: false, recurring: false,
            ...(req.fields.notes ? { notes: req.fields.notes } : {}) };
          if (req.check) return stampP({ ok: true, calendar: support(c), current, adding, already: [], invalid: [], ended: false, max: 20, event });
          return stampP({ ok: true, calendar: support(c), event: { ...event, attendees: adding.length + 1, organizerIsMe: true }, invited: adding, missing: [], overlaps: [] });
        }
        case "add": return stampP({ ok: true, event: { ...copy, id: "ev-added", title: req.title }, overlaps: [] });
        case "update": case "delete": return stampP({ ok: true, event: all.find((e) => e.id === req.eventId) });
        default: return { ok: false, code: "bad_request", error: `unknown command ${req.cmd}` };
      }
    };
    const iRoot = join(tmpdir(), `clawbot-inv-${process.pid}`);
    rmSync(iRoot, { recursive: true, force: true });
    const iHelper = new cal.CalendarHelper(iRoot, join(ROOT, "native/macos-calendar/main.swift"), invRunner);
    iHelper.rememberDedicated({ name: "规划", id: "c-mine", account: "iCloud" });
    const iTools = new Map();
    const iQuestions = [];
    let iAnswer = { status: "answered", reply: "同意" };
    // Asking switched off: invitations ask anyway.
    const iConfig = { macCalendarName: "规划", macCalendarAsk: false, allowFrom: [] };
    cal.registerCalendarTools({ tools: { register: (t) => iTools.set(t.name, t) } }, {
      config: iConfig, getAccount: () => ({ configured: true, userId: "owner@im.wechat" }),
      activeSender: () => "owner@im.wechat", askOwner: async (q) => { iQuestions.push(q); return iAnswer; }, helper: iHelper,
    });
    const ev = (args) => iTools.get("calendar_events").execute({ from: "2026-10-01", to: "2026-11-30", ...args });
    const add = (args) => iTools.get("calendar_add_event").execute(args);
    const change = (args) => iTools.get("calendar_change_event").execute(args);
    const handle = (summary, title, label) => new RegExp(`${title}[^\\n]*\\[${label}\\] #(e[0-9a-f]{8,})`).exec(summary)?.[1];
    const since = (n) => invCalls.slice(n).map((c) => `${c.cmd}${c.check ? "?" : ""}`).join();

    const plain = await ev({});
    let listed = await ev({ attendees: true });
    check("invite: with attendees:true the listing names who is on an event — names, shortened addresses, reply status, a #p handle — never a full address",
      /参与者：你（组织者）；Alice #p[0-9a-f]{8}（a\*\*\*@college\.example，已接受）；Bob #p[0-9a-f]{8}（b\*\*\*@mail\.example，未回复）；Room 1（r\*\*\*@resource\.example，会议室，已接受）/.test(listed.summary)
        && !/alice@college|bob@mail|me@icloud/.test(listed.summary) && !/参与者/.test(plain.summary)
        && invCalls.find((c) => c.cmd === "events" && c.people === true) !== undefined, listed.summary);
    check("invite: two calendars with the same title are told apart by their account (and only those)",
      /\[Calendar · Work Exchange\]/.test(listed.summary) && /\[Calendar · iCloud\]/.test(listed.summary) && /\[规划\]/.test(listed.summary), listed.summary);
    check("invite: …and who organises shows in the count (nothing said when nobody is named organizer)",
      /4 人（你组织）/.test(plain.summary) && /别人的会 · 2 人（别人邀请你）/.test(plain.summary) && /无主的会 · 2 人 \[/.test(plain.summary), plain.summary);
    const byAddress = await ev({ attendees: true, query: "alice@college.example" });
    check("invite: a query never confirms a full address (it matches names and shortened addresses only)", /，0 条/.test(byAddress.summary), byAddress.summary);
    const byName = await ev({ attendees: true, query: "bob" });
    check("invite: with attendees, a query also finds people by name", /，2 条/.test(byName.summary) && /周四聚餐/.test(byName.summary) && /无主的会/.test(byName.summary), byName.summary);

    // 「和上次一样的人」: the earlier event's calendar (the same sender), everyone but the owner, asked first.
    const dinnerTag = handle(listed.summary, "周四聚餐", "Calendar · Work Exchange");
    let n = invCalls.length;
    let q = iQuestions.length;
    const made = await add({ title: "周四聚餐", start: "2026-11-19 19:30", end: "2026-11-19 21:00", location: "Garden Cafe", invite_from: `#${dinnerTag}` });
    const commit = invCalls.at(-1);
    check("invite: invite_from copies the people of the earlier event into its own calendar, asking the owner first (asking off notwithstanding)",
      made.ok && since(n) === "eventDetail,invite?,invite" && iQuestions.length === q + 1 && commit.calendarId === "c-office" && commit.check === undefined
        && JSON.stringify(commit.people.map((p) => p.email)) === JSON.stringify(["alice@college.example", "bob@mail.example"])
        && commit.expectPeople === undefined && commit.fields.location === "Garden Cafe", `${since(n)} ${JSON.stringify(commit)}`);
    const asked1 = iQuestions.at(-1);
    check("invite: the question says what, where, from which address, and exactly who (calendar addresses shortened), and what was left out",
      /要建这个日程并发邀请吗？/.test(asked1) && /「周四聚餐」11-19 周四 19:30–21:00/.test(asked1) && /地点：Garden Cafe/.test(asked1)
        && /放在你的「Calendar」日历（Work Exchange），邀请从 me@office\.example 发出/.test(asked1)
        && /邀请 2 位（10-08「周四聚餐」上的人）：\n· Alice（a\*\*\*@college\.example）\n· Bob（b\*\*\*@mail\.example）/.test(asked1)
        && /没带上：Room 1（会议室）/.test(asked1) && /回「同意」就发出邀请，回别的就不动。$/.test(asked1) && !/me@icloud/.test(asked1), asked1);
    check("invite: the reply names people, promises no more than handing it to the account, and holds no address",
      /已建好：11-19 周四 19:30–21:00「周四聚餐」，在「Calendar」（Work Exchange）#e[0-9a-f]{8}/.test(made.summary)
        && /邀请了 Alice、Bob，交给 Work Exchange 发出/.test(made.summary) && !/@/.test(made.summary), made.summary);

    // Only an approval word sends (同意 and the like, not 好 / ok); anything else is passed on and nothing is saved.
    // A 好-like reply is called what it is (not a yes here), anything else goes to the bot to act on.
    for (const reply of ["嗯", "是", "对", "等一下", "好", "好的", "ok", "发吧"]) {
      iAnswer = { status: "answered", reply };
      n = invCalls.length;
      const r = await add({ title: "周四聚餐", start: "2026-11-19 19:30", invite_from: `#${dinnerTag}` });
      const soft = !["等一下", "发吧"].includes(reply);
      check(`invite: 「${reply}」 does not send an invitation${soft ? ", and the bot is told it takes 「同意」" : ", and the words go to the bot"}`,
        !r.ok && !invCalls.slice(n).some((c) => c.cmd === "invite" && !c.check)
        && new RegExp(`机主回复「${reply}」`).test(r.summary) && /没有发邀请/.test(r.summary)
        && (soft ? /没有执行：发邀请要回「同意」才算/.test(r.summary) && !/按这句话再处理/.test(r.summary) : /按这句话再处理/.test(r.summary)), r.summary);
    }
    iAnswer = { status: "timeout" };
    n = invCalls.length;
    const quiet = await add({ title: "周四聚餐", start: "2026-11-19 19:30", invite_from: `#${dinnerTag}` });
    check("invite: silence sends nothing", !quiet.ok && /10 分钟没回复/.test(quiet.summary) && !invCalls.slice(n).some((c) => c.cmd === "invite" && !c.check));
    iAnswer = { status: "answered", reply: "同意。" };
    check("invite: isClearYes takes the approval words only (同意、允许、批准、确认、yes、allow、approve)",
      ["同意", "同意。", "允许", "批准", "确认", "Yes", "allow", "approve!"].every((w) => cal.isClearYes(w))
        && !["好", "好的。", "发吧", "OK", "嗯", "是的", "对", "好吧不行", "同意吗？不"].some((w) => cal.isClearYes(w)) && !cal.isClearYes(null));

    // Typed addresses (already in the conversation) are shown in full; #p handles and names resolve to what was listed.
    const bobTag = /Bob #(p[0-9a-f]{8,})/.exec(listed.summary)?.[1];
    n = invCalls.length;
    const typed = await add({ title: "下午茶", start: "2026-11-20 15:00", invite: `Carol <carol@x.example>, #${bobTag}, Alice` });
    const asked2 = iQuestions.at(-1);
    check("invite: without invite_from it goes into the bot's own calendar; typed addresses are shown in full, listed people shortened",
      typed.ok && invCalls.at(-1).calendarId === "c-mine" && /放在你的「规划」日历（iCloud），邀请从 me@icloud\.example 发出/.test(asked2)
        && /· Carol <carol@x\.example>/.test(asked2) && /· Bob（b\*\*\*@mail\.example）/.test(asked2) && /· Alice（a\*\*\*@college\.example）/.test(asked2)
        && JSON.stringify(invCalls.at(-1).people.map((p) => p.email)) === JSON.stringify(["carol@x.example", "bob@mail.example", "alice@college.example"]), asked2);
    const self = await add({ title: "自己", start: "2026-11-20 15:00", invite: "me@icloud.example" });
    check("invite: the owner's own address is never invited", !self.ok && /没有要邀请的人/.test(self.summary), self.summary);
    const stranger = await add({ title: "x", start: "2026-11-20 15:00", invite: "王五" });
    check("invite: a bare name nobody was seen with is refused (no guessing from Contacts)", !stranger.ok && /不是邮箱地址，也不是查到过的参与者/.test(stranger.summary));
    const unknownP = await add({ title: "x", start: "2026-11-20 15:00", invite: "#p00000000" });
    check("invite: an unknown #p handle is refused", !unknownP.ok && /不认识 #p00000000/.test(unknownP.summary));
    q = iQuestions.length;
    const local1 = await add({ title: "x", start: "2026-11-20 15:00", invite: "carol@x.example", calendar: "本地" });
    check("invite: a calendar that sends no invitations (On My Mac) is refused before asking", !local1.ok && /本机日历/.test(local1.summary) && iQuestions.length === q, local1.summary);

    // An existing event: the people are added in one save with the other changes, the people seen are expected.
    listed = await ev({ attendees: true });
    n = invCalls.length;
    const copyTag = handle(listed.summary, "周四聚餐", "规划");
    const added = await change({ event: `#${copyTag}`, action: "update", notes: "19:30 集合", invite_from: `#${handle(listed.summary, "周四聚餐", "Calendar · Work Exchange")}` });
    const asked3 = iQuestions.at(-1);
    check("invite: people added to an existing event, with its other changes, in one question and one save",
      added.ok && since(n) === "eventDetail,invite?,invite" && invCalls.at(-1).eventId === "ev-copy" && invCalls.at(-1).fields.notes === "19:30 集合"
        && JSON.stringify(invCalls.at(-1).expectPeople) === "[]"
        && /要给你「规划」日历（iCloud）里的「周四聚餐」（11-19 周四 19:30–21:00）加人并发邀请吗？/.test(asked3)
        && /同时改成：备注换成「19:30 集合」/.test(asked3) && /备注（对方也看得到）：19:30 集合/.test(asked3), `${since(n)}\n${asked3}`);
    q = iQuestions.length;
    const notMine = await change({ event: `#${handle(listed.summary, "别人的会", "Calendar · iCloud")}`, action: "update", invite: "carol@x.example" });
    check("invite: an event someone else organises gets no new people (refused before asking)",
      !notMine.ok && /你不是组织者/.test(notMine.summary) && iQuestions.length === q, notMine.summary);
    const both = await change({ event: `#${copyTag}`, action: "delete", invite: "carol@x.example" });
    check("invite: delete and invite together are refused", !both.ok && /不能一起做/.test(both.summary));

    // Nothing empty invites anyone: a model filling every parameter changes nothing.
    n = invCalls.length;
    q = iQuestions.length;
    const filled = await add({ title: "读书", start: "2026-11-20 09:00", invite: "", invite_from: "none", calendar: "", alert: "" });
    // (The host itself refuses a non-string here before the tool runs: the model gets an error, nobody an invitation.)
    const filledArr = await add({ title: "读书", start: "2026-11-20 09:00", invite: "[]", invite_from: "无" });
    check("invite: empty invite / invite_from (\"\", none, [], 无) invite nobody and ask nothing",
      filled.ok && filledArr.ok && since(n) === "ensureCalendar,add,ensureCalendar,add" && iQuestions.length === q, since(n));
    n = invCalls.length;
    await ev({ attendees: false });
    check("invite: attendees:false asks the helper for no people", invCalls.at(-1).cmd === "events" && invCalls.at(-1).people === undefined);
    check("invite: givenList / parseInvitee",
      cal.givenList("false") === undefined && cal.givenList("0") === undefined && cal.givenList("[ ]") === undefined && cal.givenList("undefined") === undefined
        && cal.parseInvitee("a?b@x.test") === undefined && cal.parseInvitee("a%41@x.test") === undefined && cal.parseInvitee("a&b=c@x.test") === undefined
        && cal.givenList("") === undefined && cal.givenList(" none ") === undefined && cal.givenList([]) === undefined && cal.givenList(0) === undefined
        && cal.givenList(false) === undefined && cal.givenList(["#pabcdef12", "x@y.co"]) === "#pabcdef12,x@y.co"
        && JSON.stringify(cal.parseInvitee("名字 <a@b.co>")) === '{"email":"a@b.co","name":"名字"}'
        && JSON.stringify(cal.parseInvitee("a@b.co (Bob)")) === '{"email":"a@b.co","name":"Bob"}'
        && cal.parseInvitee("a@b") === undefined && cal.parseInvitee("a@b.co, c@d.co") === undefined && cal.maskEmail("alice@x.org") === "a***@x.org");

    // A handle as the listing shows it, with the name in front, is taken as the handle.
    listed = await ev({ attendees: true });
    const aliceTag = /Alice #(p[0-9a-f]{8,})/.exec(listed.summary)?.[1];
    const copied = await add({ title: "下午茶", start: "2026-11-20 15:00", invite: `Alice #${aliceTag}（a***@college.example，已接受）` });
    check("invite: 「Alice #p…（…）」 copied from the listing is taken as that handle",
      copied.ok && JSON.stringify(invCalls.at(-1).people.map((p) => p.email)) === '["alice@college.example"]', copied.summary);
    // The listing's label for a calendar names the calendar the event is already in: no move.
    q = iQuestions.length;
    const sameCal = await change({ event: `#${handle(listed.summary, "自习", "Calendar · iCloud")}`, action: "update", calendar: "Calendar · iCloud", invite: "carol@x.example" });
    check("invite: naming the event's own calendar by its listing label is no move (people are added)",
      sameCal.ok && iQuestions.length === q + 1 && invCalls.at(-1).cmd === "invite" && invCalls.at(-1).eventId === "ev-solo", sameCal.summary);
    await change({ event: `#${handle(listed.summary, "自习", "Calendar · iCloud")}`, action: "update", calendar: "Calendar · iCloud", title: "自习室" });
    check("invite: …and in a plain update it is not a move either", invCalls.at(-1).cmd === "update" && invCalls.at(-1).calendarId === undefined, JSON.stringify(invCalls.at(-1)));
    const noOrg = await change({ event: `#${handle(listed.summary, "无主的会", "Calendar · iCloud")}`, action: "update", invite: "carol@x.example" });
    check("invite: people on an event with no named organizer: no one is added (the owner is not known to organise it)",
      !noOrg.ok && /你不是组织者/.test(noOrg.summary), noOrg.summary);

    // An event other people are on asks before any change, in any calendar — the bot's own included — naming them.
    listed = await ev({ attendees: true });
    q = iQuestions.length;
    iAnswer = { status: "answered", reply: "确认" };
    await change({ event: `#${handle(listed.summary, "周会", "规划")}`, action: "update", start: "2026-11-17 16:00" });
    check("invite: a change to an event with people in the bot's own calendar asks (asking off notwithstanding), naming them, saved only if they are still the ones on it",
      iQuestions.length === q + 1 && /2 位参与者（除你以外：Alice）/.test(iQuestions.at(-1)) && invCalls.at(-1).cmd === "update"
        && invCalls.at(-1).expectAttendeeCount === 2 && JSON.stringify(invCalls.at(-1).expectPeople) === '["alice@college.example","me@icloud.example"]',
      `${iQuestions.at(-1)} ${JSON.stringify(invCalls.at(-1))}`);
    iAnswer = { status: "answered", reply: "嗯" };
    n = invCalls.length;
    const soft = await change({ event: `#${handle(listed.summary, "周会", "规划")}`, action: "delete" });
    check("invite: deleting an event other people are on takes an approval word, not a bare 嗯 (cancellations cannot be taken back)",
      !soft.ok && !invCalls.slice(n).some((c) => c.cmd === "delete") && /机主回复「嗯」/.test(soft.summary), soft.summary);
    iAnswer = { status: "answered", reply: "好" };
    n = invCalls.length;
    const okOthers = await change({ event: `#${handle(listed.summary, "周会", "规划")}`, action: "delete" });
    check("invite: …nor 好 (the owner's choice), and the question says to answer 同意",
      !okOthers.ok && !invCalls.slice(n).some((c) => c.cmd === "delete") && /回「同意」就执行，回别的就不动。$/.test(iQuestions.at(-1)), iQuestions.at(-1));
    q = iQuestions.length;
    await change({ event: `#${copyTag}`, action: "update", title: "聚餐" });
    check("invite: …one with nobody on it is changed without a question, expecting nobody",
      iQuestions.length === q && invCalls.at(-1).cmd === "update" && invCalls.at(-1).expectAttendeeCount === 0, JSON.stringify(invCalls.at(-1)));
    check("invite: splitEntries keeps a listing line whole", JSON.stringify(cal.splitEntries("Alice #pab12cd34（a***@x.org，已接受）, b@y.co；C <c@z.co>"))
      === '["Alice #pab12cd34（a***@x.org，已接受）","b@y.co","C <c@z.co>"]');

    // An older helper (protocol 3): it says so, and points at 一键授权.
    protocol = 3;
    const oldList = await ev({ attendees: true });
    check("invite: an older helper's listing says it cannot see people and points at 一键授权", /看不到参与者名单/.test(oldList.summary) && /一键授权/.test(oldList.summary), oldList.summary);
    const oldInvite = await add({ title: "x", start: "2026-11-20 15:00", invite_from: `#${dinnerTag}` });
    check("invite: …and inviting through it is refused the same way (an older build never invites silently)",
      !oldInvite.ok && /小程序还是旧版/.test(oldInvite.summary), oldInvite.summary);
    protocol = 4;
    check("invite: the add tool no longer says it cannot invite, and tells the model it asks by itself and to keep notes clean",
      !/cannot invite/.test(iTools.get("calendar_add_event").description)
        && /ALWAYS asks the owner on WeChat first/.test(iTools.get("calendar_add_event").description)
        && /keep private notes out/.test(iTools.get("calendar_add_event").description));
    rmSync(iRoot, { recursive: true, force: true });
  }

  // A message written before the question reached the owner does not answer it (a few seconds of clock slack).
  {
    const { PendingRegistry, NOT_BEFORE_SLACK_MS } = await import(join(ROOT, "lib/pending.js"));
    const reg = new PendingRegistry();
    let got = "unanswered";
    reg.push({ tag: "question", sender: "owner", notBefore: 100_000, resolve: (r) => { got = r; } });
    const early = reg.popFor("owner", 100_000 - NOT_BEFORE_SLACK_MS - 1);
    const late = reg.popFor("owner", 100_000 - 1_000);
    check("pending: a reply written before the question was delivered is not its answer; one within the clock slack or later is",
      early === undefined && late !== undefined && late.notBefore === 100_000);
    reg.push({ tag: "question", sender: "owner", resolve: () => {} });
    check("pending: …and entries without a time (approvals, questions) are answered as before", reg.popFor("owner", 1) !== undefined);
    const bridgeSrc2 = readFileSync(join(ROOT, "src/bridge.ts"), "utf-8");
    const inboundSrc = readFileSync(join(ROOT, "src/inbound.ts"), "utf-8");
    check("pending: askOwner stamps the delivery time, and inbound passes the message's own time",
      /notBefore: Date\.now\(\),/.test(bridgeSrc2) && /const writtenAt = typeof msg\.create_time_ms === "number" \? msg\.create_time_ms : undefined;/.test(inboundSrc)
        && /this\.pending\.popFor\(sender, writtenAt\)/.test(inboundSrc) && /this\.pending\.waitsFor\(sender, writtenAt\)/.test(inboundSrc));
  }

  // The owner-only question on a real bridge: to the owner, after delivery, and never a stale yes.
  {
    const { WechatBridge } = await import(join(ROOT, "lib/bridge.js"));
    const { PendingRegistry } = await import(join(ROOT, "lib/pending.js"));
    const { DEFAULT_CONFIG } = await import(join(ROOT, "lib/config.js"));
    const sent = [];
    let failSend = false;
    const pending = new PendingRegistry();
    const config = { ...DEFAULT_CONFIG, sessionId: "sim-wechat", autoMemory: false, idleCompaction: false };
    const deps = { getAccount: () => ({ configured: true, userId: "owner@im.wechat" }), getContextToken: () => "", pending };
    const bridge = new WechatBridge({ agents: { get: () => undefined } }, config, async (to, text) => {
      if (failSend) throw new Error("sendMessage ret=-2 errmsg=prepare failed");
      sent.push({ to, text });
    }, deps);
    const asking = bridge.askOwner("要删掉吗？", 2_000);
    await sleep(20);
    const entry = pending.popFor("owner@im.wechat");
    check("askOwner: the question goes to the account owner, and only then waits for an answer",
      sent.length === 1 && sent[0].to === "owner@im.wechat" && entry !== undefined);
    entry?.resolve("好");
    const got = await asking;
    check("askOwner: …the reply comes back as an answer", got.status === "answered" && got.reply === "好");
    failSend = true;
    const lost = await bridge.askOwner("要删掉吗？", 2_000);
    check("askOwner: a question WeChat refused is reported as undelivered, and nothing is left waiting for the next message",
      lost.status === "undelivered" && pending.popFor("owner@im.wechat") === undefined);
    failSend = false;
    const late = await bridge.askOwner("要删掉吗？", 30);
    check("askOwner: no answer in time is a timeout, and the question is withdrawn",
      late.status === "timeout" && pending.popFor("owner@im.wechat") === undefined);
    await bridge.dispose();
  }
  setLogLevel("info");
}

// ------------------------------------------------------------- 全天候秘书 · 闹钟(2026-10-22)
// 闹钟 = 「提醒事项」里的紧急提醒:到点像闹钟一样响(响在「查找」里作为“我的位置”的设备上,一般是 iPhone),
// 不靠微信。放在机器人自己的闹钟清单里,第一次按「<日历名> 闹钟」建,之后按编号认;小程序经私有的
// ReminderKit 去设(这里用假的小程序,不碰真的提醒事项)。
{
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const { setLogLevel } = await import(join(ROOT, "lib/ilink/util/logger.js"));
  setLogLevel("error");
  const calA = await import(join(ROOT, "lib/mac-calendar.js"));
  const alarmsMod = await import(join(ROOT, "lib/mac-alarms.js"));
  const { zonedDate } = await import(join(ROOT, "lib/localtime.js"));
  const { createHash } = await import("node:crypto");
  const aCalls = [];
  let reminders = "fullAccess";
  let lists = [];
  let items = []; // { listId, id, title, due?, urgent, completed, notes? }
  let oldHelper = false;
  let urgentWorks = true;
  let dropNext = false;
  /** Answered once instead of the real thing (a thrown value when it is null or an Error). */
  let failNext = null;
  let nextId = 0;
  const shown = (a) => {
    const { listId: _listId, ...rest } = a;
    return rest;
  };
  const aRunner = async (req) => {
    aCalls.push(req);
    if (failNext !== null && failNext.cmd === req.cmd) {
      const res = failNext.res;
      failNext = null;
      if (res === null || res instanceof Error) throw res;
      return res;
    }
    if (oldHelper && (req.cmd.startsWith("alarm") || req.cmd === "ensureAlarmList")) return { ok: false, code: "bad_request", error: `unknown command ${req.cmd}` };
    if (req.cmd === "status") return { ok: true, authorization: "fullAccess", reminders, protocol: 3, alarms: "supported" };
    if (reminders !== "fullAccess") return { ok: false, code: "reminders_not_authorized", error: reminders };
    switch (req.cmd) {
      case "ensureAlarmList": {
        const known = lists.find((l) => l.id === req.knownId);
        if (known) return { ok: true, list: known, created: false };
        const same = lists.find((l) => l.name === req.name);
        if (same) return { ok: true, list: same, created: false, adopted: true };
        const list = { id: `L${++nextId}`, name: req.name, account: "iCloud" };
        lists.push(list);
        return { ok: true, list, created: true };
      }
      case "alarmAdd": {
        if (dropNext) { dropNext = false; lists = []; }
        if (!lists.some((l) => l.id === req.listId)) return { ok: false, code: "no_list", error: "the alarm list is gone" };
        const a = {
          listId: req.listId, id: `R${++nextId}`, title: req.title, urgent: urgentWorks,
          due: /(?:Z|[+-]\d{2}:\d{2})$/.test(req.due) ? alarmsMod.isoAt(new Date(req.due)) : alarmsMod.isoAt(alarmsMod.parseAlarmTime(req.due).at),
          completed: false, ...(req.notes ? { notes: req.notes } : {}),
        };
        items.push(a);
        return { ok: true, alarm: shown(a) };
      }
      case "alarms":
        if (!lists.some((l) => l.id === req.listId)) return { ok: false, code: "no_list", error: "the alarm list is gone" };
        return { ok: true, alarms: items.filter((a) => a.listId === req.listId).map(shown), list: lists.find((l) => l.id === req.listId) };
      case "alarmDelete": {
        const a = items.find((x) => x.id === req.id && x.listId === req.listId);
        if (a === undefined) return { ok: false, code: "no_alarm", error: "gone" };
        items = items.filter((x) => x !== a);
        return { ok: true, alarm: shown(a) };
      }
      case "alarmComplete": {
        let n = 0;
        for (const a of items) if (a.listId === req.listId && req.ids.includes(a.id) && !a.completed) { a.completed = true; n += 1; }
        return { ok: true, completed: n };
      }
      default: return { ok: false, code: "bad_request", error: `unknown command ${req.cmd}` };
    }
  };
  const aRoot = join(tmpdir(), `clawbot-alarms-${process.pid}`);
  rmSync(aRoot, { recursive: true, force: true });
  const aHelper = new calA.CalendarHelper(aRoot, join(ROOT, "native/macos-calendar/main.swift"), aRunner);
  const aConfig = { macCalendarName: "", allowFrom: [] };
  const service = new alarmsMod.AlarmService(aHelper, () => aConfig.macCalendarName);
  const aTools = new Map();
  let aSender = "owner@im.wechat";
  let aOwner = "owner@im.wechat";
  alarmsMod.registerAlarmTools({ tools: { register: (t) => aTools.set(t.name, t) } }, {
    config: aConfig, getAccount: () => ({ configured: true, userId: aOwner }), activeSender: () => aSender, alarms: service,
  });
  check("alarms: three tools", ["alarm_set", "alarm_list", "alarm_cancel"].every((n) => aTools.has(n)));
  const set = (args) => aTools.get("alarm_set").execute(args);
  const listAlarms = () => aTools.get("alarm_list").execute({});
  const cancel = (alarm) => aTools.get("alarm_cancel").execute({ alarm });
  const tagOf = (summary, title) => new RegExp(`「${title}」[^\\n]*#(a[0-9a-f]{8,})`).exec(summary)?.[1];
  // Days from today, so the tests keep working whenever they run.
  const day = (n) => zonedDate(new Date(Date.now() + n * 86_400_000));
  const at = (n, hm) => `${day(n)} ${hm}`;
  const when = (text) => alarmsMod.alarmWhen(alarmsMod.parseAlarmTime(text).at);

  let r = await set({ time: at(30, "07:00"), title: "起床" });
  check("alarms: no calendar name yet: it says where to set one, and touches nothing",
    !r.ok && /专用日历还没起名字/.test(r.summary) && /全天候秘书/.test(r.summary) && aCalls.length === 0, r.summary);
  aConfig.macCalendarName = "规划";
  r = await set({ time: "", title: "", note: "" });
  check("alarms: a time is required (an empty one counts as missing)", !r.ok && /要给出响的时间/.test(r.summary) && aCalls.length === 0);
  r = await set({ time: day(30) });
  check("alarms: a date alone is not an alarm time", !r.ok && /一定要有钟点/.test(r.summary));
  r = await set({ time: "2027-02-30 07:00" });
  check("alarms: a date that does not exist is refused, not rolled over", !r.ok && /不是一个真实存在的时间/.test(r.summary));
  r = await set({ time: "2020-01-01 07:00" });
  check("alarms: a time in the past is refused", !r.ok && /已经过了/.test(r.summary) && aCalls.length === 0);
  r = await set({ time: at(500, "07:00") });
  check("alarms: more than a year ahead is refused (that belongs in the calendar)", !r.ok && /一年多以后/.test(r.summary) && aCalls.length === 0);

  r = await set({ time: at(30, "07:00"), title: "起床", note: "" });
  const add1 = aCalls.find((c) => c.cmd === "alarmAdd");
  check("alarms: the first alarm makes the list 「规划 闹钟」, looks at what is set, and sends the wall clock (macOS works out the instant)",
    r.ok && aCalls[0].cmd === "ensureAlarmList" && aCalls[0].name === "规划 闹钟" && aCalls[0].knownId === undefined
      && aCalls[1].cmd === "alarms" && add1 !== undefined && add1.due === `${day(30)}T07:00` && add1.title === "起床" && !("notes" in add1)
      && add1.listId === lists[0].id, JSON.stringify(add1));
  check("alarms: the answer gives the day, the time, the list and a handle — and promises nothing about a phone it cannot see",
    r.summary.includes(`已设闹钟：${when(at(30, "07:00"))}「起床」`) && /#a[0-9a-f]{8}\b/.test(r.summary) && /「规划 闹钟」/.test(r.summary)
      && !/iPhone 上响/.test(r.summary), r.summary);
  check("alarms: the list is remembered by id, with the name Reminders gave it",
    aHelper.alarmList()?.id === lists[0].id && aHelper.alarmList()?.name === "规划 闹钟");
  aCalls.length = 0;
  r = await set({ time: `${day(29)}T06:30`, title: "", note: "带护照" });
  const add2 = aCalls.find((c) => c.cmd === "alarmAdd");
  check("alarms: the next one asks for the known list; an empty title becomes 闹钟; a note goes along",
    r.ok && aCalls[0].knownId === lists[0].id && add2?.title === "闹钟" && add2?.notes === "带护照", r.summary);

  // The same alarm twice (a retry after a timeout, a routine run twice): found, not set again.
  aCalls.length = 0;
  r = await set({ time: at(30, "07:00"), title: "起床" });
  check("alarms: the same time and title is not set twice; it says it is already set",
    r.ok && /已经设过了/.test(r.summary) && !aCalls.some((c) => c.cmd === "alarmAdd")
      && items.filter((a) => a.title === "起床").length === 1, r.summary);
  r = await set({ time: at(30, "07:00"), title: "吃药" });
  check("alarms: …a different title at the same minute is a different alarm", r.ok && /已设闹钟/.test(r.summary), r.summary);

  // What alarm_list shows.
  const listId = lists[0].id;
  const iso = (ms) => new Date(ms).toISOString();
  items.push({ listId, id: "Rdone", title: "旧的", due: iso(Date.now() - 30 * 86_400_000), urgent: true, completed: true });
  items.push({ listId, id: "Rplain", title: "普通提醒", due: alarmsMod.parseAlarmTime(at(31, "08:00")).at.toISOString(), urgent: false, completed: false });
  items.push({ listId, id: "Rnotime", title: "护照放包里", urgent: true, completed: false });
  items.push({ listId, id: "Rrang", title: "刚响过", due: iso(Date.now() - 3_600_000), urgent: true, completed: false });
  items.push({ listId, id: "Rold", title: "很早响过", due: iso(Date.now() - 3 * 3_600_000), urgent: true, completed: false });
  items.push({ listId, id: "Rtodo", title: "自己的待办", due: iso(Date.now() - 4 * 3_600_000), urgent: false, completed: false });
  items.push({ listId, id: "Rforeign", title: "别人设的紧急提醒", due: iso(Date.now() - 5 * 3_600_000), urgent: true, completed: false });
  aHelper.rememberCreatedAlarm("Rold");
  aCalls.length = 0;
  const listed = await listAlarms();
  check("alarms: the list shows what has not rung yet, soonest first; completed ones are left out",
    listed.ok && /还没响的闹钟（4 个）/.test(listed.summary)
      && listed.summary.indexOf("06:30") < listed.summary.indexOf("「起床」") && !/旧的/.test(listed.summary), listed.summary);
  check("alarms: …one that is not urgent says it will only notify", /普通提醒」（不是紧急提醒，只会通知/.test(listed.summary));
  check("alarms: …one without a time is listed with a handle, not counted as rung",
    /没有时间、不会响的（1 个）/.test(listed.summary) && tagOf(listed.summary, "护照放包里") !== undefined, listed.summary);
  check("alarms: …ones whose time passed but are still open are listed with handles too",
    /时间已经过了、还没勾掉的（4 个）/.test(listed.summary) && tagOf(listed.summary, "刚响过") !== undefined, listed.summary);
  await sleep(20);
  const tidied = aCalls.find((c) => c.cmd === "alarmComplete");
  check("alarms: alarms the plugin set that rang hours ago are marked done in the background (not one that just rang, a to-do, or one it did not set)",
    tidied !== undefined && tidied.ids.length === 1 && tidied.ids[0] === "Rold" && items.find((a) => a.id === "Rold").completed === true
      && items.find((a) => a.id === "Rrang").completed === false && items.find((a) => a.id === "Rtodo").completed === false
      && items.find((a) => a.id === "Rforeign").completed === false && !aHelper.createdAlarms().has("Rold"), JSON.stringify(tidied));
  const tag = tagOf(listed.summary, "起床");
  r = await cancel(`#${tag}`);
  check("alarms: cancel by handle removes that one alarm",
    r.ok && r.summary.includes(`已取消闹钟：${when(at(30, "07:00"))}「起床」`) && !items.some((a) => a.title === "起床"), r.summary);
  r = await cancel(`#${tag}`);
  check("alarms: the same handle again (or an unknown one) says to look again", !r.ok && /先用 alarm_list/.test(r.summary));
  r = await cancel(`＃${tagOf(listed.summary, "吃药").toUpperCase()}`);
  check("alarms: a handle typed in capitals, or with a full-width ＃, still works", r.ok, r.summary);

  // The calendar renamed on the card: the alarms already set stay reachable (the list is kept by id).
  r = await set({ time: at(40, "05:30"), title: "赶飞机" });
  aConfig.macCalendarName = "计划";
  aCalls.length = 0;
  const afterRename = await listAlarms();
  check("alarms: after renaming the calendar, the alarms already set are still listed (the list is kept by id)",
    afterRename.ok && /「赶飞机」/.test(afterRename.summary) && aCalls[0].knownId === listId && lists.length === 1, afterRename.summary);
  r = await cancel(`#${tagOf(afterRename.summary, "赶飞机")}`);
  check("alarms: …and can be cancelled", r.ok && !items.some((a) => a.title === "赶飞机"), r.summary);
  r = await set({ time: at(41, "05:30"), title: "又一个" });
  check("alarms: …new ones go in the same list, named as Reminders has it",
    r.ok && /「规划 闹钟」/.test(r.summary) && aHelper.alarmList()?.name === "规划 闹钟" && lists.length === 1, r.summary);

  // The list deleted on the phone: the next alarm makes a new one, under the name now on the card.
  lists = [];
  items = [];
  aCalls.length = 0;
  r = await set({ time: at(42, "07:00"), title: "开会" });
  check("alarms: a list deleted on the phone is made again (under the current name), and the alarm still lands",
    r.ok && lists.length === 1 && lists[0].name === "计划 闹钟" && aHelper.alarmList()?.id === lists[0].id && /「计划 闹钟」/.test(r.summary), r.summary);
  dropNext = true;
  aCalls.length = 0;
  r = await set({ time: at(42, "08:00"), title: "开会2" });
  check("alarms: a list that vanishes between the check and the write is made again once",
    r.ok && aCalls.filter((c) => c.cmd === "ensureAlarmList").length === 2 && aCalls.filter((c) => c.cmd === "alarmAdd").length === 2, r.summary);

  urgentWorks = false;
  r = await set({ time: at(43, "07:00"), title: "试试" });
  check("alarms: when Reminders did not keep it urgent, the model is told to say so", r.ok && /没能设成紧急提醒/.test(r.summary));
  urgentWorks = true;

  // Timeouts say what may have happened, for what was being done.
  const late = { ok: false, code: "timeout", error: "Clawbot-Calendar 没在 30 秒内回应" };
  failNext = { cmd: "alarmAdd", res: late };
  r = await set({ time: at(44, "07:00"), title: "超时" });
  check("alarms: a set that timed out says it may be set, and that setting it again is safe",
    !r.ok && /可能已经设上了/.test(r.summary) && /不会设两个/.test(r.summary), r.summary);
  const l2 = await listAlarms();
  failNext = { cmd: "alarmDelete", res: late };
  r = await cancel(`#${tagOf(l2.summary, "开会2")}`);
  check("alarms: a cancel that timed out says it may be cancelled (not 'set')", !r.ok && /可能已经取消了/.test(r.summary) && !/设上了/.test(r.summary), r.summary);
  failNext = { cmd: "alarms", res: late };
  r = await listAlarms();
  check("alarms: a listing that timed out just says to try later", !r.ok && /稍后再试/.test(r.summary) && !/alarm_list/.test(r.summary), r.summary);

  // Helper answers that make no sense are reported, not thrown.
  failNext = { cmd: "ensureAlarmList", res: { ok: true } };
  r = await set({ time: at(45, "07:00"), title: "坏回答" });
  check("alarms: an answer without the list is a message, not a crash", !r.ok && /回答不完整/.test(r.summary), r.summary);
  failNext = { cmd: "alarms", res: { ok: true, alarms: { not: "a list" } } };
  r = await listAlarms();
  check("alarms: alarms that are not a list read as none", r.ok && /没有还没响的闹钟/.test(r.summary), r.summary);
  failNext = { cmd: "alarmAdd", res: { ok: true } };
  r = await set({ time: at(45, "07:30"), title: "坏回答2" });
  check("alarms: a set answered without the alarm says to look before trying again", !r.ok && /alarm_list/.test(r.summary), r.summary);
  failNext = { cmd: "ensureAlarmList", res: null };
  r = await set({ time: at(45, "08:00"), title: "抛了个空" });
  check("alarms: a runner that throws no error at all is still a message", !r.ok && /闹钟操作失败/.test(r.summary), r.summary);

  reminders = "notDetermined";
  r = await set({ time: at(46, "07:00") });
  check("alarms: no Reminders permission yet: it points at 一键授权, at the Mac", !r.ok && /一键授权/.test(r.summary) && /Mac 前/.test(r.summary), r.summary);
  reminders = "denied";
  r = await set({ time: at(46, "07:00") });
  check("alarms: a refused permission says where to turn it on", !r.ok && /隐私与安全 → 提醒事项/.test(r.summary));
  reminders = "fullAccess";
  oldHelper = true;
  r = await set({ time: at(46, "07:00") });
  check("alarms: a helper built before the alarms says to update it with 一键授权", !r.ok && /旧版/.test(r.summary) && /一键授权/.test(r.summary), r.summary);
  oldHelper = false;

  // While the Reminders prompt is on the Mac's screen, alarms answer "waiting" at once; the calendar goes ahead.
  const calShared = globalThis[Symbol.for("clawbot.calendar")];
  calShared.pending = { calendar: false, reminders: true };
  aCalls.length = 0;
  r = await set({ time: at(46, "07:00") });
  await aHelper.call({ cmd: "events", from: "2026-10-15", to: "2026-10-16" });
  calShared.pending = undefined;
  check("alarms: while the Reminders prompt is up, alarm tools say so at once; the calendar's commands still go through",
    !r.ok && /正在等 Mac 上的授权/.test(r.summary) && aCalls.every((c) => c.cmd === "events") && aCalls.length === 1, r.summary);

  aSender = "friend@im.wechat";
  r = await set({ time: at(46, "07:00") });
  check("alarms: only the owner — and the refusal speaks of alarms, not the calendar", !r.ok && /闹钟只对机主开放/.test(r.summary));
  aSender = undefined;
  r = await listAlarms();
  check("alarms: the owner using the bot's session from the web UI is allowed", r.ok, r.summary);
  aSender = "owner@im.wechat";
  aConfig.allowFrom = ["owner@im.wechat", "friend@im.wechat"];
  r = await listAlarms();
  check("alarms: with others on the allow list the tools refuse", !r.ok && /闹钟工具不开放/.test(r.summary));
  aConfig.allowFrom = [];
  aOwner = "";
  r = await listAlarms();
  check("alarms: with no known owner id the tools fail closed", !r.ok && /不知道机主是谁/.test(r.summary));
  aOwner = "owner@im.wechat";

  // Two sets of the same alarm at once (a retry racing the first try): one alarm, not two.
  const [same1, same2] = await Promise.all([set({ time: at(47, "06:00"), title: "同时" }), set({ time: at(47, "06:00"), title: "同时" })]);
  check("alarms: two sets of the same alarm at once make one alarm (the look and the add do not interleave)",
    same1.ok && same2.ok && [same1, same2].filter((x) => /已经设过了/.test(x.summary)).length === 1
      && items.filter((a) => a.title === "同时").length === 1, `${same1.summary} / ${same2.summary}`);

  const desc = aTools.get("alarm_set").description;
  check("alarms: the tool says when an alarm is right, where it rings, that it is never set twice, and how to move one",
    /闹钟, 叫醒/.test(desc) && /stays a WeChat reminder \(schedule_create\)/.test(desc) && /does not go through WeChat/.test(desc)
      && /Find My/.test(desc) && /never set twice/.test(desc) && /set the new time first, then cancel the old one/.test(desc));

  // Times: the owner's wall clock in, the exact instant (with its offset) out to the helper.
  check("alarms: parseAlarmTime takes a space or a T, and ignores seconds",
    alarmsMod.parseAlarmTime("2027-01-15 07:00").wall === "2027-01-15T07:00" && alarmsMod.parseAlarmTime("2027-1-5T7:05:30").wall === "2027-01-05T07:05");
  check("alarms: isoAt names the very same instant, with the owner's offset",
    [0, 1, 2, 3, 4, 5, 6, 7].every((k) => {
      const t = new Date(Date.UTC(2027, 0, 15 + k * 45, 12, 0));
      return new Date(alarmsMod.isoAt(t)).getTime() === t.getTime() && /[+-]\d{2}:\d{2}$/.test(alarmsMod.isoAt(t));
    }));
  check("alarms: a due time the helper reports is shown by its own wall clock (macOS's time-zone rules, not Node's)",
    alarmsMod.dueWhen("2026-11-15T07:00:00-05:00", new Date("2026-10-22T12:00:00Z")) === "11-15 周日 07:00"
      && alarmsMod.dueWhen("2027-01-02T06:30:00+08:00", new Date("2026-10-22T12:00:00Z")) === "2027-01-02 周六 06:30"
      && alarmsMod.dueWhen("nonsense") === "（没有时间）");
  check("alarms: alarmWhen shows the year only when it is not this year's (so a year slip shows)",
    alarmsMod.alarmWhen(new Date("2027-10-24T12:00:00Z"), new Date("2027-01-02T12:00:00Z")).startsWith("10-24 ")
      && alarmsMod.alarmWhen(new Date("2027-10-24T12:00:00Z"), new Date("2026-10-22T12:00:00Z")).startsWith("2027-10-24 "));
  {
    check("alarms: the hour skipped when the clocks go forward is not a time (New York, 2027-03-14 02:30)",
      "error" in alarmsMod.parseAlarmTime("2027-03-14 02:30") && !("error" in alarmsMod.parseAlarmTime("2027-03-14 03:30")));
    check("alarms: a winter time reads back with the winter offset", alarmsMod.parseAlarmTime("2027-01-15 07:00").at.toISOString() === "2027-01-15T12:00:00.000Z");
    const rep = alarmsMod.parseAlarmTime("2026-11-01 01:30");
    check("alarms: a time in the hour repeated when the clocks go back names two instants; the first is used (New York, 2026-11-01 01:30)",
      rep.at.toISOString() === "2026-11-01T05:30:00.000Z" && rep.repeated?.toISOString() === "2026-11-01T06:30:00.000Z"
        && alarmsMod.isoAt(rep.at) === "2026-11-01T01:30:00-04:00" && alarmsMod.isoAt(rep.repeated) === "2026-11-01T01:30:00-05:00");
    // In that hour, a time whose first instant has passed cannot be set: Reminders would read it back as the first.
    const realNow = Date.now;
    try {
      Date.now = () => Date.parse("2026-11-01T06:05:00Z"); // 01:05 EST, the second time round
      aCalls.length = 0;
      r = await set({ time: "2026-11-01 01:40", title: "重复的那一小时" });
      const refusedRepeat = !r.ok && /夏令时结束/.test(r.summary) && aCalls.length === 0;
      Date.now = () => Date.parse("2026-11-01T05:05:00Z"); // 01:05 EDT, the first time round
      r = await set({ time: "2026-11-01 01:40", title: "重复的那一小时" });
      const addRepeat = aCalls.find((c) => c.cmd === "alarmAdd");
      check("alarms: in the repeated hour, a time whose first instant passed is refused; one still ahead is set at that first instant",
        refusedRepeat && r.ok && addRepeat?.due === "2026-11-01T01:40:00-04:00", r.summary);
    } finally {
      Date.now = realNow;
    }
  }
  // Other zones, each in a child process: every quarter hour of each day the clocks change, against a brute-force scan.
  {
    const { execFileSync } = await import("node:child_process");
    const probe = `
      const m = await import(${JSON.stringify(pathToFileURL(join(ROOT, "lib/mac-alarms.js")).href)});
      const fmt = new Intl.DateTimeFormat("en-US", { timeZone: process.env.TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
      const wall = (ms) => { const p = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((x) => [x.type, x.value])); return p.year + "-" + p.month + "-" + p.day + "T" + p.hour + ":" + p.minute; };
      const pad = (n) => String(n).padStart(2, "0");
      let bad = 0, checked = 0, repeated = 0, skipped = 0;
      for (const [y, mo, d] of JSON.parse(process.env.DAYS)) {
        for (let h = 0; h < 24; h += 1) for (let mi = 0; mi < 60; mi += 15) {
          const text = y + "-" + pad(mo) + "-" + pad(d) + "T" + pad(h) + ":" + pad(mi);
          const local = Date.UTC(y, mo - 1, d, h, mi);
          const truth = [];
          for (let ms = local - 15 * 3600e3; ms <= local + 15 * 3600e3; ms += 15 * 60e3) if (wall(ms) === text) truth.push(ms);
          const got = m.parseAlarmTime(text);
          checked += 1;
          if (truth.length === 0) skipped += 1;
          if (truth.length > 1) repeated += 1;
          const ok = truth.length === 0
            ? "error" in got
            : !("error" in got) && got.at.getTime() === truth[0] && new Date(m.isoAt(got.at)).getTime() === truth[0]
              && (truth.length > 1 ? got.repeated?.getTime() === truth[1] : got.repeated === undefined);
          if (!ok) bad += 1;
        }
      }
      console.log(JSON.stringify({ bad, checked, repeated, skipped }));
    `;
    const zones = {
      "America/New_York": [[2026, 11, 1], [2027, 3, 14]],
      "Europe/London": [[2026, 10, 25], [2027, 3, 28]],
      "Australia/Lord_Howe": [[2027, 4, 4], [2026, 10, 4]],
      "Pacific/Chatham": [[2027, 4, 4], [2026, 9, 27]],
      "Asia/Shanghai": [[2026, 10, 25]],
    };
    for (const [zone, days] of Object.entries(zones)) {
      let out;
      try {
        const text = execFileSync(process.execPath, ["--input-type=module", "-e", probe], {
          env: { ...process.env, TZ: zone, DAYS: JSON.stringify(days) }, encoding: "utf-8",
        });
        out = JSON.parse(text.trim().split("\n").pop());
      } catch (err) {
        out = { bad: -1, error: String(err).slice(0, 200) };
      }
      check(`alarms: in ${zone}, wall-clock times on the days the clocks change read as the right instants (a repeated one as its first, a skipped one refused)`,
        out.bad === 0 && out.checked > 0 && (zone === "Asia/Shanghai" || (out.repeated > 0 && out.skipped > 0)), JSON.stringify(out));
    }
  }
  const now = new Date("2026-10-22T20:04:31Z");
  const t = alarmsMod.testAlarmTime(now).getTime();
  check("alarms: the test alarm is 2–3 minutes out, on a whole minute", t - now.getTime() >= 120_000 && t - now.getTime() < 180_000 && t % 60_000 === 0);

  // The card's buttons.
  const fakeRes = () => ({ status: 0, body: null, writeHead(code) { this.status = code; }, end(text) { this.body = JSON.parse(text); } });
  const post = (headers) => ({ method: "POST", headers: { host: "127.0.0.1:3080", "content-type": "application/json", ...headers } });
  const prepared = [];
  let plan = { ask: ["reminders"], denied: [] };
  const stubHelper = { prepare: async (force) => { prepared.push(force); }, invalidateStatus() {}, authorizePlan: async () => plan };
  let on = true;
  const cardDeps = { helper: stubHelper, alarms: service, enabled: () => on };
  let res = fakeRes();
  await alarmsMod.handleCardRoute("authorize", { method: "GET", headers: {} }, res, cardDeps);
  check("card buttons: GET is refused", res.status === 405 && prepared.length === 0);
  res = fakeRes();
  await alarmsMod.handleCardRoute("authorize", post({ origin: "https://evil.example" }), res, cardDeps);
  check("card buttons: another site's page is refused", res.status === 403 && prepared.length === 0);
  for (const kind of ["authorize", "test"]) {
    res = fakeRes();
    aCalls.length = 0;
    await alarmsMod.handleCardRoute(kind, post({ host: "evil.example:3080", origin: "http://evil.example:3080", "sec-fetch-site": "same-origin" }), res, cardDeps);
    check(`card buttons: a rebound page (its own origin, on a domain pointed at this Mac) is refused — ${kind}`,
      res.status === 403 && prepared.length === 0 && aCalls.length === 0);
  }
  res = fakeRes();
  await alarmsMod.handleCardRoute("authorize", post({ "sec-fetch-site": "cross-site" }), res, cardDeps);
  check("card buttons: a request the browser marks cross-site is refused", res.status === 403 && prepared.length === 0);
  res = fakeRes();
  await alarmsMod.handleCardRoute("authorize", { method: "POST", headers: { "content-type": "application/json" } }, res, cardDeps);
  check("card buttons: a request without a Host is refused", res.status === 403 && prepared.length === 0);
  if (process.platform === "darwin") {
    on = false;
    res = fakeRes();
    await alarmsMod.handleCardRoute("authorize", post({}), res, cardDeps);
    check("card buttons: nothing happens while 全天候秘书 is off", res.status === 409 && prepared.length === 0);
    on = true;
    res = fakeRes();
    await alarmsMod.handleCardRoute("authorize", post({ host: "localhost:3080", origin: "http://localhost:3080" }), res, cardDeps);
    check("card buttons: 一键授权 starts a forced round when there is something to ask, and answers with what it is doing",
      res.status === 200 && res.body.started === true && prepared.length === 1 && prepared[0] === true && res.body.plan?.ask?.[0] === "reminders",
      JSON.stringify(res.body));
    plan = { ask: [], denied: ["reminders"] };
    res = fakeRes();
    await alarmsMod.handleCardRoute("authorize", post({}), res, cardDeps);
    check("card buttons: …with nothing to ask (a refusal only System Settings can change), it starts nothing and says why",
      res.status === 200 && res.body.started === false && prepared.length === 1 && res.body.plan?.denied?.[0] === "reminders");
    plan = { build: "update", ask: ["calendar", "reminders"], denied: [] };
    res = fakeRes();
    await alarmsMod.handleCardRoute("authorize", post({}), res, cardDeps);
    check("card buttons: …and an outdated helper is updated in that round", res.body.started === true && prepared.length === 2 && res.body.plan?.build === "update");
    aCalls.length = 0;
    res = fakeRes();
    const res2 = fakeRes();
    await Promise.all([alarmsMod.handleCardRoute("test", post({}), res, cardDeps), alarmsMod.handleCardRoute("test", post({}), res2, cardDeps)]);
    check("card buttons: two presses of 测试闹钟 at once ring once (the second is told to wait)",
      res2.status === 429 && aCalls.filter((c) => c.cmd === "alarmAdd").length === 1, JSON.stringify(res2.body));
    const testAdd = aCalls.find((c) => c.cmd === "alarmAdd");
    const testIn = testAdd === undefined ? NaN : new Date(testAdd.due).getTime() - Date.now();
    check("card buttons: 测试闹钟 sets an urgent test alarm 2–3 minutes out, in the alarm list, saying what to check if it stays silent",
      res.status === 200 && res.body.ok === true && res.body.list === aHelper.alarmList()?.name && /^\d{2}:\d{2}$/.test(res.body.at)
        && testAdd?.title === "全天候秘书测试闹钟" && /我的位置/.test(testAdd?.notes ?? "") && /紧急/.test(testAdd?.notes ?? "")
        && testIn > 60_000 && testIn < 185_000, JSON.stringify(res.body));
    aCalls.length = 0;
    res = fakeRes();
    await alarmsMod.handleCardRoute("test", post({}), res, cardDeps);
    check("card buttons: …at most one a minute (each one rings the phone)", res.status === 429 && aCalls.length === 0 && /秒后再试/.test(res.body.message));
  }

  // The helper's permission rounds (a fake helper: nothing launches).
  {
    const calls = [];
    let st = { authorization: "notDetermined", reminders: "notDetermined", alarms: "supported", protocol: 3 };
    let hold = null;
    let slowStatus = null;
    const runner = async (req) => {
      calls.push(req);
      if (req.cmd === "status") {
        if (slowStatus === "wait") await new Promise((resolve) => { slowStatus = resolve; });
        return { ok: true, ...st };
      }
      if (req.cmd === "request") {
        if (req.reminders === true && hold === "wait") await new Promise((resolve) => { hold = resolve; });
        if (req.calendar === true && st.authorization === "notDetermined") st = { ...st, authorization: "fullAccess" };
        if (req.reminders === true && st.reminders === "notDetermined") st = { ...st, reminders: "fullAccess" };
        return { ok: true, ...st };
      }
      if (req.cmd === "calendars") return { ok: true, calendars: [] };
      return { ok: true };
    };
    const pRoot = join(tmpdir(), `clawbot-prepare-${process.pid}`);
    rmSync(pRoot, { recursive: true, force: true });
    const h = new calA.CalendarHelper(pRoot, join(ROOT, "native/macos-calendar/main.swift"), runner);
    const shape = () => calls.map((c) => (c.cmd === "request" ? `request(${c.calendar === true ? "c" : ""}${c.reminders === true ? "r" : ""})` : c.cmd)).join();
    await h.prepare();
    check("permissions: a start-up round only looks — no prompt with nobody at the Mac", shape() === "status", shape());
    let p = await h.authorizePlan();
    check("permissions: 一键授权's plan names the two prompts it will put up", p.ask.join() === "calendar,reminders" && p.denied.length === 0 && p.build === undefined, JSON.stringify(p));
    calls.length = 0;
    await h.prepare(true);
    check("permissions: a forced round puts up the calendar prompt, then the reminders one, one launch each", shape() === "status,request(c),request(r)", shape());
    calls.length = 0;
    await h.prepare(true);
    check("permissions: with both decided, a forced round asks nothing", shape() === "status", shape());
    p = await h.authorizePlan();
    check("permissions: …and the plan says there is nothing to ask", p.ask.length === 0 && p.denied.length === 0, JSON.stringify(p));
    st = { authorization: "fullAccess", reminders: "denied", alarms: "supported", protocol: 3 };
    p = await h.authorizePlan();
    check("permissions: a refused permission is in the plan as denied (only System Settings can change it), not as a prompt",
      p.ask.length === 0 && p.denied.join() === "reminders", JSON.stringify(p));
    st = { authorization: "fullAccess", reminders: "notDetermined", alarms: "unsupported", protocol: 3 };
    p = await h.authorizePlan();
    calls.length = 0;
    await h.prepare(true);
    check("permissions: where urgent reminders do not exist, no reminders prompt goes up",
      p.ask.length === 0 && p.alarmsUnsupported === true && !calls.some((c) => c.cmd === "request"), `${JSON.stringify(p)} ${shape()}`);
    // Per permission: while the reminders prompt is up, the calendar's commands go through; alarm ones wait.
    st = { authorization: "fullAccess", reminders: "notDetermined", alarms: "supported", protocol: 3 };
    hold = "wait";
    calls.length = 0;
    const round = h.prepare(true);
    for (let i = 0; i < 100 && typeof hold !== "function"; i += 1) await sleep(5);
    const during = await h.call({ cmd: "events", from: "2026-10-15", to: "2026-10-16" });
    const alarmDuring = await h.call({ cmd: "alarms", listId: "x" });
    h.invalidateStatus();
    const statusDuring = await h.status();
    if (typeof hold === "function") hold();
    await round;
    hold = null;
    check("permissions: while only the Reminders prompt is up, the calendar works and alarms say they are waiting",
      during.ok === true && calls.some((c) => c.cmd === "events") && !calls.some((c) => c.cmd === "alarms")
        && alarmDuring.pending === true && alarmDuring.code === "reminders_not_authorized", JSON.stringify(alarmDuring));
    check("permissions: …and the card hears that a prompt is up", statusDuring.prompting === true && statusDuring.authorization === "fullAccess", JSON.stringify(statusDuring));
    // 一键授权 during a start-up look: its own forced round right after, not swallowed by the quick one.
    st = { authorization: "notDetermined", reminders: "fullAccess", alarms: "supported", protocol: 3 };
    slowStatus = "wait";
    calls.length = 0;
    const quick = h.prepare();
    const forced = h.prepare(true);
    for (let i = 0; i < 100 && typeof slowStatus !== "function"; i += 1) await sleep(5);
    if (typeof slowStatus === "function") slowStatus();
    await quick;
    await forced;
    slowStatus = null;
    check("permissions: 一键授权 pressed during a start-up look still gets its own round, with the prompt", /request\(c\)/.test(shape()), shape());
    st = { authorization: "fullAccess", reminders: "fullAccess", protocol: 2 };
    h.invalidateStatus();
    const old = await h.status();
    check("status: a helper from before alarmComplete (protocol 2) is outdated — only then does the card ask for 一键授权",
      old.outdated === true && old.protocol === 2, JSON.stringify(old));
    st = { authorization: "fullAccess", reminders: "fullAccess", protocol: 3, alarms: "supported" };
    h.invalidateStatus();
    const three = await h.status();
    check("status: …and one from before invitations (protocol 3) is outdated too", three.outdated === true, JSON.stringify(three));
    st = { authorization: "fullAccess", reminders: "fullAccess", protocol: 4, alarms: "supported" };
    h.invalidateStatus();
    const cur = await h.status();
    check("status: …a current one is not, and says whether alarms work on this macOS", cur.outdated === false && cur.alarms === "supported", JSON.stringify(cur));
    rmSync(pRoot, { recursive: true, force: true });
  }

  // The helper side of it.
  const calSrcA = readFileSync(join(ROOT, "src/mac-calendar.ts"), "utf-8");
  const swiftSrc = readFileSync(join(ROOT, "native/macos-calendar/main.swift"), "utf-8");
  check("helper: the app declares what it wants Reminders for (no usage string = no prompt at all)",
    /NSRemindersFullAccessUsageDescription/.test(calSrcA) && /NSRemindersUsageDescription/.test(calSrcA));
  check("helper: one prompt per launch (calendar / reminders flags), and no reminders prompt where urgent reminders do not exist",
    /request\["calendar"\] as\? Bool \?\? true\) && authorization\(\) == "notDetermined"/.test(swiftSrc)
      && /request\["reminders"\] as\? Bool \?\? true\) && remindersAuthorization\(\) == "notDetermined" && reminderKitCheck\(\)\.isEmpty/.test(swiftSrc));
  check("helper: urgent is set through the change item's urgent context, after the due time",
    /setDueDateComponentsWithAlarmsIfNeeded:[\s\S]{0,500}urgentAlarmContext[\s\S]{0,200}setIsUrgentStateEnabledForCurrentUser:/.test(swiftSrc));
  check("helper: once an alarm is saved, a failed read-back is not a failure (the caller would set it again)",
    /try RK\.save\(save\)[\s\S]{0,400}let saved = \(\(try\? remindersIn\(rem, list\)\) \?\? \[\]\)/.test(swiftSrc)
      && /let made = \(\(try\? reminderLists\(rem\)\) \?\? \[\]\)/.test(swiftSrc));
  check("helper: isUrgent has no fallback that crashes where the method is gone",
    /func isUrgent\(_ reminder: NSObject\) -> Bool \{\s*\(try\? RK\.bool\(reminder, "isUrgentStateEnabledForCurrentUser"\)\) \?\? false\s*\}/.test(swiftSrc));
  check("helper: status says whether alarms can work on this macOS", /"alarms": missing\.isEmpty \? "supported" : "unsupported"/.test(swiftSrc));
  check("helper: a due time whose stored wall clock would read back as another instant is refused",
    /instant\(parts as NSDateComponents\), abs\(back\.timeIntervalSince\(due\.date\)\) > 1/.test(swiftSrc) && /code: "ambiguous"/.test(swiftSrc));
  check("helper: an absurd alert offset is dropped, not trapped", /func alertMinutes\(_ alarm: EKAlarm\) -> Int\?/.test(swiftSrc) && !/Int\(-\$0\.relativeOffset \/ 60\)/.test(swiftSrc));
  check("helper: every ReminderKit call checks the method is there first (a missing one is an error, not a crash)",
    /static func selector\(_ target: NSObject, _ name: String\) throws -> Selector \{\s*let sel = NSSelectorFromString\(name\)\s*guard answers\(target, sel\)/.test(swiftSrc));
  check("helper: rkcheck covers what the alarm commands reach through forwarding",
    ['("REMReminderStorage", "setIsUrgentStateEnabledForCurrentUser:")', '("REMReminderStorage", "notesAsString")', '("REMReminderStorage", "setCompleted:")',
      '("REMReminderChangeItem", "setCompleted:")', '("REMList", "account")', '("REMAccountStorage", "objectID")'].every((s) => swiftSrc.includes(s)));
  check("helper: the protocol numbers agree", new RegExp(`let helperProtocol = ${calA.HELPER_PROTOCOL}\\b`).test(swiftSrc));
  {
    // Every change to main.swift or the Info.plist template bumps helperProtocol: an installed helper is
    // replaced only when its protocol is behind (the card asks, and 一键授权 rebuilds, only then).
    const PIN = { protocol: 4, sha256: "d60cf7b4889c5ad8a1592b88cb7bd2bd67b2286e105f97f7053a319a18d104fa" };
    const sha = createHash("sha256").update(readFileSync(join(ROOT, "native/macos-calendar/main.swift")))
      .update(calA.infoPlist("0".repeat(32))).digest("hex");
    check("helper: main.swift and the Info.plist template are the ones pinned to this protocol (changed either? bump helperProtocol and HELPER_PROTOCOL, then this pin)",
      calA.HELPER_PROTOCOL === PIN.protocol && sha === PIN.sha256, `sha256 ${sha}`);
  }
  const bridgeSrcA = readFileSync(join(ROOT, "src/bridge.ts"), "utf-8");
  check("alarms: the bridge registers them with the calendar tools (one switch)",
    /registerCalendarTools\(agentCtx, \{[\s\S]{0,400}registerAlarmTools\(agentCtx, \{/.test(bridgeSrcA));

  // An outdated helper is kept (its permissions too) until the owner asks at the card, and a failed update keeps it.
  {
    const sRoot = join(tmpdir(), `clawbot-stale-${process.pid}`);
    rmSync(sRoot, { recursive: true, force: true });
    const exe = join(sRoot, "Clawbot-Calendar.app", "Contents", "MacOS", "Clawbot-Calendar");
    mkdirSync(dirname(exe), { recursive: true });
    writeFileSync(exe, "old build");
    writeFileSync(join(sRoot, "source.sha256"), "an older source");
    const broken = join(sRoot, "broken.swift");
    writeFileSync(broken, "this is not swift {\n");
    const stale = new calA.CalendarHelper(sRoot, broken);
    let threw = false;
    try { await stale.ensureBuilt(); } catch { threw = true; }
    check("helper: a build from older source is not replaced behind the owner's back (that would void its permissions)",
      !threw && stale.isStale() && readFileSync(exe, "utf-8") === "old build");
    let failed = null;
    try { await stale.ensureBuilt(true); } catch (err) { failed = err; }
    check("helper: a forced update that fails to compile keeps the old helper (and its permissions) where it was",
      failed !== null && readFileSync(exe, "utf-8") === "old build" && readFileSync(join(sRoot, "source.sha256"), "utf-8") === "an older source"
        && !readdirSync(sRoot).some((n) => n.startsWith(".build-") || n.startsWith(".old-")), String(failed));
    rmSync(sRoot, { recursive: true, force: true });
  }
  // Each Mac's build is its own app to macOS: a copy compiled elsewhere does not inherit the owner's grant.
  {
    const iRoot = join(tmpdir(), `clawbot-install-${process.pid}`);
    rmSync(iRoot, { recursive: true, force: true });
    const source = join(ROOT, "native/macos-calendar/main.swift");
    const exe = join(iRoot, "Clawbot-Calendar.app", "Contents", "MacOS", "Clawbot-Calendar");
    mkdirSync(dirname(exe), { recursive: true });
    writeFileSync(exe, "built");
    const id = "0123456789abcdef0123456789abcdef";
    writeFileSync(join(iRoot, "install-id"), id);
    writeFileSync(join(iRoot, "source.sha256"), createHash("sha256").update(readFileSync(source)).update(calA.infoPlist(id)).digest("hex"));
    const h = new calA.CalendarHelper(iRoot, source);
    const builtWithId = h.isBuilt();
    writeFileSync(join(iRoot, "install-id"), "fedcba9876543210fedcba9876543210");
    const withOther = h.isBuilt();
    check("helper: each Mac's build carries its own installation id in its signed Info.plist",
      builtWithId && !withOther && calA.infoPlist(id).includes(`<key>ClawbotInstallation</key><string>${id}</string>`)
        && calA.infoPlist(id).includes("<string>io.github.alphainfix.wechat-clawbot.calendar</string>")
        && calA.infoPlist(id, "x.test").includes("<string>x.test</string>"));
    // A lost install-id is taken back from the built app: a new id would be a new app to macOS.
    rmSync(join(iRoot, "install-id"));
    writeFileSync(join(iRoot, "Clawbot-Calendar.app", "Contents", "Info.plist"), calA.infoPlist(id));
    check("helper: a lost install-id is taken back from the built app, not minted anew",
      h.isBuilt() && readFileSync(join(iRoot, "install-id"), "utf-8") === id);
    rmSync(iRoot, { recursive: true, force: true });
  }

  // Two tool switches flipped in quick succession (off, then on): the listener must end up running WITH its
  // bridge. Replays the real startMonitor/stopMonitor and the restart from lib/index.js with fake WeChat pieces.
  {
    const src = readFileSync(join(ROOT, "lib/index.js"), "utf-8");
    const start = src.indexOf("let superseded = false;");
    const end = src.indexOf("// Approval questions for WeChat sessions arrive in WeChat.");
    const anchor = src.indexOf("await stopMonitor(`工具开关变了");
    const iifeStart = anchor < 0 ? -1 : src.lastIndexOf("void (async () => {", anchor);
    const iifeEnd = anchor < 0 ? -1 : src.indexOf("})().catch((err) => logger.warn(`重启微信监听失败", anchor);
    if (start < 0 || end < 0 || iifeStart < 0 || iifeEnd < 0) {
      check("restart: the listener code was found in lib/index.js", false);
    } else {
      const monitorCode = src.slice(start, end);
      const iifeBody = src.slice(iifeStart + "void (async () => {".length, iifeEnd);
      const harness = new Function("deps", `
        let { ctx, config, sendText, codexPeer, pending, backlog, calendarHelper, alarms, uploadFileTo, fs,
              pickAccount, WechatBridge, InboundRouter, runMonitor, logger, carryOverLegacyReminders, prewarmSpeechHelper, logVoiceSetup,
              MonitorLock, path, resolveStateDir } = deps;
        let bridge = null, router = null, monitorTask = null, currentAccount = null, warmSession, abort = new AbortController();
        // Declared above the replayed slice in lib/index.js: the cross-process lock and the MCP address.
        const monitorLock = new MonitorLock(path.join(resolveStateDir(), "monitor.lock"), "dsh web");
        let lockRetry, lockBeat, lockBlockedBy;
        const publishAddress = () => {};
        const removeMcpAddress = () => {};
        ${monitorCode}
        const restart = (hot) => {
          const toolSwitches = hot.filter((key) => key === "macCalendar" || key === "codexPeer");
          const superseded = false;
          return (async () => {${iifeBody}})();
        };
        return { startMonitor, stopMonitor, restart, state: () => ({ bridge, router, monitorTask }) };
      `);
      // The listener takes the cross-process lock (monitor-lock.ts) in a folder of its own here.
      const lockModule = await import(join(ROOT, "lib/monitor-lock.js"));
      const pathModule = (await import("node:path")).default;
      const lockDir = join(tmpdir(), `clawbot-restart-lock-${process.pid}`);
      for (const [slow, gap] of [[300, 100], [60, 10], [0, 0]]) {
        const bridges = [];
        class FakeBridge {
          constructor() { this.disposed = false; bridges.push(this); }
          async dispose() { await sleep(20); this.disposed = true; }
          ensureAgent() { return new Promise(() => {}); }
        }
        const runMonitor = ({ signal }) => (async () => {
          // Busy in onMessage (a media download, say) when the abort comes; then the loop sees it and ends.
          await sleep(slow);
          while (!signal.aborted) await sleep(5);
        })();
        const config = { macCalendar: true };
        const hh = harness({
          ctx: { inject() {} }, config, sendText: async () => {}, codexPeer: { close() {} },
          pending: { abortAll() {}, close() {}, reopen() {} }, backlog: {}, calendarHelper: { prepare: async () => {} }, alarms: {},
          uploadFileTo: async () => ({}), fs: {}, pickAccount: () => ({ accountId: "acct", configured: true, userId: "owner" }),
          WechatBridge: FakeBridge, InboundRouter: class { handle() {} }, runMonitor,
          logger: { info() {}, warn() {}, error() {} }, carryOverLegacyReminders() {}, prewarmSpeechHelper() {}, logVoiceSetup: async () => {},
          MonitorLock: lockModule.MonitorLock, path: pathModule, resolveStateDir: () => lockDir,
        });
        hh.startMonitor();
        config.macCalendar = false;
        const a = hh.restart(["macCalendar"]);
        await sleep(gap);
        config.macCalendar = true;
        const b = hh.restart(["macCalendar"]);
        await Promise.all([a, b]);
        await sleep(gap + 30);
        const s = hh.state();
        const live = bridges.filter((x) => !x.disposed);
        check(`restart: two switch flips in a row (${slow} ms busy, ${gap} ms apart) leave one running listener with its bridge`,
          s.monitorTask !== null && s.router !== null && s.bridge !== null && live.length === 1 && live[0] === s.bridge,
          `monitor ${s.monitorTask !== null} router ${s.router !== null} bridge ${s.bridge !== null} live ${live.length}`);
        await hh.stopMonitor("test over");
      }
      // A stop whose turn waits on a WeChat answer (an approval): the answer is aborted first, so the stop ends.
      {
        let closed;
        const answered = new Promise((resolve) => { closed = resolve; });
        class WaitingBridge {
          constructor() { this.disposed = false; }
          async dispose() { await answered; this.disposed = true; }
          ensureAgent() { return new Promise(() => {}); }
        }
        const hh = harness({
          ctx: { inject() {} }, config: { macCalendar: true }, sendText: async () => {}, codexPeer: { close() {} },
          pending: { abortAll() {}, close() { closed(); }, reopen() {} }, backlog: {}, calendarHelper: { prepare: async () => {} }, alarms: {},
          uploadFileTo: async () => ({}), fs: {}, pickAccount: () => ({ accountId: "acct", configured: true, userId: "owner" }),
          WechatBridge: WaitingBridge, InboundRouter: class { handle() {} },
          runMonitor: ({ signal }) => (async () => { while (!signal.aborted) await sleep(5); })(),
          logger: { info() {}, warn() {}, error() {} }, carryOverLegacyReminders() {}, prewarmSpeechHelper() {}, logVoiceSetup: async () => {},
          MonitorLock: lockModule.MonitorLock, path: pathModule, resolveStateDir: () => lockDir,
        });
        hh.startMonitor();
        const ended = await Promise.race([hh.stopMonitor("switch").then(() => true), sleep(2000).then(() => false)]);
        check("restart: a stop whose turn waits on a WeChat answer still ends (the answer is aborted first)", ended && hh.state().bridge === null);
      }
      check("restart: a stopped listener gives the cross-process lock back", !existsSync(join(lockDir, "monitor.lock")));
      rmSync(lockDir, { recursive: true, force: true });
      // A switch flipped restarts the listener in place: the cross-process lock stays this DSH's throughout
      // (given back in between, another DSH on this computer waiting for the bot could take it over).
      {
        let releases = 0;
        class SpyLock extends lockModule.MonitorLock {
          release() { releases += 1; return super.release(); }
        }
        const spyDir = join(tmpdir(), `clawbot-restart-spylock-${process.pid}`);
        const spyFile = join(spyDir, "monitor.lock");
        let account = { accountId: "acct", configured: true, userId: "owner" };
        const hh = harness({
          ctx: { inject() {} }, config: { macCalendar: true }, sendText: async () => {}, codexPeer: { close() {} },
          pending: { abortAll() {}, close() {}, reopen() {} }, backlog: {}, calendarHelper: { prepare: async () => {} }, alarms: {},
          uploadFileTo: async () => ({}), fs: {}, pickAccount: () => account,
          WechatBridge: class { async dispose() { await sleep(20); } ensureAgent() { return new Promise(() => {}); } }, InboundRouter: class { handle() {} },
          runMonitor: ({ signal }) => (async () => { while (!signal.aborted) await sleep(5); })(),
          logger: { info() {}, warn() {}, error() {} }, carryOverLegacyReminders() {}, prewarmSpeechHelper() {}, logVoiceSetup: async () => {},
          MonitorLock: SpyLock, path: pathModule, resolveStateDir: () => spyDir,
        });
        hh.startMonitor();
        let missing = false;
        const watch = setInterval(() => { if (!existsSync(spyFile)) missing = true; }, 1);
        await hh.restart(["macCalendar"]);
        clearInterval(watch);
        const kept = releases === 0 && !missing && existsSync(spyFile) && hh.state().monitorTask !== null;
        // A restart that cannot start again (the account went away meanwhile) gives it back.
        account = null;
        await hh.restart(["macCalendar"]);
        const givenBack = releases === 1 && !existsSync(spyFile) && hh.state().monitorTask === null;
        check("restart: a switch flipped restarts the listener with the cross-process lock kept throughout; a restart that cannot start again gives it back",
          kept && givenBack, JSON.stringify({ releases, missing, kept, givenBack }));
        rmSync(spyDir, { recursive: true, force: true });
      }
    }
  }
  rmSync(aRoot, { recursive: true, force: true });
  {
    const { PendingRegistry } = await import(join(ROOT, "lib/pending.js"));
    const reg = new PendingRegistry();
    const got = [];
    reg.push({ tag: "approval", sender: "u1", resolve: (r) => got.push(["a", r]) });
    reg.close();
    reg.push({ tag: "question", sender: "u1", resolve: (r) => got.push(["b", r]) });
    const whileClosed = reg.size;
    reg.reopen();
    reg.push({ tag: "question", sender: "u1", resolve: (r) => got.push(["c", r]) });
    check("pending: closing for a stop aborts what waits and takes nothing new until reopened",
      JSON.stringify(got) === JSON.stringify([["a", null], ["b", null]]) && whileClosed === 0 && reg.size === 1, JSON.stringify(got));
  }
  setLogLevel("info");
}

// ------------------------------------------------------------- 日程秘书(2026-10-14)
// 规则写进 memory.md(和人设一样属于机主,不进插件提示词);只有翻开关时增删,
// 关掉时留一份副本,再打开原样放回,机主自己改过的措辞不丢。
{
  const state = join(tmpdir(), `clawbot-secretary-${process.pid}`);
  rmSync(state, { recursive: true, force: true });
  mkdirSync(state, { recursive: true });
  const prevState = process.env.CLAWBOT_STATE_DIR;
  process.env.CLAWBOT_STATE_DIR = state;
  try {
    const sec = await import(join(ROOT, "lib/secretary.js"));
    const mem = await import(join(ROOT, "lib/memory.js"));
    const cfgS = await import(join(ROOT, "lib/config.js"));
    const memPath = join(state, "memory.md");
    const copyPath = join(state, "secretary-rules.md");
    const read = () => readFileSync(memPath, "utf-8");
    check("secretary: off by default, and hot (the card can write it; index.ts edits memory.md when it flips)",
      cfgS.DEFAULT_CONFIG.secretary === false && cfgS.normalizeConfig({}).secretary === false
      && cfgS.normalizeConfig({ secretary: true }).secretary === true && cfgS.HOT_FIELDS.has("secretary"));

    // A fresh install has no memory.md yet: switching on seeds it, then adds the rules.
    check("secretary: on a fresh install the memory file is created with the rules at the end",
      sec.addSecretaryRules() === "added" && /## 基本档案/.test(read()) && read().endsWith(`${sec.SECRETARY_RULES}\n`));

    const before = "# 用户记忆（长期）\n\n## 基本档案\n- [2026-10-01] 喜欢爬山\n\n## 偏好与习惯\n- [2026-10-02] 回复要短\n";
    writeFileSync(memPath, before);
    check("secretary: switching on appends the default rules after everything else", sec.addSecretaryRules() === "added"
      && read() === `${before.trimEnd()}\n\n${sec.SECRETARY_RULES}\n` && sec.hasSecretaryRules());
    const once = read();
    check("secretary: switching on again changes nothing", sec.addSecretaryRules() === "present" && read() === once);
    check("secretary: the rules keep reminders out of the calendar",
      /提醒我/.test(sec.SECRETARY_RULES) && /只设微信提醒，不进日历/.test(sec.SECRETARY_RULES));
    check("secretary: the section is called 全天候秘书 now; its rules say when to set an alarm, and that daily alarm planning is a 「任务」 the owner sets up",
      sec.SECRETARY_HEADING === "## 全天候秘书" && sec.SECRETARY_RULES.startsWith("## 全天候秘书\n")
      && /alarm_set/.test(sec.SECRETARY_RULES) && /「任务」提醒/.test(sec.SECRETARY_RULES) && !/每晚看第二天的日历定好，再说一声/.test(sec.SECRETARY_RULES));

    // Auto-memory keeps writing under its own headings; the section stays whole.
    mem.appendMemoryEntry("偏好与习惯", "喜欢早上写东西");
    check("secretary: an auto-memory entry lands under its own heading, the rules untouched",
      /## 偏好与习惯\n- \[[0-9-]+\] 喜欢早上写东西/.test(read()) && read().endsWith(`${sec.SECRETARY_RULES}\n`));

    mem.appendMemoryEntry("基本档案", "养了一只猫");
    check("memory: appending never leaves blank lines piling up at the end of the file", read().endsWith(`${sec.SECRETARY_RULES}\n`));

    // The owner rewrites a rule; a section auto-memory created later sits after it.
    writeFileSync(memPath, read().replace("60–90 分钟一块", "45 分钟一块") + "\n## 重要事实\n- [2026-10-03] 在写报告\n");
    check("secretary: switching off moves the section out and keeps everything else",
      sec.removeSecretaryRules() === "removed" && !/全天候秘书|日程秘书|45 分钟一块/.test(read())
      && /喜欢早上写东西/.test(read()) && /## 重要事实\n- \[2026-10-03\] 在写报告/.test(read()) && !/\n{3,}/.test(read()));
    check("secretary: …into a private copy, with the owner's wording",
      existsSync(copyPath) && /45 分钟一块/.test(readFileSync(copyPath, "utf-8")) && (statSync(copyPath).mode & 0o777) === 0o600);
    check("secretary: switching off again changes nothing", sec.removeSecretaryRules() === "absent" && !sec.hasSecretaryRules());
    check("secretary: switching on again puts the owner's version back, not the default",
      sec.addSecretaryRules() === "added" && /45 分钟一块/.test(read()) && !/60–90 分钟一块/.test(read())
      && /## 重要事实/.test(read()));

    // memory.md is capped at 500 lines (head 70% + tail 30%); the rules sit in the tail.
    for (let i = 0; i < 520; i += 1) mem.appendMemoryEntry("基本档案", `测试条目 ${i}`);
    check("secretary: the 500-line memory cap keeps the rules", sec.hasSecretaryRules() && /45 分钟一块/.test(read()));

    // The owner retitles the section: still the same one (no second copy at the next start).
    writeFileSync(memPath, "## 基本档案\n- 喜欢爬山\n\n## 全天候秘书（我的版本）\n- 早上不排会\n");
    check("secretary: a retitled section is still recognised (no second copy)",
      sec.hasSecretaryRules() && sec.addSecretaryRules() === "present" && (read().match(/全天候秘书/g) ?? []).length === 1);
    // A memory file from before the merge (the section was called 日程秘书): the same section, not a missing one.
    writeFileSync(memPath, "## 基本档案\n- 喜欢爬山\n\n## 日程秘书（我的版本）\n- 早上不排会\n");
    check("secretary: the section's old name (日程秘书) still counts: no second copy under the new name",
      sec.hasSecretaryRules() && sec.addSecretaryRules() === "present" && !/全天候秘书/.test(read()) && (read().match(/日程秘书/g) ?? []).length === 1);
    check("secretary: …and switching off moves the retitled one out",
      sec.removeSecretaryRules() === "removed" && !/日程秘书|早上不排会/.test(read()) && /喜欢爬山/.test(read())
      && /早上不排会/.test(readFileSync(copyPath, "utf-8")));
    // The owner's own notes under a heading that only starts with the name are not the rules.
    writeFileSync(memPath, "## 基本档案\n- 喜欢爬山\n\n## 日程秘书工作日志\n- 周一交了报告\n");
    rmSync(copyPath, { force: true });
    check("secretary: a heading that only starts with the name (「## 日程秘书工作日志」) is the owner's, not the rules",
      !sec.hasSecretaryRules() && sec.addSecretaryRules() === "added" && /## 日程秘书工作日志\n- 周一交了报告/.test(read())
      && read().endsWith(`${sec.SECRETARY_RULES}\n`));
    check("secretary: …and switching off leaves it there", sec.removeSecretaryRules() === "removed" && /周一交了报告/.test(read()) && !/全天候秘书/.test(read()));
    writeFileSync(memPath, "## 基本档案\n- 住址保密\n\n## 全天候秘书「我的版本」\n- 早上不排会\n");
    check("secretary: a title with brackets after the name (「我的版本」) is still the section",
      sec.hasSecretaryRules() && sec.addSecretaryRules() === "present" && (read().match(/全天候秘书/g) ?? []).length === 1);
    for (const title of ["## 日程秘书规则", "## 全天候秘书v2"]) {
      writeFileSync(memPath, `## 基本档案\n- 住址保密\n\n${title}\n- 早上不排会\n`);
      check(`secretary: a retitle that runs on from the name (「${title.slice(3)}」) is still the section, not a reason for a second copy`,
        sec.hasSecretaryRules() && sec.addSecretaryRules() === "present" && !read().includes(sec.SECRETARY_RULES));
    }
    for (const title of ["## 全天候秘书笔记", "## 日程秘书记录", "## 全天候秘书日志"]) {
      writeFileSync(memPath, `## 基本档案\n- 住址保密\n\n${title}\n- 周一交了报告\n`);
      check(`secretary: notes named after it (「${title.slice(3)}」) are the owner's, not the rules`, !sec.hasSecretaryRules());
    }
    writeFileSync(memPath, `## 基本档案\n- 住址保密\n\n${sec.EARLIER_RULES[1]}\n`);
    check("secretary: switching on while an untouched earlier default is there brings it up to date",
      sec.addSecretaryRules() === "present" && read().endsWith(`${sec.SECRETARY_RULES}\n`), read());
    // Both names in one file: switching off takes both out (and keeps both), not just the first.
    writeFileSync(memPath, "## 基本档案\n- 喜欢爬山\n\n## 日程秘书\n- 旧\n\n## 偏好与习惯\n- 短\n\n## 全天候秘书\n- 新\n");
    check("secretary: with the old and the new section both there, switching off takes both out and keeps both",
      sec.removeSecretaryRules() === "removed" && !sec.hasSecretaryRules() && /## 偏好与习惯\n- 短/.test(read())
      && /- 旧/.test(readFileSync(copyPath, "utf-8")) && /- 新/.test(readFileSync(copyPath, "utf-8")));
    // Untouched earlier defaults are brought up to date; an edited one is the owner's.
    for (const [i, earlier] of sec.EARLIER_RULES.entries()) {
      writeFileSync(memPath, `## 基本档案\n- 喜欢爬山\n\n${earlier}\n\n## 重要事实\n- 在写报告\n`);
      check(`secretary: an untouched earlier default (version ${i + 1}) is brought up to the current rules, the rest left as it was`,
        sec.upgradeSecretaryRules() === "upgraded" && read() === `## 基本档案\n- 喜欢爬山\n\n${sec.SECRETARY_RULES}\n\n## 重要事实\n- 在写报告\n`, read());
    }
    writeFileSync(memPath, `## 基本档案\n- 喜欢爬山\n\n${sec.EARLIER_RULES[1].replace("60–90 分钟一块", "45 分钟一块")}\n`);
    const edited = read();
    check("secretary: …an edited one is left exactly as it is", sec.upgradeSecretaryRules() === "kept" && read() === edited);
    writeFileSync(memPath, "## 基本档案\n- 喜欢爬山\n");
    writeFileSync(copyPath, `${sec.EARLIER_RULES[0]}\n`, { mode: 0o600 });
    check("secretary: a saved copy that is an untouched earlier default comes back as the current rules",
      sec.addSecretaryRules() === "added" && read().endsWith(`${sec.SECRETARY_RULES}\n`) && !/日程秘书/.test(read()), read());

    // A memory file that cannot be read is never written over (it would lose everything in it).
    writeFileSync(memPath, "## 基本档案\n- 喜欢爬山\n");
    chmodSync(memPath, 0o000);
    let unreadable = false;
    try { readFileSync(memPath, "utf-8"); } catch { unreadable = true; }
    if (unreadable) {
      let threw = false;
      try { sec.addSecretaryRules(); } catch { threw = true; }
      const appended = mem.appendMemoryEntry("基本档案", "不该写进去的一条");
      chmodSync(memPath, 0o644);
      check("secretary + memory: an unreadable memory.md is left alone, not replaced by a fresh file",
        threw && appended === false && read() === "## 基本档案\n- 喜欢爬山\n" && !sec.hasSecretaryRules());
    } else {
      chmodSync(memPath, 0o644);
      check("secretary + memory: an unreadable memory.md is left alone (skipped: running as root)", true);
    }

    // The card's "打开 memory.md" button: only the card's own JSON POST opens the file.
    const fakeRes = () => ({ status: 0, body: null, writeHead(code) { this.status = code; }, end(text) { this.body = JSON.parse(text); } });
    const opened = [];
    const opener = async (file) => { opened.push(file); };
    const post = (headers) => ({ method: "POST", headers: { host: "127.0.0.1:3080", ...headers } });
    let r = fakeRes();
    await sec.handleMemoryOpen({ method: "GET", headers: {} }, r, opener);
    check("memory open: GET is refused", r.status === 405 && opened.length === 0);
    r = fakeRes();
    await sec.handleMemoryOpen(post({ "content-type": "text/plain" }), r, opener);
    check("memory open: a form-style POST (what another site's page can send unasked) is refused", r.status === 403 && opened.length === 0);
    r = fakeRes();
    await sec.handleMemoryOpen(post({ "content-type": "application/json", origin: "https://evil.example" }), r, opener);
    check("memory open: a request from another origin is refused", r.status === 403 && opened.length === 0);
    r = fakeRes();
    await sec.handleMemoryOpen(post({ "content-type": "application/json", origin: "http://127.0.0.1:3080" }), r, opener);
    check("memory open: the card's own request opens memory.md and says where it is",
      r.status === 200 && r.body.ok === true && opened.length === 1 && opened[0] === memPath && r.body.path === memPath);
    r = fakeRes();
    await sec.handleMemoryOpen(post({ "content-type": "application/json" }), r, async () => { throw new Error("no app"); });
    check("memory open: a failure comes back as a message for the card", r.status === 500 && /打不开：no app/.test(r.body.message));
    r = fakeRes();
    await sec.handleMemoryOpen(post({ "content-type": "application/json", host: "evil.example:3080", origin: "http://evil.example:3080" }), r, opener);
    check("memory open: a rebound page (its own origin, on a domain pointed at this Mac) is refused", r.status === 403 && opened.length === 1);
    const allowed = (headers) => sec.cardRequestAllowed({ headers: { "content-type": "application/json", ...headers } });
    check("card requests: this Mac by any loopback name is the card; any other Host is not (DNS rebinding), whatever the Origin says",
      allowed({ host: "127.0.0.1:3080", origin: "http://127.0.0.1:3080" }) && allowed({ host: "localhost:3080" })
      && allowed({ host: "[::1]:3080", origin: "http://[::1]:3080" }) && allowed({ host: "127.0.0.2:3080" })
      && !allowed({ host: "evil.example:3080", origin: "http://evil.example:3080" }) && !allowed({ host: "127.0.0.1.nip.io:3080" })
      && !allowed({}) && !allowed({ host: "127.0.0.1:3080", "sec-fetch-site": "cross-site" })
      && !allowed({ host: "127.0.0.1:3080", origin: "http://localhost:3080" }));
  } finally {
    if (prevState === undefined) delete process.env.CLAWBOT_STATE_DIR; else process.env.CLAWBOT_STATE_DIR = prevState;
    rmSync(state, { recursive: true, force: true });
  }

  const secSrc = readFileSync(join(ROOT, "src/secretary.ts"), "utf-8");
  check("memory open: the file is opened without a shell (execFile with an argument list)",
    /execFile\(cmd, args/.test(secSrc) && !/\bexec\(|shell: true/.test(secSrc));
  check("memory open: the card button sends a JSON POST and the route is registered",
    /fetch\(MEMORY_OPEN_URL, \{ method: "POST", headers: \{ "content-type": "application\/json" \}/.test(readFileSync(join(ROOT, "src/client.js"), "utf-8"))
    && /registerMemoryOpenRoute\(ctx\)/.test(readFileSync(join(ROOT, "src/index.ts"), "utf-8")));

  const indexSrc = readFileSync(join(ROOT, "src/index.ts"), "utf-8");
  check("secretary: it needs the Mac calendar (and macOS)",
    /config\.secretary === true && config\.macCalendar === true && process\.platform === "darwin"/.test(indexSrc));
  check("secretary: memory.md changes only when the switch (or the calendar) flips; a start-up only fills in a missing section or upgrades an untouched one",
    /secretaryActive\(\) !== secretaryWas && !superseded/.test(indexSrc)
    && /if \(secretaryActive\(\)\) \{\s*try \{\s*if \(!hasSecretaryRules\(\)\) addSecretaryRules\(\);\s*else upgradeSecretaryRules\(\);/.test(indexSrc)
    && (indexSrc.match(/removeSecretaryRules\(\)/g) ?? []).length === 1);
  check("secretary: the rules are not in the plugin's own prompt (they belong to the owner, in memory.md)",
    !/日程秘书|全天候秘书|建议主线/.test(readFileSync(join(ROOT, "src/prompt.ts"), "utf-8")));
  const clientSrc = readFileSync(join(ROOT, "src/client.js"), "utf-8");
  check("全天候秘书: one switch on the card sets the calendar and the rules together",
    /label: "全天候秘书",[\s\S]{0,1200}set\("macCalendar", next\);\s*set\("secretary", next\);/.test(clientSrc)
    && !/label: "日程秘书"/.test(clientSrc) && !/label: "Mac 日历"/.test(clientSrc));
  check("全天候秘书: the card has 一键授权 and 测试闹钟, posting JSON to their routes",
    /fetch\(url, \{ method: "POST", headers: \{ "content-type": "application\/json" \}/.test(clientSrc)
    && /press\(AUTHORIZE_URL/.test(clientSrc) && /press\(TEST_ALARM_URL/.test(clientSrc)
    && /registerCardRoutes\(ctx, \{ helper: calendarHelper, alarms, enabled: \(\) => config\.macCalendar === true \}\)/.test(indexSrc));
  check("全天候秘书: the card tells the owner about the iPhone's own urgent-alarm permission, and that it rings on the Find My device",
    /iPhone 上还要先在「提醒事项」里\"\s*\+\s*"手动把一条提醒设成「紧急」一次/.test(clientSrc) && /「查找」里作为“我的位置”的那台设备/.test(clientSrc));
  check("secretary: the status route says whether the rules are in memory, and whether their switch is on",
    /secretary: hasSecretaryRules\(\)/.test(indexSrc) && /secretaryOn: config\.secretary === true/.test(indexSrc)
    && /others, secretary, secretaryOn, helper/.test(readFileSync(join(ROOT, "src/mac-calendar.ts"), "utf-8")));
  const promptSrcS = readFileSync(join(ROOT, "src/prompt.ts"), "utf-8");
  {
    const sec2 = await import(join(ROOT, "lib/secretary.js"));
    check("card routes: the status reads (calendar and MCP) answer this machine's page only (DNS rebinding)",
      /if \(!localRequest\(req\)\)/.test(readFileSync(join(ROOT, "src/mac-calendar.ts"), "utf-8"))
      && /if \(!localRequest\(req\)\)/.test(readFileSync(join(ROOT, "src/mcp-route.ts"), "utf-8"))
      && sec2.localRequest({ headers: { host: "127.0.0.1:3080" } }) && sec2.localRequest({ headers: { host: "localhost:3080" } })
      && !sec2.localRequest({ headers: { host: "evil.example:3080" } }) && !sec2.localRequest({ headers: { host: "127.0.0.1:3080", "sec-fetch-site": "cross-site" } }));
  }
  check("restart: a helper that fails to prepare after switching on is logged as that, not as a failed listener restart",
    /void calendarHelper\.prepare\(true\)\.catch\(/.test(indexSrc));
  {
    const { occurrenceAt } = await import(join(ROOT, "lib/backlog.js"));
    const batch = "[SCHEDULE REMINDER BATCH]\nThis is a scheduled message from the user\nreminders_json: "
      + JSON.stringify([{ schedule_id: "a", occurrence_at: "2026-10-23T03:00:00.000Z", reminder_prompt: "任务:x" },
        { schedule_id: "b", occurrence_at: "2026-10-23T01:00:00.000Z", reminder_prompt: "y" }]);
    check("backlog: a recurring reminder (a batch) is stamped with when it was due, like a one-off",
      occurrenceAt(batch) === "2026-10-23T03:00:00.000Z" && occurrenceAt("occurrence_at: 2026-10-22T13:00:00Z") === "2026-10-22T13:00:00.000Z"
        && occurrenceAt("nothing here") === undefined);
  }
  check("rule G5: a 「任务」 that could not be done is always reported, needs no acknowledgment, and counts its days from when it was due",
    /任务没能做成/.test(promptSrcS) && /任务回合不用先发确认/.test(promptSrcS) && /跨了日期的,后面紧跟一条「\[定时消息晚到\]」写明原定哪天,日子照它算/.test(promptSrcS));
  check("restart: switching on prepares the helper only in the live instance; a login during a stop starts the listener once it is done",
    /process\.platform === "darwin" && !superseded\) \{/.test(indexSrc) && /void stopping\.then\(\(\) => \{ if \(!monitorTask && !superseded\) startMonitor\(\); \}\);/.test(indexSrc)
      && /pending\.close\(\);[\s\S]{0,400}await bridge\?\.dispose\(\);\s*\} finally \{/.test(indexSrc));
  check("rule G5: a reminder whose content starts with 「任务」 is done when it fires, not forwarded — and that is how such tasks are made",
    /例外:提醒内容以「任务:」开头的\(冒号全角半角都算\)/.test(promptSrcS) && /内容以「任务:」开头\(只是提醒一声的,内容不要这样开头\)/.test(promptSrcS)
      && /一条都不发/.test(promptSrcS));
  // The card's words, from the real lib/client.js (grant, assistantHint, authorizeText).
  {
    const lib = readFileSync(join(ROOT, "lib/client.js"), "utf-8");
    const from = lib.indexOf("    /** One Mac permission as a short phrase. */");
    const to = lib.indexOf("    function Switch(props) {");
    const card = from < 0 || to < from ? null : new Function(`${lib.slice(from, to)}\nreturn { assistantHint, authorizeText };`)();
    if (card === null) {
      check("card words: found in lib/client.js", false);
    } else {
      const base = { ok: true, mac: true, enabled: true, others: 0, helper: "Clawbot-Calendar", built: true, secretary: true, secretaryOn: true,
        authorization: "fullAccess", reminders: "fullAccess", protocol: 3, alarms: "supported", calendars: 5, dedicated: { name: "规划", account: "iCloud" } };
      const hint = (over) => card.assistantHint({ ...base, ...over }, "规划", true);
      check("card words: an outdated helper asks for 一键授权 at the Mac, and warns the calendar pauses until Allow is clicked",
        /小程序要更新才能用闹钟：到 Mac 前点「一键授权」/.test(hint({ protocol: 1, reminders: "outdated", outdated: true, stale: true }))
        && /小程序要更新才能看参与者、发日历邀请：到 Mac 前点「一键授权」/.test(hint({ protocol: 3, outdated: true, stale: true }))
        && /小程序有更新：到 Mac 前点「一键授权」/.test(hint({ protocol: 4, outdated: true, stale: true }))
        && /日历会停到点了「允许」为止/.test(hint({ protocol: 3, outdated: true, stale: true })));
      check("card words: a helper from before invitations (protocol 3) still offers the test alarm (alarms work; only the update line is added)",
        /点「测试闹钟」试响一次/.test(hint({ protocol: 3, outdated: true, stale: true })) && !/点「测试闹钟」/.test(hint({ protocol: 2, outdated: true, stale: true })));
      check("card words: a newer source with the same protocol asks for nothing (no rebuild that would void two permissions)",
        !/一键授权/.test(hint({ stale: true, outdated: false })) && /点「测试闹钟」试响一次/.test(hint({ stale: true, outdated: false })));
      check("card words: a refusal points at System Settings, not at 一键授权 (it cannot undo one)",
        /系统设置 → 隐私与安全 → 提醒事项/.test(hint({ reminders: "denied" })) && !/一键授权/.test(hint({ reminders: "denied" })));
      check("card words: an undecided permission points at 一键授权, at the Mac", /到 Mac 前点「一键授权」补上/.test(hint({ reminders: "notDetermined" })));
      check("card words: the rules switched off in the config are said as such, not as a missing section",
        /排日程的规则没开/.test(hint({ secretaryOn: false, secretary: false })) && !/没找到/.test(hint({ secretaryOn: false, secretary: false }))
        && /没找到「## 全天候秘书」一节/.test(hint({ secretary: false })));
      check("card words: where urgent reminders do not exist it says so, and asks for nothing more",
        /没有紧急提醒（要 macOS 26\.2 或更新）/.test(hint({ alarms: "unsupported", reminders: "notDetermined" }))
        && !/一键授权/.test(hint({ alarms: "unsupported", reminders: "notDetermined" })));
      check("card words: the first compile, a prompt on screen, and a failed update each say what is going on",
        /第一次要编译/.test(hint({ preparing: true, built: false })) && /等你在 Mac 上点「允许」/.test(hint({ prompting: true, preparing: true }))
        && /小程序更新没成功（旧版照常能用）：编译失败/.test(hint({ stale: true, outdated: true, updateError: "编译失败" })));
      check("card words: while a prompt is up, it says which one",
        /屏幕上有「Clawbot-Calendar」的「提醒事项」授权窗口/.test(hint({ prompting: true, waitingFor: ["reminders"] })));
      check("card words: switched on with no calendar name, it asks for the name first",
        /先在上面填专用日历的名字/.test(card.assistantHint({ ...base }, "", true)));
      check("card words: a helper that does not answer is not promised a prompt",
        /过一会儿再点一次/.test(card.authorizeText({ plan: { ask: [], denied: [], error: "timeout" } }))
        && !/授权窗口/.test(card.authorizeText({ plan: { ask: [], denied: [], error: "timeout" } })));
      check("card words: switching off and on to restore the rules says to do it at the Mac when it would also update the helper",
        /在 Mac 前做/.test(hint({ secretaryOn: false, secretary: false, outdated: true, protocol: 2, stale: true }))
        && !/在 Mac 前做/.test(hint({ secretaryOn: false, secretary: false })));
      check("card words: the alarm list is shown by the name Reminders has, and survives a rename",
        /闹钟清单「旧名 闹钟」在「iCloud」（改了名字也继续用它）/.test(hint({ alarmList: { name: "旧名 闹钟", account: "iCloud" } })));
      check("card words: 一键授权 says what it is doing — the prompts, a refusal, an update, or nothing to do",
        /「日历」、「提醒事项」的授权窗口/.test(card.authorizeText({ plan: { ask: ["calendar", "reminders"], denied: [] } }))
        && /只能在 系统设置/.test(card.authorizeText({ plan: { ask: [], denied: ["reminders"] } }))
        && /先更新小程序/.test(card.authorizeText({ plan: { build: "update", ask: ["calendar", "reminders"], denied: [] } }))
        && card.authorizeText({ plan: { ask: [], denied: [] } }) === "都已经授权了，不用再点");
    }
  }
}

// ------------------------------------------------------------- 插件图标(2026-10-22)
// DSH 的插件页读 package.json 的 "icon"(包里的相对路径;SVG/PNG/JPEG/WebP,不超过 256 KiB),
// 当作 <img> 显示:详情页 36 px、列表 30 px,背景透明。不合规时宿主只记一条诊断、不显示图标。
{
  const pkgI = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8"));
  const icon = typeof pkgI.icon === "string" ? pkgI.icon : "";
  const file = join(ROOT, icon);
  const inside = icon !== "" && !icon.startsWith("/") && !/^[A-Za-z][A-Za-z\d+.-]*:/.test(icon) && !file.slice(ROOT.length).includes("..");
  check("icon: package.json names a relative image inside the package, in a format DSH takes",
    inside && /\.(svg|png|jpe?g|webp)$/i.test(icon) && existsSync(file) && statSync(file).isFile(), icon);
  check("icon: it is under DSH's 256 KiB limit", existsSync(file) && statSync(file).size <= 256 * 1024);
  check("icon: it ships in the package, and DSH can read package.json through the exports",
    Array.isArray(pkgI.files) && pkgI.files.includes(icon.split("/")[0]) && pkgI.exports?.["./package.json"] === "./package.json");
  // Release commits bump package.json; the version the plugin tells MCP clients and Codex sat at 1.1.0 for two releases.
  {
    const said = [["src/mcp-server.ts", /new McpServer\(\{ name: "wechat-clawbot", version: "([^"]+)" \}\)/], ["src/codex-rpc.ts", /title: "WeChat Clawbot", version: "([^"]+)" \}/]]
      .map(([f, re]) => re.exec(readFileSync(join(ROOT, f), "utf-8"))?.[1]);
    const install = readFileSync(join(ROOT, "wechat-clawbot-INSTALL.md"), "utf-8");
    check("version: MCP serverInfo, Codex clientInfo and the INSTALL manual (适用版本, the pin) all say package.json's version",
      said.every((v) => v === pkgI.version) && install.includes(`wechat-clawbot **${pkgI.version}**`) && install.includes(`\`wechat-clawbot@${pkgI.version}\``),
      JSON.stringify({ package: pkgI.version, said }));
  }
  // The plugin page's text in other languages (DSH 0.2.2+): locale/<language>.json, found through en.json and the
  // package's exports; only meta.title / description / detail, each a non-empty string (an empty one voids them all).
  {
    const read = (lang) => { try { return JSON.parse(readFileSync(join(ROOT, "locale", `${lang}.json`), "utf-8")); } catch { return undefined; } };
    const en = read("en");
    const zh = read("zh");
    const tidy = (doc) => doc !== undefined && Object.keys(doc).join() === "meta"
      && Object.entries(doc.meta).every(([k, v]) => ["title", "description", "detail"].includes(k) && typeof v === "string" && v.trim() !== "");
    check("locale: en.json (how DSH finds the folder) and zh.json hold only meta.title / description / detail, none empty",
      tidy(en) && tidy(zh), JSON.stringify({ en, zh }).slice(0, 300));
    check("locale: the folder ships and DSH can read it through the exports",
      pkgI.files.includes("locale") && pkgI.exports?.["./locale/*.json"] === "./locale/*.json");
    const detail = zh?.meta?.detail;
    check("locale: the Chinese plugin page shows README.zh.md, a file that ships",
      detail === "README.zh.md" && pkgI.files.includes(detail) && existsSync(join(ROOT, detail)), String(detail));
    let pick;
    try { pick = await import(join(NPX, "@deepseek-ai/dsh-plugin-detail/lib/index.js")); } catch { pick = undefined; }
    if (typeof pick?.readPackageDocument === "function") {
      const files = pick.localFiles(ROOT, pkgI.version);
      const doc = async (lang) => (await pick.readPackageDocument(files, "", pick.languageChain(lang), 1 << 20, new AbortController().signal))?.path;
      const got = { zh: await doc("zh-CN"), en: await doc("en"), ja: await doc("ja") };
      check(`locale: the host's own detail picker (DSH ${HOST_VERSION}) shows README.zh.md in Chinese and README.md otherwise`,
        got.zh === "README.zh.md" && got.en === "README.md" && got.ja === "README.md", JSON.stringify(got));
    } else {
      check(`locale: DSH ${HOST_VERSION} has the plugin detail page (dsh-plugin-detail) to check against`, false, "not in this host bucket");
    }
  }
  // tsc writes lib/<name>.d.ts next to each module; the manifest pointed into a lib/types/ that was never built.
  const typeFiles = [pkgI.types, pkgI.exports?.["."]?.types, pkgI.exports?.["./cli"]?.types];
  check("package.json: every types entry names a declaration file the build writes, in a folder that ships",
    typeFiles.every((t) => typeof t === "string" && existsSync(join(ROOT, t)) && pkgI.files.includes(t.replace(/^\.\//, "").split("/")[0])),
    JSON.stringify(typeFiles));
  const svg = existsSync(file) ? readFileSync(file, "utf-8") : "";
  check("icon: a standalone SVG (it is shown as an image: it needs its namespace, and has no script)",
    !/\.svg$/i.test(icon) || (/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/.test(svg) && /viewBox="0 0 36 36"/.test(svg) && !/<script|on[a-z]+=/i.test(svg)));
}

// ------------------------------------------------------- 审查第三轮(2026-10-22)
{
  // A macOS without urgent reminders: the alarm tools say so, instead of sending the owner to 一键授权.
  const calU = await import(join(ROOT, "lib/mac-calendar.js"));
  const alarmsU = await import(join(ROOT, "lib/mac-alarms.js"));
  for (const support of ["unsupported", "supported"]) {
    const uRoot = join(tmpdir(), `clawbot-unsupported-${support}-${process.pid}`);
    rmSync(uRoot, { recursive: true, force: true });
    const calls = [];
    const runner = async (req) => {
      calls.push(req.cmd);
      if (req.cmd === "status") return { ok: true, authorization: "fullAccess", reminders: "notDetermined", protocol: calU.HELPER_PROTOCOL, alarms: support };
      if (req.cmd === "calendars") return { ok: true, calendars: [] };
      return { ok: false, code: "reminders_not_authorized", error: "notDetermined" };
    };
    const h = new calU.CalendarHelper(uRoot, join(ROOT, "native/macos-calendar/main.swift"), runner);
    const service = new alarmsU.AlarmService(h, () => "规划");
    const r = await service.ensureList();
    if (support === "unsupported") {
      check("alarms: on a macOS without urgent reminders the tools say alarms cannot work here (一键授权 would never ask)",
        !r.ok && /没有紧急提醒/.test(r.message) && !/一键授权/.test(r.message) && !/（）/.test(r.message), r.message);
    } else {
      check("alarms: …where alarms work, a missing permission still sends the owner to 一键授权",
        !r.ok && /一键授权/.test(r.message), r.message);
    }
    rmSync(uRoot, { recursive: true, force: true });
  }

  // A status look never builds the helper: the first build takes a minute and the card would wait.
  {
    const nRoot = join(tmpdir(), `clawbot-noapp-${process.pid}`);
    rmSync(nRoot, { recursive: true, force: true });
    const h = new calU.CalendarHelper(nRoot, join(ROOT, "native/macos-calendar/main.swift"));
    const t0 = Date.now();
    const st = await h.status();
    check("helper: a status look with no app answers at once and builds nothing",
      st.built === false && st.error === undefined && Date.now() - t0 < 2000 && !h.hasApp
        && !(existsSync(nRoot) && readdirSync(nRoot).some((n) => n.startsWith(".build-") || n.endsWith(".app"))), JSON.stringify(st));
    const plan = await h.authorizePlan();
    const [dMajor, dMinor] = (await import("node:os")).release().split(".").map(Number);
    const urgent = dMajor > 25 || (dMajor === 25 && dMinor >= 2);
    check("helper: the first-build plan asks for Reminders only where macOS has urgent reminders (26.2+, Darwin 25.2+)",
      plan.build === "first" && plan.ask[0] === "calendar" && plan.ask.includes("reminders") === urgent
        && (plan.alarmsUnsupported === true) === !urgent, JSON.stringify(plan));
    check("requirements: urgent reminders are said to need macOS / iOS 26.2 (they came with the 26.2 updates, not 26.0)",
      ["src/mac-alarms.ts", "src/client.js", "src/config.ts", "src/mac-calendar.ts"].every((f) => !/(macOS|iOS) 26 或更新|macOS 26 \(Darwin 25\)/.test(readFileSync(join(ROOT, f), "utf-8")))
        && /要 macOS 26\.2 和 iOS 26\.2 或更新/.test(readFileSync(join(ROOT, "lib/client.js"), "utf-8")));
    rmSync(nRoot, { recursive: true, force: true });
  }

  // 「任务」 by its marker; a scheduled message made only of them runs without 「正在输入」.
  const bl = await import(join(ROOT, "lib/backlog.js"));
  const single = (prompt, at = "2026-10-23T03:00:00.000Z") => ["[SCHEDULE REMINDER]", "This is a scheduled message from the user",
    'schedule_id_json: "s1"', `occurrence_at: ${at}`, `reminder_prompt_json: ${JSON.stringify(prompt)}`].join("\n");
  const batchOf = (items) => ["[SCHEDULE REMINDER BATCH]", "This is a scheduled message from the user",
    `reminders_json: ${JSON.stringify(items.map(([p, at], i) => ({ schedule_id: `s${i}`, occurrence_at: at, reminder_prompt: p })))}`].join("\n");
  check("schedule: a 「任务」 is told by its marker, half- or full-width colon (「任务清单…」 is a plain reminder)",
    bl.isTaskPrompt("任务:看明天的行程") && bl.isTaskPrompt(" 任务：排闹钟") && !bl.isTaskPrompt("任务清单记得交") && !bl.isTaskPrompt("提醒:任务:x"));
  check("schedule: a message made only of 「任务」 runs quietly; one with a plain reminder does not",
    bl.quietTask(single("任务：看第二天的行程，排闹钟")) && !bl.quietTask(single("提醒：交报告"))
      && bl.quietTask(batchOf([["任务:a", "2026-10-23T03:00:00.000Z"], ["任务：b", "2026-10-23T03:00:00.000Z"]]))
      && !bl.quietTask(batchOf([["任务:a", "2026-10-23T03:00:00.000Z"], ["喝水", "2026-10-23T03:00:00.000Z"]]))
      && !bl.quietTask("没有提醒的消息") && bl.reminderPrompts(single("a \"引号\"\n第二行"))[0] === "a \"引号\"\n第二行");
  const bridgeSrc4 = readFileSync(join(ROOT, "src/bridge.ts"), "utf-8");
  check("schedule: a quiet 「任务」 turn puts up no 「正在输入」 (and other reminder turns still do)",
    /if \(!quietTask\(messageText\(event\.data\)\)\) this\.typing\.start\(owner\);/.test(bridgeSrc4));

  // A scheduled message delivered on a later day than it was due: the bot is told which day it meant.
  const late = bl.lateScheduleNote(single("任务:看第二天的行程"), new Date("2026-10-23T04:30:00Z"));
  check("schedule: a nightly message delivered after midnight is told its own day, worked out (not left to UTC)",
    typeof late === "string" && /^\[定时消息晚到\]/.test(late) && /原定 10-22 周四 23:00，10-23 周五 00:30 才送到/.test(late)
      && /「今天」是 10-22 周四，「明天」「第二天」是 10-23 周五/.test(late), late);
  check("schedule: one delivered the same day, or with no time on it, gets no such line",
    bl.lateScheduleNote(single("x", "2026-10-22T13:00:00.000Z"), new Date("2026-10-22T14:30:00Z")) === undefined
      && bl.lateScheduleNote("没有时间", new Date()) === undefined);
  check("schedule: a recurring batch is dated by its latest occurrence",
    /原定 10-22 周四 23:00/.test(bl.lateScheduleNote(batchOf([["任务:a", "2026-10-22T03:00:00.000Z"], ["任务:b", "2026-10-23T03:00:00.000Z"]]),
      new Date("2026-10-23T11:00:00Z")) ?? ""));
  const tc = await import(join(ROOT, "lib/time-context.js"));
  const sched = { id: "m1", source: { kind: "schedule" }, content: [{ type: "text", text: single("任务:看第二天的行程") }] };
  const other = { id: "m2", source: { kind: "plugin:wechat-clawbot" }, content: [{ type: "text", text: "在吗" }] };
  const made = (text) => ({ id: "note", source: { kind: "plugin:wechat-clawbot" }, content: [{ type: "text", text }] });
  const withNote = tc.withLateScheduleNotes({ kind: "enter", messages: [sched, other] }, made, new Date("2026-10-23T04:30:00Z"));
  const onTime = { kind: "enter", messages: [sched] };
  check("schedule: the line rides in the same step, right after the late message (the model has it before its first call)",
    withNote.added === 1 && withNote.decision.messages.length === 3 && withNote.decision.messages[0] === sched
      && withNote.decision.messages[1].id === "note" && withNote.decision.messages[2] === other
      && tc.withLateScheduleNotes(onTime, made, new Date("2026-10-23T03:05:00Z")).decision === onTime
      && tc.withLateScheduleNotes({ kind: "reject" }, made).added === 0);
  check("schedule: the bridge adds the late-delivery line on the WeChat agent, next to the clock filter",
    /registerLateScheduleNotes\(target, \(id\) => this\.isWechatSession\(id\), \(text\) => wechatUserMessage\(\[\{ type: "text", text \}\]\)\)/.test(bridgeSrc4));

  // The calendar date after today: no slip where the zone is +13 or +14.
  {
    const { execFileSync } = await import("node:child_process");
    const lt = pathToFileURL(join(ROOT, "lib/localtime.js")).href;
    const out = execFileSync(process.execPath, ["--input-type=module", "-e",
      `const m = await import(${JSON.stringify(lt)}); console.log(m.zonedDatePlus(1, new Date("2026-10-22T09:00:00Z")), m.zonedDatePlus(-1, new Date("2026-10-22T09:00:00Z")))`],
      { env: { ...process.env, TZ: "Pacific/Kiritimati" }, encoding: "utf-8" }).trim();
    check("time: tomorrow and yesterday are one calendar day away in a +14 zone too", out === "2026-10-23 2026-10-21", out);
  }

  // Start-up only looks (no prompt); the switch is the owner at the card.
  const indexSrc4 = readFileSync(join(ROOT, "src/index.ts"), "utf-8");
  check("restart: start-up prepares the helper without prompts, the switch with them",
    /if \(config\.macCalendar === true && process\.platform === "darwin"\) \{[\s\S]{0,400}void calendarHelper\.prepare\(\)\.catch\(/.test(indexSrc4)
      && /config\.macCalendar === true && process\.platform === "darwin" && !superseded\) \{[\s\S]{0,300}void calendarHelper\.prepare\(true\)\.catch\(/.test(indexSrc4));

  // The card: on a macOS without alarms, the first build promises only the calendar prompt.
  {
    const lib = readFileSync(join(ROOT, "lib/client.js"), "utf-8");
    const start = lib.indexOf("    function authorizeText(d) {");
    const end = lib.indexOf("    function Switch(props) {");
    const authorizeText = new Function(`${lib.slice(start, end)}; return authorizeText;`)();
    const text = authorizeText({ plan: { build: "first", ask: ["calendar"], denied: [], alarmsUnsupported: true } });
    check("card words: a first build on a macOS without alarms promises only the 「日历」 prompt",
      /「日历」的授权窗口/.test(text) && !/提醒事项/.test(text) && /闹钟用不了/.test(text), text);
  }
}

// ------------------------------------------------- 电脑权限 (src/permissions.ts + the card row)
{
  const perm = await import(join(ROOT, "lib/permissions.js"));
  const TERMINAL = "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal";
  const NODE = "/usr/local/bin/node";
  // DSH's own program, as ownProgram() would say.
  const OWN = "/opt/dsh/bin/node";
  const rowsToTable = (rows) => perm.parseProcessTable(rows.map(([pid, ppid, cmd]) => `${String(pid).padStart(6)} ${String(ppid).padStart(6)} ${cmd}`).join("\n"));
  const found = (rows, self, jobs = new Set()) => perm.findLauncher(rowsToTable(rows), self, jobs, OWN);

  // What macOS itself says, asked first.
  check("电脑权限: macOS is asked first — its answer is `<pid>\\t<program>`; anything else is no answer",
    JSON.stringify(perm.parseResponsible("82870\t/Applications/DSHWhale.app/Contents/MacOS/DSHWhale"))
      === JSON.stringify({ pid: 82870, path: "/Applications/DSHWhale.app/Contents/MacOS/DSHWhale" })
      && perm.parseResponsible("5\t/Applications/小鲸鱼 2.app/Contents/MacOS/x")?.path === "/Applications/小鲸鱼 2.app/Contents/MacOS/x"
      && perm.parseResponsible("") === undefined && perm.parseResponsible("0\t/x") === undefined
      && perm.parseResponsible("12\tnode") === undefined && perm.parseResponsible("-e:1: NameError") === undefined);
  check("电脑权限: the system's answer names the app whose program it is (the outermost bundle), or the program itself",
    JSON.stringify(perm.fromResponsible("/Applications/DSHWhale.app/Contents/MacOS/DSHWhale")) === JSON.stringify({ kind: "app", path: "/Applications/DSHWhale.app" })
      && perm.fromResponsible("/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper.app/Contents/MacOS/Code Helper").path === "/Applications/Visual Studio Code.app"
      && JSON.stringify(perm.fromResponsible("/opt/nvm/versions/node/v26/bin/node")) === JSON.stringify({ kind: "program", path: "/opt/nvm/versions/node/v26/bin/node" }));
  if (process.platform === "darwin") {
    // This test's own process: whatever the system holds it to (Terminal, an editor, an agent's app) has to exist.
    const asked = await perm.askResponsible(perm.runProgram, process.pid);
    const why = [];
    const none = await perm.askResponsible(perm.runProgram, 999_999_999, (reason) => why.push(reason));
    check("电脑权限: this Mac answers through the system's Ruby, without privileges: a responsible program that exists; a process that is not there has none, and says why",
      asked !== undefined && asked.pid > 0 && existsSync(asked.path) && none === undefined && why.length === 1 && /^exit 2\b/.test(why[0]),
      JSON.stringify({ asked, none, why }));
    // A shell set up for a newer Ruby: 2.6 refuses -W:no-deprecated and prints its version ahead of the answer with -v.
    const saved = { RUBYOPT: process.env.RUBYOPT, RUBYLIB: process.env.RUBYLIB };
    const shadow = join(tmpdir(), `clawbot-rubylib-${process.pid}`);
    mkdirSync(shadow, { recursive: true });
    writeFileSync(join(shadow, "fiddle.rb"), "raise LoadError, 'not the system fiddle'\n");
    const kept = [];
    try {
      for (const [opt, lib] of [["-W:no-deprecated", undefined], ["-v", undefined], [undefined, shadow]]) {
        if (opt === undefined) delete process.env.RUBYOPT; else process.env.RUBYOPT = opt;
        if (lib === undefined) delete process.env.RUBYLIB; else process.env.RUBYLIB = lib;
        const a = await perm.askResponsible(perm.runProgram, process.pid);
        kept.push(a !== undefined && a.path === asked?.path);
      }
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
      rmSync(shadow, { recursive: true, force: true });
    }
    check("电脑权限: the owner's Ruby settings (RUBYOPT -W:no-deprecated or -v, a RUBYLIB with its own fiddle) do not reach the system's Ruby",
      kept.length === 3 && kept.every(Boolean), JSON.stringify(kept));
  }
  {
    const seen = [];
    const why = [];
    const fake = (result) => async (cmd, args, timeoutMs, env) => { seen.push({ cmd, args, env }); return result; };
    const saved = { RUBYOPT: process.env.RUBYOPT, RUBYLIB: process.env.RUBYLIB };
    process.env.RUBYOPT = "--yjit";
    process.env.RUBYLIB = "/tmp/elsewhere";
    let answer;
    try {
      answer = await perm.askResponsible(fake({ code: 0, stdout: "7\t/Applications/X.app/Contents/MacOS/X", stderr: "" }), 1, (r) => why.push(r));
      await perm.askResponsible(fake({ code: 1, stdout: "", stderr: "/usr/bin/ruby: invalid option --yjit  (-h will show valid options) (RuntimeError)\nmore" }), 1, (r) => why.push(r));
      await perm.askResponsible(fake({ code: 0, stdout: "ruby 2.6.10p210\n7\t/x", stderr: "" }), 1, (r) => why.push(r));
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    check("电脑权限: the system's Ruby runs with the owner's Ruby settings left out and turned off; no answer says why (the first line only), an answer says nothing",
      seen.length === 3 && seen.every((s) => s.cmd === "/usr/bin/ruby" && s.args[0] === "--disable=gems,rubyopt" && s.env !== undefined
        && !("RUBYOPT" in s.env) && !("RUBYLIB" in s.env) && s.env.PATH === process.env.PATH)
        && answer?.pid === 7 && why.length === 2 && why[0] === "exit 1: /usr/bin/ruby: invalid option --yjit  (-h will show valid options) (RuntimeError)"
        && why[1] === "unexpected answer: ruby 2.6.10p210", JSON.stringify({ why, args: seen[0]?.args.slice(0, 2) }));
  }

  // The walk, for when the system cannot be asked.
  check("电脑权限 (walk): `dsh web` typed into Terminal is Terminal's (login and the shell in between)",
    JSON.stringify(found([[1, 0, "/sbin/launchd"], [500, 1, TERMINAL], [501, 500, "/usr/bin/login"], [502, 501, "-zsh"], [503, 502, NODE]], 503))
      === JSON.stringify({ kind: "app", path: "/System/Applications/Utilities/Terminal.app" }));
  check("电脑权限 (walk): VS Code's terminal is VS Code's, not its helper app's (the outermost bundle)",
    found([[600, 1, "/Applications/Visual Studio Code.app/Contents/MacOS/Code"],
      [601, 600, "/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin)"],
      [602, 601, "/bin/zsh"], [603, 602, NODE]], 603).path === "/Applications/Visual Studio Code.app");
  check("电脑权限 (walk): DSH Desktop's host is DSH Desktop's; the whale's DSH is the whale's",
    found([[700, 1, "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness"],
      [701, 700, "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/bin/node"]], 701).path === "/Applications/DeepSeek Harness.app"
      && found([[800, 1, "/Applications/DSHWhale.app/Contents/MacOS/DSHWhale"], [801, 800, NODE]], 801).path === "/Applications/DSHWhale.app");
  check("电脑权限 (walk): node from inside some app's bundle, typed into Terminal, is still Terminal's (DSH's own program is not looked at)",
    found([[500, 1, TERMINAL], [502, 500, "/bin/zsh"], [503, 502, "/Applications/Other.app/Contents/Resources/node"]], 503).path
      === "/System/Applications/Utilities/Terminal.app");
  check("电脑权限 (walk): run by launchd — node itself, `#!/usr/bin/env node` (argv[0] is just `node`), or a system shell around it — is DSH's own program",
    JSON.stringify(found([[900, 1, NODE]], 900, new Set([900]))) === JSON.stringify({ kind: "program", path: OWN })
      && JSON.stringify(found([[900, 1, "node"]], 900, new Set([900]))) === JSON.stringify({ kind: "program", path: OWN })
      && JSON.stringify(found([[910, 1, "/bin/zsh"], [911, 910, "node"]], 911, new Set([910]))) === JSON.stringify({ kind: "program", path: OWN }));
  check("电脑权限 (walk): some other program run by launchd is that program; one without a full path is not known",
    JSON.stringify(found([[920, 1, "/usr/local/bin/dsh-runner"], [921, 920, NODE]], 921, new Set([920]))) === JSON.stringify({ kind: "program", path: "/usr/local/bin/dsh-runner" })
      && found([[930, 1, "dsh-runner"], [931, 930, NODE]], 931, new Set([930])).kind === "unknown");
  {
    const lost = found([[950, 1, "/opt/homebrew/bin/tmux"], [951, 950, "/bin/zsh"], [952, 951, NODE]], 952);
    check("电脑权限 (walk): left behind (tmux, a restart, a starter that quit) it is not known, and the reason claims no more than that",
      found([[901, 1, NODE]], 901).kind === "unknown" && lost.kind === "unknown" && /tmux/.test(lost.reason) && !/已经退出了$/.test(lost.reason)
        && found([[10, 11, NODE], [11, 10, "/bin/zsh"]], 10).kind === "unknown" && found([], 5).kind === "unknown", lost.reason);
  }
  check("电脑权限: launchd's jobs come from `launchctl list` (running ones only)",
    [...perm.parseLaunchdJobs("PID\tStatus\tLabel\n-\t0\tcom.example.idle\n82870\t0\tapplication.com.example.app.1.2\n864\t0\tcom.example.agent\n")]
      .join(",") === "82870,864");
  check("电脑权限: who signed it — the system (old and macOS 27 wording), the App Store, Developer ID, a local certificate, ad-hoc, nobody",
    perm.parseSigning("Identifier=com.apple.Terminal\nPlatform identifier=27\nAuthority=macOS Software Signing\nAuthority=Apple Root CA\n") === "apple"
      && perm.parseSigning("Authority=Software Signing\nAuthority=Apple Root CA") === "apple"
      && perm.parseSigning("Authority=Apple Mac OS Application Signing\n") === "apple"
      && perm.parseSigning("Authority=Developer ID Application: Example Corp (ABCDE12345)\nAuthority=Developer ID Certification Authority\n") === "developer"
      && perm.parseSigning("Identifier=com.example.whale\nAuthority=Example Local Signing\nTeamIdentifier=not set\n") === "local"
      && perm.parseSigning("Identifier=node\nSignature=adhoc\nTeamIdentifier=not set\n") === "adhoc"
      && perm.parseSigning("/tmp/x: code object is not signed at all\n") === "unsigned"
      && perm.parseSigning("") === "unknown");
  {
    const calls = [];
    const runner = (ruby) => async (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      if (cmd === "/usr/bin/ruby") return ruby;
      if (cmd === "/usr/bin/env") return { code: 0, stdout: `     1      0 /sbin/launchd\n   500      1 ${TERMINAL}\n  4242    500 ${NODE}\n`, stderr: "" };
      if (cmd === "/bin/launchctl") return { code: 0, stdout: "PID\tStatus\tLabel\n500\t0\tapplication.com.apple.Terminal.1.2\n", stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    };
    perm.resetPermissionCaches();
    const sys = await perm.detectLauncher(runner({ code: 0, stdout: "82870\t/Applications/DSHWhale.app/Contents/MacOS/DSHWhale", stderr: "" }), 4242);
    const treeUnread = calls.every((c) => !c.startsWith("/usr/bin/env") && !c.startsWith("/bin/launchctl"));
    perm.resetPermissionCaches();
    calls.length = 0;
    const walked = await perm.detectLauncher(runner({ code: 1, stdout: "", stderr: "ruby: command not found" }), 4242);
    check("电脑权限: the process tree is not read when macOS answers; without an answer the walk runs, with ps in a UTF-8 locale (an app's Chinese path)",
      sys.kind === "app" && sys.path === "/Applications/DSHWhale.app" && sys.file === "DSHWhale.app" && sys.via === "system" && treeUnread
        && walked.kind === "app" && walked.path === "/System/Applications/Utilities/Terminal.app" && walked.via === "walk"
        && calls.includes("/usr/bin/env LC_ALL=en_US.UTF-8 /bin/ps -axo pid=,ppid=,comm="), JSON.stringify({ sys, walked, calls }));
    perm.resetPermissionCaches();
  }
  {
    // A starter in a folder that asks first: reading its bundle could put a dialog up as DSH starts, with nobody there.
    const home = homedir();
    const ran = [];
    const record = async (cmd, args) => { ran.push([cmd, ...args].join(" ")); return { code: 0, stdout: "x\n", stderr: "" }; };
    const built = await perm.describeLauncher({ kind: "app", path: join(home, "Documents/dsh-whale/build/DSHWhale.app") }, record, "system");
    const node = await perm.describeLauncher({ kind: "program", path: join(home, "Downloads/node-v26/bin/node") }, record, "system", join(home, "Downloads/node-v26/bin/node"));
    check("电脑权限: a starter in Desktop, Documents, Downloads, iCloud Drive, Pictures or on another disk is named by its file name, without reading it",
      ran.length === 0 && built.kind === "app" && built.name === "DSHWhale" && built.file === "DSHWhale.app" && built.signing === "unknown" && built.dsh === true
        && node.kind === "program" && node.name === "node" && node.own === true && node.signing === "unknown"
        && ["Desktop/a.app", "Library/Mobile Documents/com~apple~CloudDocs/a.app", "Pictures/a.app"].every((p) => perm.inGuardedFolder(join(home, p), home))
        && perm.inGuardedFolder("/Volumes/USB/a.app", home) && !perm.inGuardedFolder("/Applications/DSHWhale.app", home)
        && !perm.inGuardedFolder(join(home, "DocumentsArchive/a.app"), home) && !perm.inGuardedFolder(join(home, "Library/Application Support/Claude/a.app"), home),
      JSON.stringify({ ran, built, node }));
  }

  const answers = (pairs) => async (cmd, args) => {
    const line = `${cmd} ${args.join(" ")}`;
    for (const [part, result] of pairs) if (line.includes(part)) return result;
    return { code: -1, stdout: "", stderr: "" };
  };
  const missing = { code: 1, stdout: "", stderr: "ls: x: No such file or directory\n" };
  const blocked = { code: 1, stdout: "", stderr: "ls: x: Operation not permitted\n" };
  const listed = { code: 0, stdout: "TCC.db\n", stderr: "" };
  check("电脑权限: Full Disk Access — the first probe folder that answers decides; none answering is unknown",
    await perm.probeFullDisk(answers([["/a", missing], ["/b", listed]]), ["/a", "/b"]) === "granted"
      && await perm.probeFullDisk(answers([["/a", blocked], ["/b", listed]]), ["/a", "/b"]) === "denied"
      && await perm.probeFullDisk(answers([["/a", missing], ["/b", missing]]), ["/a", "/b"]) === "unknown");
  {
    // A folder closed by its modes answers EACCES: not the system's refusal, so the next folder decides — as for the child's probe.
    const dir = join(tmpdir(), `clawbot-permissions-${process.pid}`);
    mkdirSync(join(dir, "closed"), { recursive: true });
    mkdirSync(join(dir, "open"), { recursive: true });
    chmodSync(join(dir, "closed"), 0o000);
    const here = perm.probeFullDiskHere([join(dir, "closed"), join(dir, "open")]);
    chmodSync(join(dir, "closed"), 0o700);
    rmSync(dir, { recursive: true, force: true });
    check("电脑权限: in DSH's own process only EPERM counts as refused", here === "granted", here);
  }
  check("电脑权限: the probes never touch a folder that brings up a dialog (Downloads, Desktop, Documents, Pictures, iCloud Drive)",
    perm.fullDiskProbes("/h").length > 0 && perm.fullDiskProbes("/h").every((d) => !/Downloads|Desktop|Documents|Pictures|Mobile Documents|Photos/.test(d)));
  check("电脑权限: 打开设置 goes to the Full Disk Access list (System Settings' extension name from macOS 13, the old pane before)",
    perm.fullDiskSettingsUrl("27.2.0") === "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_AllFiles"
      && perm.fullDiskSettingsUrl("21.6.0") === "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles");
  if (process.platform === "darwin") {
    const list = "/System/Library/ExtensionKit/Extensions/SecurityPrivacyExtension.appex/Contents/Resources/TCCServiceList.plist";
    check("电脑权限: this Mac's System Settings still knows the Privacy_AllFiles anchor (skipped where the list is elsewhere)",
      !existsSync(list) || readFileSync(list).includes("Privacy_AllFiles"));
    const live = await perm.probeFullDisk();
    check("电脑权限: the live probe gives a definite answer on this Mac, with no dialog to wait for", live === "granted" || live === "denied", live);
  }
  {
    const started = Date.now();
    const cat = await perm.runProgram("/bin/cat", [], 3000);
    const bad = await perm.runProgram("/bin/echo", ["a\u0000b"]);
    check("电脑权限: programs get no stdin to wait on (cat ends at once), and a bad argument is an answer, not a throw",
      cat.code === 0 && Date.now() - started < 2500 && bad.code === -1, JSON.stringify({ cat, bad, ms: Date.now() - started }));
  }

  check("电脑权限 (Windows): Controlled folder access — 1 blocks folder writes, 2 only records, 3 and 4 are disk sectors",
    perm.parseFolderGuard("1\r\n") === "on" && perm.parseFolderGuard("Enabled") === "on" && perm.parseFolderGuard("2") === "audit"
      && perm.parseFolderGuard("AuditMode") === "audit" && perm.parseFolderGuard("0") === "off" && perm.parseFolderGuard("3") === "off"
      && perm.parseFolderGuard("") === "unknown" && perm.parseFolderGuard("Get-MpPreference : not available") === "unknown");
  check("电脑权限 (Windows): it counts only while Defender enforces it — the active antivirus, real-time protection on; a stray warning line changes nothing",
    perm.parseDefender("cfa=1\r\nmode=Normal\r\nrtp=True\r\n") === "on"
      && perm.parseDefender("WARNING: something\r\ncfa=1\r\nmode=Normal\r\nrtp=True\r\n") === "on"
      && perm.parseDefender("cfa=1\nmode=Passive Mode\nrtp=True\n") === "off"
      && perm.parseDefender("cfa=1\nmode=EDR Block Mode\nrtp=True\n") === "off"
      && perm.parseDefender("cfa=1\nmode=Normal\nrtp=False\n") === "off"
      && perm.parseDefender("cfa=1\nmode=\nrtp=\n") === "on"
      && perm.parseDefender("cfa=2\nmode=Normal\nrtp=True\n") === "audit"
      && perm.parseDefender("cfa=0\nmode=Normal\nrtp=True\n") === "off"
      && perm.parseDefender("cfa=\nmode=\nrtp=\n") === "unknown");
  {
    perm.resetPermissionCaches();
    let calls = 0;
    let program = "";
    const asked = async (cmd) => {
      calls += 1;
      program = cmd;
      await new Promise((r) => setTimeout(r, 20));
      return { code: 0, stdout: "cfa=1\r\nmode=Normal\r\nrtp=True\r\n", stderr: "" };
    };
    const [first, second] = await Promise.all([perm.readFolderGuard(asked, 1_000_000), perm.readFolderGuard(asked, 1_000_000)]);
    const again = await perm.readFolderGuard(asked, 1_060_000);
    const later = await perm.readFolderGuard(async () => ({ code: 1, stdout: "", stderr: "no" }), 1_400_000);
    check("电脑权限 (Windows): one PowerShell at a time, by its full path, at most every five minutes; a failed ask is unknown",
      first === "on" && second === "on" && again === "on" && calls === 1 && /\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/.test(program)
        && later === "unknown", program);
    perm.resetPermissionCaches();
  }

  {
    perm.resetPermissionCaches();
    const fakeRes = () => ({ status: 0, body: null, writeHead(code) { this.status = code; }, end(text) { this.body = JSON.parse(text); } });
    const ran = [];
    const runner = async (cmd, args) => {
      ran.push([cmd, ...args].join(" "));
      if (cmd === "/usr/bin/ruby") return { code: 0, stdout: `500\t${TERMINAL}`, stderr: "" };
      if (cmd === "/usr/bin/plutil" && args.includes("CFBundleIdentifier")) return { code: 0, stdout: "com.apple.Terminal\n", stderr: "" };
      if (cmd === "/usr/bin/plutil" && args.includes("CFBundleName")) return { code: 0, stdout: "Terminal\n", stderr: "" };
      if (cmd === "/usr/bin/codesign") return { code: 0, stdout: "", stderr: "Platform identifier=27\n" };
      if (cmd === "/bin/ls") return blocked;
      if (cmd === "/usr/bin/open" || /cmd\.exe$/.test(cmd)) return { code: 0, stdout: "", stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    };
    const get = (headers) => ({ method: "GET", headers: { host: "127.0.0.1:3080", ...headers } });
    const post = (headers) => ({ method: "POST", headers: { host: "127.0.0.1:3080", "content-type": "application/json", ...headers } });
    let r = fakeRes();
    await perm.handlePermissionStatus(get({ host: "evil.example:3080" }), r, runner, "darwin");
    check("电脑权限 route: the status answers this machine's page only (it names programs and paths); a refusal says only which system DSH runs on",
      r.status === 403 && ran.length === 0 && JSON.stringify(Object.keys(r.body).sort()) === JSON.stringify(["message", "ok", "platform"]) && r.body.platform === "darwin",
      JSON.stringify(r.body));
    r = fakeRes();
    await perm.handlePermissionStatus(get({}), r, runner, "darwin");
    check("电脑权限 route: on a Mac it says what DSH's access is held against, how that is signed, and whether it has Full Disk Access",
      r.status === 200 && r.body.platform === "darwin" && r.body.launcher.kind === "app"
        && r.body.launcher.path === "/System/Applications/Utilities/Terminal.app" && r.body.launcher.name === "Terminal" && r.body.launcher.file === "Terminal.app"
        && r.body.launcher.signing === "apple" && r.body.launcher.dsh === false && r.body.launcher.via === "system" && r.body.fullDisk === "denied"
        && typeof r.body.own === "string" && r.body.own.startsWith("/"), JSON.stringify(r.body));
    r = fakeRes();
    await perm.handlePermissionStatus(get({}), r, runner, "linux");
    check("电脑权限 route: elsewhere there is nothing to grant, and nothing is run", r.status === 200 && r.body.platform === "linux" && r.body.launcher === undefined);
    ran.length = 0;
    r = fakeRes();
    await perm.handlePermissionAction("settings", get({}), r, runner, "darwin");
    const getRefused = r.status === 405;
    r = fakeRes();
    await perm.handlePermissionAction("settings", post({ "content-type": "text/plain" }), r, runner, "darwin");
    const formRefused = r.status === 403;
    r = fakeRes();
    await perm.handlePermissionAction("reveal", post({ host: "evil.example:3080", origin: "http://evil.example:3080" }), r, runner, "darwin");
    check("电脑权限 buttons: only the card's own JSON POST from this machine opens anything",
      getRefused && formRefused && r.status === 403 && ran.length === 0);
    r = fakeRes();
    await perm.handlePermissionAction("settings", post({ origin: "http://127.0.0.1:3080" }), r, runner, "darwin");
    const opened = r.status === 200 && ran.at(-1) === `/usr/bin/open ${perm.fullDiskSettingsUrl()}`;
    r = fakeRes();
    await perm.handlePermissionAction("reveal", { ...post({}), body: { path: "/etc" } }, r, runner, "darwin");
    check("电脑权限 buttons: 打开设置 opens the Full Disk Access page; 在访达中显示 shows what DSH found itself, never a path from the request",
      opened && r.status === 200 && ran.at(-1) === "/usr/bin/open -R /System/Applications/Utilities/Terminal.app", ran.at(-1));
    r = fakeRes();
    await perm.handlePermissionAction("settings", post({}), r, runner, "win32");
    const windows = r.status === 200 && /\\System32\\cmd\.exe \/d \/c start  windowsdefender:\/\/ransomwareprotection\/$/.test(ran.at(-1));
    r = fakeRes();
    await perm.handlePermissionAction("reveal", post({}), r, runner, "linux");
    check("电脑权限 buttons: on Windows it opens Windows Security's 勒索软件防护 (cmd by full path, no AutoRun); where there is nothing to show, it says so",
      windows && r.status === 404, ran.at(-1));
    r = fakeRes();
    await perm.handlePermissionAction("settings", post({}), r, async () => { throw new Error("boom"); }, "darwin");
    check("电脑权限 buttons: a failure inside is an answer with a reason, not an empty error", r.status === 500 && /boom/.test(r.body.message), JSON.stringify(r.body));
    // 重启 DSH: Full Disk Access reaches a running DSH only once it restarts, and a DSH launchd runs is
    // held against DeepSeek Harness.app too — quitting the desktop app does not restart it.
    {
      const job = { XPC_SERVICE_NAME: "local.wechat-clawbot.web" };
      const dshApp = { kind: "app", path: "/Applications/DeepSeek Harness.app", name: "DeepSeek Harness", file: "DeepSeek Harness.app", signing: "developer", dsh: true, via: "system" };
      const r1 = perm.howToRelaunch(dshApp, job, 501);
      const r2 = perm.howToRelaunch(dshApp, { XPC_SERVICE_NAME: "application.com.deepseek.dsh.686335511.686335517" }, 501);
      const r3 = perm.howToRelaunch({ kind: "app", path: "/System/Applications/Utilities/Terminal.app", name: "Terminal", file: "Terminal.app", signing: "apple", dsh: false, via: "system" }, { XPC_SERVICE_NAME: "0" }, 501);
      const r4 = perm.howToRelaunch(dshApp, { XPC_SERVICE_NAME: "x; rm -rf ~" }, 501);
      check("重启 DSH: a launchd job is restarted by its own label; the desktop app's own label means the desktop app; a shell or an odd label, by hand",
        r1.kind === "launchd" && r1.label === "local.wechat-clawbot.web" && r1.command === "launchctl kickstart -k gui/501/local.wechat-clawbot.web"
          && r2.kind === "desktop" && r3.kind === "other" && r4.kind === "desktop", JSON.stringify([r1, r2, r3, r4]));
      const asked = [];
      const detached = (cmd, args) => asked.push([cmd, ...args].join(" "));
      let rr = fakeRes();
      await perm.handleRelaunch(post({ origin: "http://evil.example:3080", host: "evil.example:3080" }), rr, "darwin", job, detached);
      const foreign = rr.status === 403;
      rr = fakeRes();
      await perm.handleRelaunch(get({}), rr, "darwin", job, detached);
      const notPost = rr.status === 405;
      rr = fakeRes();
      await perm.handleRelaunch(post({}), rr, "darwin", { XPC_SERVICE_NAME: "application.com.deepseek.dsh.1.2" }, detached);
      const notJob = rr.status === 409 && /手动重启/.test(rr.body.message);
      check("重启 DSH: only the card's own JSON POST, and only for a DSH launchd runs", foreign && notPost && notJob && asked.length === 0, JSON.stringify(asked));
      rr = fakeRes();
      const ours = async () => true;
      await perm.handleRelaunch({ ...post({}), body: { label: "com.apple.Finder" } }, rr, "darwin", job, detached, ours);
      check("重启 DSH: asks launchd to restart this process's own job, never one from the request",
        rr.status === 200 && asked.length === 1 && asked[0] === `/bin/launchctl kickstart -k gui/${process.getuid()}/local.wechat-clawbot.web`, JSON.stringify(asked));
      // A label is inherited: the whale is a LaunchAgent, and the DSH it starts carries the whale's label in a
      // process group of its own, so restarting that job would restart the whale and leave DSH as it was.
      const whaleJob = { XPC_SERVICE_NAME: "com.example.dsh-whale" };
      const whaleApp = { kind: "app", path: "/Applications/DSHWhale.app", name: "DSHWhale", file: "DSHWhale.app", signing: "developer", dsh: false, via: "system" };
      const r5 = perm.howToRelaunch(whaleApp, whaleJob, 501, false);
      const r6 = perm.howToRelaunch(dshApp, job, 501, false);
      asked.length = 0;
      rr = fakeRes();
      await perm.handleRelaunch(post({}), rr, "darwin", whaleJob, detached, async () => false);
      check("重启 DSH: a label inherited from a job that does not run this process is no launchd job (the whale's DSH), and the card restarts nothing",
        r5.kind === "other" && r6.kind === "desktop" && rr.status === 409 && asked.length === 0, JSON.stringify([r5, r6, rr.status, asked]));
      const runner = (print, group) => async (cmd) => (cmd === "/bin/launchctl" ? print : group);
      const ok = (stdout) => ({ code: 0, stdout, stderr: "" });
      const printed = (pid) => ok(`gui/501/com.example.job = {\n\tactive count = 1\n\tstate = running\n\tpid = ${pid}\n\tendpoints = {\n\t}\n}\n`);
      const own = await perm.jobRunsThisProcess("com.example.job", runner(printed(5000), ok(" 5000\n")), 501, 5000);
      const leader = await perm.jobRunsThisProcess("com.example.job", runner(printed(4242), ok(" 4242\n")), 501, 5000);
      const whale = await perm.jobRunsThisProcess("com.example.job", runner(printed(6038), ok(" 48379\n")), 501, 48379);
      const unknownJob = await perm.jobRunsThisProcess("com.example.job", runner({ code: 113, stdout: "", stderr: "Could not find service" }, ok(" 5000\n")), 501, 5000);
      const notRunning = await perm.jobRunsThisProcess("com.example.job", runner(ok("gui/501/com.example.job = {\n\tstate = not running\n}\n"), ok(" 5000\n")), 501, 5000);
      const noGroup = await perm.jobRunsThisProcess("com.example.job", runner(printed(5000), { code: 1, stdout: "", stderr: "" }), 501, 5000);
      check("重启 DSH: a job runs this process when it is the job's own or in the job's process group; a job elsewhere, an unknown job, one not running, or no answer: no",
        own === true && leader === true && whale === false && unknownJob === false && notRunning === false && noGroup === false,
        JSON.stringify({ own, leader, whale, unknownJob, notRunning, noGroup }));
    }
    perm.resetPermissionCaches();
  }

  // The card's words, run as the browser would (lib/client.js, sliced out like authorizeText above).
  {
    const lib = readFileSync(join(ROOT, "lib/client.js"), "utf-8");
    const fn = (name) => {
      const at = lib.indexOf(`    function ${name}(`);
      return lib.slice(at, lib.indexOf("\n    }\n", at) + 6);
    };
    const start = lib.indexOf("    function onThisComputer() {");
    const end = lib.indexOf("    function Switch(props) {");
    const { permissionHint, starterName, finderName, unreachableText, noAnswer } = new Function(
      `${fn("unreachableText")}\n${fn("noAnswer")}\n${lib.slice(start, end)}; return { permissionHint, starterName, finderName, unreachableText, noAnswer };`)();
    check("card: a refusal keeps which system DSH runs on apart from an answer's platform; nothing at all keeps nothing",
      JSON.stringify(noAnswer({ status: 403, message: "m", platform: "linux" })) === JSON.stringify({ unreachable: true, status: 403, message: "m", hostPlatform: "linux" })
        && JSON.stringify(noAnswer({ status: 500, message: "boom" })) === JSON.stringify({ unreachable: true, status: 500, message: "boom" })
        && JSON.stringify(noAnswer(new TypeError("Failed to fetch"))) === JSON.stringify({ unreachable: true }) && noAnswer(undefined).platform === undefined);
    const terminal = { kind: "app", path: "/System/Applications/Utilities/Terminal.app", name: "Terminal", localName: "终端", file: "Terminal.app", signing: "apple", dsh: false };
    const whale = { kind: "app", path: "/Applications/DSHWhale.app", name: "DSH小鲸鱼", file: "DSHWhale.app", signing: "local", dsh: true };
    const code = { kind: "app", path: "/Applications/Visual Studio Code.app", name: "Code", file: "Visual Studio Code.app", signing: "developer", dsh: false };
    check("card words: an app is named as System Settings and Finder show it — 「终端」（Terminal）, 「DSH小鲸鱼」（DSHWhale.app）, 「Code」（Visual Studio Code.app）",
      starterName(terminal) === "「终端」（Terminal）" && starterName(whale) === "「DSH小鲸鱼」（DSHWhale.app）" && starterName(code) === "「Code」（Visual Studio Code.app）"
        && finderName(terminal) === "终端" && finderName(whale) === "DSHWhale" && finderName(code) === "Visual Studio Code"
        && starterName({ kind: "program", name: "node" }) === "「node」" && starterName({ kind: "unknown" }) === null);
    const t1 = permissionHint({ platform: "darwin", launcher: terminal, fullDisk: "denied", fullDiskHere: "denied" }, true);
    check("card words: Full Disk Access missing under Terminal — System Settings' own words (完全磁盘访问权限, 以后), what the dialogs cost, how to add it, what else gets the access",
      /还没开「完全磁盘访问权限」/.test(t1) && /启动 DSH 的程序「终端」（Terminal）头上/.test(t1) && (t1.match(/「终端」/g) || []).length === 1
        && /没人点「允许」它就一直卡着/.test(t1) && /点「打开设置」/.test(t1) && /拖进去/.test(t1) && /管理员确认一次：触控 ID 或登录密码/.test(t1)
        && /点「以后」（英文系统是 Later），不要点「退出并重新打开」/.test(t1) && !/稍后|开机密码/.test(t1)
        && /在它里面运行的其他程序也都能读你的全部文件/.test(t1) && !/那台电脑上打开/.test(t1), t1);
    const t2 = permissionHint({ platform: "darwin", launcher: whale, fullDisk: "denied" }, false);
    check("card words: an app that is there to run DSH gets no warning; on another device the buttons say where they act",
      /「DSH小鲸鱼」（DSHWhale\.app）/.test(t2) && !/其他程序/.test(t2) && /下面的按钮在运行 DSH 的那台电脑上打开/.test(t2), t2);
    const own = { kind: "program", path: "/opt/homebrew/Cellar/node/26.3.1/bin/node", name: "node", signing: "adhoc", own: true };
    const t3 = permissionHint({ platform: "darwin", launcher: own, fullDisk: "denied" }, true);
    check("card words: DSH's own node — said to be DSH's own, the path, the switched-off row likely already there, ⌘⇧G, and the update caveat once",
      /算在 DSH 自己的程序「node」头上/.test(t3) && /\/opt\/homebrew\/Cellar\/node\/26\.3\.1\/bin\/node/.test(t3) && /关着的「node」/.test(t3)
        && /⌘⇧G/.test(t3) && (t3.match(/正式签名/g) || []).length === 1 && !/开机自启/.test(t3) && /不经过 App/.test(t3)
        // It is DSH's own whether launchd runs it or the app that started it handed the access over; the words claim neither alone.
        && /macOS 没把它算在哪个 App 头上：DSH 由 launchd 直接运行，或者启动它的程序把授权交给了 DSH 自己/.test(t3) && !/DSH 不是从哪个 App 里启动的/.test(t3), t3);
    const t3b = permissionHint({ platform: "darwin", launcher: { kind: "program", path: "/usr/local/bin/dsh-runner", name: "dsh-runner", signing: "developer", own: false }, fullDisk: "denied" }, true);
    check("card words: some other program is named as what started DSH",
      /启动 DSH 的程序「dsh-runner」头上/.test(t3b) && /换了版本、路径变了要重新开/.test(t3b) && !/没把它算在哪个 App 头上/.test(t3b), t3b);
    const t4 = permissionHint({ platform: "darwin", launcher: { kind: "unknown", reason: "往上找不到 App" }, fullDisk: "denied", own: "/opt/dsh/bin/node" }, true);
    check("card words: when what started DSH is not known, it says why once and what each way of running DSH needs (DSH's own node too)",
      /没认出启动 DSH 的程序（往上找不到 App）/.test(t4) && /「终端」/.test(t4) && /「DeepSeek Harness」/.test(t4)
        && /「DSH小鲸鱼」（DSHWhale\.app）/.test(t4) && /DSH 自己的程序 \/opt\/dsh\/bin\/node/.test(t4), t4);
    const t5 = permissionHint({ platform: "darwin", launcher: terminal, fullDisk: "granted", fullDiskHere: "denied" }, true);
    const t6 = permissionHint({ platform: "darwin", launcher: { kind: "unknown", reason: "x" }, fullDisk: "granted", fullDiskHere: "granted" }, true);
    check("card words: granted — says to whom; a DSH started before the grant needs one restart for its own file tools",
      /完全磁盘访问权限已开（开给了「终端」（Terminal））/.test(t5) && /重启一次 DSH/.test(t5) && /^完全磁盘访问权限已开：/.test(t6) && !/重启/.test(t6), `${t5} | ${t6}`);
    const dshApp = { kind: "app", path: "/Applications/DeepSeek Harness.app", name: "DeepSeek Harness", file: "DeepSeek Harness.app", signing: "developer", dsh: true };
    const t5a = permissionHint({ platform: "darwin", launcher: dshApp, fullDisk: "granted", fullDiskHere: "denied",
      relaunch: { kind: "launchd", label: "local.wechat-clawbot.web", command: "launchctl kickstart -k gui/501/local.wechat-clawbot.web" } }, true);
    const t5b = permissionHint({ platform: "darwin", launcher: dshApp, fullDisk: "granted", fullDiskHere: "denied", relaunch: { kind: "desktop" } }, true);
    const t5c = permissionHint({ platform: "darwin", launcher: whale, fullDisk: "granted", fullDiskHere: "denied", relaunch: { kind: "other" } }, true);
    check("card words: granted before a restart — a launchd DSH says the desktop app will not restart it and points at 重启 DSH (and the command); "
      + "DSH Desktop: ⌘Q and reopen; the whale: its own restart; Terminal: Ctrl+C there",
      /后台服务（launchd 的 local\.wechat-clawbot\.web）/.test(t5a) && /退出再打开 DSH 桌面版不会重启它/.test(t5a) && /点下面「重启 DSH」/.test(t5a)
        && /launchctl kickstart -k gui\/501\/local\.wechat-clawbot\.web/.test(t5a)
        && /退出 DSH 桌面版（⌘Q）再打开/.test(t5b) && /在小鲸鱼的面板里点「重启服务」/.test(t5c) && /在「终端」（Terminal）里停掉 DSH（Ctrl\+C）再运行一次/.test(t5),
      `${t5a} | ${t5b} | ${t5c} | ${t5}`);
    const t7 = permissionHint({ platform: "darwin", launcher: terminal, fullDisk: "unknown" }, true);
    check("card words: when the probe has no answer, it still names the program to open it for",
      /查不出「完全磁盘访问权限」开没开/.test(t7) && /要开就开给启动 DSH 的程序「终端」（Terminal）/.test(t7) && !/文件夹都不在/.test(t7), t7);
    const w1 = permissionHint({ platform: "win32", folderGuard: "on", program: "C:\\Program Files\\nodejs\\node.exe" }, true);
    const w2 = permissionHint({ platform: "win32", folderGuard: "off", program: "x" }, true);
    check("card words (Windows): nothing to grant; with Controlled folder access on — both names, both programs (node.exe and PowerShell), restart, UAC, the risk",
      /^Windows 不用单独授权/.test(w2) && !/文件夹限制访问/.test(w2) && /「文件夹限制访问」/.test(w1) && /受控文件夹访问/.test(w1) && /Controlled folder access/.test(w1)
        && /node\.exe/.test(w1) && /PowerShell/.test(w1) && /pwsh\.exe/.test(w1) && /重启一次 DSH/.test(w1) && /管理员确认/.test(w1)
        && /文档/.test(w1) && !/文稿/.test(w1) && /读不受影响/.test(w1) && /「下载」默认不受保护/.test(w1)
        && /被拦的主要是两个程序/.test(w1) && /其他程序也可能按它自己的名字被拦/.test(w1) && /放行 PowerShell 或 node\.exe，/.test(w1), w1);
    // DSH Desktop runs DSH as the app itself (Electron in Node mode): the warning names that program, not node.exe.
    const w3 = permissionHint({ platform: "win32", folderGuard: "on", program: "C:\\Users\\u\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe" }, true);
    check("card words (Windows, DSH Desktop): both the program to allow and the warning name DSH Desktop's own program, not node.exe",
      /算 C:\\Users\\u\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness\.exe，/.test(w3)
        && /放行 PowerShell 或 DeepSeek Harness\.exe，/.test(w3) && !/node\.exe/.test(w3), w3);
    check("card words: before the first answer; refused (403) is about where the page is open, not a restart; a 500 says why; nothing at all is the route or DSH",
      permissionHint(null, true) === "读取中…"
        && /只在运行 DSH 的那台电脑上能看/.test(unreachableText({ unreachable: true, status: 403 })) && !/重启/.test(unreachableText({ unreachable: true, status: 403 }))
        && unreachableText({ unreachable: true, status: 500, message: "boom" }) === "状态读不到：boom"
        && /DSH 可能需要重启/.test(permissionHint({ unreachable: true }, true)) && /DSH 可能需要重启/.test(unreachableText({ unreachable: true, status: 404 })));
  }

  const clientSrc = readFileSync(join(ROOT, "src/client.js"), "utf-8");
  const permSrc = readFileSync(join(ROOT, "src/permissions.ts"), "utf-8");
  check("电脑权限: it is the card's first row where there is something to say; the folded card says when Full Disk Access is missing",
    /const fields = \[\s*(\/\/[^\n]*\n\s*)*permRow \? Field\(\{\s*label: "电脑权限"/.test(clientSrc)
      && /!open && perm !== null && perm\.platform === "darwin" && perm\.fullDisk === "denied"\s*\?\s*h\("span", \{ className: S\.attention \}/.test(clientSrc));
  check("电脑权限: the card reads the status and posts JSON to both buttons, once per click; the routes are registered",
    /getStatus\(PERMISSIONS_URL\)/.test(clientSrc) && /pressPermission\(PERMISSIONS_SETTINGS_URL/.test(clientSrc) && /pressPermission\(PERMISSIONS_REVEAL_URL/.test(clientSrc)
      && /const pressPermission = async \(url, done\) => \{\s*if \(permPressing\.current\) return;\s*permPressing\.current = true;[\s\S]{0,400}fetch\(url, \{ method: "POST", headers: \{ "content-type": "application\/json" \}/.test(clientSrc)
      && /registerPermissionRoutes\(ctx\);/.test(readFileSync(join(ROOT, "src/index.ts"), "utf-8")));
  check("电脑权限: the row looks again soon after a look got nothing back (a refusal keeps the pace of the last answer), shows only the newest answer, and drops a button's words once nothing is left to do",
    /if \(d !== null\) waiting = d\.platform === "darwin" && \(d\.fullDisk !== "granted" \|\| d\.fullDiskHere === "denied"\);\s*timer = setTimeout\(tick, retry \? 5000 : waiting \? 4000 : 60000\);/.test(clientSrc)
      && /const lost = noAnswer\(e\);\s*setPerm\(lost\);\s*next\(null, lost\.status !== 403\);/.test(clientSrc)
      && /if \(!alive \|\| n <= shown\) return false;/.test(clientSrc)
      && /permButtons\.length > 0 && permAction !== null && permAction\.text/.test(clientSrc));
  check("电脑权限: a page opened elsewhere has the row only when DSH's computer is a Mac (or did not say)",
    /\|\| \(perm\.unreachable === true && \(perm\.hostPlatform === undefined \|\| perm\.hostPlatform === "darwin"\)\);/.test(clientSrc)
      && !/perm\.unreachable === true \|\| perm\.platform === "darwin"/.test(clientSrc));
  check("电脑权限: the status rows share one reader, so a refusal reads the same everywhere",
    /getStatus\(BRIDGE_URL\)/.test(clientSrc) && /getStatus\(CALENDAR_URL\)/.test(clientSrc) && (clientSrc.match(/return unreachableText\(/g) || []).length === 3);
  {
    // A card state named `failed` once hid the helper failed(): every status row stuck at 读取中 on its first error.
    const helpers = new Set([...clientSrc.matchAll(/^ {4}function (\w+)\(/gm)].map((m) => m[1]));
    const locals = [...clientSrc.matchAll(/^ {6,}(?:const|let) (?:\[(\w+), \w+\]|(\w+)) =/gm)].map((m) => m[1] || m[2]);
    const clash = [...new Set(locals.filter((name) => helpers.has(name)))];
    check("card: nothing declared inside the card shadows one of the card's helpers", helpers.size > 10 && clash.length === 0, clash.join(", "));
  }
  check("电脑权限: programs run without a shell, and who started DSH is looked up as the plugin starts",
    /execFile\(cmd, args, \{/.test(permSrc) && !/\{[^}]*\bexec\b[^}]*\} from "node:child_process"|shell: true|spawnSync/.test(permSrc)
      && /if \(process\.platform === "darwin"\) \{\s*void detectLauncher\(\)\s*\.then\(/.test(permSrc));
}


// ------------------------------------- 提醒兜底:提醒那一轮出错就把原文发给机主(2026-11-05)
{
  const bl = await import(join(ROOT, "lib/backlog.js"));
  const single = (prompt, at = "2026-11-05T22:00:00.000Z") => ["[SCHEDULE REMINDER]", "This is a scheduled message from the user",
    'schedule_id_json: "s1"', `occurrence_at: ${at}`, `reminder_prompt_json: ${JSON.stringify(prompt)}`].join("\n");
  const busy = { kind: "error", error: { code: "RATE_LIMIT", message: "429: overloaded" } };
  const t1 = bl.reminderFallbackText(["提醒：给植物浇水"], busy);
  check("提醒兜底:原文照发,去掉重复的「提醒：」,说明是模型太忙",
    t1 === "提醒：给植物浇水\n（模型服务器太忙，没能照常回复，这是提醒原文。）", t1);
  const t2 = bl.reminderFallbackText(["任务：排明天的闹钟"], { kind: "error", error: { code: "TIMEOUT" } });
  const t3 = bl.reminderFallbackText(["任务：排明天的闹钟"], undefined, true);
  check("提醒兜底:「任务」只说一句没做成(动过手的说没做完),要现在补做就回「补做」(audit A4)",
    t2 === "定时任务「排明天的闹钟」没做成：模型响应超时。要现在补做就回我「补做」。"
      && t3 === "定时任务「排明天的闹钟」没做完：模型暂时出错。要现在补做就回我「补做」。", `${t2} | ${t3}`);
  const t4 = bl.reminderFallbackText(["喝水", "任务:看课表"], busy);
  check("提醒兜底:提醒和任务一起时,提醒是原文,任务一句",
    t4 === "提醒：喝水\n（模型服务器太忙，没能照常回复，这是提醒原文。）\n定时任务「看课表」没做成：模型服务器太忙。要现在补做就回我「补做」。", t4);
  check("提醒兜底:认得出提醒内容;格式变了也不丢(去掉机器行、留下其余)",
    JSON.stringify(bl.scheduledReminders(single("提醒：交报告"))) === JSON.stringify(["提醒：交报告"])
      && JSON.stringify(bl.scheduledReminders("[SCHEDULE REMINDER]\nThis is a scheduled message from the user\noccurrence_at: 2026-11-05T22:00:00.000Z\n新格式：交报告")) === JSON.stringify(["新格式：交报告"])
      && bl.scheduledReminders("[SCHEDULE REMINDER]\noccurrence_at: 2026-11-05T22:00:00.000Z").length === 0);
  const renamedBatch = ["[SCHEDULE REMINDER BATCH]", "This is a scheduled message from the user",
    `reminders_json: ${JSON.stringify([{ schedule_id: "s1", occurrence_at: "2026-11-05T22:00:00.000Z", prompt_text: "提醒：交表" }])}`].join("\n");
  const brokenBatch = ["[SCHEDULE REMINDER BATCH]", "This is a scheduled message from the user", "reminders_json: [{oops"].join("\n");
  const renamedOne = ["[SCHEDULE REMINDER]", "This is a scheduled message from the user", 'schedule_id_json: "s1"',
    "occurrence_at: 2026-11-05T22:00:00.000Z", 'prompt_json: "提醒：交表"'].join("\n");
  check("提醒兜底:宿主改了字段名也认得出提醒内容,任何时候都不把机器用的标题行当内容(audit A4 / MSG-10)",
    JSON.stringify(bl.scheduledReminders(renamedBatch)) === JSON.stringify(["提醒：交表"])
      && JSON.stringify(bl.scheduledReminders(renamedOne)) === JSON.stringify(["提醒：交表"])
      && bl.scheduledReminders(brokenBatch).every((p) => !/SCHEDULE REMINDER|reminders_json|scheduled message/.test(p))
      && bl.scheduledItems(renamedBatch)[0].scheduleId === "s1" && bl.scheduledItems(renamedOne)[0].scheduleId === "s1",
    JSON.stringify([bl.scheduledReminders(renamedBatch), bl.scheduledReminders(renamedOne), bl.scheduledReminders(brokenBatch)]));

  // A real bridge, fed the session events the host emits for a reminder's turn. The fake agent refuses an
  // inject while an event is being published, as the host's session does (an append cannot reenter one).
  const { WechatBridge } = await import(join(ROOT, "lib/bridge.js"));
  const { PendingRegistry } = await import(join(ROOT, "lib/pending.js"));
  const { DEFAULT_CONFIG } = await import(join(ROOT, "lib/config.js"));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const owner = "fallback-owner@im.wechat";
  const reminderMsg = (prompt) => ({ id: "m1", role: "user", source: { kind: "schedule" }, content: [{ type: "text", text: single(prompt) }] });
  const run = async ({ prompt = "提醒：给植物浇水", end = busy, botSends = false, failSend, tools = 0, written = true, claimed = false, claimAgent = "sim-fallback" }) => {
    const sent = [];
    const injected = [];
    let publishing = false;
    let claimListener;
    const agent = { inject: (m) => { if (publishing) throw new Error("session append cannot reenter while another append is being published"); injected.push(m); } };
    const config = { ...DEFAULT_CONFIG, sessionId: "sim-fallback", autoMemory: false, idleCompaction: false };
    const deps = { getAccount: () => ({ configured: true, userId: owner }), getContextToken: () => "", pending: new PendingRegistry() };
    const ctx = {
      agents: { get: () => agent }, get: () => undefined,
      on: (name, listener) => { if (name === "agent/inbox/claimed") claimListener = listener; return () => { claimListener = undefined; }; },
    };
    const bridge = new WechatBridge(ctx, config, async (to, text) => {
      if (failSend) throw new Error(failSend);
      sent.push({ to, text });
    }, deps);
    const quiet = new Proxy({}, { get: () => () => {} });
    bridge.typing = quiet;
    bridge.idleCompact = quiet;
    bridge.installSelection = () => {};
    bridge.ensureTools = () => {};
    let seq = 0;
    const ev = (type, data) => {
      publishing = true;
      try { bridge.onSessionEvent({ id: "sim-fallback" }, { type, data, seq: ++seq, time: Date.now() }); }
      finally { publishing = false; }
    };
    ev("turn/start", { turn: 1 });
    if (claimed) claimListener?.({ message: reminderMsg(prompt), turn: 1, agent: { id: claimAgent } });
    ev("step/start", { turn: 1, step: 1 });
    if (written) ev("user/message", reminderMsg(prompt));
    for (let i = 0; i < tools; i += 1) ev("tool/call", { name: "alarm_set" });
    if (botSends) bridge.sendTextTo(owner, "该浇花啦");
    ev("turn/end", { turn: 1, reason: end });
    await sleep(30);
    const kept = bridge.backlog.peek(owner);
    if (kept.length > 0) bridge.backlog.remove(owner, kept.map((k) => k.id));
    await bridge.dispose();
    return { sent, injected: injected.map((m) => JSON.stringify(m)), kept, listening: claimListener !== undefined };
  };
  const failed = await run({});
  check("提醒兜底:提醒那一轮出错、bot 什么都没发 → 原文发给机主,发完再告诉 bot(写在 turn/end 事件之外,宿主才收)",
    failed.sent.length === 1 && failed.sent[0].to === owner && failed.sent[0].text.startsWith("提醒：给植物浇水\n（模型服务器太忙")
      && failed.injected.length === 1 && /\[提醒兜底\][^"]*已经把提醒原文直接发给了对方[^"]*不用再发一遍/.test(failed.injected[0]),
    JSON.stringify(failed));
  const answered = await run({ botSends: true });
  check("提醒兜底:bot 已经发过东西再出错 → 不再补发",
    answered.sent.length === 1 && answered.sent[0].text === "该浇花啦" && answered.injected.length === 0, JSON.stringify(answered));
  const fine = await run({ end: { kind: "completed" } });
  const stopped = await run({ end: { kind: "aborted", reason: { kind: "user" } } });
  const odd = await run({ end: { kind: "something-new" } });
  const gui = await run({ written: false });
  check("提醒兜底:正常结束、被手动停下、不认识的结束原因、或这一轮没有提醒 → 什么都不发",
    [fine, stopped, odd, gui].every((r) => r.sent.length === 0 && r.injected.length === 0), JSON.stringify({ fine, stopped, odd, gui }));
  const cut = await run({ end: { kind: "max-tokens" } });
  const blocked = await run({ end: { kind: "blocked" } });
  check("提醒兜底:回复被截断、请求被拦下 → 也补发,说明原因",
    cut.sent.length === 1 && cut.sent[0].text.includes("模型的回复被截断了")
      && blocked.sent.length === 1 && blocked.sent[0].text.includes("模型请求被拦下了"), JSON.stringify({ cut: cut.sent, blocked: blocked.sent }));
  const early = await run({ written: false, claimed: true });
  check("提醒兜底:提醒刚被取出、还没写进历史就出错(准备请求时就失败) → 照样补发",
    early.listening === false && early.sent.length === 1 && early.sent[0].text.startsWith("提醒：给植物浇水"), JSON.stringify(early));
  const both = await run({ claimed: true });
  check("提醒兜底:同一条提醒先被取出、再写进历史,只算一次",
    both.sent.length === 1 && both.sent[0].text.split("提醒：给植物浇水").length === 2, JSON.stringify(both.sent));
  const other = await run({ written: false, claimed: true, claimAgent: "session-other" });
  check("提醒兜底:别的会话取出的提醒不算小bot的", other.sent.length === 0, JSON.stringify(other));
  const task = await run({ prompt: "任务：排明天的闹钟", tools: 2 });
  check("提醒兜底:动过手的「任务」出错 → 一句话告诉机主没做完(不自动重跑),给 bot 的说明不带任务原文",
    task.sent.length === 1 && /的定时任务「排明天的闹钟」没做完：模型服务器太忙。要现在补做就回我「补做」。$/.test(task.sent[0].text)
      && /做到一半断了/.test(task.injected[0] ?? ""), JSON.stringify(task));
  const closed = await run({ failSend: "sendMessage ret=-2 errmsg=prepare failed" });
  check("提醒兜底:微信这会儿不让 bot 先说话 → 原文存进待补发,标提醒原定的时间,并告诉 bot 存着",
    closed.sent.length === 0 && closed.kept.length === 1 && closed.kept[0].kind === "text"
      && closed.kept[0].at === "2026-11-05T22:00:00.000Z" && closed.kept[0].text.startsWith("提醒：给植物浇水")
      && closed.injected.length === 1 && /已经存着/.test(closed.injected[0]), JSON.stringify({ kept: closed.kept, injected: closed.injected }));
  const offline = await run({ failSend: "fetch failed", end: { kind: "error", error: { code: "TRANSPORT" } } });
  check("提醒兜底:断网之类别的发送失败也存着(模型连不上时网络常常也不通)",
    offline.kept.length === 1 && offline.kept[0].text.startsWith("提醒：给植物浇水\n（连不上模型") && /已经存着/.test(offline.injected[0] ?? ""),
    JSON.stringify(offline.kept));
}


// --------------------- DSH 0.2.2:模型选择记在会话里,插件要自己记下(2026-11-05)
{
  const { WechatBridge } = await import(join(ROOT, "lib/bridge.js"));
  const { PendingRegistry } = await import(join(ROOT, "lib/pending.js"));
  const { DEFAULT_CONFIG } = await import(join(ROOT, "lib/config.js"));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // A 0.2.2-like agent: `model.current()` / `model.select()`, and a session that refuses an append
  // while an event is being published (as the host's does).
  const make = (recorded, { durable = true, pinned = true } = {}) => {
    let publishing = false;
    const selects = [];
    const state = { recorded };
    const agent = {
      inject: () => {},
      session: { requestHeader: () => undefined },
      ...(durable ? { model: {
        current: () => (state.recorded ? { ...state.recorded } : undefined),
        select: (sel) => {
          if (publishing) throw new Error("session append cannot reenter while another append is being published");
          selects.push(sel);
          state.recorded = { ...sel };
        },
      } } : {}),
    };
    const config = { ...DEFAULT_CONFIG, sessionId: "sim-select", autoMemory: false, idleCompaction: false,
      ...(pinned ? { provider: "opencode", model: "deepseek-v4.1-flash", reasoningEffort: "low" } : {}) };
    const deps = { getAccount: () => ({ configured: true, userId: "o@im.wechat" }), getContextToken: () => "", pending: new PendingRegistry() };
    const bridge = new WechatBridge({ agents: { get: () => agent }, get: () => undefined }, config, async () => {}, deps);
    const quiet = new Proxy({}, { get: () => () => {} });
    bridge.typing = quiet;
    bridge.idleCompact = quiet;
    const ev = (type, data) => {
      publishing = true;
      try { bridge.onSessionEvent({ id: "sim-select" }, { type, data, seq: 1, time: Date.now() }); }
      finally { publishing = false; }
    };
    return { bridge, selects, state, ev, agentCtx: { on: () => () => {}, get: () => undefined } };
  };

  // The web UI had picked the bot's line without an effort (what happened at 17:05).
  const a = make({ provider: "opencode", model: "deepseek-v4.1-flash" });
  a.bridge.installSelection(a.agentCtx);
  await sleep(10);
  check("0.2.2 模型选择:装上时把插件的设置(含 low)记进会话",
    a.selects.length === 1 && a.selects[0].provider === "opencode" && a.selects[0].model === "deepseek-v4.1-flash"
      && a.selects[0].reasoningEffort === "low", JSON.stringify(a.selects));
  a.bridge.installSelection(a.agentCtx);
  await sleep(10);
  check("0.2.2 模型选择:会话里已经是这个设置就不再写", a.selects.length === 1, JSON.stringify(a.selects));
  // The web UI picks another model for the bot's session: the plugin's choice is recorded again, after the event.
  a.state.recorded = { provider: "opencode-go", model: "glm-5.3-flash" };
  a.ev("model/selection", { provider: "opencode-go", model: "glm-5.3-flash" });
  await sleep(10);
  check("0.2.2 模型选择:网页上给小bot会话换了模型 → 按插件设置改回来(在事件之外写,宿主才收)",
    a.selects.length === 2 && a.selects[1].model === "deepseek-v4.1-flash" && a.selects[1].reasoningEffort === "low", JSON.stringify(a.selects));
  // The settings card changes the bot's model.
  a.bridge.config = { ...a.bridge.config, provider: "openrouter", model: "qwen3.8-27b", reasoningEffort: "low" };
  await a.bridge.refreshSelection();
  await sleep(10);
  check("0.2.2 模型选择:设置卡片换了模型 → 会话记下新的",
    a.selects.length === 3 && a.selects[2].provider === "openrouter" && a.selects[2].model === "qwen3.8-27b", JSON.stringify(a.selects));
  await a.bridge.dispose();

  // Not pinned in the settings: a model picked in the web UI is left alone.
  const b = make({ provider: "opencode-go", model: "glm-5.3-flash" }, { pinned: false });
  b.ev("model/selection", { provider: "opencode-go", model: "glm-5.3-flash" });
  await sleep(10);
  check("0.2.2 模型选择:设置里没钉模型时,不去改网页上的选择", b.selects.length === 0, JSON.stringify(b.selects));
  await b.bridge.dispose();

  // Not pinned, and the next WeChat message arrives after a pick in the web UI (PR 2):
  // installSelection() runs again on the live agent and must not put the startup
  // default back.
  {
    let publishing = false;
    const selects = [];
    const state = { recorded: { provider: "zhipu", model: "glm-5.3-flash" } };
    let globalDefault = { provider: "zhipu", model: "glm-5.3-flash" };
    const agent = { inject: () => {}, session: { requestHeader: () => undefined },
      model: { current: () => ({ ...state.recorded }), select: (sel) => {
        if (publishing) throw new Error("session append cannot reenter while another append is being published");
        selects.push(sel); state.recorded = { ...sel };
      } } };
    const config = { ...DEFAULT_CONFIG, sessionId: "sim-follow", autoMemory: false, idleCompaction: false };
    const deps = { getAccount: () => ({ configured: true, userId: "o@im.wechat" }), getContextToken: () => "", pending: new PendingRegistry() };
    const ctx = { agents: { get: () => agent },
      get: (name) => name === "agentDefaultModel" ? { currentSelection: () => ({ ...globalDefault }) } : undefined };
    const bridge = new WechatBridge(ctx, config, async () => {}, deps);
    const quiet = new Proxy({}, { get: () => () => {} });
    bridge.typing = quiet;
    bridge.idleCompact = quiet;
    const agentCtx = { on: () => () => {}, get: () => undefined };
    const ev = (type, data) => {
      publishing = true;
      try { bridge.onSessionEvent({ id: "sim-follow" }, { type, data, seq: 1, time: Date.now() }); }
      finally { publishing = false; }
    };
    bridge.installSelection(agentCtx);
    await sleep(10);
    const pick = { provider: "opencode-go", model: "deepseek-v4.1-flash", reasoningEffort: "high" };
    state.recorded = { ...pick };
    globalDefault = { ...pick };
    ev("model/selection", pick);
    await sleep(10);
    bridge.installSelection(agentCtx);   // the next WeChat message
    await sleep(10);
    check("没钉模型:网页上给小bot会话选的模型,下一条微信来了也照用(不改回启动时的默认)",
      state.recorded.provider === "opencode-go" && state.recorded.model === "deepseek-v4.1-flash"
        && state.recorded.reasoningEffort === "high" && selects.length === 0, JSON.stringify({ recorded: state.recorded, selects }));
    await bridge.dispose();
  }

  // An older host's agent has no `model`: nothing is recorded and nothing throws.
  const c = make(undefined, { durable: false });
  let threw = false;
  try { c.bridge.installSelection(c.agentCtx); await sleep(10); } catch { threw = true; }
  check("旧版宿主(没有 agent.model)照旧:不记、不报错", !threw && c.selects.length === 0);
  await c.bridge.dispose();

  const src = readFileSync(join(ROOT, "src/bridge.ts"), "utf-8");
  check("0.2.2 模型选择:建好或恢复微信会话后也记一次",
    /this\.recordSelection\("建好或恢复了微信会话", this\.handle\.agent\);/.test(src));
  const { WECHAT_HIDDEN_TOOLS: hiddenFromBot } = await import(join(ROOT, "lib/tool-fence.js"));
  check("0.2.2:新的 plugin_manager(能装、停、删插件)不给微信会话用",
    hiddenFromBot.includes("plugin_manager"));
  check("0.3:自动电脑操作的 cua_run_code / cua 先不给微信会话用(合盖锁屏时用不了,「允许操作这个应用吗」只在网页上问、不限时)",
    hiddenFromBot.includes("cua_run_code") && hiddenFromBot.includes("cua"));
  check("2.0.0(C4):present、create_goal / update_goal / get_goal、restart_harness 也不给微信会话用;生成图片、视频和 x_search 照旧",
    ["present", "create_goal", "update_goal", "get_goal", "restart_harness"].every((n) => hiddenFromBot.includes(n))
      && !["image_generate", "video_generate", "x_search", "subagent", "ask_user_question"].some((n) => hiddenFromBot.includes(n)));
}

// ------------------------- 左边栏里的「微信 Bot」一行:点一下打开微信会话
// 宿主的规矩:这一行(`sidebar.panellist`,按 id)和它的页面(`main`,按 key)要成对,
// 只有行没有页面时 `layout.selectPanel` 会抛;网页端的插件没有隔离,注册时抛一次整页都起不来。
// 所以拿真的 lib/client.js 跑一遍:假的模块加载器、假的插槽和服务,不碰网络。
{
  const vm = await import("node:vm");
  const source = readFileSync(join(ROOT, "lib/client.js"), "utf-8");
  let bundle;
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load: (m) => { bundle = m; } } },
    console: { warn: () => {}, log: () => {}, error: () => {} },
    setTimeout, clearTimeout,
  });
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (v) => [v, () => {}], useEffect: () => {}, useRef: (v) => ({ current: v }),
    useMemo: (f) => f(), useCallback: (f) => f,
  };
  const store = { createSnapshotStore: (v) => ({ getSnapshot: () => v, set: (n) => { v = n; }, subscribe: () => () => {} }) };
  const mod = bundle.factory((id) => {
    if (id === "react") return react;
    if (id === "@deepseek-ai/dsh-client-store") return store;
    throw new Error(`no module ${id}`);
  });

  /** A host as the bundle sees it: slots that exist only once declared, a config form, services by name. */
  const host = ({ formValue = {}, services = {}, refuse = [] } = {}) => {
    const declared = new Set();
    const waiting = [];
    const entries = [];
    const slots = {
      inject(key, callback) {
        let dispose;
        const run = () => { dispose = callback(); };
        if (declared.has(key)) run(); else waiting.push({ key, run });
        return () => { if (typeof dispose === "function") dispose(); };
      },
      register(options, component) {
        if (refuse.includes(options.name)) throw new Error(`host refuses ${options.name}`);
        if (options.name === "main" && options.key === undefined) throw new Error("main is keyed");
        const entry = { options, component };
        entries.push(entry);
        return () => { const at = entries.indexOf(entry); if (at >= 0) entries.splice(at, 1); };
      },
    };
    const disposers = [];
    const ctx = {
      slots,
      configForms: {
        get: () => ({ getSnapshot: () => ({ status: "ready", writable: true, value: formValue, user: {} }), subscribe: () => () => {}, set: () => {}, unset: () => {} }),
        whileServed: (_ids, callback) => { const dispose = callback(); disposers.push(dispose); return dispose; },
      },
      effect: (run) => run(),
      get: (name) => services[name],
    };
    return {
      ctx, entries,
      declare: (key) => { declared.add(key); for (const w of waiting.filter((x) => x.key === key)) w.run(); },
      of: (name) => entries.filter((e) => e.options.name === name),
      unserve: () => { for (const d of disposers) d(); },
    };
  };
  const sessionsOf = (snapshot) => ({ list: { getSnapshot: () => snapshot } });

  const bare = host();
  let threw = false;
  try { mod.apply(bare.ctx); } catch { threw = true; }
  check("sidebar row: a host without these slots loads the bundle and gets no row",
    !threw && bare.of("sidebar.panellist").length === 0 && bare.of("main").length === 0);
  bare.declare("sidebar.panellist");
  check("sidebar row: it waits for its page (a row without a page makes the host throw on click)",
    bare.of("sidebar.panellist").length === 0);
  bare.declare("main");
  const row = bare.of("sidebar.panellist")[0];
  const page = bare.of("main")[0];
  check("sidebar row: the row and its page are registered as a pair",
    row !== undefined && page !== undefined && typeof row.options.id === "string" && row.options.id === page.options.key
      && typeof row.component === "function" && typeof page.component === "function");
  check("sidebar row: it is called 微信 Bot and sits after 插件 (0) and 自动化任务 (10)",
    row !== undefined && (typeof row.options.label === "function" ? row.options.label() : row.options.label) === "微信 Bot" && row.options.order > 10);
  bare.unserve();
  check("sidebar row: both leave when the plugin's server half stops serving its form",
    bare.of("sidebar.panellist").length === 0 && bare.of("main").length === 0);

  /** Open the conversation on a host with the given services; returns what the page was told and what was opened. */
  const openOn = (services, formValue) => {
    const opened = [];
    const full = { ...services };
    if (full.uiWorkspace === "real") full.uiWorkspace = { openSession: (id) => { opened.push(id); } };
    const h2 = host({ formValue, services: full });
    mod.apply(h2.ctx);
    h2.declare("main");
    h2.declare("sidebar.panellist");
    const props = h2.of("main")[0].options.inject();
    let result;
    let escaped = false;
    try { result = props.openBot(); } catch { escaped = true; }
    return { result, opened, escaped, props };
  };
  const ready = { ids: ["a", "wechat-main"], byId: {}, phase: "ready" };
  const yes = openOn({ sessions: sessionsOf(ready), uiWorkspace: "real", workspaces: { list: { getSnapshot: () => ({ archivedSessionIds: [] }) } } });
  check("sidebar row: one click opens the WeChat conversation (wechat-main unless the profile names another)",
    yes.result === "opened" && yes.opened.length === 1 && yes.opened[0] === "wechat-main", JSON.stringify(yes.opened));
  const named = openOn({ sessions: sessionsOf({ ids: ["bot-2"], phase: "ready" }), uiWorkspace: "real" }, { sessionId: "bot-2" });
  check("sidebar row: a session id set in the profile is the one opened", named.result === "opened" && named.opened[0] === "bot-2");
  check("sidebar row: while the session list is still loading it waits instead of saying there is none",
    openOn({ sessions: sessionsOf({ ids: [], phase: "pending" }), uiWorkspace: "real" }).result === "loading");
  const none = openOn({ sessions: sessionsOf({ ids: ["a"], phase: "ready" }), uiWorkspace: "real" });
  check("sidebar row: no WeChat conversation yet → the page says so, nothing is opened", none.result === "missing" && none.opened.length === 0);
  const shelved = openOn({ sessions: sessionsOf(ready), uiWorkspace: "real", workspaces: { list: { getSnapshot: () => ({ archivedSessionIds: ["wechat-main"] }) } } });
  check("sidebar row: an archived conversation is not opened behind the user's back", shelved.result === "archived" && shelved.opened.length === 0);
  check("sidebar row: a host without the navigation service gets a message, not an exception",
    openOn({ sessions: sessionsOf(ready) }).result === "failed" && openOn({}).result === "failed" && !openOn({}).escaped);
  const broken = openOn({ sessions: sessionsOf(ready), uiWorkspace: { openSession: () => { throw new Error("navigation refused"); } } });
  check("sidebar row: a navigation error stays inside the page", broken.result === "failed" && !broken.escaped);
  let pluginsThrew = false;
  try { openOn({}).props.openPlugins(); } catch { pluginsThrew = true; }
  check("sidebar row: 打开插件页 on a host without the layout service does nothing", !pluginsThrew);

  // 纯聊天: the page is given the chat view's address; the conversation's header gets the way back.
  const chatView = openOn({ sessions: sessionsOf(ready), uiWorkspace: "real" });
  check("chat view: the page is given the chat page's address", chatView.props.chatUrl() === "/plugins/clawbot/chat/", chatView.props.chatUrl());
  const namedChat = openOn({ sessions: sessionsOf(ready), uiWorkspace: "real" }, { chatName: "小助手" });
  check("chat view: …with the name the bot goes by, when one is set", namedChat.props.chatUrl() === `/plugins/clawbot/chat/?name=${encodeURIComponent("小助手")}`);
  const h4 = host({ services: { sessions: sessionsOf(ready) } });
  mod.apply(h4.ctx);
  h4.declare("conversation.session.header.actions");
  const back = h4.of("conversation.session.header.actions")[0];
  const backProps = back === undefined ? undefined : back.options.inject();
  const headerSwitch = back === undefined ? undefined : back.component({ sessionId: "wechat-main", ...backProps });
  check("chat view: the 纯聊天 / 完整会话 switch sits in the conversation header, for the WeChat conversation only",
    back !== undefined && backProps.isBot("wechat-main") === true && backProps.isBot("other") === false
      && back.component({ sessionId: "other", ...backProps }) === null
      && typeof headerSwitch?.type === "function" && headerSwitch.props.view === "session");
  check("chat view: in the header the switch comes right after the title, before the host's own buttons (智能体团队 -20)",
    back !== undefined && back.options.order < -20, String(back && back.options.order));
  // The page's bar shows the same switch in the same place, after the same title.
  const botSrc = readFileSync(join(ROOT, "src/client.js"), "utf-8");
  check("chat view: the page's bar and the header use one switch component",
    typeof headerSwitch?.type === "function" && /h\(ViewSwitch, \{ view, onChat: toChat, onSession: toSession \}\)/.test(botSrc));
  check("chat view: the row always opens 纯聊天 — no view is remembered in the browser",
    !/localStorage/.test(botSrc) && /useState\("chat"\)/.test(botSrc));
  // The session's own title is the folder DSH was started in (audit UI-9): the page never shows it.
  const titled = openOn({ sessions: { list: { getSnapshot: () => ({ ids: ["wechat-main"], byId: { "wechat-main": { id: "wechat-main", displayTitle: "wechat-clawbot" } }, phase: "ready" }), subscribe: () => () => {} } }, uiWorkspace: "real" });
  check("chat view: the page's title is 微信 Bot, not the session's title (the start folder's name)",
    titled.props.botTitle.getSnapshot() === "微信 Bot" && chatView.props.botTitle.getSnapshot() === "微信 Bot",
    titled.props.botTitle.getSnapshot());
  check("chat view: …or what the bot is called on the web, when that is set",
    namedChat.props.botTitle.getSnapshot() === "小助手" && typeof namedChat.props.botTitle.subscribe(() => {}) === "function");
  check("chat view: the page is told which page the main area shows, to come back to 纯聊天",
    typeof chatView.props.panels === "object" && typeof chatView.props.panels.subscribe === "function");
  let backThrew = false;
  try { back.options.inject().openChat(); } catch { backThrew = true; }
  check("chat view: 纯聊天 on a host without the layout service does nothing", !backThrew);

  const refusing = host({ refuse: ["main"] });
  let refusedThrew = false;
  try { mod.apply(refusing.ctx); refusing.declare("sidebar.panellist"); refusing.declare("main"); } catch { refusedThrew = true; }
  check("sidebar row: a host that refuses the page gets no row either, and the bundle still loads",
    !refusedThrew && refusing.of("sidebar.panellist").length === 0);
  check("sidebar row: the settings card is still registered beside it",
    (() => { const h3 = host(); mod.apply(h3.ctx); h3.declare("plugins.bundle.config"); return h3.of("plugins.bundle.config").length === 1; })());
}

// ------------------------- 「微信 Bot」页标题栏里的搜索框(页面顶上那一行太占地方)
// 框在标题栏里,结果照样在聊天页里:框通过页面的 window.clawbotSearchHost 开搜。拿真的 lib/client.js,
// 配一个只够跑一个组件的小 hooks 实现(状态、ref、effect),假的 iframe 记下页面被怎么调用。
{
  const vm = await import("node:vm");
  const source = readFileSync(join(ROOT, "lib/client.js"), "utf-8");
  let bundle;
  const winListeners = {};
  const win = {
    __ModuleLoader__: { load: (m) => { bundle = m; } },
    addEventListener: (type, fn) => { (winListeners[type] ||= []).push(fn); },
    removeEventListener: (type, fn) => { winListeners[type] = (winListeners[type] || []).filter((g) => g !== fn); },
    matchMedia: () => ({ matches: false }),
  };
  vm.runInNewContext(source, {
    window: win, navigator: { platform: "MacIntel" },
    console: { warn: () => {}, log: () => {}, error: () => {} },
    setTimeout: (fn) => { fn(); return 0; }, clearTimeout: () => {},
  });
  // One component's hooks: state slots by call order, refs, effects run after the render (deps compared).
  const runtime = () => {
    const slots = [];
    let at = 0;
    let queue = [];
    return {
      begin() { at = 0; queue = []; },
      useState(init) {
        const k = at++;
        if (!(k in slots)) slots[k] = typeof init === "function" ? init() : init;
        return [slots[k], (v) => { slots[k] = typeof v === "function" ? v(slots[k]) : v; }];
      },
      useRef(v) { const k = at++; if (!(k in slots)) slots[k] = { current: v }; return slots[k]; },
      useEffect(fn, deps) {
        const k = at++;
        const prev = slots[k];
        if (prev && deps && prev.deps && deps.length === prev.deps.length && deps.every((d, j) => d === prev.deps[j])) return;
        queue.push(() => { if (prev && prev.cleanup) prev.cleanup(); const c = fn(); slots[k] = { deps, cleanup: typeof c === "function" ? c : null }; });
      },
      flush() { for (const run of queue) run(); queue = []; },
      unmount() { for (const s2 of slots) if (s2 && typeof s2.cleanup === "function") s2.cleanup(); },
    };
  };
  let hooks = runtime();
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (v) => hooks.useState(v), useEffect: (f, d) => hooks.useEffect(f, d), useRef: (v) => hooks.useRef(v),
    useMemo: (f) => f(), useCallback: (f) => f,
  };
  const mod = bundle.factory((id) => {
    if (id === "react") return react;
    if (id === "@deepseek-ai/dsh-client-store") return { createSnapshotStore: (v) => ({ getSnapshot: () => v, set: () => {}, subscribe: () => () => {} }) };
    throw new Error(`no module ${id}`);
  });
  const entries = [];
  const declared = new Set(["main", "sidebar.panellist"]);
  mod.apply({
    slots: {
      inject: (key, cb) => { if (declared.has(key)) cb(); return () => {}; },
      register: (options, component) => { entries.push({ options, component }); return () => {}; },
    },
    configForms: {
      get: () => ({ getSnapshot: () => ({ status: "ready", writable: true, value: {}, user: {} }), subscribe: () => () => {}, set: () => {}, unset: () => {} }),
      whileServed: (_ids, cb) => cb(),
    },
    effect: (run) => run(),
    get: () => undefined,
  });
  const pageEntry = entries.find((e) => e.options.name === "main");
  const walk = (node, test, out = []) => {
    if (!node || typeof node !== "object") return out;
    if (Array.isArray(node)) { for (const n of node) walk(n, test, out); return out; }
    if (test(node)) out.push(node);
    for (const c of node.children || []) walk(c, test, out);
    return out;
  };
  const named = (name) => (n) => typeof n.type === "function" && n.type.name === name;

  // The page in its chat view: the bar holds the field, the frame says the bar draws it.
  const pageHooks = runtime();
  const renderPage = () => { hooks = pageHooks; pageHooks.begin(); const t = pageEntry.component(pageEntry.options.inject()); pageHooks.flush(); return t; };
  let pageTree = renderPage();
  const searchEl = walk(pageTree, named("BotSearch"))[0];
  const frameEl = walk(pageTree, (n) => n.type === "iframe")[0];
  check("bar search: the chat view's bar has the search field, and the frame tells the page to leave its own row out",
    searchEl !== undefined && frameEl !== undefined && frameEl.props["data-host-search"] === "1" && frameEl.props.ref === searchEl.props.frameRef);
  const sw = walk(pageTree, named("ViewSwitch"))[0];
  sw.props.onSession();
  pageTree = renderPage();
  check("bar search: the 完整会话 view has no search field (the conversation has the host's own)",
    walk(pageTree, named("BotSearch")).length === 0);

  // The field on its own, with a frame that records what the page is asked.
  const calls = [];
  const frameListeners = {};
  const frame = {
    contentWindow: { clawbotSearchHost: Object.fromEntries(["input", "submit", "mode", "close", "reopen"].map((fn) => [fn, (...a) => calls.push([fn, ...a])])) },
    addEventListener: (type, fn) => { (frameListeners[type] ||= []).push(fn); },
    removeEventListener: (type, fn) => { frameListeners[type] = (frameListeners[type] || []).filter((g) => g !== fn); },
  };
  let barShown = true;
  const frameRef = { current: frame };
  const barRef = { current: { isConnected: true, getClientRects: () => (barShown ? [{}] : []) } };
  const fieldHooks = runtime();
  let focused = 0;
  const renderField = () => {
    hooks = fieldHooks; fieldHooks.begin();
    const t = searchEl.type({ frameRef, barRef });
    const input = walk(t, (n) => n.type === "input")[0];
    if (input && input.props.ref) input.props.ref.current = { focus: () => { focused += 1; }, select: () => {}, blur: () => {} };
    fieldHooks.flush();
    return t;
  };
  let tree = renderField();
  const input = () => walk(tree, (n) => n.type === "input")[0];
  const key = (k, extra = {}) => ({ key: k, keyCode: k === "Enter" ? 13 : 27, nativeEvent: { isComposing: false }, preventDefault() {}, currentTarget: { blur() {} }, ...extra });
  check("bar search: the field reads like the page's did (⌘F on a Mac)",
    input() !== undefined && input().props.placeholder === "搜索聊天记录（⌘F）" && input().props.value === "", input()?.props.placeholder);

  const meaningButtons = () => walk(tree, (n) => n.type === "button" && (n.children || []).includes("按意思"));
  check("bar search: no 按字 / 按意思 switch until the page says search by meaning is set up (none by default)",
    meaningButtons().length === 0);
  (frameListeners["clawbot:semantic"] || []).forEach((fn) => fn({ detail: true }));
  tree = renderField();
  check("bar search: …and the switch once it is", meaningButtons().length === 1);
  input().props.onChange({ target: { value: "周报" } });
  tree = renderField();
  check("bar search: typing searches by words as you type (the page is given the words and the mode)",
    JSON.stringify(calls.at(-1)) === JSON.stringify(["input", "周报", "keyword"]) && input().props.value === "周报", JSON.stringify(calls));
  const before = calls.length;
  input().props.onCompositionStart();
  input().props.onChange({ target: { value: "周报w" } });
  input().props.onChange({ target: { value: "周报wa" } });
  const midway = calls.length;
  input().props.onCompositionEnd({ target: { value: "周报哇" } });
  input().props.onKeyDown(key("Enter", { keyCode: 229, nativeEvent: { isComposing: true } }));
  tree = renderField();
  check("bar search: while a Chinese input method is composing nothing is searched; the chosen word is, and its Enter is not a submit",
    midway === before && calls.length === before + 1 && JSON.stringify(calls.at(-1)) === JSON.stringify(["input", "周报哇", "keyword"]), JSON.stringify(calls.slice(before)));
  input().props.onChange({ target: { value: "周报" } });
  tree = renderField();
  input().props.onKeyDown(key("Enter"));
  check("bar search: Enter searches now", JSON.stringify(calls.at(-1)) === JSON.stringify(["submit", "周报", "keyword"]));

  const modeButtons = walk(tree, (n) => n.type === "button" && (n.children || []).includes("按意思"));
  modeButtons[0]?.props.onClick();
  tree = renderField();
  check("bar search: 按意思 switches the page's mode with the words in the field, and the field asks for Enter",
    JSON.stringify(calls.at(-1)) === JSON.stringify(["mode", "semantic", "周报"]) && input().props.placeholder === "说说想找什么，按回车（⌘F）", JSON.stringify(calls.at(-1)));
  const pressed = walk(tree, (n) => n.type === "button" && n.props["aria-pressed"] === true).map((b) => b.children.join(""));
  check("bar search: the mode buttons say which one is on", pressed.length === 1 && pressed[0] === "按意思", pressed.join());
  input().props.onFocus();
  check("bar search: back in the field, the page reopens its last results", JSON.stringify(calls.at(-1)) === JSON.stringify(["reopen"]));
  const n0 = calls.length;
  (frameListeners.load || []).forEach((fn) => fn());
  check("bar search: the page reloaded → it is given the field's words again",
    calls.length === n0 + 1 && JSON.stringify(calls.at(-1)) === JSON.stringify(["input", "周报", "semantic"]), JSON.stringify(calls.at(-1)));
  (frameListeners["clawbot:semantic"] || []).forEach((fn) => fn({ detail: false }));
  tree = renderField();
  check("bar search: search by meaning switched off → the switch goes and the field is back to words",
    meaningButtons().length === 0 && input().props.placeholder === "搜索聊天记录（⌘F）", input().props.placeholder);
  const clearBtn = walk(tree, (n) => n.type === "button" && (n.children || []).includes("×"))[0];
  check("bar search: a × clears the field when there are words in it", clearBtn !== undefined);
  input().props.onKeyDown(key("Escape"));
  tree = renderField();
  check("bar search: Esc empties the field and closes the page's results",
    JSON.stringify(calls.at(-1)) === JSON.stringify(["close"]) && input().props.value === ""
      && walk(tree, (n) => n.type === "button" && (n.children || []).includes("×")).length === 0);

  focused = 0;
  (frameListeners["clawbot:find"] || []).forEach((fn) => fn());
  tree = renderField();
  check("bar search: ⌘F in the page (it sends clawbot:find to its frame) focuses the field, opened on a narrow bar",
    focused === 1 && /bot-search-open/.test(tree.props.className), tree.props.className);
  const cmdF = (extra = {}) => { let stopped = false; const ev = { metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, key: "f", preventDefault() {}, stopPropagation() { stopped = true; }, ...extra }; (winListeners.keydown || []).forEach((fn) => fn(ev)); return stopped; };
  focused = 0;
  const took = cmdF();
  check("bar search: ⌘F elsewhere on the page (the bar, the sidebar) focuses the field too", took && focused === 1);
  focused = 0;
  const shifted = cmdF({ shiftKey: true });
  barShown = false;
  const hidden = cmdF();
  barShown = true;
  check("bar search: ⇧⌘F, or ⌘F while this page is not on screen, is left to the host", !shifted && !hidden && focused === 0);
  hooks = fieldHooks; fieldHooks.unmount();
  check("bar search: leaving the page lets go of ⌘F and of the frame's events",
    (winListeners.keydown || []).length === 0 && (frameListeners["clawbot:find"] || []).length === 0 && (frameListeners.load || []).length === 0
      && (frameListeners["clawbot:semantic"] || []).length === 0);
}

// ------------------------- 派活默认模型:设置卡片上能选
// 以前只能手改 cordis.patch.yml 的 taskProvider / taskModel / taskEffort。三个都是热字段(上面「卡片写的字段必须全是热字段」那项管着),
// 这里查卡片:模型和 provider 一起写(只写一个,派活会拿半个路由去找模型);换模型时思考等级清掉(档位跟着模型走);恢复默认三个一起清。
{
  const clientSrc = readFileSync(join(ROOT, "src/client.js"), "utf-8");
  const cfgMod = await import(join(ROOT, "lib/config.js"));
  const block = clientSrc.slice(clientSrc.indexOf('label: "派活默认模型"'), clientSrc.indexOf('label: "把图片直接给模型看"'));
  check("dispatch model: the card has 派活默认模型 and 派活思考等级, and the three fields are hot",
    block.includes('label: "派活思考等级"') && ["taskProvider", "taskModel", "taskEffort"].every((k) => cfgMod.HOT_FIELDS.has(k)));
  check("dispatch model: picking a model writes provider and model together and clears the depth; 网页的默认模型 clears both",
    /clear\("taskEffort"\);\s*if \(e\.target\.value === ""\) \{ clear\("taskProvider"\); clear\("taskModel"\); return; \}\s*const pair = JSON\.parse\(e\.target\.value\);\s*set\("taskProvider", pair\[0\]\);\s*set\("taskModel", pair\[1\]\);/.test(block));
  check("dispatch model: 恢复默认 clears all three; a value not in the model list is still shown, not silently replaced",
    /onReset: \(\) => \{ clear\("taskProvider"\); clear\("taskModel"\); clear\("taskEffort"\); \}/.test(block)
      && /（不在模型清单里）/.test(block) && /（不在这个模型的档位里）/.test(block));
  check("dispatch model: the depth list is the chosen model's (from the same catalogue as the bot's own)",
    /const taskEfforts = \(taskModelRow && taskModelRow\.efforts\) \|\| \[\];/.test(clientSrc)
      && /if \(next === ""\) clear\("taskEffort"\); else set\("taskEffort", next\);/.test(block));
}

// ------------------------- 重启时已经在等的消息(审查 G1a F2):启动预热和第一条消息同时要 agent,只恢复一次
// 以前 index.ts 的预热(void bridge.ensureAgent())和 drainQueue 一起进了 ensureAgent,两边都 resume:宿主一个会话只给
// 一个写入者,第二个报 SessionAlreadyOwnedError。0.2.2 上丢的是那条消息(那一轮失败,机主收不到回复),0.3 上是预热
// (旧提醒迁移、识图和空闲压缩的自检被跳过)。这里的假宿主照 DSH 的规矩:resume 期间会话归它,别人再 resume 就报错。
{
  const { WechatBridge } = await import(join(ROOT, "lib/bridge.js"));
  const { DEFAULT_CONFIG } = await import(join(ROOT, "lib/config.js"));
  const { markSessionCreated } = await import(join(ROOT, "lib/state.js"));
  const { setLogLevel } = await import(join(ROOT, "lib/ilink/util/logger.js"));
  setLogLevel("error");
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const named = (name, message) => Object.assign(new Error(message), { name });
  const fakeHost = (sessionId, opts = {}) => {
    const store = new Map();
    const calls = { resume: 0, create: 0, setup: 0 };
    let owner;
    const agentCtx = () => ({ get: (name) => (name === "agentPresets" ? opts.presets : undefined), tools: { register: () => () => {} }, on: () => () => {} });
    const open = async (setup) => {
      const agent = { id: sessionId, ctx: agentCtx(), session: { id: sessionId, header: {} }, status: "idle" };
      calls.setup += 1;
      await setup(agent.ctx);
      await sleep(30); // the session's events are read and the agent is set up
      store.set(sessionId, agent);
      return { agent, dispose: async () => { store.delete(sessionId); owner = undefined; } };
    };
    const agents = {
      get: (id) => store.get(String(id)),
      list: () => [...store.values()],
      resume: async ({ setup }) => {
        calls.resume += 1;
        if (opts.resume) return opts.resume({ store, calls });
        if (owner !== undefined) throw named("SessionAlreadyOwnedError", `session "${sessionId}" already has an active writer`);
        owner = calls.resume;
        try { return await open(setup); } catch (err) { owner = undefined; throw err; }
      },
      create: async () => {
        calls.create += 1;
        if (opts.create) return opts.create();
        throw named("SessionAlreadyExistsError", `session "${sessionId}" already exists`);
      },
    };
    const ctx = { agents, get: (name) => (name === "loader" ? { await: () => sleep(5) } : undefined), on: () => () => {} };
    return { ctx, calls, store };
  };
  const makeBridge = (host, sessionId) => new WechatBridge(host.ctx, {
    ...DEFAULT_CONFIG, sessionId, autoMemory: false, idleCompaction: false, claudePeer: false, codexPeer: false, macCalendar: false, petBridge: false,
  }, async () => {}, { getAccount: () => null, getContextToken: () => "", pending: { hasFor: () => false, size: 0, popFor: () => undefined } });

  {
    const id = "race-a";
    markSessionCreated(id);
    const host = fakeHost(id);
    const bridge = makeBridge(host, id);
    const [warm, turn] = await Promise.allSettled([bridge.ensureAgent(), bridge.ensureAgent()]);
    check("ensureAgent: the warm-up and the first message asking at once resume the session once, and both get the agent",
      host.calls.resume === 1 && host.calls.create === 0 && warm.status === "fulfilled" && turn.status === "fulfilled" && warm.value === turn.value && warm.value === host.store.get(id),
      JSON.stringify({ calls: host.calls, warm: warm.status === "rejected" ? String(warm.reason) : "ok", turn: turn.status === "rejected" ? String(turn.reason) : "ok" }));
    const later = await bridge.ensureAgent();
    check("ensureAgent: a later call gets the same agent without resuming again", later === warm.value && host.calls.resume === 1 && host.calls.setup === 1, JSON.stringify(host.calls));
    await bridge.dispose();
  }
  {
    // One that fails: everyone waiting gets the failure, and the next call tries again (nothing left stuck).
    const id = "race-b";
    markSessionCreated(id);
    const host = fakeHost(id, { resume: async () => { throw new Error("disk unreadable"); }, create: async () => { throw new Error("create refused"); } });
    const bridge = makeBridge(host, id);
    const both = await Promise.allSettled([bridge.ensureAgent(), bridge.ensureAgent()]);
    const again = await bridge.ensureAgent().then(() => "ok", (err) => String(err));
    check("ensureAgent: a failed open fails everyone who waited for it once, and the next call tries again",
      both.every((r) => r.status === "rejected" && /create refused/.test(String(r.reason))) && host.calls.resume === 2 && host.calls.create === 2 && /create refused/.test(again),
      JSON.stringify({ calls: host.calls, both: both.map((r) => r.status), again }));
    await bridge.dispose();
  }
  {
    // Someone else (the host itself, for a reminder due at startup) resumed it in the meantime: use that agent.
    const id = "race-c";
    markSessionCreated(id);
    let hostAgent;
    const host = fakeHost(id, {
      resume: async ({ store }) => {
        hostAgent = { id, ctx: { get: () => undefined, tools: { register: () => () => {} }, on: () => () => {} }, session: { id, header: {} }, status: "running" };
        store.set(id, hostAgent);
        throw named("SessionAlreadyOwnedError", `session "${id}" already has an active writer`);
      },
    });
    const bridge = makeBridge(host, id);
    const got = await bridge.ensureAgent().then((a) => a, (err) => String(err));
    check("ensureAgent: a resume refused because the host resumed the session meanwhile takes that live agent (no create, no failure)",
      got === hostAgent && host.calls.create === 0, typeof got === "string" ? got : JSON.stringify(host.calls));
    await bridge.dispose();
  }
  {
    // The owner's choice: while the default agent preset runs code (PTC), the WeChat session mounts standard.
    const mounted = [];
    const presets = (defaultId, refuse = false) => ({
      compositionInventory: async () => [
        { id: "standard", isDefault: defaultId === "standard", rows: [{ moduleName: "@deepseek-ai/dsh-tool-fs", enabled: true }] },
        { id: "ptc", isDefault: defaultId === "ptc", rows: [{ moduleName: "@deepseek-ai/dsh-tool-registry-ptc", enabled: true }] },
      ],
      mount: async (_ctx, id) => {
        mounted.push(id ?? "default");
        if (refuse && id !== undefined) throw new Error("standard refused");
        return { id: id ?? defaultId };
      },
    });
    const cases = [
      ["preset-ptc", presets("ptc"), "standard", "a PTC default → the WeChat session mounts standard"],
      ["preset-std", presets("standard"), "default", "a standard default → the default, as before"],
      ["preset-refused", presets("ptc", true), "standard,default", "standard refusing to mount → the default after all (the session still gets its tools)"],
    ];
    for (const [id, roster, want, what] of cases) {
      markSessionCreated(id);
      mounted.length = 0;
      const host = fakeHost(id, { presets: roster });
      const bridge = makeBridge(host, id);
      const agent = await bridge.ensureAgent().then((a) => a, (err) => String(err));
      check(`ensureAgent: ${what}`, typeof agent === "object" && mounted.join() === want, `${mounted.join()} ${typeof agent === "string" ? agent : ""}`);
      await bridge.dispose();
    }
  }
}

// ------------------------- 状态文件夹只有自己能读(audit SEC-08):文件夹 0700、聊天和记忆的文件 0600,日志不记记忆原文
if (process.platform !== "win32") {
  const { lockStateDir, saveContextToken, markSessionCreated: markCreated } = await import(join(ROOT, "lib/state.js"));
  const { appendMemoryEntry } = await import(join(ROOT, "lib/memory.js"));
  const { recordQuoteMessage } = await import(join(ROOT, "lib/quote-history.js"));
  const { getSyncBufFilePath, saveGetUpdatesBuf } = await import(join(ROOT, "lib/ilink/storage/sync-buf.js"));
  const prevState = process.env.CLAWBOT_STATE_DIR;
  const root = mkdtempSync(join(tmpdir(), "clawbot-modes-"));
  const mode = (p) => (statSync(p).mode & 0o777).toString(8);
  try {
    // An older version's folder: everything readable by others.
    const old = join(root, "old");
    for (const sub of ["", "accounts", "inbound", "sessions"]) { mkdirSync(join(old, sub), { recursive: true }); chmodSync(join(old, sub), 0o755); }
    mkdirSync(join(old, "openclaw-weixin", "accounts"), { recursive: true });
    for (const sub of ["openclaw-weixin", "openclaw-weixin/accounts"]) chmodSync(join(old, sub), 0o755);
    const openFiles = ["memory.md", "quote-history.json", "accounts/a.context-tokens.json", "sessions/wechat-main.json", "openclaw-weixin/accounts/a.sync.json"];
    for (const f of openFiles) { writeFileSync(join(old, f), "{}"); chmodSync(join(old, f), 0o644); }
    writeFileSync(join(old, "notes.txt"), "x");
    chmodSync(join(old, "notes.txt"), 0o644);
    process.env.CLAWBOT_STATE_DIR = old;
    const changed = lockStateDir();
    check("state folder: at start the folder and its accounts / inbound / sessions folders become 0700, an older version's memory, quotes, context tokens, session marker and sync cursor 0600",
      changed === 11 && ["", "accounts", "inbound", "sessions", "openclaw-weixin", "openclaw-weixin/accounts"].every((sub) => mode(join(old, sub)) === "700") && openFiles.every((f) => mode(join(old, f)) === "600"),
      `${changed} ${["", "accounts", "inbound", "sessions"].map((sub) => mode(join(old, sub))).join()} ${openFiles.map((f) => mode(join(old, f))).join()}`);
    check("state folder: …a file it does not know is left as it is (the folder already keeps others out), and a second start changes nothing",
      mode(join(old, "notes.txt")) === "644" && lockStateDir() === 0);
    check("state folder: on Windows nothing is changed (the modes mean nothing there)", lockStateDir("win32") === 0);

    // A new install: made private, and every file written there 0600.
    const fresh = join(root, "fresh", "state");
    process.env.CLAWBOT_STATE_DIR = fresh;
    lockStateDir();
    saveContextToken("acct", "user-1", "tok");
    markCreated("wechat-main");
    appendMemoryEntry("基本档案", "喜欢喝乌龙茶");
    recordQuoteMessage({ msgId: "m-1", text: "你好", time: 1 });
    saveGetUpdatesBuf(getSyncBufFilePath("acct"), "buf");
    const written = ["accounts/acct.context-tokens.json", "sessions/wechat-main.json", "memory.md", "quote-history.json", "openclaw-weixin/accounts/acct.sync.json"];
    check("state folder: a new one is 0700, and the context tokens, session marker, memory, quotes and sync cursor are written 0600 in 0700 folders",
      mode(fresh) === "700" && mode(join(fresh, "accounts")) === "700" && mode(join(fresh, "sessions")) === "700"
        && written.every((f) => existsSync(join(fresh, f)) && mode(join(fresh, f)) === "600"),
      `${mode(fresh)} ${written.map((f) => (existsSync(join(fresh, f)) ? `${f}=${mode(join(fresh, f))}` : `${f}=missing`)).join(" ")}`);
  } finally {
    process.env.CLAWBOT_STATE_DIR = prevState;
    rmSync(root, { recursive: true, force: true });
  }
  const toolSrc = readFileSync(join(ROOT, "src/tool.ts"), "utf-8");
  const memorySrc = readFileSync(join(ROOT, "src/memory.ts"), "utf-8") + readFileSync(join(ROOT, "src/memory-auto.ts"), "utf-8");
  check("memory log: remember_user_info and the automatic capture log the size and the section, never what was remembered",
    !/logger\.\w+\(`[^`]*content=\$\{/.test(toolSrc + memorySrc) && !/LLM captured "\$\{result\.fact\}"/.test(memorySrc)
      && /remember_user_info: section=\$\{section \?\? "基本档案"\} changed=\$\{changed\} chars=/.test(toolSrc));
}

// ---------------------------------------- public comments quote nobody and date nothing of the owner's (G5 review F6)
{
  // Everything that goes public and holds comments: src, the chat page, the tests (fixtures are data).
  const walk = (dir) => readdirSync(join(ROOT, dir)).flatMap((name) => {
    const rel = `${dir}/${name}`;
    if (statSync(join(ROOT, rel)).isDirectory()) return name === "fixtures" ? [] : walk(rel);
    return /\.(ts|js|mjs|html|css)$/.test(name) ? [rel] : [];
  });
  const files = ["src", "assets", "test"].flatMap(walk);
  const comment = /^\s*(\/\/|\*|\/\*|<!--)|\s\/\/\s/;
  // Words after a colon put in the owner's mouth, or a day stuck to the owner (either order).
  const quoted = /(the owner|机主)\s*[:：]\s*(?:[「“"]|\p{Script=Han})/iu;
  const dated = /(\bowner\b|机主)[,，:：\s]{0,3}\(?\d{1,2}-\d{2}\b|\b\d{1,2}-\d{2}\)?[,，:：\s]{0,3}\(?(the owner\b|owner\b|机主)/i;
  const hits = files.flatMap((f) => readFileSync(join(ROOT, f), "utf-8").split("\n").flatMap((line, i) => {
    const m = comment.exec(line);
    const text = m === null ? "" : line.slice(m.index);
    return quoted.test(text) || dated.test(text) ? [`${f}:${i + 1}`] : [];
  }));
  check("public comments: nobody's words put in the owner's mouth, no day of the owner's (src, the chat page, the tests)",
    files.length > 50 && hits.length === 0, hits.join(" "));
}

// ------------------------------------ the manual says what the plugin logs and does; the READMEs gate (G6 review)
{
  // Log lines the manual and the READMEs quote in backticks under a prefix the plugin logs with ("backlog: …")
  // must be lines the code prints: readers grep for them. Four were wordings of older versions, gone since.
  const WILD = null;
  // A logger call's message, read from its source at `at`: literal characters, WILD where the code fills in.
  const logTokens = (text, at) => {
    let i = at;
    const out = [];
    const skipQuoted = (q) => { i += 1; while (i < text.length && text[i] !== q) i += text[i] === "\\" ? 2 : 1; i += 1; };
    const skipTemplate = () => {
      i += 1;
      while (i < text.length && text[i] !== "`") {
        if (text[i] === "\\") i += 2;
        else if (text[i] === "$" && text[i + 1] === "{") { i += 2; skipExpr("}"); i += 1; }
        else i += 1;
      }
      i += 1;
    };
    // Up to (not over) one of `stops` outside brackets, strings and templates.
    const skipExpr = (stops) => {
      let depth = 0;
      while (i < text.length) {
        const c = text[i];
        if (depth === 0 && stops.includes(c)) return;
        if (c === '"' || c === "'") skipQuoted(c);
        else if (c === "`") skipTemplate();
        else {
          if ("([{".includes(c)) depth += 1;
          else if (")]}".includes(c)) { if (depth === 0) return; depth -= 1; }
          i += 1;
        }
      }
    };
    for (;;) {
      while (/\s/.test(text[i] ?? "")) i += 1;
      const c = text[i];
      if (c === "`") {
        i += 1;
        while (i < text.length && text[i] !== "`") {
          if (text[i] === "\\") { out.push(text[i + 1]); i += 2; }
          else if (text[i] === "$" && text[i + 1] === "{") { i += 2; skipExpr("}"); i += 1; out.push(WILD); }
          else { out.push(text[i]); i += 1; }
        }
        i += 1;
      } else if (c === '"' || c === "'") {
        i += 1;
        while (i < text.length && text[i] !== c) {
          if (text[i] === "\\") { out.push(text[i + 1]); i += 2; } else { out.push(text[i]); i += 1; }
        }
        i += 1;
      } else {
        skipExpr("+,)");
        out.push(WILD);
      }
      while (/\s/.test(text[i] ?? "")) i += 1;
      if (text[i] !== "+") return out;
      i += 1;
    }
  };
  const PREFIX = /^([A-Za-z][\w .-]*?): /;
  const templates = new Map();
  for (const name of readdirSync(join(ROOT, "src")).filter((n) => n.endsWith(".ts"))) {
    const text = readFileSync(join(ROOT, "src", name), "utf-8");
    for (const m of text.matchAll(/\blogger\.(?:info|warn|error|debug)\(\s*/g)) {
      const tokens = logTokens(text, m.index + m[0].length);
      const head = tokens.indexOf(WILD) === -1 ? tokens : tokens.slice(0, tokens.indexOf(WILD));
      const p = PREFIX.exec(head.join(""));
      if (p !== null) templates.set(p[1], [...(templates.get(p[1]) ?? []), tokens]);
    }
  }
  // A quoted line's gaps: …, <a name>, a lone N; it may also stop before the line does.
  const docTokens = (line) => {
    const out = [];
    const s = line.replace(/\\\|/g, "|");
    let last = 0;
    for (const m of s.matchAll(/…|\.\.\.|<[^<>\s][^<>]{0,24}>|(?<!\w)N(?!\w)/gu)) {
      out.push(...s.slice(last, m.index).split(""), WILD);
      last = m.index + m[0].length;
    }
    out.push(...s.slice(last).split(""), WILD);
    return out;
  };
  // Whether one printed line can fit both. A gap of the doc's takes anything of the code's. What the code fills
  // in takes the doc's own text, never its gaps nor the ; ( ) that frame a log line, and only one word of it
  // (no spaces), except at the very end of the line while the two are in step: all of the code's text right
  // before that end met the doc's text, none of it went into a gap of the doc's (else a generic
  // `backlog: ${file} … ${err}` swallows any doc line). State: positions in both, and whether they are in step.
  const fits = (doc, tpl) => {
    const n = doc.length;
    const m = tpl.length;
    const tail = tpl[m - 1] === WILD ? m - 1 : -1;
    const seen = new Set();
    const todo = [[0, 0, 1]];
    while (todo.length > 0) {
      const [i, j, step] = todo.pop();
      const key = (i * (m + 1) + j) * 2 + step;
      if (seen.has(key)) continue;
      seen.add(key);
      if (i === n && j === m) return true;
      const d = i < n ? doc[i] : undefined;
      const t = j < m ? tpl[j] : undefined;
      if (i < n && d === WILD) {
        todo.push([i + 1, j, step]);
        if (j < m) todo.push([i, j + 1, t === WILD ? step : 0]);
      }
      if (j < m && t === WILD) {
        todo.push([i, j + 1, step]);
        if (i < n && d !== WILD && !/[;()]/.test(d) && (!/\s/.test(d) || (j === tail && step === 1))) todo.push([i + 1, j, step]);
      }
      if (i < n && j < m && d !== WILD && t !== WILD && d === t) todo.push([i + 1, j + 1, j === 0 || tpl[j - 1] === WILD ? 1 : step]);
    }
    return false;
  };
  const printed = (line) => {
    const p = PREFIX.exec(line);
    return p !== null && (templates.get(p[1]) ?? []).some((t) => fits(docTokens(line), t));
  };
  const quotes = [];
  for (const doc of ["wechat-clawbot-INSTALL.md", "README.md", "README.zh.md"]) {
    readFileSync(join(ROOT, doc), "utf-8").split("\n").forEach((text, at) => {
      for (const q of text.matchAll(/`([^`\n]+)`/g)) {
        const p = PREFIX.exec(q[1]);
        if (p !== null && templates.has(p[1])) quotes.push({ where: `${doc}:${at + 1}`, line: q[1] });
      }
    });
  }
  const stale = quotes.filter((q) => !printed(q.line));
  check("docs: every log line the manual and the READMEs quote is one the code prints (gaps written …, <name> or N)",
    templates.size > 50 && quotes.length >= 20 && stale.length === 0, stale.map((q) => `${q.where} ${q.line}`).join(" | "));
  const wrong = [
    "backlog: WeChat will not let the bot write first now; kept a … until they write again",
    "backlog: sent N kept message(s) to … after answering them",
    "backlog: sent N kept messages to … after answering them",
    "backlog: sent N kept messages to …",
    "backlog: sent N kept messages to all of them after answering them",
    "ensureTools: WeChat tools registered (Codex tools on)",
    "reminder-fallback: a reminder's turn failed before anything reached …; sending the reminder itself (…)",
  ];
  const right = [
    "backlog: kept a text for <to> (window) until they write again",
    "ensureTools: WeChat tools registered (…, Codex tools on, …)",
    "network: connecting now waits up to 2000 ms per address",
    "sendTextTo: failed to <to>: … fetch failed",
    "memory-auto: 判定调用未正常结束(error) … does not support reasoning effort \"off\"",
  ];
  check("docs: …and that check tells the manual's old 1.x log lines from the ones the code prints",
    wrong.every((line) => !printed(line)) && right.every(printed),
    JSON.stringify({ passed: wrong.filter(printed), missed: right.filter((line) => !printed(line)) }));

  // The manual's Node.js row asks for what DSH itself needs (its package.json engines), not the plugin's own
  // >=22, which only `npx … clawbot login` uses: DSH 0.2.2 >=24.9.0, 0.3 ^24.22.3 || >=26.13.1.
  const install = readFileSync(join(ROOT, "wechat-clawbot-INSTALL.md"), "utf-8");
  const nodeRow = install.split("\n").find((l) => /^\|\s*Node\.js\s*\|/.test(l)) ?? "";
  const named = (v) => nodeRow.includes(v.replace(/(\.0)+$/, ""));
  check("INSTALL: the Node.js row asks for what DSH 0.2.2 and 0.3 need (24.9; 24.22.3 or 26.13.1), not the plugin's own 22",
    ["24.9.0", "24.22.3", "26.13.1"].every(named), nodeRow);
  let engines = "";
  try { engines = JSON.parse(readFileSync(join(NPX, "@deepseek-ai/dsh/package.json"), "utf-8")).engines?.node ?? ""; } catch { /* reported below */ }
  const floors = [...engines.matchAll(/\d+\.\d+\.\d+/g)].map((m) => m[0]);
  check(`INSTALL: …and DSH ${HOST_VERSION} (engines.node ${engines || "unreadable"}) asks for no Node.js the row leaves out`,
    floors.length > 0 && floors.every(named), nodeRow.slice(0, 200));

  // 「停」 with nothing to stop (bridge.ts stopRound): a plain message for the bot, unless it follows a stop, within
  // STOP_NOTE_TTL_MS and before their next message; then 「现在没有在做的事。」, once (quick-reply.mjs, C6).
  const Q = await import(join(ROOT, "lib/quick-reply.js"));
  const stopItem = install.split("\n").find((l) => l.includes(Q.NOTHING_RUNNING_LINE)) ?? "";
  check(`INSTALL: 「停」 with nothing under way goes to the bot as a message; 「${Q.NOTHING_RUNNING_LINE}」 only after a stop, within its ${Q.STOP_NOTE_TTL_MS / 60_000} minutes`,
    /普通消息/.test(stopItem) && /停下之后/.test(stopItem) && stopItem.includes(`${Q.STOP_NOTE_TTL_MS / 60_000} 分钟`), stopItem.slice(0, 240));

  // The READMEs are the owner's to edit; scripts/release-check.mjs (npm's prepack) keeps a stale one out of the
  // package. Its rules, on fixed lines: the old range and Node, an unqualified "nothing is uploaded".
  const { readmeProblems } = await import(pathToFileURL(join(ROOT, "scripts/release-check.mjs")).href);
  const pkgR = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8"));
  const oldReadme = [
    "It replies with the AI you use in DSH and does not upload your information.",
    "- DSH **0.1.7 – 0.2.2** (tested on 0.1.7-rc.2, 0.2.0-rc.2, 0.2.1-rc.2 and 0.2.2-rc.1), Node.js 22+ and pnpm",
    "- **Where your messages go**: to the model configured for this session in DSH.",
  ].join("\n");
  const oldZh = [
    "Clawbot 作为 DSH 插件，完全开源，使用 DSH 的 AI 进行回复，不会上传用户信息。",
    "- DSH **0.1.7 到 0.2.2**（在 0.1.7-rc.2、0.2.0-rc.2、0.2.1-rc.2 和 0.2.2-rc.1 上测过），以及 Node.js 22+、pnpm",
    "- **消息去哪**：发给你为这个 DSH 会话配置的模型。",
  ].join("\n");
  const newEn = [
    "It replies with the AI you use in DSH and does not upload your information (except for the optional semantic search).",
    "- DSH **0.2.2 to 0.3.x** (tested on 0.2.2-rc.1, 0.3.0-rc.2, 0.3.0-rc.3 and 0.3.0-rc.4), with the Node.js version your DSH asks for (0.2.2: 24.9 or later; 0.3: 24.22.3 or later on Node 24, or 26.13.1 or later), and pnpm. On DSH 0.1.7–0.2.1, use `wechat-clawbot@1.4.1`",
    "- **Where your messages go**: to the model configured for this session in DSH. If you set up search by meaning, the chat goes to that embeddings API too.",
  ].join("\n");
  const newZh = [
    "Clawbot 作为 DSH 插件，完全开源，使用 DSH 的 AI 进行回复，不会上传用户信息（除了可选的语义搜索）。",
    "- DSH **0.2.2 到 0.3.x**（在 0.2.2-rc.1、0.3.0-rc.2、0.3.0-rc.3 和 0.3.0-rc.4 上测过），Node.js 用 DSH 要求的版本（0.2.2 要 24.9 或更新；0.3 要 Node 24 的 24.22.3 或更新，或者 26.13.1 或更新），以及 pnpm。DSH 0.1.7 到 0.2.1 请用 `wechat-clawbot@1.4.1`",
    "- **消息去哪**：发给你为这个 DSH 会话配置的模型。填了「按意思搜」的嵌入接口时，聊天记录也会发给那个接口。",
  ].join("\n");
  const words = ["0.1.7", "0.3", "Node.js 22", "nothing is uploaded", "where messages go"];
  const flagged = [oldReadme, oldZh].map((text) => readmeProblems(text, pkgR));
  check("release check: a README with the old DSH range, Node.js 22 and an unqualified \"does not upload\" is kept out of the package (both languages)",
    flagged.every((found) => found.length === 5 && words.every((w) => found.some((p) => p.includes(w)))), JSON.stringify(flagged));
  const passed = [newEn, newZh].map((text) => readmeProblems(text, pkgR));
  check("release check: …and the proposed lines pass (both languages, the sentence sending older DSH to 1.4.1 allowed)",
    passed.every((found) => found.length === 0), JSON.stringify(passed));
  check("release check: npm runs it before packing (prepack), so the READMEs are checked before every npm pack and publish",
    pkgR.scripts?.prepack === "node scripts/release-check.mjs" && pkgR.scripts?.["release-check"] === pkgR.scripts?.prepack, JSON.stringify(pkgR.scripts));
  // Typed through a linked folder (macOS /tmp and /var are links), the script still checks: it compares real paths.
  {
    const { spawnSync } = await import("node:child_process");
    const link = join(STATE, "release-check-link");
    symlinkSync(ROOT, link, process.platform === "win32" ? "junction" : "dir");
    const run = (dir) => spawnSync(process.execPath, [join(dir, "scripts", "release-check.mjs")], { encoding: "utf-8" });
    const direct = run(ROOT), linked = run(link);
    const said = (r) => `${r.stdout}${r.stderr}`;
    check("release check: run through a linked folder it still checks (same exit code and words as the real path)",
      direct.status === linked.status && said(direct) === said(linked) && /release check:/.test(said(linked)),
      `real ${direct.status}, linked ${linked.status}: ${said(linked).slice(0, 160)}`);
  }
  const pending = ["README.md", "README.zh.md"].flatMap((f) => readmeProblems(readFileSync(join(ROOT, f), "utf-8"), pkgR).map((p) => `${f}: ${p}`));
  if (pending.length > 0) results.push(`  · (not a failure) the READMEs still wait for the owner's edit; npm pack stops until then:\n      ${pending.join("\n      ")}`);
}

rmSync(STATE, { recursive: true, force: true });
console.log(`宿主: dsh ${HOST_VERSION}  (${NPX})`);
console.log(results.join("\n"));
console.log(`\n${pass} 通过, ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
