#!/usr/bin/env node
/**
 * Offline checks for the desktop pet: the chat ledger (src/chat-ledger.ts), the
 * delivery taps, the desktop channel, the bot's status and the routes
 * (src/pet-hub.ts, src/pet-route.ts), with the switch off (the bot as it was)
 * and on.
 *
 * No model, no WeChat: the send path runs the real iLink code against a fake
 * iLink server on 127.0.0.1, the bot's agent is a fake that follows the host's
 * inbox semantics (like HostLikeAgent in regression.mjs), and the routes are
 * served by a local HTTP server. Everything is written under a fresh state
 * folder, never this machine's ~/.dsh/clawbot.
 *
 *   npm run build && node test/pet.mjs
 *
 * Exits non-zero when any check fails.
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
// Set before any of the plugin's modules load (as in regression.mjs).
process.env.TZ = "America/New_York";
const STATE = mkdtempSync(join(tmpdir(), "clawbot-pet-"));
process.env.CLAWBOT_STATE_DIR = STATE;
// Gone however the run ends (a broken build can throw half way).
process.on("exit", () => rmSync(STATE, { recursive: true, force: true }));

let pass = 0;
let fail = 0;
const results = [];
function check(name, ok, detail) {
  if (ok) { pass += 1; results.push(`  ✓ ${name}`); }
  else { fail += 1; results.push(`  ✗ ${name}${detail ? `\n      ${detail}` : ""}`); }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const readdirOf = (dir) => readdirSync(dir);
const waitFor = async (pred, ms = 3000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (pred()) return true;
    await sleep(10);
  }
  return pred();
};
const lib = (f) => join(ROOT, "lib", f);
/** A wait that cannot hang the suite when a broken build never settles it. */
const within = (promise, ms) => Promise.race([promise, sleep(ms).then(() => "still waiting")]);

{
  const { resolveStateDir } = await import(lib("ilink/storage/state-dir.js"));
  if (resolveStateDir() !== STATE) {
    console.error(`refusing to run: the state folder resolves to ${resolveStateDir()}, not the test's own`);
    process.exit(2);
  }
}
const { setLogLevel } = await import(lib("ilink/util/logger.js"));
setLogLevel("error");

const { ChatLedger, humanSize, parseLedgerLine, parseImportLine, importPath, receivedEntries, sentEntries, BOT_FROM, OLD_BOT_FROM } = await import(lib("chat-ledger.js"));
const { keywordSearch, foldForSearch, SemanticIndex, embedText, EMBED_BOT_LABEL, OLD_EMBED_BOT_LABEL, quantize, EMBED_DIMENSIONS, RIDE_ALONG, BATCH_INPUTS, BATCH_IMAGES, GEMINI_MAX_REQUESTS, PHOTO_HITS, geminiEmbedder, openAiEmbedder,
  pieces, pieceTexts, PIECE_FROM, PIECE_CHARS, PIECES_VERSION, PIECE_SUFFIX } = await import(lib("pet-search.js"));
const { ChatMedia } = await import(lib("chat-media.js"));
// A 1×1 PNG: a real picture for the media route (sips makes its thumbnail).
const PNG_1PX = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const { PetHub, petHub, DESKTOP_SOURCE, desktopMessageText } = await import(lib("pet-hub.js"));
const { setDeliveryListener, noteSent: tapSent, withOrigin } = await import(lib("delivery-tap.js"));
const { WechatBridge } = await import(lib("bridge.js"));
const { Backlog, oneSentence } = await import(lib("backlog.js"));
const { PendingRegistry } = await import(lib("pending.js"));
const { DEFAULT_CONFIG } = await import(lib("config.js"));
const { ApprovalRelay } = await import(lib("approvals.js"));
const { InboundRouter } = await import(lib("inbound.js"));
const { registerPetRoutes, startPetBridge, ensurePetToken, endPetStreams, PET_ROUTES, HISTORY_MAX_LIMIT } = await import(lib("pet-route.js"));
const OWNER = "owner@im.wechat";
const FRIEND = "friend@im.wechat";
const ROUTE_SLOT = Symbol.for("clawbot.pet-routes");
const isWellFormed = (s) => typeof s === "string" && s.isWellFormed();

// ------------------------------------------------------------------ the ledger
{
  const dir = join(STATE, "ledger-basics");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "chat-ledger.jsonl");
  const a = new ChatLedger(file);
  check("ledger: an empty ledger starts at id 0", a.lastId === 0 && a.entries().length === 0);
  const e1 = a.append({ from: "me", kind: "text", text: "早", time: 1000, ch: "wechat" });
  const e2 = a.append({ from: BOT_FROM, kind: "text", text: "早呀", time: 2000, ch: "wechat" });
  check("ledger: ids count up by one from 1", e1.id === 1 && e2.id === 2);
  check("ledger: an entry has exactly the contract's fields, in its order",
    JSON.stringify(e1) === '{"id":1,"from":"me","kind":"text","text":"早","time":1000,"ch":"wechat"}', JSON.stringify(e1));
  const e3 = a.append({ from: "me", kind: "voice", text: "到了", time: 3000, ch: "wechat", dur: 4, quote: "" });
  const e4 = a.append({ from: BOT_FROM, kind: "file", time: 4000, ch: "wechat", file: { name: "a.pdf", size: "24 KB" }, extra: 1 });
  check("ledger: optional fields keep their place; empty or unknown ones are dropped",
    JSON.stringify(e3) === '{"id":3,"from":"me","kind":"voice","text":"到了","time":3000,"ch":"wechat","dur":4}'
      && JSON.stringify(e4) === `{"id":4,"from":"${BOT_FROM}","kind":"file","time":4000,"ch":"wechat","file":{"name":"a.pdf","size":"24 KB"}}`,
    `${JSON.stringify(e3)} ${JSON.stringify(e4)}`);
  check("ledger: the file is 0600", (statSync(file).mode & 0o777) === 0o600, (statSync(file).mode & 0o777).toString(8));
  const lines = readFileSync(file, "utf-8").split("\n").filter(Boolean);
  // The bot's lines keep the value every version reads (G5 review F4); the rest is exactly as served.
  const onDisk = (e) => (e.from === "me" ? e : { ...e, from: OLD_BOT_FROM });
  check("ledger: one JSON line per entry, as served but for the bot's `from` (the value versions before 2.0 read)",
    lines.length === 4 && lines.every((line, i) => line === JSON.stringify(onDisk(a.entries()[i])))
      && JSON.parse(lines[1]).from === OLD_BOT_FROM && a.entries()[1].from === BOT_FROM, lines[1]);

  const b = new ChatLedger(file);
  check("ledger: a reloaded ledger has the same entries", b.lastId === 4 && JSON.stringify(b.entries()) === JSON.stringify(a.entries()));
  check("ledger: …and continues the ids", b.append({ from: "me", kind: "photo", time: 5000, ch: "wechat" }).id === 5);

  appendFileSync(file, '{"id":6,"from":"me","ki'); // a write cut off mid-line
  const c = new ChatLedger(file);
  check("ledger: a torn last line is skipped; ids go on from the last whole entry", c.lastId === 5);
  const e6 = c.append({ from: "me", kind: "text", text: "接着说", time: 6000, ch: "wechat" });
  const d = new ChatLedger(file);
  check("ledger: …and the next entry starts on a line of its own",
    e6.id === 6 && d.lastId === 6 && d.entries().length === 6 && d.entries()[5].text === "接着说");
  check("ledger: a line that is not an entry is refused",
    parseLedgerLine('{"id":0,"from":"me","kind":"text","time":1,"ch":"wechat"}') === undefined
      && parseLedgerLine('{"id":1,"from":"x","kind":"text","time":1,"ch":"wechat"}') === undefined
      && parseLedgerLine("not json") === undefined);

  const s = new ChatLedger(join(dir, "since.jsonl"));
  for (let i = 1; i <= 10; i++) s.append({ from: "me", kind: "text", text: `#${i}`, time: i, ch: "desktop" });
  const ids = (list) => list.map((e) => e.id).join(",");
  check("ledger: without `after`, the newest `limit`, oldest first", ids(s.since(undefined, 3)) === "8,9,10");
  check("ledger: with `after`, the first `limit` after it (pages forward, no gap)", ids(s.since(4, 3)) === "5,6,7");
  check("ledger: nothing after the newest", s.since(10, 5).length === 0 && ids(s.since(0, 100)) === "1,2,3,4,5,6,7,8,9,10");

  const got = [];
  const off = s.subscribe((entry) => got.push(entry.id));
  s.append({ from: BOT_FROM, kind: "text", text: "x", time: 11, ch: "desktop" });
  off();
  s.append({ from: BOT_FROM, kind: "text", text: "y", time: 12, ch: "desktop" });
  check("ledger: a subscriber hears appends until it unsubscribes", got.join() === "11" && s.subscriberCount === 0, got.join());

  const k = new ChatLedger(join(dir, "keep.jsonl"), { keep: 5 });
  for (let i = 1; i <= 12; i++) k.append({ from: "me", kind: "text", text: String(i), time: i, ch: "wechat" });
  const k2 = new ChatLedger(join(dir, "keep.jsonl"), { keep: 5 });
  check("ledger: only the newest `keep` entries stay in memory, on reload too",
    ids(k.entries()) === "8,9,10,11,12" && ids(k2.entries()) === "8,9,10,11,12" && k2.lastId === 12);
}

// ------------------------------------------------- paging back, and older history merged in
{
  const dir = join(STATE, "ledger-history");
  mkdirSync(dir, { recursive: true });
  const ids = (list) => list.map((e) => e.id).join(",");
  const texts = (list) => list.map((e) => e.text).join(",");
  const p = new ChatLedger(join(dir, "paging.jsonl"));
  for (let i = 1; i <= 10; i++) p.append({ from: "me", kind: "text", text: `#${i}`, time: i, ch: "wechat" });
  check("history: before(id) gives the `limit` just before it, oldest first (pages back, no gap)",
    ids(p.before(5, 3)) === "2,3,4" && ids(p.before(3, 5)) === "1,2" && p.before(1, 5).length === 0 && ids(p.before(999, 3)) === "8,9,10");
  check("history: firstId is the oldest entry's (0 when empty), size counts them all",
    p.firstId === 1 && p.size === 10 && new ChatLedger(join(dir, "empty.jsonl")).firstId === 0);

  // The ledger as it is now, and older history waiting beside it.
  const file = join(dir, "chat-ledger.jsonl");
  const live = new ChatLedger(file);
  live.append({ from: BOT_FROM, kind: "text", text: "今天的提醒", time: 5000, ch: "wechat" });
  live.append({ from: "me", kind: "text", text: "电脑上说一句", time: 6000, ch: "desktop" });
  const oldEpoch = live.epoch;
  const older = [
    { from: "me", kind: "text", text: "第一句", time: 1000, ch: "wechat" },
    { from: BOT_FROM, kind: "text", text: "你好呀", time: 1100, ch: "wechat" },
    "not json",
    { from: "me", kind: "photo", time: 1200, ch: "wechat" },
    { from: "me", kind: "text", text: "已经在账本里了", time: 5000, ch: "wechat" },
    { from: "x", kind: "text", text: "坏的", time: 1300, ch: "wechat" },
    { id: 77, from: "me", kind: "text", text: "带着旧编号", time: 1150, ch: "wechat", quote: "你好呀" },
  ];
  writeFileSync(importPath(file), older.map((e) => (typeof e === "string" ? e : JSON.stringify(e))).join("\n") + "\n");
  check("import: a line without an id is an entry; a bad one is refused; an id it brings is dropped",
    parseImportLine(JSON.stringify(older[0]))?.text === "第一句" && parseImportLine("not json") === undefined
      && parseImportLine(JSON.stringify(older[5])) === undefined && !("id" in (parseImportLine(JSON.stringify(older[6])) ?? { id: 1 })));
  const merged = new ChatLedger(file);
  const after = merged.entries();
  check("import: what is older than the ledger's first entry goes in front, oldest first; the rest is dropped",
    texts(after) === "第一句,你好呀,带着旧编号,,今天的提醒,电脑上说一句" && after[3].kind === "photo", texts(after));
  check("import: every entry is numbered again from 1, and the ids go on from there",
    ids(after) === "1,2,3,4,5,6" && merged.lastId === 6 && merged.firstId === 1);
  check("import: the epoch is new (a pet holding the old ids reloads)", merged.epoch !== oldEpoch && merged.epoch !== "");
  const leftover = (suffix) => existsSync(dir) && readFileSync(join(dir, readdirOf(dir).find((f) => f.includes(suffix)) ?? "missing"), "utf-8");
  check("import: the import file is set aside, and the files as they were are kept",
    !existsSync(importPath(file)) && readdirOf(dir).some((f) => f.startsWith("chat-ledger.import.jsonl.merged-"))
      && (leftover("chat-ledger.jsonl.before-import-") || "").includes("今天的提醒")
      && readdirOf(dir).some((f) => f.startsWith("chat-ledger.state.json.before-import-")));
  check("import: the live file holds the merged entries, 0600",
    readFileSync(file, "utf-8").split("\n").filter(Boolean).length === 6 && (statSync(file).mode & 0o777) === 0o600);
  // Written as every version reads them (G5 review F4): a merge must not leave lines a rollback would drop.
  const mergedFroms = readFileSync(file, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l).from);
  check("import: the merged file gives the bot's lines the value versions before 2.0 read",
    mergedFroms.join() === `me,${OLD_BOT_FROM},me,me,${OLD_BOT_FROM},me` && after.filter((e) => e.from !== "me").every((e) => e.from === BOT_FROM),
    mergedFroms.join());
  const reloaded = new ChatLedger(file);
  check("import: once merged, a reload is the same ledger (same epoch, no second merge)",
    reloaded.epoch === merged.epoch && ids(reloaded.entries()) === "1,2,3,4,5,6");
  check("import: …and new entries continue the ids",
    reloaded.append({ from: "me", kind: "text", text: "新的", time: 7000, ch: "wechat" }).id === 7);

  // A crash after the new state was saved but before the merged file took the live one's place:
  // the import file is still there, so the next load merges again from the same files.
  const dir2 = join(dir, "crash");
  mkdirSync(dir2, { recursive: true });
  const file2 = join(dir2, "chat-ledger.jsonl");
  const l2 = new ChatLedger(file2);
  l2.append({ from: "me", kind: "text", text: "后来的", time: 9000, ch: "wechat" });
  writeFileSync(importPath(file2), `${JSON.stringify({ from: "me", kind: "text", text: "早先的", time: 10, ch: "wechat" })}\n`);
  writeFileSync(join(dir2, "chat-ledger.state.json"), JSON.stringify({ epoch: "half-way", lastId: 2 }));
  const r2 = new ChatLedger(file2);
  check("import: a merge cut off part way is done again on the next load",
    texts(r2.entries()) === "早先的,后来的" && ids(r2.entries()) === "1,2" && r2.lastId === 2 && r2.epoch !== "half-way"
      && !existsSync(importPath(file2)));

  // An older file left with the pre-merge ids does not shadow the merged ones.
  writeFileSync(`${file2}.1`, `${JSON.stringify({ id: 1, from: "me", kind: "text", text: "旧编号的一条", time: 1, ch: "wechat" })}\n`);
  const r3 = new ChatLedger(file2);
  check("import: an older file's ids at or above the live file's first are ignored",
    texts(r3.entries()) === "早先的,后来的", texts(r3.entries()));

  // Nothing older than the ledger: set aside, nothing renumbered.
  const dir4 = join(dir, "nothing-older");
  mkdirSync(dir4, { recursive: true });
  const file4 = join(dir4, "chat-ledger.jsonl");
  const l4 = new ChatLedger(file4);
  l4.append({ from: "me", kind: "text", text: "只有这一条", time: 50, ch: "wechat" });
  writeFileSync(importPath(file4), `${JSON.stringify({ from: "me", kind: "text", text: "更晚的", time: 60, ch: "wechat" })}\n`);
  const r4 = new ChatLedger(file4);
  check("import: with nothing older than the ledger, the file is set aside and the ledger left as it was",
    texts(r4.entries()) === "只有这一条" && r4.epoch === l4.epoch && !existsSync(importPath(file4)));

  // No ledger yet: all of it.
  const dir5 = join(dir, "fresh");
  mkdirSync(dir5, { recursive: true });
  const file5 = join(dir5, "chat-ledger.jsonl");
  writeFileSync(importPath(file5), [3, 1, 2].map((t) => JSON.stringify({ from: "me", kind: "text", text: `t${t}`, time: t, ch: "wechat" })).join("\n"));
  const r5 = new ChatLedger(file5);
  check("import: into an empty ledger, all of it, in time order", texts(r5.entries()) === "t1,t2,t3" && r5.lastId === 3);
}

// ---------------------------------------------------------------- where the pictures are
{
  const dir = join(STATE, "media");
  mkdirSync(dir, { recursive: true });
  let epoch = "e1";
  const media = new ChatMedia(join(dir, "chat-media.jsonl"), () => epoch);
  media.record(3, "/pics/a.jpg");
  media.record(4, "relative/b.jpg");
  check("media: a picture's path is kept by entry id; a relative path is refused", media.path(3) === "/pics/a.jpg" && media.path(4) === undefined && media.has(3));
  check("media: the file is 0600, one line per picture", (statSync(join(dir, "chat-media.jsonl")).mode & 0o777) === 0o600
    && readFileSync(join(dir, "chat-media.jsonl"), "utf-8").split("\n").filter(Boolean).length === 1);
  appendFileSync(join(dir, "chat-media.jsonl"), `${JSON.stringify({ epoch: "e1", id: 9, path: "/pics/from-a-tool.png" })}\n`);
  check("media: lines another writer appended (the import tool) are read", media.path(9) === "/pics/from-a-tool.png");
  epoch = "e2";
  check("media: lines of another epoch name other messages and are ignored", media.path(3) === undefined && media.path(9) === undefined);

  // The hub: a received photo's file arrives later, by item index; a sent one carries its path.
  const hub = new PetHub(new ChatLedger(join(dir, "chat-ledger.jsonl")));
  hub.attach({ owner: () => OWNER });
  const updates = [];
  const off = hub.subscribe({ update: (e) => updates.push(e) });
  const msg = { from_user_id: OWNER, create_time_ms: 5000, item_list: [
    { type: 1, text_item: { text: "看这张" } },
    { type: 2, image_item: {} },
  ] };
  const got = hub.noteReceived(OWNER, msg);
  const photo = got.find((e) => e.kind === "photo");
  check("media: a received photo is in the ledger at once, without a picture yet",
    got.length === 2 && photo !== undefined && hub.served(photo).media === undefined);
  hub.noteSaved(msg, 1, "/Users/you/.dsh/clawbot/inbound/5000-ab.jpg");
  check("media: once its file is saved the entry is served with media: true, and the pet hears an update",
    hub.served(photo).media === true && updates.length === 1 && updates[0].id === photo.id && updates[0].media === true);
  hub.noteSaved(msg, 0, "/nope.jpg");
  check("media: a saved file for a text item records nothing", !hub.served(got[0]).media && updates.length === 1);
  const sent = hub.noteSent({ msg: { to_user_id: OWNER, item_list: [{ type: 2, image_item: {} }] } }, { name: "sunset.jpg", bytes: 2048, path: "/Users/you/Pictures/sunset.jpg" });
  check("media: a photo the bot sent is served with media: true (the original's path)",
    sent.length === 1 && hub.served(sent[0]).media === true && hub.media.path(sent[0].id) === "/Users/you/Pictures/sunset.jpg");
  off();
}

// ---------------------------------------------------------------- search by words
{
  const at = (id, text, extra = {}) => ({ id, from: id % 2 ? "me" : BOT_FROM, kind: "text", text, time: id * 1000, ch: "wechat", ...extra });
  const entries = [
    at(1, "明天看看天气"),
    at(2, "天气预报：晴，适合出门"),
    at(3, "WiFi 密码改好了"),
    at(4, "好的", { quote: "天气那条再提醒我" }),
    { id: 5, from: BOT_FROM, kind: "file", time: 5000, ch: "wechat", file: { name: "天气报告.pdf", size: "1 MB" } },
    at(6, "ＡＢＣ全角的字母"),
  ];
  const ids = (r) => r.results.map((e) => e.id).join(",");
  check("search: every entry with the word, newest first, with the total", ids(keywordSearch(entries, "天气", 10)) === "5,4,2,1"
    && keywordSearch(entries, "天气", 2).total === 4 && ids(keywordSearch(entries, "天气", 2)) === "5,4");
  check("search: every word must be there (words split on spaces)", ids(keywordSearch(entries, "天气 预报", 10)) === "2");
  check("search: case and full-width letters fold (abc finds ＡＢＣ, wifi finds WiFi)",
    ids(keywordSearch(entries, "abc", 10)) === "6" && ids(keywordSearch(entries, "WIFI", 10)) === "3" && foldForSearch("ＡＢ１") === "ab1");
  check("search: a quote and a file's name are searched too", ids(keywordSearch(entries, "提醒我", 10)) === "4" && ids(keywordSearch(entries, "报告", 10)) === "5");
  check("search: an empty query finds nothing", keywordSearch(entries, "   ", 10).total === 0);
}

// -------------------------------------------------------------- search by meaning
// A fake embedder: each character a dimension, so "same characters" stands in for "same meaning".
// The log keeps what was asked: texts as they are, pictures as "<image:…>"; `roles` keeps query/document.
function fakeEmbedder(log, { images = false, roles } = {}) {
  return {
    images: images ? ["image/jpeg", "image/png"] : [],
    embed: async (inputs) => {
      log.push(inputs.map((i) => (i.kind === "text" ? i.text : `<image:${i.data}>`)));
      roles?.push(inputs.map((i) => (i.kind === "text" ? i.role : "image")));
      return inputs.map((i) => {
        const v = new Float32Array(EMBED_DIMENSIONS);
        const t = i.kind === "text" ? i.text.replace(new RegExp(`^(我|${EMBED_BOT_LABEL}|${OLD_EMBED_BOT_LABEL})：`), "") : i.data;   // a picture "means" its data
        for (const ch of t) v[ch.codePointAt(0) % EMBED_DIMENSIONS] += 1;
        return v;
      });
    },
  };
}
{
  const dir = join(STATE, "semantic");
  mkdirSync(dir, { recursive: true });
  const ledger = new ChatLedger(join(dir, "chat-ledger.jsonl"));
  for (const [from, text] of [["me", "家里的橘猫今天很乖"], [BOT_FROM, "明天下午三点开周会"], ["me", "嗯"], [BOT_FROM, "猫咪要记得喂"], ["me", "快递放在门口了"]]) {
    ledger.append({ from, kind: "text", text, time: Date.now(), ch: "wechat" });
  }
  ledger.append({ from: "me", kind: "photo", time: Date.now(), ch: "wechat" });
  const calls = [];
  let model = "test-embed";
  let epoch = () => ledger.epoch;
  const vectorFile = join(dir, "chat-vectors.jsonl");
  const deps = { entries: () => ledger.entries(), epoch: () => epoch(), model: () => model, embedder: () => (model === undefined ? undefined : fakeEmbedder(calls)), file: vectorFile };
  const index = new SemanticIndex(deps);
  check("meaning: what is embedded — who said it and what; nothing for a photo or a one-character reply",
    embedText({ from: "me", kind: "text", text: "你好呀" }) === "我：你好呀" && embedText({ from: BOT_FROM, kind: "text", text: "好的", quote: "提醒我" }) === `${EMBED_BOT_LABEL}：好的（回复：提醒我）`
      && embedText({ from: "me", kind: "photo" }) === undefined && embedText({ from: "me", kind: "text", text: "嗯" }) === undefined
      && embedText({ from: BOT_FROM, kind: "file", file: { name: "报告.pdf", size: "" } }) === `${EMBED_BOT_LABEL}：报告.pdf`);
  const q = quantize(Float32Array.from([0.5, -1, 0.25]));
  check("meaning: vectors are kept as int8, scaled by the largest component", q[0] === 64 && q[1] === -127 && q[2] === 32);
  check("meaning: on while a model and an embedder are set", index.available === true);
  const first = await index.search("猫", 3);
  check("meaning: the closest first, with a score", first.results[0]?.text?.includes("猫") && first.results[1]?.text?.includes("猫")
    && typeof first.results[0].score === "number" && first.results[0].score >= first.results[2].score, JSON.stringify(first.results.map((r) => [r.text, r.score])));
  check("meaning: the first search embeds the query and the few new messages in one request",
    calls.length === 1 && calls[0][0] === "猫" && calls[0].length === 5 && first.indexed === 4 && first.indexable === 4, JSON.stringify(calls));
  await index.search("周会", 3);
  check("meaning: a second search embeds only the query", calls.length === 2 && calls[1].length === 1);
  ledger.append({ from: BOT_FROM, kind: "text", text: "周会改到四点了", time: Date.now(), ch: "wechat" });
  const third = await index.search("周会", 2);
  check("meaning: a new message rides along with the next query, and is found",
    calls[2].length === 2 && calls[2][1] === `${EMBED_BOT_LABEL}：周会改到四点了` && third.results.some((r) => r.text === "周会改到四点了"));
  const header = JSON.parse(readFileSync(vectorFile, "utf-8").split("\n")[0]);
  check("meaning: the vectors file names model, dimensions, epoch and the bot's label it was begun with, 0600, one line per message",
    header.model === "test-embed" && header.dims === EMBED_DIMENSIONS && header.epoch === ledger.epoch && header.label === EMBED_BOT_LABEL
      && readFileSync(vectorFile, "utf-8").split("\n").filter(Boolean).length === 1 + 5 && (statSync(vectorFile).mode & 0o777) === 0o600);
  const again = new SemanticIndex(deps);
  const before = calls.length;
  await again.search("快递", 1);
  check("meaning: a new index reads the file (only the query is embedded)", calls.length === before + 1 && calls[before].length === 1);
  epoch = () => "another-ledger";
  const other = new SemanticIndex(deps);
  await other.search("猫", 1);
  check("meaning: another epoch (a merge renumbered the ledger) starts the file over",
    calls[calls.length - 1].length === 6 && JSON.parse(readFileSync(vectorFile, "utf-8").split("\n")[0]).epoch === "another-ledger");
  epoch = () => ledger.epoch;
  model = undefined;
  check("meaning: off without a model", new SemanticIndex(deps).available === false);
  model = "test-embed";

  // A backlog larger than one request goes to the background, a batch at a time.
  const big = new ChatLedger(join(dir, "big.jsonl"));
  for (let i = 0; i < RIDE_ALONG + BATCH_INPUTS + 10; i++) big.append({ from: "me", kind: "text", text: `第${i}条消息`, time: i, ch: "wechat" });
  const bigCalls = [];
  const bigIndex = new SemanticIndex({ entries: () => big.entries(), epoch: () => big.epoch, model: () => "m", embedder: () => fakeEmbedder(bigCalls), file: join(dir, "big-vectors.jsonl") });
  const partial = await bigIndex.search("消息", 5);
  check("meaning: with a backlog, the query goes alone and says how far the index is", bigCalls[0].length === 1 && partial.indexed < partial.indexable);
  await bigIndex.catchUp();
  const full = await bigIndex.search("消息", 5);
  check("meaning: the background run embeds the rest in batches of at most BATCH_INPUTS",
    full.indexed === full.indexable && full.indexable === RIDE_ALONG + BATCH_INPUTS + 10
      && bigCalls.slice(1, -1).every((c) => c.length <= BATCH_INPUTS) && bigCalls.slice(1, -1).length >= 2,
    JSON.stringify([full.indexed, full.indexable, bigCalls.map((c) => c.length)]));
  // The same backlog through an OpenAI-compatible endpoint that takes at most 10 inputs a request and refuses more
  // with HTTP 400, as Alibaba Cloud Model Studio does for Qwen's text-embedding-v4.
  const qwenTried = [];
  const qwenEmbedder = openAiEmbedder({
    baseURL: "https://dashscope.example/compatible-mode/v1", model: "text-embedding-v4", key: async () => "k",
    fetchImpl: async (_url, init) => {
      const input = JSON.parse(init.body).input;
      qwenTried.push(input.length);
      if (input.length > 10) return new Response("{\"error\":{\"code\":\"InvalidParameter\",\"message\":\"batch size is invalid, it should not be larger than 10.\"}}", { status: 400 });
      return Response.json({ data: input.map((t, index) => ({ index, embedding: [1, t.length % 7] })) });
    },
  });
  const qwenIndex = new SemanticIndex({ entries: () => big.entries(), epoch: () => big.epoch, model: () => "text-embedding-v4", embedder: () => qwenEmbedder, file: join(dir, "qwen-vectors.jsonl") });
  await qwenIndex.search("消息", 5);
  await qwenIndex.catchUp();
  const qwenFull = await qwenIndex.search("消息", 5);
  check("meaning: through an endpoint that takes 10 inputs a request (Qwen's text-embedding-v4) the whole backlog is indexed, refused only while the size is found",
    qwenFull.indexed === qwenFull.indexable && qwenFull.indexable === RIDE_ALONG + BATCH_INPUTS + 10 && qwenTried.filter((n) => n > 10).length === 4,
    JSON.stringify([qwenFull.indexed, qwenFull.indexable, qwenTried.join()]));
  // One message (and one piece of a long one) refused on its own, as a content check might: the rest is indexed, the
  // index counts as complete, and neither is sent again; a query refused on its own fails the search, and what rode
  // along with it is kept.
  const picky = new ChatLedger(join(dir, "picky.jsonl"));
  for (let i = 0; i < 30; i++) picky.append({ from: i % 2 ? BOT_FROM : "me", kind: "text", text: i === 7 ? "这一条会被拒收" : `第${i}条普通消息`, time: i, ch: "wechat" });
  const longText = `${"第一段写的是周末的安排，先去图书馆还书，再去超市买菜。".repeat(3)}\n${"第二段被拒收，接口不肯算这一段的向量。".repeat(4)}\n${"第三段说晚上看电影，记得提前买票。".repeat(4)}`;
  const longEntry = picky.append({ from: "me", kind: "text", text: longText, time: 30, ch: "wechat" });
  const longPieces = pieceTexts(longEntry);
  const badPiece = longPieces.find((p) => p.includes("拒收"));
  const pickySent = [];
  const pickyEmbedder = openAiEmbedder({ baseURL: "https://x", model: "m", key: async () => "k", fetchImpl: async (_url, init) => {
    const input = JSON.parse(init.body).input;
    pickySent.push(input);
    if (input.some((t) => t === badPiece || t.includes("这一条会被拒收") || t.includes("不该搜的话"))) {
      return new Response(JSON.stringify({ error: { code: "DataInspectionFailed", message: "Input data may contain inappropriate content." } }), { status: 400 });
    }
    return Response.json({ data: input.map((t, index) => ({ index, embedding: [1, [...t].length % 5] })) });
  } });
  const pickyIndex = new SemanticIndex({ entries: () => picky.entries(), epoch: () => picky.epoch, model: () => "m", embedder: () => pickyEmbedder, file: join(dir, "picky-vectors.jsonl") });
  const pickyFirst = await pickyIndex.search("周末", 5);
  const sentBefore = pickySent.length;
  await pickyIndex.catchUp();
  const pickyAgain = await pickyIndex.search("电影", 5);
  const resent = pickySent.slice(sentBefore).filter((input) => input.some((t) => t === badPiece || t.includes("这一条会被拒收")));
  check("meaning: a message and a piece the endpoint refuses on their own are left out, the rest indexed (complete), and they are not sent again",
    longPieces.length >= 3 && badPiece !== undefined && pickyFirst.indexed === pickyFirst.indexable && pickyFirst.indexable === 30
      && pickyAgain.indexed === pickyAgain.indexable && resent.length === 0 && pickySent.slice(sentBefore).every((input) => input.length === 1),
    JSON.stringify([pickyFirst.indexed, pickyFirst.indexable, pickyAgain.indexed, pickyAgain.indexable, resent.length, pickySent.map((i) => i.length).join()]));
  picky.append({ from: "me", kind: "text", text: "新来的一条消息", time: 31, ch: "wechat" });
  let refusedQuery = "";
  try { await pickyIndex.search("不该搜的话", 5); } catch (err) { refusedQuery = String(err); }
  const afterRefusedQuery = await pickyIndex.search("电影", 5);
  check("meaning: a query the endpoint refuses on its own fails the search, and the new message that rode along is kept",
    /refused this query/.test(refusedQuery) && afterRefusedQuery.indexed === afterRefusedQuery.indexable && afterRefusedQuery.indexable === 31
      && pickySent[pickySent.length - 1].length === 1,
    `${refusedQuery} | ${afterRefusedQuery.indexed}/${afterRefusedQuery.indexable}`);
  // The endpoint starts refusing everything part way through a catch-up (out of credit): the run stops, nothing is
  // taken for refused on its own, and once it takes text again every message is indexed.
  const broke = new ChatLedger(join(dir, "broke.jsonl"));
  for (let i = 0; i < 50; i++) broke.append({ from: "me", kind: "text", text: `欠费那天的第${i}条`, time: i, ch: "wechat" });
  let brokeAfter = Infinity;
  let brokeOk = 0;
  const brokeEmbedder = openAiEmbedder({ baseURL: "https://x", model: "m", key: async () => "k", fetchImpl: async (_url, init) => {
    const input = JSON.parse(init.body).input;
    if (input.length > 10) return new Response(JSON.stringify({ error: { code: "InvalidParameter", message: "batch size is invalid, it should not be larger than 10." } }), { status: 400 });
    if (brokeOk >= brokeAfter) return new Response(JSON.stringify({ error: { code: "Arrearage", message: "Access denied." } }), { status: 400 });
    brokeOk += 1;
    return Response.json({ data: input.map((t, index) => ({ index, embedding: [1, [...t].length % 5] })) });
  } });
  const brokeIndex = new SemanticIndex({ entries: () => broke.entries(), epoch: () => broke.epoch, model: () => "m", embedder: () => brokeEmbedder, file: join(dir, "broke-vectors.jsonl") });
  brokeAfter = 3;
  await brokeIndex.catchUp();
  brokeAfter = Infinity;
  const brokeBack = await brokeIndex.search("欠费", 5);
  check("meaning: an endpoint that starts refusing everything part way through a catch-up stops the run, and once it takes text again every message is indexed (none taken for refused)",
    brokeBack.indexed === 50 && brokeBack.indexable === 50, `${brokeBack.indexed}/${brokeBack.indexable}`);
  // Other settings (the same model) while a background run of the old ones is out: what the old endpoint refuses on its
  // own is left for the new settings to try.
  {
    const led = new ChatLedger(join(dir, "switch.jsonl"));
    for (let i = 0; i < 20; i++) led.append({ from: "me", kind: "text", text: i === 5 ? "旧接口不收这一条" : `换设置那天的第${i}条`, time: i, ch: "wechat" });
    let open;
    const gate = new Promise((r) => { open = r; });
    const newSent = [];
    const oldOne = openAiEmbedder({ baseURL: "https://old", model: "m", key: async () => "k", fetchImpl: async (_url, init) => {
      const input = JSON.parse(init.body).input;
      await gate;
      if (input.some((t) => t.includes("旧接口不收"))) return new Response(JSON.stringify({ error: { code: "DataInspectionFailed", message: "refused" } }), { status: 400 });
      return Response.json({ data: input.map((t, index) => ({ index, embedding: [1, [...t].length % 5] })) });
    } });
    const newOne = openAiEmbedder({ baseURL: "https://new", model: "m", key: async () => "k", fetchImpl: async (_url, init) => {
      const input = JSON.parse(init.body).input;
      newSent.push(...input);
      return Response.json({ data: input.map((t, index) => ({ index, embedding: [1, [...t].length % 5] })) });
    } });
    let useNew = false;
    const idx = new SemanticIndex({ entries: () => led.entries(), epoch: () => led.epoch, model: () => "m", embedder: () => (useNew ? newOne : oldOne), file: join(dir, "switch-vectors.jsonl") });
    const run = idx.catchUp();
    await new Promise((r) => setTimeout(r, 10));
    useNew = true;
    await idx.search("换设置", 5);
    open();
    await run;
    const after = await idx.search("换设置", 5);
    check("meaning: what the old settings' endpoint refused on its own during a run that outlived them is tried with the new settings",
      after.indexed === 20 && after.indexable === 20 && newSent.some((t) => t.includes("旧接口不收")), `${after.indexed}/${after.indexable}`);
  }
  // Another model while a batch of the old one is out: the batch keeps nothing (its vectors are not the new model's),
  // in a background run and in a search alike.
  {
    const led = new ChatLedger(join(dir, "model-switch.jsonl"));
    for (let i = 0; i < 20; i++) led.append({ from: "me", kind: "text", text: `换模型那天的第${i}条`, time: i, ch: "wechat" });
    const file = join(dir, "model-switch-vectors.jsonl");
    const records = () => readFileSync(file, "utf-8").split("\n").filter((l) => l.trim() !== "").slice(1).length;
    let open;
    let gate = new Promise((r) => { open = r; });
    const slow = (mark) => openAiEmbedder({ baseURL: "https://x", model: mark, key: async () => "k", fetchImpl: async (_url, init) => {
      const input = JSON.parse(init.body).input;
      if (mark === "m1") await gate;
      return Response.json({ data: input.map((t, index) => ({ index, embedding: [mark === "m1" ? 1 : 2, [...t].length % 5] })) });
    } });
    const m1 = slow("m1");
    const m2 = slow("m2");
    let model = "m1";
    const idx = new SemanticIndex({ entries: () => led.entries(), epoch: () => led.epoch, model: () => model, embedder: () => (model === "m1" ? m1 : m2), file });
    const run = idx.catchUp();
    await new Promise((r) => setTimeout(r, 10));
    model = "m2";
    await idx.search("换模型", 5);
    open();
    await run;
    const header = JSON.parse(readFileSync(file, "utf-8").split("\n")[0]);
    const afterRun = records();
    // A search begun with m1, and m2 (with its own catch-up) while its query is out.
    model = "m1";
    gate = new Promise((r) => { open = r; });
    const pending = idx.search("换模型", 5).then(() => "", (err) => String(err));
    await new Promise((r) => setTimeout(r, 10));
    model = "m2";
    await idx.catchUp();
    open();
    const searchErr = await pending;
    check("meaning: another model while a batch of the old one is out keeps nothing of it, in a background run and in a search alike",
      header.model === "m2" && afterRun === 0 && /changed during this search/.test(searchErr) && records() === 20,
      `${header.model} ${afterRun} ${records()} ${searchErr.slice(0, 80)}`);
  }
  const failing = new SemanticIndex({ ...deps, file: join(dir, "failing.jsonl"), embedder: () => ({ images: false, embed: async () => { throw new Error("HTTP 500"); } }) });
  let failed = "";
  try { await failing.search("猫", 1); } catch (err) { failed = String(err); }
  check("meaning: an embedder failure is the search's failure", failed.includes("HTTP 500"));
}

// ---------------------------------------------- the stored format (2.0: neutral names; what earlier versions wrote is still read)
{
  // The old values are pinned: the owner's ledger and search index hold them, and the desktop apps compare with the first.
  check("stored format: the bot's messages are \"bot\" in memory and on the wire to new clients, new indexes say \"小bot\"; the old values stay known",
    BOT_FROM === "bot" && EMBED_BOT_LABEL === "小bot" && OLD_BOT_FROM === "dimoo" && OLD_EMBED_BOT_LABEL === "DIMOO");
  const old = parseLedgerLine(JSON.stringify({ id: 3, from: OLD_BOT_FROM, kind: "text", text: "好的", time: 1, ch: "wechat" }));
  const stranger = parseLedgerLine(JSON.stringify({ id: 4, from: "someone", kind: "text", text: "x", time: 1, ch: "wechat" }));
  check("stored format: a line an earlier version wrote is read as the bot's (as the new value); an unknown sender is not read",
    old?.from === BOT_FROM && old.text === "好的" && stranger === undefined, JSON.stringify([old, stranger]));
  const dir = join(STATE, "old-ledger");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "chat-ledger.jsonl");
  writeFileSync(file, `${JSON.stringify({ id: 1, from: OLD_BOT_FROM, kind: "text", text: "旧的一句", time: 1, ch: "wechat" })}\n`);
  const ledger = new ChatLedger(file);
  ledger.append({ from: BOT_FROM, kind: "text", text: "新的一句", time: 2, ch: "wechat" });
  ledger.append({ from: "me", kind: "text", text: "我的一句", time: 3, ch: "desktop", dev: "web" });
  const lines = readFileSync(file, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  // A version before 2.0 reads only "me" and the old value and drops any other line (its merge then writes them out
  // of the file): until no version anyone goes back to is like that, the file keeps the old value (G5 review F4).
  check("stored format: an old ledger loads, its old line read as the bot's; new lines go to the file with the old value, so a rollback keeps them",
    ledger.entries().map((e) => e.from).join() === `${BOT_FROM},${BOT_FROM},me` && lines.length === 3
      && lines.every((l) => l.from === "me" || l.from === OLD_BOT_FROM) && lines[1]?.from === OLD_BOT_FROM && lines[1]?.text === "新的一句"
      && new ChatLedger(file).entries().map((e) => `${e.from}:${e.text}`).join() === `${BOT_FROM}:旧的一句,${BOT_FROM}:新的一句,me:我的一句`,
    JSON.stringify(lines));
}
{
  // An index begun before 2.0 names no label: it keeps the old one, new entries included (no paid rebuild).
  const dir = join(STATE, "semantic-old-label");
  mkdirSync(dir, { recursive: true });
  const ledger = new ChatLedger(join(dir, "chat-ledger.jsonl"));
  ledger.append({ from: "me", kind: "text", text: "家里的橘猫今天很乖", time: Date.now(), ch: "wechat" });
  ledger.append({ from: BOT_FROM, kind: "text", text: "猫咪要记得喂", time: Date.now(), ch: "wechat" });
  const vectorFile = join(dir, "chat-vectors.jsonl");
  const oldHead = JSON.stringify({ v: 1, model: "test-embed", dims: EMBED_DIMENSIONS, epoch: ledger.epoch });
  writeFileSync(vectorFile, `${oldHead}\n${JSON.stringify({ id: 1, q: Buffer.alloc(EMBED_DIMENSIONS, 1).toString("base64") })}\n`, { mode: 0o600 });
  const calls = [];
  const index = new SemanticIndex({ entries: () => ledger.entries(), epoch: () => ledger.epoch, model: () => "test-embed", embedder: () => fakeEmbedder(calls), file: vectorFile });
  await index.search("猫", 2);
  const lines = readFileSync(vectorFile, "utf-8").split("\n").filter(Boolean);
  check("meaning: an index from before 2.0 keeps its vectors and its label; the new entry is embedded with that label",
    calls.length === 1 && calls[0].length === 2 && calls[0][1] === `${OLD_EMBED_BOT_LABEL}：猫咪要记得喂`
      && lines[0] === oldHead && lines.length === 3 && JSON.parse(lines[1]).id === 1,
    JSON.stringify({ calls, lines: lines.length, head: lines[0] }));
}

// ---------------------------------------------- search by meaning: long messages in pieces
{
  const at = (id, text) => ({ id, from: "me", kind: "text", text, time: id, ch: "wechat" });
  const outlineText = "下周轮到我讲读书会了，大纲先列成这样：\n"
    + Array.from({ length: 6 }, (_, i) => `${i + 1}. 第${i + 1}部分讲一些和这本书的人物有关的事情，包括背景、性格、经历和别的小细节；`).join("\n");
  const ps = pieces(outlineText);
  check("pieces: a long text is cut at line ends into pieces of about PIECE_CHARS at most, together all of it",
    ps.length >= 3 && ps.every((p) => [...p].length <= PIECE_CHARS + 30) && ps.join("").replace(/\s/g, "") === outlineText.replace(/\s/g, "")
      && ps[0].startsWith("下周轮到我讲读书会了"), JSON.stringify(ps.map((p) => [...p].length)));
  check("pieces: a text of PIECE_FROM characters or fewer has none", pieces("短消息").length === 0 && pieces("字".repeat(PIECE_FROM)).length === 0 && pieces("字".repeat(150)).length === 2);
  check("pieces: a long run with no punctuation is cut every PIECE_CHARS characters", pieces("字".repeat(360)).map((p) => [...p].length).join() === "100,100,100,60");
  check("pieces: a very long text gets longer pieces, not hundreds of them", pieces("一句话。".repeat(1500)).length <= 30, String(pieces("一句话。".repeat(1500)).length));
  check("pieces: embedded as who said it, each", pieceTexts(at(9, outlineText))[0] === `我：${ps[0]}` && pieceTexts({ ...at(10, outlineText), from: BOT_FROM })[1] === `${EMBED_BOT_LABEL}：${ps[1]}`
    && pieceTexts(at(11, "短")).length === 0);

  // A long message whose first line is the query, diluted as a whole: found by its piece.
  const dir = join(STATE, "semantic-hybrid");
  mkdirSync(dir, { recursive: true });
  const ledger = new ChatLedger(join(dir, "chat-ledger.jsonl"));
  const add = (from, text) => ledger.append({ from, kind: "text", text, time: Date.now(), ch: "wechat" });
  const outline = add("me", "下周要做周会汇报了，我准备了一个大纲：\n" + "一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥".repeat(5) + "\n" + "春夏秋冬东南西北上下左右前后内外天地日月风云雷电山水火土金木".repeat(4));
  add(BOT_FROM, "汇报的幻灯片做好了");
  add("me", "周末");
  const calls = [];
  const file = join(dir, "chat-vectors.jsonl");
  const base = { entries: () => ledger.entries(), epoch: () => ledger.epoch, model: () => "m", embedder: () => fakeEmbedder(calls), file };
  const whole = new SemanticIndex({ ...base, usePieces: false });
  const before = await whole.search("周会汇报", 3);
  check("pieces: without them, the long message is last by meaning (its one vector averages everything)",
    before.results[0].id !== outline.id && before.results[2].id === outline.id && calls[0].length === 4, JSON.stringify(before.results.map((r) => [r.id, r.score])));
  const piecesFile = file.replace(/\.jsonl$/, "") + PIECE_SUFFIX;
  const withPieces = new SemanticIndex(base);
  const after = await withPieces.search("周会汇报", 3);
  const sent = calls[1];
  check("pieces: an index that has the messages embeds only the long one's pieces (with the query)",
    sent.length === 1 + pieceTexts(outline).length && sent.slice(1).join("|") === pieceTexts(outline).join("|"), JSON.stringify(sent));
  check("pieces: with them it comes first, scored by its closest piece, and is the whole message",
    after.results[0].id === outline.id && after.results[0].text === outline.text && after.results[0].score > before.results.find((r) => r.id === outline.id).score
      && after.results.filter((r) => r.id === outline.id).length === 1, JSON.stringify(after.results.map((r) => [r.id, r.score])));
  const pieceHead = JSON.parse(readFileSync(piecesFile, "utf-8").split("\n")[0]);
  const pieceLines = readFileSync(piecesFile, "utf-8").split("\n").filter(Boolean).slice(1).map((l) => JSON.parse(l));
  check("pieces: kept beside the vectors (0600), the header naming the way of cutting, a line per piece",
    pieceHead.model === "m" && pieceHead.epoch === ledger.epoch && pieceHead.pieces === PIECES_VERSION && pieceHead.dims === EMBED_DIMENSIONS
      && pieceLines.length === pieceTexts(outline).length && pieceLines.every((l, k) => l.id === outline.id && l.k === k)
      && (statSync(piecesFile).mode & 0o777) === 0o600 && readFileSync(file, "utf-8").split("\n").filter(Boolean).length === 1 + 3);
  check("pieces: a long message counts as indexed once its pieces are in", after.indexed === 3 && after.indexable === 3);
  const reread = new SemanticIndex(base);
  const n = calls.length;
  const again = await reread.search("周会汇报", 1);
  check("pieces: a new index reads both files (only the query is embedded)", calls.length === n + 1 && calls[n].length === 1 && again.results[0].id === outline.id);
  writeFileSync(piecesFile, `${JSON.stringify({ ...pieceHead, pieces: PIECES_VERSION + 1 })}\n`, { mode: 0o600 });
  const recut = new SemanticIndex(base);
  await recut.search("周会汇报", 1);
  check("pieces: a file cut another way is started over (the pieces again, not the messages)",
    calls[calls.length - 1].length === 1 + pieceTexts(outline).length && JSON.parse(readFileSync(piecesFile, "utf-8").split("\n")[0]).pieces === PIECES_VERSION);
  const added = add(BOT_FROM, `${"新的长回复，".repeat(30)}最后一句。`);
  await recut.search("长回复", 1);
  check("pieces: a new long message rides along with the query, and so do its pieces",
    calls[calls.length - 1].length === 2 + pieceTexts(added).length && calls[calls.length - 1][1] === embedText(added));

}

// ------------------------------------------------- search by meaning: pictures, and the two APIs
{
  const dir = join(STATE, "semantic-pictures");
  mkdirSync(dir, { recursive: true });
  const ledger = new ChatLedger(join(dir, "chat-ledger.jsonl"));
  ledger.append({ from: "me", kind: "text", text: "看这张雪山", time: 1, ch: "wechat" });
  const mountain = ledger.append({ from: "me", kind: "photo", time: 2, ch: "wechat" });
  const gone = ledger.append({ from: "me", kind: "photo", time: 3, ch: "wechat" });
  const bare = ledger.append({ from: "me", kind: "photo", time: 4, ch: "wechat" });
  const calls = [];
  const roles = [];
  let asked = 0;
  const pics = { [mountain.id]: "雪山雪山", [gone.id]: undefined };
  const index = new SemanticIndex({
    entries: () => ledger.entries(), epoch: () => ledger.epoch, model: () => "multi", file: join(dir, "v.jsonl"),
    embedder: () => fakeEmbedder(calls, { images: true, roles }),
    hasImage: (id) => id in pics,
    image: async (id) => { asked += 1; return pics[id] === undefined ? undefined : { mime: "image/jpeg", data: pics[id] }; },
  });
  const r = await index.search("雪山", 3);
  check("pictures: photos with a picture are embedded as pictures (the photo with no file is not)",
    calls[0].length === 3 && calls[0].includes("<image:雪山雪山>") && r.indexable === 2 && r.indexed === 2, JSON.stringify([calls, r.indexed, r.indexable]));
  check("pictures: the query goes as a query, the rest as documents", roles[0][0] === "query" && roles[0].slice(1).every((x) => x !== "query"));
  check("pictures: a text query finds the photo", r.results.some((h) => h.id === mountain.id) && r.results.every((h) => h.id !== bare.id));
  check("pictures: the closest photos also come on their own, best first (photos only)",
    r.photos.length >= 1 && r.photos[0].id === mountain.id && r.photos.every((h) => h.kind === "photo") && r.photos.length <= PHOTO_HITS, JSON.stringify(r.photos.map((h) => h.id)));
  await index.search("雪山", 3);
  check("pictures: a picture that could not be had is not asked for again", asked === 2 && calls[1].length === 1, `${asked} ${JSON.stringify(calls[1])}`);
  check("pictures: at most BATCH_IMAGES (6, Gemini's limit) pictures go in one request", BATCH_IMAGES === 6);

  // Gemini's batchEmbedContents, against a fake fetch.
  const seen = [];
  const fakeFetch = async (url, init) => {
    seen.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const n = JSON.parse(init.body).requests.length;
    return new Response(JSON.stringify({ embeddings: Array.from({ length: n }, (_, i) => ({ values: [i + 1, 0, 0] })) }), { status: 200 });
  };
  const gem = geminiEmbedder({ baseURL: "https://generativelanguage.googleapis.com/v1beta/", model: "gemini-embedding-2", key: async () => "test-key", fetchImpl: fakeFetch });
  const out = await gem.embed([{ kind: "text", text: "找雪山", role: "query" }, { kind: "image", mime: "image/jpeg", data: "QUJD" }]);
  const req = seen[0];
  check("gemini: one batchEmbedContents request to <base>/models/<model>, the key in x-goog-api-key",
    req.url === "https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-2:batchEmbedContents" && req.headers["x-goog-api-key"] === "test-key", req.url);
  check("gemini-embedding-2: no taskType; a query says so in its text, a picture goes as inline data, at the index's dimensions",
    req.body.requests.every((x) => x.taskType === undefined) && req.body.requests[0].content.parts[0].text === "task: search result | query: 找雪山"
      && req.body.requests[1].content.parts[0].inline_data.mime_type === "image/jpeg" && req.body.requests[1].content.parts[0].inline_data.data === "QUJD"
      && req.body.requests.every((x) => x.outputDimensionality === EMBED_DIMENSIONS && x.model === "models/gemini-embedding-2"), JSON.stringify(req.body).slice(0, 300));
  await gem.embed([{ kind: "text", text: "到家啦", role: "document" }]);
  check("gemini-embedding-2: a document is \"title: none | text: …\"", seen[1].body.requests[0].content.parts[0].text === "title: none | text: 到家啦");
  const old = geminiEmbedder({ baseURL: "https://x/v1beta", model: "gemini-embedding-001", key: async () => "k", fetchImpl: fakeFetch });
  await old.embed([{ kind: "text", text: "找雪山", role: "query" }, { kind: "text", text: "雪山", role: "document" }]);
  check("gemini-embedding-001: taskType RETRIEVAL_QUERY / RETRIEVAL_DOCUMENT and the text as it is",
    seen[2].body.requests[0].taskType === "RETRIEVAL_QUERY" && seen[2].body.requests[0].content.parts[0].text === "找雪山"
      && seen[2].body.requests[1].taskType === "RETRIEVAL_DOCUMENT");
  check("gemini: vectors come back in order; gemini-embedding-2 takes JPEG and PNG, gemini-embedding-001 no pictures",
    out.length === 2 && out[1][0] === 2 && gem.images.join() === "image/jpeg,image/png" && old.images.length === 0);
  const firstBig = seen.length;
  const many = await gem.embed(Array.from({ length: 150 }, (_, i) => ({ kind: "text", text: `第${i}条`, role: "document" })));
  const sizes = seen.slice(firstBig).map((x) => x.body.requests.length);
  check("gemini: more than 100 inputs go in several calls of at most 100 (Gemini's limit), the vectors in order",
    sizes.join() === "100,50" && many.length === 150 && many[99][0] === 100 && many[100][0] === 1 && GEMINI_MAX_REQUESTS === 100, sizes.join());
  check("embedders: a background batch fits in one Gemini call", BATCH_INPUTS <= GEMINI_MAX_REQUESTS && RIDE_ALONG + 1 <= GEMINI_MAX_REQUESTS);
  let gemErr = "";
  try {
    await geminiEmbedder({ baseURL: "https://x", model: "gemini-embedding-2", key: async () => "k", fetchImpl: async () => new Response("quota", { status: 429 }) })
      .embed([{ kind: "text", text: "a", role: "query" }]);
  } catch (err) { gemErr = String(err); }
  check("gemini: an HTTP error is the search's error, with the status", /HTTP 429/.test(gemErr));
  let noKey = "";
  try { await geminiEmbedder({ baseURL: "https://x", model: "m", key: async () => undefined }).embed([{ kind: "text", text: "a", role: "query" }]); } catch (err) { noKey = String(err); }
  let openAiPic = "";
  try { await openAiEmbedder({ baseURL: "https://x", model: "m", key: async () => "k" }).embed([{ kind: "image", mime: "image/jpeg", data: "x" }]); } catch (err) { openAiPic = String(err); }
  check("embedders: no key is an error before any request; the OpenAI-compatible one refuses pictures",
    /no key/.test(noKey) && /text only/.test(openAiPic));
  // Audit HANG-8: a round's signal used to REPLACE the 60 s limit, so an endpoint that never answered held
  // the round ~5 minutes. Now the request's signal ends with either.
  for (const [name, make] of [["openai", openAiEmbedder], ["gemini", geminiEmbedder]]) {
    let seen;
    const round = new AbortController();
    const fetchImpl = async (_url, init) => {
      seen = init.signal;
      return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
    };
    const pending = make({ baseURL: "https://x", model: name === "gemini" ? "gemini-embedding-2" : "m", key: async () => "k", fetchImpl })
      .embed([{ kind: "text", text: "a", role: "query" }], round.signal);
    await new Promise((r) => setTimeout(r, 5));
    check(`${name}: with a round's signal the request still has its own time limit (not the round's signal alone)`,
      seen !== undefined && seen !== round.signal && seen.aborted === false);
    round.abort();
    let stopped = "";
    try { await pending; } catch (err) { stopped = String(err?.name ?? err); }
    check(`${name}: …and the round's stop still ends it`, seen.aborted === true && stopped !== "", stopped);
  }
  check("embedders: the limit and the round's signal are joined (withTimeLimit), never one in place of the other",
    !/signal \?\? AbortSignal\.timeout/.test(readFileSync(join(ROOT, "src/pet-search.ts"), "utf-8")));

  // OpenAI-compatible endpoints take different numbers of inputs a request. Alibaba Cloud Model Studio (DashScope's
  // compatible mode: Qwen's text-embedding-v4) takes at most 10 and refuses more with HTTP 400 (an InvalidParameter
  // error); a refused request of more than one input goes again in halves, and later requests keep to what went through.
  const texts = (n, from = 0) => Array.from({ length: n }, (_, i) => ({ kind: "text", text: `t${from + i}`, role: "document" }));
  const limitedFetch = (log, limit, status = 400) => async (_url, init) => {
    const input = JSON.parse(init.body).input;
    log.push(input.length);
    if (input.length > limit) {
      return new Response(JSON.stringify({ error: { code: "InvalidParameter", message: `batch size is invalid, it should not be larger than ${limit}.` } }), { status });
    }
    return Response.json({ data: input.map((t, index) => ({ index, embedding: [Number(t.slice(1)) + 1, 1] })) });
  };
  const qwenSizes = [];
  const qwen = openAiEmbedder({ baseURL: "https://dashscope.example/compatible-mode/v1", model: "text-embedding-v4", key: async () => "k", fetchImpl: limitedFetch(qwenSizes, 10) });
  const hundred = await qwen.embed(texts(BATCH_INPUTS));
  const refusedSizes = qwenSizes.filter((n) => n > 10);
  check("openai: an endpoint that takes 10 inputs a request (Qwen's text-embedding-v4) still gets all 100, in order, after four refusals (100, 50, 25, 13)",
    hundred.length === BATCH_INPUTS && hundred.every((v, i) => v[0] === i + 1) && refusedSizes.join() === "100,50,25,13"
      && qwenSizes.slice(4).every((n) => n <= 10) && qwenSizes.slice(4).reduce((a, n) => a + n, 0) === BATCH_INPUTS, qwenSizes.join());
  qwenSizes.length = 0;
  const hundredMore = await qwen.embed(texts(BATCH_INPUTS, BATCH_INPUTS));
  check("openai: …and from then on its requests are the size that went through (7), with no refusal",
    hundredMore.every((v, i) => v[0] === BATCH_INPUTS + i + 1) && qwenSizes.every((n) => n <= 7) && qwenSizes.length === Math.ceil(BATCH_INPUTS / 7), qwenSizes.join());
  for (const status of [413, 422]) {
    const tried = [];
    const got = await openAiEmbedder({ baseURL: "https://x", model: "m", key: async () => "k", fetchImpl: limitedFetch(tried, 30, status) }).embed(texts(BATCH_INPUTS));
    check(`openai: ${status} counts as too many inputs too`,
      got.length === BATCH_INPUTS && tried.filter((n) => n > 30).join() === "100,50" && got.every((v, i) => v[0] === i + 1), tried.join());
  }
  // Not every refusal is about the count. A lone input refused while the endpoint takes other text (something went
  // through, or a probe of one short text does) is left a hole; when even the probe is refused (a bad model name) the
  // refusal is the error. Any other status is the error at once. None of these makes later requests smaller.
  const wrongSizes = [];
  const wrongLast = [];
  let wrongModel = "";
  try {
    await openAiEmbedder({ baseURL: "https://x", model: "no-such-model", key: async () => "k", fetchImpl: async (_url, init) => {
      const input = JSON.parse(init.body).input;
      wrongSizes.push(input.length);
      wrongLast.splice(0, wrongLast.length, ...input);
      return new Response(JSON.stringify({ error: { message: "model not found" } }), { status: 400 });
    } }).embed(texts(4));
  } catch (err) { wrongModel = String(err); }
  check("openai: a 400 that halving does not cure, with the probe refused too, is the error, with the status (4, 2, 1 inputs tried, then the probe)",
    /HTTP 400/.test(wrongModel) && /model not found/.test(wrongModel) && wrongSizes.join() === "4,2,1,1"
      && wrongLast.length === 1 && !/^t\d+$/.test(wrongLast[0]), `${wrongSizes.join()} | ${wrongLast.join()}`);
  const oneBadSizes = [];
  const oneBad = openAiEmbedder({ baseURL: "https://x", model: "m", key: async () => "k", fetchImpl: async (_url, init) => {
    const input = JSON.parse(init.body).input;
    oneBadSizes.push(input.length);
    if (input.includes("t3")) return new Response(JSON.stringify({ error: { message: "this input is refused" } }), { status: 400 });
    return Response.json({ data: input.map((_t, index) => ({ index, embedding: [1] })) });
  } });
  const withBad = await oneBad.embed(texts(4));
  const oneBadTried = oneBadSizes.join();
  oneBadSizes.length = 0;
  const afterBad = await oneBad.embed(texts(3));
  check("openai: one input the endpoint refuses on its own is left a hole (after a probe that goes through), and later requests keep their full size",
    withBad.length === 4 && withBad[3] === undefined && withBad.slice(0, 3).every((v) => v instanceof Float32Array)
      && oneBadTried === "4,2,2,1,1,1" && afterBad.length === 3 && oneBadSizes.join() === "3", `${oneBadTried} | ${oneBadSizes.join()}`);
  // Refused first, before anything went through: the probe says the endpoint takes text, so it is a hole too.
  const firstBadSizes = [];
  const firstBad = await openAiEmbedder({ baseURL: "https://x", model: "m", key: async () => "k", fetchImpl: async (_url, init) => {
    const input = JSON.parse(init.body).input;
    firstBadSizes.push(input.length);
    if (input.includes("t0")) return new Response(JSON.stringify({ error: { code: "DataInspectionFailed", message: "Input data may contain inappropriate content." } }), { status: 400 });
    return Response.json({ data: input.map((t, index) => ({ index, embedding: [Number(String(t).slice(1)) + 1 || 9, 1] })) });
  } }).embed(texts(4));
  check("openai: the first input refused on its own (a content check, say) is a hole after one probe, and the rest come back in order",
    firstBad.length === 4 && firstBad[0] === undefined && firstBad.slice(1).every((v, i) => v[0] === i + 2) && firstBadSizes.join() === "4,2,1,1,1,2",
    firstBadSizes.join());
  // Qwen's 10 a request and one refused input among 100: the rest in order, and later requests keep to a size that went through.
  const mixedSizes = [];
  const mixedFetch = limitedFetch(mixedSizes, 10);
  const mixed = openAiEmbedder({ baseURL: "https://dashscope.example/compatible-mode/v1", model: "text-embedding-v4", key: async () => "k", fetchImpl: async (url, init) => {
    if (JSON.parse(init.body).input.includes("t42")) {
      mixedSizes.push(JSON.parse(init.body).input.length);
      return new Response(JSON.stringify({ error: { code: "DataInspectionFailed", message: "Input data may contain inappropriate content." } }), { status: 400 });
    }
    return mixedFetch(url, init);
  } });
  const mixedGot = await mixed.embed(texts(BATCH_INPUTS));
  const mixedTried = mixedSizes.join();
  mixedSizes.length = 0;
  const mixedNext = await mixed.embed(texts(BATCH_INPUTS, BATCH_INPUTS));
  check("openai: with 10 a request and one input refused on its own among 100, that one is the only hole, the rest in order, and the next 100 go with no refusal",
    mixedGot.length === BATCH_INPUTS && mixedGot.every((v, i) => (i === 42 ? v === undefined : v[0] === i + 1))
      && mixedNext.every((v, i) => v[0] === BATCH_INPUTS + i + 1) && mixedSizes.every((n) => n <= 10) && mixedSizes.reduce((a, n) => a + n, 0) === BATCH_INPUTS,
    `${mixedTried} | ${mixedSizes.join()}`);
  // An endpoint that starts refusing everything part way through a call (an account out of credit: DashScope answers
  // 400 Arrearage) ends the call with that error, however much went through before: no input is taken for refused
  // on its own. Once it takes text again, the same inputs all come back.
  const flipSizes = [];
  let flipped = false;
  let flipOk = 0;
  const flipFetch = limitedFetch(flipSizes, 10);
  const flipping = openAiEmbedder({ baseURL: "https://dashscope.example/compatible-mode/v1", model: "text-embedding-v4", key: async () => "k", fetchImpl: async (url, init) => {
    const input = JSON.parse(init.body).input;
    if (flipped) {
      flipSizes.push(input.length);
      return new Response(JSON.stringify({ error: { code: "Arrearage", message: "Access denied, please make sure your account is in good standing." } }), { status: 400 });
    }
    const res = await flipFetch(url, init);
    if (res.ok && ++flipOk === 2) flipped = true;
    return res;
  } });
  let flipErr = "";
  try { await flipping.embed(texts(30)); } catch (err) { flipErr = String(err); }
  flipped = false;
  flipOk = -1000;
  const flipBack = await flipping.embed(texts(30));
  check("openai: an endpoint that starts refusing everything part way through a call ends the call with that error (no input taken for refused on its own), and once it takes text again all come back",
    /HTTP 400/.test(flipErr) && /Arrearage/.test(flipErr) && flipBack.length === 30 && flipBack.every((v, i) => v !== undefined && v[0] === i + 1),
    `${flipErr.slice(0, 80)} | ${flipSizes.join()}`);
  // A query alone, refused on its own: a hole (the search says so; see the index below).
  const loneSizes = [];
  const lone = await openAiEmbedder({ baseURL: "https://x", model: "m", key: async () => "k", fetchImpl: async (_url, init) => {
    const input = JSON.parse(init.body).input;
    loneSizes.push(input.length);
    if (input.includes("t0")) return new Response("{\"error\":{\"message\":\"refused\"}}", { status: 400 });
    return Response.json({ data: input.map((_t, index) => ({ index, embedding: [1] })) });
  } }).embed(texts(1));
  check("openai: one input alone, refused while the probe goes through, is a hole", lone.length === 1 && lone[0] === undefined && loneSizes.join() === "1,1", loneSizes.join());
  const busySizes = [];
  let busy = "";
  try {
    await openAiEmbedder({ baseURL: "https://x", model: "m", key: async () => "k", fetchImpl: async (_url, init) => {
      busySizes.push(JSON.parse(init.body).input.length);
      return new Response("rate limited", { status: 429 });
    } }).embed(texts(20));
  } catch (err) { busy = String(err); }
  check("openai: other refusals (429 here) are the error at once, not split", /HTTP 429/.test(busy) && busySizes.join() === "20", busySizes.join());
  const stopSizes = [];
  const stop = new AbortController();
  let stopped = "";
  try {
    await openAiEmbedder({ baseURL: "https://x", model: "m", key: async () => "k", fetchImpl: async (_url, init) => {
      stopSizes.push(JSON.parse(init.body).input.length);
      stop.abort();
      return new Response("{\"error\":{\"message\":\"too many\"}}", { status: 400 });
    } }).embed(texts(8), stop.signal);
  } catch (err) { stopped = String(err); }
  check("openai: a round stopped meanwhile is not split and sent again", /HTTP 400/.test(stopped) && stopSizes.join() === "8", stopSizes.join());
}

// ------------------------------------------------------- ids are never reused, and the epoch
{
  const dir = join(STATE, "ledger-identity");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "chat-ledger.jsonl");
  const stateFile = join(dir, "chat-ledger.state.json");
  const a = new ChatLedger(file);
  const epoch = a.epoch;
  check("epoch: a fresh ledger gets a random epoch, kept in chat-ledger.state.json (0600)",
    typeof epoch === "string" && epoch.length >= 16 && existsSync(stateFile) && (statSync(stateFile).mode & 0o777) === 0o600
      && JSON.parse(readFileSync(stateFile, "utf-8")).epoch === epoch && new ChatLedger(join(dir, "other.jsonl")).epoch !== epoch);
  a.append({ from: "me", kind: "text", text: "一", time: 1, ch: "wechat" });
  a.append({ from: "me", kind: "text", text: "二", time: 2, ch: "wechat" });
  check("epoch: the same across a restart", new ChatLedger(file).epoch === epoch);

  // A write that fails (the ledger path is taken by a folder): the id is still used up.
  rmSync(file, { force: true });
  mkdirSync(file);
  const failing = new ChatLedger(file);
  const lost = failing.append({ from: "me", kind: "text", text: "没写进去", time: 3, ch: "wechat" });
  rmSync(file, { recursive: true, force: true });
  const after = new ChatLedger(file);
  const next = after.append({ from: "me", kind: "text", text: "后来的", time: 4, ch: "wechat" });
  check("ids: one whose line never reached the disk is not given out again",
    lost.id === 3 && after.lastId >= 3 && next.id === 4 && after.epoch === epoch, `lost #${lost.id}, next #${next.id}`);

  // The jsonl file deleted, the state kept: the ids go on, the epoch stays.
  rmSync(file, { force: true });
  const kept = new ChatLedger(file);
  check("ids: deleting chat-ledger.jsonl does not start the count again (same epoch)",
    kept.lastId === 4 && kept.append({ from: "me", kind: "text", text: "删了之后", time: 5, ch: "wechat" }).id === 5 && kept.epoch === epoch);

  // Both gone: a fresh ledger, a new epoch, ids from 1.
  rmSync(file, { force: true });
  rmSync(stateFile, { force: true });
  const fresh = new ChatLedger(file);
  check("epoch: with neither the file nor the state, a new epoch and ids from 1",
    fresh.epoch !== epoch && fresh.append({ from: "me", kind: "text", text: "重新开始", time: 6, ch: "wechat" }).id === 1);

  // The state lost, the file kept: the ids go on from the file, under a new epoch.
  rmSync(stateFile, { force: true });
  const orphan = new ChatLedger(file);
  check("epoch: a ledger whose state is gone keeps its ids and gets a new epoch (clients re-read)",
    orphan.lastId === 1 && orphan.epoch !== fresh.epoch && existsSync(stateFile));

  // Half an emoji (a lone UTF-16 surrogate) never reaches a client.
  const odd = new ChatLedger(join(dir, "surrogates.jsonl"));
  const broken = odd.append({ from: "me", kind: "file", text: "a\ud83db", quote: "\udc00引用", time: 7, ch: "wechat", file: { name: "x\ud83d.pdf", size: "1 KB" } });
  const raw = parseLedgerLine('{"id":9,"from":"me","kind":"text","text":"c\\ud83dd","time":1,"ch":"wechat"}');
  check("text: lone surrogates in text, quote and file name become U+FFFD, written and read back",
    isWellFormed(broken.text) && isWellFormed(broken.quote) && isWellFormed(broken.file.name) && broken.text === "a\ufffdb"
      && isWellFormed(raw?.text) && new ChatLedger(join(dir, "surrogates.jsonl")).entries().every((e) => isWellFormed(e.text)),
    JSON.stringify(broken));
  const cut = oneSentence("😀".repeat(70), 60);
  check("text: a summary is cut on code points, never in the middle of an emoji", isWellFormed(cut) && [...cut].length === 60, cut);
}

// --------------------------------------------------------------- rotation
{
  const dir = join(STATE, "ledger-rotation");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "chat-ledger.jsonl");
  const r = new ChatLedger(file, { maxBytes: 600 });
  for (let i = 1; i <= 20; i++) r.append({ from: i % 2 ? "me" : BOT_FROM, kind: "text", text: `第 ${i} 条，凑一点长度`, time: i, ch: "wechat" });
  const live = readFileSync(file, "utf-8");
  const old = existsSync(`${file}.1`) ? readFileSync(`${file}.1`, "utf-8") : "";
  const idAt = (text, pick) => { try { return JSON.parse(pick(text.trim().split("\n"))).id; } catch { return NaN; } };
  const lastOf = (text) => idAt(text, (lines) => lines.at(-1));
  const firstOf = (text) => idAt(text, (lines) => lines[0]);
  check("rotation: past the size the live file moves to .1 and a new one begins",
    existsSync(`${file}.1`) && Buffer.byteLength(live) <= 600 && !existsSync(`${file}.0`), `${Buffer.byteLength(live)} bytes live`);
  check("rotation: .1 holds the entries just before the live file's", lastOf(old) + 1 === firstOf(live) && lastOf(live) === 20);
  check("rotation: .1 is 0600 too", existsSync(`${file}.1`) && (statSync(`${file}.1`).mode & 0o777) === 0o600);
  check("rotation: memory keeps every id in order across rotations",
    r.entries().map((e) => e.id).join(",") === Array.from({ length: 20 }, (_, i) => i + 1).join(","));
  check("rotation: a reload continues the ids", new ChatLedger(file, { maxBytes: 600 }).lastId === 20);

  // Cut off half way: the live file was moved to .0 and never onto .1.
  renameSync(file, `${file}.0`);
  const before = readFileSync(`${file}.0`, "utf-8");
  const resumed = new ChatLedger(file, { maxBytes: 600 });
  check("rotation: an interrupted rotation is finished on load (.0 → .1)",
    resumed.lastId === 20 && !existsSync(`${file}.0`) && readFileSync(`${file}.1`, "utf-8") === before);
  const next = resumed.append({ from: "me", kind: "text", text: "后来的", time: 21, ch: "wechat" });
  check("rotation: …and the ids go on from it", next.id === 21 && new ChatLedger(file).lastId === 21);
}

// ------------------------------------------------------------ entry builders
{
  const { recordQuoteMessage } = await import(lib("quote-history.js"));
  recordQuoteMessage({ msgId: "998877", text: "之前那条", time: Date.now() });
  const msg = {
    from_user_id: OWNER,
    create_time_ms: 1_763_000_000_000,
    item_list: [
      { type: 1, text_item: { text: "这个呢" }, ref_msg: { title: "明天下午三点开会", message_item: { type: 1, text_item: { text: "明天下午三点开会" } } } },
      { type: 1, text_item: { text: "看图" }, ref_msg: { message_item: { type: 2 } } },
      { type: 1, text_item: { text: "那条" }, ref_msg: { message_item: { msg_id: "998877" } } },
      { type: 2, image_item: { mid_size: 1234 } },
      { type: 3, voice_item: { text: "去北京。", playtime: 3400 } },
      { type: 4, file_item: { file_name: "报告.pdf", len: "24576" } },
      { type: 5, video_item: { video_size: 3_500_000 } },
      { type: 11 },
      { type: 1, text_item: { text: "   " } },
    ],
  };
  const r = receivedEntries(msg);
  check("inbound: text, with the quote WeChat gives (summary and text, said once)",
    r[0].from === "me" && r[0].ch === "wechat" && r[0].kind === "text" && r[0].text === "这个呢" && r[0].quote === "明天下午三点开会"
      && r[0].time === 1_763_000_000_000, JSON.stringify(r[0]));
  check("inbound: a quoted photo reads [图片]; with nothing but an id, this machine's quote history fills in",
    r[1].quote === "[图片]" && r[2].quote === "之前那条", `${r[1].quote} / ${r[2].quote}`);
  check("inbound: photo", r[3].kind === "photo" && r[3].file === undefined && r[3].text === undefined);
  check("inbound: voice carries WeChat's transcript and its length in seconds",
    r[4].kind === "voice" && r[4].text === "去北京。" && r[4].dur === 3, JSON.stringify(r[4]));
  check("inbound: file with its name and a human size",
    r[5].kind === "file" && r[5].file.name === "报告.pdf" && r[5].file.size === "24 KB", JSON.stringify(r[5]));
  check("inbound: a video counts as a file (the client knows four kinds)", r[6].kind === "file" && r[6].file.size === "3.3 MB", JSON.stringify(r[6]));
  check("inbound: unknown items and blank texts are left out", r.length === 7);

  const body = (item, to = OWNER) => ({ msg: { to_user_id: to, item_list: [item] } });
  const t = sentEntries(body({ type: 1, text_item: { text: "好的" } }))[0];
  check("outbound: text from the bot on wechat", t.from === BOT_FROM && t.ch === "wechat" && t.kind === "text" && t.text === "好的");
  const p = sentEntries(body({ type: 2, image_item: {} }), { name: "IMG_2033.JPG", bytes: 412_000 })[0];
  check("outbound: a photo carries the file's own name when the upload labelled it",
    p.kind === "photo" && p.file.name === "IMG_2033.JPG" && p.file.size === "402 KB", JSON.stringify(p));
  check("outbound: an unlabelled photo has no file", sentEntries(body({ type: 2, image_item: {} }))[0].file === undefined);
  const f = sentEntries(body({ type: 4, file_item: { file_name: "clawbot-send-1-q80.jpg", len: "2048" } }), { name: "原图.heic", bytes: 2048 })[0];
  check("outbound: a file goes by the label's name, not the upload copy's", f.kind === "file" && f.file.name === "原图.heic" && f.file.size === "2 KB");
  check("human sizes", humanSize(0) === "0 B" && humanSize(1023) === "1023 B" && humanSize(24 * 1024) === "24 KB"
    && humanSize(2.3 * 1024 * 1024) === "2.3 MB" && humanSize(12 * 1024 * 1024) === "12 MB" && humanSize(undefined) === undefined);
}

// --------------------------------------------------- the owner's chat only
{
  const hub = new PetHub(new ChatLedger(join(STATE, "owner-only.jsonl")));
  let owner = OWNER;
  const release = hub.attach({ owner: () => owner, running: () => false });
  const text = (t) => ({ from_user_id: OWNER, item_list: [{ type: 1, text_item: { text: t } }] });
  const sent = (to, t) => ({ msg: { to_user_id: to, item_list: [{ type: 1, text_item: { text: t } }] } });
  hub.noteReceived(OWNER, text("我的"));
  hub.noteReceived("OWNER@IM.WECHAT", text("大小写不同"));
  hub.noteReceived(FRIEND, text("别人的"));
  hub.noteSent(sent(FRIEND, "回别人"));
  hub.noteSent(sent(OWNER, "回机主"));
  check("owner only: the owner's messages and replies to the owner go in; another allowed sender's do not",
    hub.ledger.entries().map((e) => `${e.from}:${e.text}`).join("|") === `me:我的|me:大小写不同|${BOT_FROM}:回机主`,
    hub.ledger.entries().map((e) => `${e.from}:${e.text}`).join("|"));
  owner = undefined; // the listener restarting: no account for a moment
  hub.noteSent(sent(OWNER, "重启时发完的"));
  check("owner only: a send that finishes while the listener restarts still counts (owner remembered)",
    hub.ledger.entries().at(-1)?.text === "重启时发完的");
  release();
  const fresh = new PetHub(new ChatLedger(join(STATE, "no-owner.jsonl")));
  fresh.noteSent(sent(OWNER, "x"));
  fresh.noteReceived(OWNER, text("x"));
  check("owner only: with no owner known, nothing is recorded", fresh.ledger.entries().length === 0);
}

// ------------------------------------------- a fake iLink server for the send path
const ilink = { windowClosed: false, requests: [], messageId: 7_000 };
const ilinkServer = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const path = new URL(req.url, "http://x").pathname;
    const body = Buffer.concat(chunks).toString("utf-8");
    ilink.requests.push({ path, body });
    const reply = (obj, headers = {}) => { res.writeHead(200, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(obj)); };
    if (path === "/ilink/bot/sendmessage") return reply(ilink.windowClosed ? { ret: -2, errmsg: "prepare failed" } : { ret: 0, message_id: ++ilink.messageId });
    if (path === "/ilink/bot/getuploadurl") return reply({ upload_full_url: `${ilink.base}/cdn/upload` });
    if (path === "/cdn/upload") { res.writeHead(200, { "x-encrypted-param": "enc-1" }); return res.end(); }
    return reply({ ret: 0 });
  });
});
await new Promise((resolve) => ilinkServer.listen(0, "127.0.0.1", resolve));
ilink.base = `http://127.0.0.1:${ilinkServer.address().port}`;
const { sendMessageWeixin } = await import(lib("ilink/messaging/send.js"));
const sendTo = (to, text) => sendMessageWeixin({ to, text, opts: { baseUrl: ilink.base, token: "test-token", contextToken: "ctx", timeoutMs: 5_000 } });

/** A cordis-like context for startPetBridge: its own fake web server, and the listeners it registers. */
function fakePetContext() {
  const routes = new Map();
  const disposers = [];
  const listeners = new Map();
  delete globalThis[ROUTE_SLOT]; // each section registers its own routes
  return {
    routes, disposers, listeners,
    ctx: {
      inject: (_names, cb) => cb({
        webServer: {
          register(route) {
            if (routes.has(route.path)) throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`);
            routes.set(route.path, route);
            return () => routes.delete(route.path);
          },
        },
        effect: (fn) => { disposers.push(fn()); },
      }),
      on: (name, cb) => { listeners.set(name, [...(listeners.get(name) ?? []), cb]); return () => {}; },
    },
    emit: (name, ...args) => { for (const cb of listeners.get(name) ?? []) cb(...args); },
  };
}

// ------------- 「桌宠连接」 off (the default): the 微信 Bot page and its ledger work, the pet apps are refused
{
  check("opt-in: petBridge is off by default", DEFAULT_CONFIG.petBridge === false);
  const config = { petBridge: false, sessionId: "sim-wechat" };
  const ledgerFile = join(STATE, "optin.jsonl");
  const hub = new PetHub(new ChatLedger(ledgerFile));
  const env = fakePetContext();
  const pet = startPetBridge(env.ctx, {
    config, hub, owner: () => OWNER, running: () => undefined, isCurrent: () => true, deliver: async () => ({ delivered: "followup" }),
  });
  const tokenFile = join(STATE, "pet-token");
  rmSync(tokenFile, { force: true });
  await sendTo(OWNER, "关着时发的");
  const router = new InboundRouter({
    config: { allowFrom: [] }, account: { accountId: "acc", userId: OWNER, cdnBaseUrl: "http://127.0.0.1:9" },
    bridge: { enqueueMessage: async () => {}, noteIncoming: () => {}, lookupQuoteByTime: () => null }, pending: new PendingRegistry(), sendText: async () => {},
  });
  await router.handle({ from_user_id: OWNER, item_list: [{ type: 1, text_item: { text: "关着时收的" } }] });
  env.emit("session/event", { id: "sim-wechat" }, { type: "turn/start", data: { turn: 1 } });
  // The host's sign-in check stands in for the browser's: a request with this header is the signed-in page.
  const routeSlot = globalThis[ROUTE_SLOT];
  if (routeSlot !== undefined) routeSlot.deps.signedIn = (req) => req.headers["x-test-signed-in"] === "yes";
  const server = createServer((req, res) => {
    const route = env.routes.get(new URL(req.url, "http://x").pathname);
    if (route === undefined) { res.writeHead(404); res.end(); return; }
    Promise.resolve(route.handler(req, res)).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const at = `http://127.0.0.1:${server.address().port}`;
  const get = async (path, init = {}) => {
    const res = await fetch(at + path, { ...init, signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
    return res === undefined ? { status: -1 } : { status: res.status, json: await res.json().catch(() => undefined) };
  };
  check("off: the chat ledger records anyway (the 微信 Bot page is built in), 0600",
    hub.ledger.entries().map((e) => e.text).join("|") === "关着时发的|关着时收的" && existsSync(ledgerFile)
      && (statSync(ledgerFile).mode & 0o777) === 0o600, hub.ledger.entries().map((e) => e.text).join("|"));
  check("off: the bot's turn is tracked (the page shows 正在输入)", hub.status().state === "thinking");
  const page = { "x-test-signed-in": "yes" };
  const webHistory = await get(`${PET_ROUTES.history}?limit=5`, { headers: page });
  const webSend = await get(PET_ROUTES.send, { method: "POST", headers: { ...page, "content-type": "application/json" }, body: JSON.stringify({ text: "网页上打的" }) });
  check("off: the signed-in page reads the chat and sends, without any token",
    webHistory.status === 200 && webHistory.json?.messages?.map((e) => e.text).join("|") === "关着时发的|关着时收的"
      && webSend.status === 200 && webSend.json?.ok === true && hub.ledger.entries().at(-1)?.text === "网页上打的",
    `${webHistory.status} ${webSend.status} ${JSON.stringify(webSend.json)?.slice(0, 120)}`);
  const off = await Promise.all([PET_ROUTES.history, PET_ROUTES.status, PET_ROUTES.events].map((p) => get(p))
    .concat(get(PET_ROUTES.send, { method: "POST", body: JSON.stringify({ text: "hi" }) }),
      get(PET_ROUTES.status, { headers: { authorization: `Bearer ${"a".repeat(64)}` } })));
  check("off: a pet app (no sign-in, with or without a token) gets 403 disabled, and no token is made",
    off.every((r) => r.status === 403 && r.json?.error === "disabled") && !existsSync(tokenFile), off.map((r) => r.status).join());

  config.petBridge = true;
  pet.switched();
  check("switched on: the token is made (0600)", existsSync(tokenFile) && (statSync(tokenFile).mode & 0o777) === 0o600);
  await sendTo(OWNER, "开着时发的");
  await router.handle({ from_user_id: OWNER, item_list: [{ type: 1, text_item: { text: "开着时收的" } }] });
  env.emit("session/event", { id: "sim-wechat" }, { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
  env.emit("session/event", { id: "sim-wechat" }, { type: "turn/start", data: { turn: 2 } });
  const petAuth = { authorization: `Bearer ${readFileSync(tokenFile, "utf-8").trim()}` };
  check("switched on: the ledger goes on as before, and a pet app with the token gets in",
    hub.ledger.entries().map((e) => e.text).slice(-2).join("|") === "开着时发的|开着时收的" && hub.status().state === "thinking"
      && (await get(PET_ROUTES.status, { headers: petAuth })).status === 200,
    hub.ledger.entries().map((e) => e.text).join("|"));
  // Off again: the pet app's stream ends, the page's stays.
  const openStreamOf = (headers) => new Promise((resolve) => {
    const ctl = new AbortController();
    const out = { status: 0, text: "", ended: false, ctl };
    fetch(at + PET_ROUTES.events, { headers, signal: ctl.signal }).then(async (res) => {
      out.status = res.status;
      const reader = res.body.getReader();
      resolve(out);
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        out.text += new TextDecoder().decode(value);
      }
      out.ended = true;
    }).catch(() => { out.ended = true; resolve(out); });
  });
  const petStream = await openStreamOf(petAuth);
  const pageStream = await openStreamOf(page);
  await sleep(100);
  config.petBridge = false;
  pet.switched();
  await sleep(200);
  check("switched off: the pet app's open stream ends at once, the page's stays open",
    petStream.status === 200 && petStream.ended && pageStream.status === 200 && !pageStream.ended,
    `${petStream.status}/${petStream.ended} ${pageStream.status}/${pageStream.ended}`);
  await sendTo(OWNER, "又关了发的");
  await sleep(100);
  check("switched off: the page's stream still gets new messages; the pet app gets 403 again",
    pageStream.text.includes("又关了发的") && (await get(PET_ROUTES.status, { headers: petAuth })).status === 403);
  pageStream.ctl.abort();
  env.emit("session/event", { id: "sim-wechat" }, { type: "turn/end", data: { turn: 2, reason: { kind: "completed" } } });
  pet.release();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

// ------------------------------------- every outbound path, at the one delivery point
{
  const hub = new PetHub(new ChatLedger(join(STATE, "tap.jsonl")));
  hub.attach({ owner: () => OWNER });
  const offTap = setDeliveryListener({ sent: (b, l) => { hub.noteSent(b, l); }, received: (s, m) => { hub.noteReceived(s, m); } });
  const count = () => hub.ledger.entries().length;

  await sendTo(OWNER, "到家了吗");
  check("tap: a text the server accepted for the owner is recorded",
    count() === 1 && hub.ledger.entries()[0]?.text === "到家了吗" && hub.ledger.entries()[0]?.from === BOT_FROM);
  await sendTo(FRIEND, "别人");
  check("tap: one to someone else is not", count() === 1);
  ilink.windowClosed = true;
  let refused = false;
  try { await sendTo(OWNER, "发不出去的"); } catch { refused = true; }
  ilink.windowClosed = false;
  check("tap: one WeChat refused (ret=-2) is not recorded", refused && count() === 1);

  const { uploadFileTo } = await import(lib("tool.js"));
  const account = { configured: true, baseUrl: ilink.base, token: "test-token", cdnBaseUrl: `${ilink.base}/cdn`, userId: OWNER };
  const dir = join(STATE, "files");
  mkdirSync(dir, { recursive: true });
  const pdf = join(dir, "季度报告.pdf");
  writeFileSync(pdf, Buffer.alloc(3 * 1024, 7));
  const up = await uploadFileTo({ config: DEFAULT_CONFIG, account, to: OWNER, contextToken: "ctx", resolved: pdf, bytes: 3 * 1024, caption: "这是报告" });
  const afterFile = hub.ledger.entries().slice(1);
  check("tap: send_wechat_file's upload records its caption, then the file with its name and size",
    up.ok && afterFile.length === 2 && afterFile[0]?.kind === "text" && afterFile[0]?.text === "这是报告"
      && afterFile[1]?.kind === "file" && afterFile[1]?.file?.name === "季度报告.pdf" && afterFile[1]?.file?.size === "3 KB",
    JSON.stringify(afterFile));
  const png = join(dir, "IMG_2033.png");
  writeFileSync(png, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64"));
  const upImg = await uploadFileTo({ config: DEFAULT_CONFIG, account, to: OWNER, contextToken: "ctx", resolved: png, bytes: statSync(png).size });
  const photo = hub.ledger.entries().at(-1);
  check("tap: an image is a photo, named after the file the bot picked",
    upImg.ok && photo?.kind === "photo" && photo?.file?.name === "IMG_2033.png", JSON.stringify(photo));

  const { notifyOwner } = await import(lib("owner-notify.js"));
  const notified = await notifyOwner({ agents: { get: () => undefined } }, {
    config: { sessionId: "sim-wechat" },
    sendText: async (to, text) => { await sendTo(to, text); },
    getAccount: () => account,
  }, { text: "Claude 那边跑完了", source: "Claude" });
  check("tap: a notify (MCP / notify_wechat) to the owner is recorded",
    notified.ok && hub.ledger.entries().at(-1)?.text === "Claude 那边跑完了");
  const noticeBacklog = new Backlog(join(STATE, "notice-backlog.json"));
  await notifyOwner({ agents: { get: () => undefined } }, {
    config: { sessionId: "sim-wechat" },
    sendText: async () => { throw new Error("sendMessage ret=-2 errmsg=prepare failed"); },
    getAccount: () => account, backlog: noticeBacklog,
  }, { text: "x", summary: "😀".repeat(130), source: "Claude" });
  const kept = noticeBacklog.peek(OWNER)[0]?.summary;
  check("text: a kept notification's given summary is cut on code points (no half emoji)",
    isWellFormed(kept) && [...kept].length === 120, String(kept?.length));

  const enqueued = [];
  const router = new InboundRouter({
    config: { allowFrom: [OWNER, FRIEND] },
    account: { accountId: "acc", userId: OWNER, cdnBaseUrl: "http://127.0.0.1:9" },
    bridge: { enqueueMessage: async (...args) => { enqueued.push(args); }, noteIncoming: () => {}, lookupQuoteByTime: () => null },
    pending: new PendingRegistry(),
    sendText: async () => {},
  });
  const before = count();
  await router.handle({ from_user_id: OWNER, create_time_ms: 1_763_000_100_000, item_list: [{ type: 1, text_item: { text: "在吗" } }] });
  await router.handle({ from_user_id: FRIEND, item_list: [{ type: 1, text_item: { text: "我是朋友" } }] });
  await router.handle({ from_user_id: OWNER, item_list: [{ type: 3, voice_item: { text: "到楼下了", playtime: 2100 } }] });
  const inbound = hub.ledger.entries().slice(before);
  check("tap: the owner's inbound messages are recorded as they arrive (text, voice with transcript)",
    inbound.length === 2 && inbound[0]?.text === "在吗" && inbound[0]?.time === 1_763_000_100_000 && inbound[1]?.kind === "voice"
      && inbound[1]?.text === "到楼下了" && inbound[1]?.dur === 2, JSON.stringify(inbound));
  check("tap: …another allowed sender's are not, though they still reach the bot", enqueued.length === 3);

  // A voice message WeChat sent without its transcript: the ledger gets the one made on this machine.
  {
    const heard = new InboundRouter({
      config: { allowFrom: [OWNER] },
      account: { accountId: "acc", userId: OWNER, cdnBaseUrl: "http://127.0.0.1:9" },
      bridge: { enqueueMessage: async () => {}, noteIncoming: () => {}, lookupQuoteByTime: () => null },
      pending: new PendingRegistry(),
      sendText: async () => {},
      transcribeVoice: async () => ({ ok: true, text: "明天下午提醒我交报告", engine: "dictation" }),
    });
    const at = count();
    await heard.handle({ from_user_id: OWNER, item_list: [{ type: 3, voice_item: { playtime: 8200, media: { full_url: "http://127.0.0.1:9/v" } } }] });
    const got = hub.ledger.entries().slice(at);
    check("tap: a voice message transcribed on this machine is recorded with that transcript",
      got.length === 1 && got[0]?.kind === "voice" && got[0]?.text === "明天下午提醒我交报告" && got[0]?.dur === 8, JSON.stringify(got));
    const deaf = new InboundRouter({
      config: { allowFrom: [OWNER] },
      account: { accountId: "acc", userId: OWNER, cdnBaseUrl: "http://127.0.0.1:9" },
      bridge: { enqueueMessage: async () => {}, noteIncoming: () => {}, lookupQuoteByTime: () => null },
      pending: new PendingRegistry(),
      sendText: async () => {},
      transcribeVoice: async () => ({ ok: false, reason: "failed" }),
    });
    const at2 = count();
    await deaf.handle({ from_user_id: OWNER, item_list: [{ type: 3, voice_item: { playtime: 3100 } }] });
    const got2 = hub.ledger.entries().slice(at2);
    check("tap: …and one nobody could transcribe is still recorded, as a voice message without text",
      got2.length === 1 && got2[0]?.kind === "voice" && got2[0]?.text === undefined && got2[0]?.dur === 3, JSON.stringify(got2));
  }

  // One listener per process: a newer instance's replaces the older one's, and the older one's unload cannot clear it.
  const second = new PetHub(new ChatLedger(join(STATE, "tap-2.jsonl")));
  second.attach({ owner: () => OWNER });
  const offSecond = setDeliveryListener({ sent: (b, l) => { second.noteSent(b, l); } });
  const firstCount = count();
  offTap();
  await sendTo(OWNER, "新实例");
  check("tap: a newer listener replaces the older (each message recorded once), and the older one's release leaves it",
    count() === firstCount && second.ledger.entries().map((e) => e.text).join() === "新实例");
  offSecond();
  await sendTo(OWNER, "没人听");
  check("tap: with no listener nothing is recorded", second.ledger.entries().length === 1);
}

// ---------------------------- the bot's side: a fake agent with the host's inbox semantics
const abortableSleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal.aborted) return reject(signal.reason);
  const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
  const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
  signal.addEventListener("abort", onAbort, { once: true });
});
const textOf = (m) => m.content.filter((b) => b.type === "text").map((b) => b.text).join(" ");

/**
 * The host's agent loop, as far as these checks need it (dsh-agent-loop 0.2.x;
 * the same model as HostLikeAgent in regression.mjs): a turn claims the
 * next-step list and one next-turn message (agent/inbox/claimed), and a later
 * step claims before its preparation and step/start (`preStepMs`), writing what
 * it claimed into the history when the step starts; steer goes to the next step,
 * a wake after a cancel opens the next turn, whenIdle follows the driver.
 * Its "model" answers each message it read: a `[电脑消息` one with the real
 * send_desktop_text, a `[微信消息` one through the bridge as send_wechat_text
 * does; `#ask`, `#approve`, `#owner` and `#desk` in a message make it ask the
 * owner, raise an approval, ask through askOwner, or try send_desktop_text.
 */
class PetHostAgent {
  constructor(bridge, sessionId, { thinkMs = 40, recordDelayMs = 5, preStepMs = 0, textOnlyFirstStep = false, tools, relay, emitClaimed, onEvent } = {}) {
    Object.assign(this, { bridge, sessionId, thinkMs, recordDelayMs, preStepMs, textOnlyFirstStep, tools, relay, emitClaimed, onEvent });
    const self = this;
    this.session = { id: sessionId, header: {}, get seq() { return self.seq; } };
    this.turnNo = 0;
    this.seq = 0;
    this.phase = { kind: "idle" };
    this.lists = { "next-turn": [], "next-step": [] };
    this.activityDone = Promise.resolve();
    this.unread = [];
    this.recorded = [];
    this.deliveries = [];
    this.desktopReplies = [];
    this.wechatReplies = [];
    this.asked = [];
    this.approvals = [];
    this.ownerAnswers = [];
    this.deskAttempts = [];
    this.aborts = 0;
    this.failNext = false;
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
  emit(type, data) {
    const event = { type, data, seq: ++this.seq };
    this.bridge.onSessionEvent({ id: this.sessionId }, event);
    this.onEvent?.({ id: this.sessionId }, event);
  }
  followup(m) { this.deliveries.push({ via: "followup", message: m }); this.send(m, "next-turn", true); }
  steer(m) { this.deliveries.push({ via: "steer", message: m }); this.send(m, "next-step", true); }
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
      if (afterAbort) this.phase.wakeRequested = true;
      return;
    }
    const driver = Promise.withResolvers();
    this.activityDone = driver.promise;
    this.phase = { kind: "running", abort: new AbortController(), wakeRequested: false };
    this.kick().then(driver.resolve, driver.reject);
  }
  async whenIdle() { let a; do await (a = this.activityDone); while (a !== this.activityDone); }
  async kick() {
    try { while (await this.turn()); } catch { /* contained, like the host */ } finally {
      const { wakeRequested } = this.phase;
      this.phase = { kind: "idle" };
      if (wakeRequested && this.hasPending) this.wakeDriver();
    }
  }
  claim(withTurn, turn) {
    const claimed = [...this.lists["next-step"].splice(0), ...(withTurn ? this.lists["next-turn"].splice(0, 1) : [])];
    for (const message of claimed) this.emitClaimed?.({ agent: { id: this.sessionId }, message, turn });
    return claimed;
  }
  async turn() {
    const phase = this.phase;
    const { signal } = phase.abort;
    signal.throwIfAborted();
    const turnNo = ++this.turnNo;
    this.emit("turn/start", { turn: turnNo });
    let claimed = this.claim(true, turnNo);
    let step = 0;
    try {
      while (true) {
        step += 1;
        if (step > 1) await abortableSleep(this.preStepMs, signal); // preparing the step it already claimed for
        this.emit("step/start", { turn: turnNo, step });
        await abortableSleep(this.recordDelayMs, signal);
        for (const m of claimed) { this.recorded.push({ turn: turnNo, text: textOf(m) }); this.unread.push(m); this.emit("user/message", m); }
        await abortableSleep(this.thinkMs, signal);
        if (this.failNext) { this.failNext = false; throw new Error("rate limited"); }
        // A plain-text first step: no tool call, nothing answered; the turn goes on only for steered input.
        if (!(step === 1 && this.textOnlyFirstStep)) for (const m of this.unread.splice(0)) await this.answer(m, signal);
        if (this.lists["next-step"].length === 0) break;
        claimed = this.claim(false, turnNo);
      }
    } catch (error) {
      if (signal.aborted) this.aborts += 1;
      this.emit("turn/end", {
        turn: turnNo,
        reason: signal.aborted ? { kind: "aborted", reason: { kind: "hook", reason: "test" } } : { kind: "error", error: { code: "RATE_LIMIT", message: String(error) } },
      });
      throw error;
    }
    this.emit("turn/end", { turn: turnNo, reason: { kind: "completed" } });
    if (!this.hasPending) return false;
    phase.abort = new AbortController();
    phase.wakeRequested = false;
    return true;
  }
  async call(name, args, signal) {
    this.emit("tool/call", { name });
    try {
      return await this.tools.get(name)?.execute(args, { signal });
    } finally {
      this.emit("tool/result", {});
    }
  }
  async answer(m, signal) {
    const text = textOf(m);
    const mark = /^\[(电脑|微信)消息 [^\]]*\] /.exec(text);
    const body = mark === null ? text : text.slice(mark[0].length).split("\n")[0];
    let note = "";
    if (body.includes("#ask")) {
      const asked = await this.call("ask_user_question", { question: "要几点？" }, signal);
      this.asked.push(asked);
      note = `（答：${asked?.answer ?? "无"}）`;
    }
    if (body.includes("#approve")) {
      const outcome = await this.relay.answer({ agent: { id: this.sessionId }, toolName: "bash", reason: "删临时文件", signal }, async () => "allowed-once");
      this.approvals.push(outcome);
      note = `（审批：${outcome}）`;
    }
    if (body.includes("#owner")) {
      const answer = await this.bridge.askOwner("要删掉吗？", 3_000, signal);
      this.ownerAnswers.push(answer);
      note = `（${answer.status}${answer.reply ? `：${answer.reply}` : ""}）`;
    }
    if (body.includes("#codex")) {
      // A question that is not the turn's own: index.ts sends Codex's this way (desktop: false).
      const answer = await this.bridge.askOwner("Codex 问：继续吗？", 3_000, signal, { desktop: false });
      this.ownerAnswers.push(answer);
      note = `（${answer.status}${answer.reply ? `：${answer.reply}` : ""}）`;
    }
    if (body.includes("#desk")) this.deskAttempts.push(await this.call("send_desktop_text", { text: "我在桌宠上答" }, signal));
    if (mark?.[1] === "电脑") {
      this.desktopReplies.push(await this.call("send_desktop_text", { text: `收到：${body}${note}` }, signal));
    } else if (mark?.[1] === "微信") {
      this.emit("tool/call", { name: "send_wechat_text" });
      const to = this.bridge.activeSender ?? OWNER; // how send_wechat_text addresses it
      this.bridge.sendTextTo(to, `回复：${body}${note}`);
      this.bridge.noteAnswered();
      this.wechatReplies.push({ to, text: body, turn: this.turnNo });
      this.emit("tool/result", {});
    }
  }
}

/** A real WechatBridge on a PetHostAgent, its tools registered the way ensureAgent does. */
function setupBot({ name, petBridge = true, thinkMs = 40, recordDelayMs = 5, preStepMs = 0, textOnlyFirstStep = false, sendText, pending = new PendingRegistry() } = {}) {
  const hub = new PetHub(new ChatLedger(join(STATE, `${name}.jsonl`)));
  const config = { ...DEFAULT_CONFIG, sessionId: "sim-wechat", autoMemory: false, idleCompaction: false, petBridge, allowFrom: [OWNER, FRIEND] };
  let agent;
  hub.attach({ owner: () => OWNER, running: () => agent?.status === "running" });
  const listeners = new Map();
  const wechatSent = [];
  const bridge = new WechatBridge({
    agents: { get: () => agent },
    get: () => undefined, // no host services (agentDefaultModel, llm…): a reminder turn reads them
    on: (event, cb) => { listeners.set(event, cb); return () => listeners.delete(event); },
  }, config, sendText ?? (async (to, text) => { wechatSent.push({ to, text }); }), {
    getAccount: () => ({ configured: true, userId: OWNER }), // no token: no 「正在输入」 traffic
    getContextToken: () => "",
    pending,
    backlog: new Backlog(join(STATE, `${name}-backlog.json`)),
    petHub: hub,
  });
  const tools = new Map();
  const agentCtx = {
    tools: {
      register: (t) => { tools.set(t.name, t); return () => tools.delete(t.name); },
      restrict: () => () => {},
    },
    on: () => () => {},
  };
  bridge.ensureTools(agentCtx);
  const relay = new ApprovalRelay({ config, getBridge: () => bridge, pending, sendText: async (to, text) => { wechatSent.push({ to, text }); } });
  agent = new PetHostAgent(bridge, "sim-wechat", {
    thinkMs, recordDelayMs, preStepMs, textOnlyFirstStep, tools, relay,
    emitClaimed: (payload) => listeners.get("agent/inbox/claimed")?.(payload),
    onEvent: (s, e) => hub.onSessionEvent("sim-wechat", s, e),
  });
  bridge.ensureAgent = async () => agent;
  const settle = async () => {
    for (let i = 0; i < 400; i++) {
      await sleep(10);
      if (agent.phase.kind === "idle" && bridge.worker === null) return;
    }
  };
  const desk = (text) => bridge.deliverDesktop(text);
  const deskTurn = () => {
    // What a turn that read a desktop message looks like to the bridge.
    bridge.onSessionEvent({ id: "sim-wechat" }, { type: "turn/start", data: { turn: 99 }, seq: 0 });
    bridge.onSessionEvent({ id: "sim-wechat" }, { type: "user/message", data: { id: "d-1", source: { kind: DESKTOP_SOURCE }, content: [{ type: "text", text: desktopMessageText("在吗") }] }, seq: 0 });
  };
  return { hub, bridge, agent, tools, settle, pending, config, wechatSent, relay, desk, deskTurn };
}

// ------------------------------------------------------------ send_desktop_text
{
  const off = setupBot({ name: "tool-off", petBridge: false });
  check("「桌宠连接」 off: send_desktop_text and search_chat_history are there anyway (the 微信 Bot page is built in)",
    off.tools.has("send_desktop_text") && off.tools.has("send_wechat_text") && off.tools.has("search_chat_history"));
  await within(off.bridge.dispose(), 3_000);

  const { hub, bridge, tools, config, deskTurn } = setupBot({ name: "desktop-tool" });
  check("on: send_desktop_text is registered on the bot's agent beside send_wechat_text",
    tools.has("send_desktop_text") && tools.has("send_wechat_text"));
  // A stand-in when it is missing (a broken build), so the checks below fail instead of crashing the suite.
  const tool = tools.get("send_desktop_text")
    ?? { parameters: {}, output: { render: () => [{ text: "" }] }, execute: async () => ({ ok: false, message: "not registered" }) };
  const outside = await tool.execute({ text: "没人问我" }, {});
  check("send_desktop_text refuses outside a desktop turn (a reminder or a WeChat message), pointing to send_wechat_text",
    !outside.ok && /send_wechat_text/.test(outside.message) && hub.ledger.entries().length === 0, outside.message);
  deskTurn();
  const ok = await tool.execute({ text: "  在呢，刚看完邮件  " }, {});
  const entry = hub.ledger.entries().at(-1);
  check("send_desktop_text writes a desktop reply into the ledger and confirms in Chinese",
    ok.ok === true && entry?.from === BOT_FROM && entry.ch === "desktop" && entry.kind === "text" && entry.text === "在呢，刚看完邮件"
      && /已发到电脑上/.test(tool.output.render({}, ok)[0].text), JSON.stringify({ ok, entry }));
  const n = hub.ledger.entries().length;
  const empty = await tool.execute({ text: "   " }, {});
  const blank = await tool.execute({ text: "" }, {});
  let missingRefused = false;
  try { await tool.execute({}, {}); } catch { missingRefused = true; }
  check("send_desktop_text refuses an empty message and writes nothing (a missing one never reaches it)",
    !empty.ok && !blank.ok && missingRefused && hub.ledger.entries().length === n);
  const stopped = new AbortController();
  stopped.abort();
  const late = await tool.execute({ text: "停了还发" }, { signal: stopped.signal });
  check("send_desktop_text writes nothing once the turn has been stopped", !late.ok && hub.ledger.entries().length === n);
  check("send_desktop_text has one required parameter and no optional one a model could fill with \"\"",
    Object.keys(tool.parameters?.properties ?? {}).join() === "text" && (tool.parameters?.required ?? []).join() === "text",
    JSON.stringify(tool.parameters));
  const smiled = await tool.execute({ text: "好的😊" }, {});
  check("send_desktop_text follows the emoji setting, as WeChat does", smiled.ok && hub.ledger.entries().at(-1)?.text === "好的",
    hub.ledger.entries().at(-1)?.text);
  config.petBridge = false;
  const switchedOff = await tool.execute({ text: "关了也回" }, {});
  config.petBridge = true;
  check("send_desktop_text still answers with 「桌宠连接」 off (it only lets the pet apps in)",
    switchedOff.ok === true && hub.ledger.entries().at(-1)?.text === "关了也回", JSON.stringify(switchedOff));
  await within(bridge.dispose(), 3_000);
  check("…and the bridge takes it back with the WeChat tools when it is disposed", !tools.has("send_desktop_text") && !tools.has("send_wechat_text"));
}

// ------------------------------------------------- the routes, over real HTTP
const env = fakePetContext();
// DSH 0.3 hands a signed-in browser's route its Peer, whose signal aborts when that sign-in ends: x-test-peer names one.
const testPeers = new Map();
const httpServer = createServer((req, res) => {
  const route = env.routes.get(new URL(req.url, "http://x").pathname);
  if (route === undefined) { res.writeHead(404); res.end(); return; }
  const peer = testPeers.get(req.headers["x-test-peer"]);
  Promise.resolve(peer === undefined ? route.handler(req, res) : route.handler(req, res, peer)).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
});
await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${httpServer.address().port}`;
const tokenFile = join(STATE, "pet-token");
rmSync(tokenFile, { force: true });

const bot = setupBot({ name: "routes", thinkMs: 300 });
const routeConfig = { petBridge: true, sessionId: "sim-wechat" };
const routeDeps = { config: routeConfig, hub: bot.hub, deliver: (text, extra) => bot.bridge.deliverDesktop(text, extra), pingMs: 60 };
// Token trouble never throws out of registration (it used to mint here and could take apply() down).
mkdirSync(tokenFile, { recursive: true });
let threw = false;
try { registerPetRoutes(env.ctx, routeDeps); } catch { threw = true; }
const tokenless = await fetch(base + PET_ROUTES.status, { headers: { authorization: "Bearer x" }, signal: AbortSignal.timeout(5_000) })
  .then(async (r) => ({ status: r.status, json: await r.json() })).catch(() => ({ status: -1 }));
check("token: registering never throws, and with no usable token every request answers 503 no token",
  !threw && tokenless.status === 503 && tokenless.json?.error === "no token", JSON.stringify(tokenless));
rmSync(tokenFile, { recursive: true });
const token = ensurePetToken();
let auth = { authorization: `Bearer ${token}` };
// Every request has a deadline: a broken route (an event stream where JSON was due) fails a check instead of hanging the suite.
const call = async (path, { method = "GET", body, headers = auth } = {}) => {
  try {
    const res = await fetch(base + path, {
      method, body, signal: AbortSignal.timeout(5_000),
      headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: res.status, type: res.headers.get("content-type") ?? "", json, text };
  } catch (err) {
    return { status: -1, type: "", json: undefined, text: String(err) };
  }
};
const send = (text, extra = {}) => call(PET_ROUTES.send, { method: "POST", body: JSON.stringify({ text, ...extra }) });

{
  check("routes: the nine pet routes are registered (board since the inbox)", Object.values(PET_ROUTES).length === 9 && Object.values(PET_ROUTES).every((p) => env.routes.has(p)));
  check("routes: the token in <state>/pet-token is 0600, 64 hex",
    /^[0-9a-f]{64}$/.test(token) && (statSync(tokenFile).mode & 0o777) === 0o600 && ensurePetToken() === token);

  const noAuth = await call(PET_ROUTES.status, { headers: {} });
  const badAuth = await call(PET_ROUTES.history, { headers: { authorization: `Bearer ${"0".repeat(64)}` } });
  const badSend = await call(PET_ROUTES.send, { method: "POST", body: JSON.stringify({ text: "hi" }), headers: { authorization: "Bearer nope" } });
  check("routes: no token or a wrong one → 401 JSON, nothing delivered",
    noAuth.status === 401 && badAuth.status === 401 && badSend.status === 401 && noAuth.json?.error === "unauthorized"
      && /application\/json/.test(noAuth.type) && bot.agent.deliveries.length === 0);

  // The 微信 Bot page in the DSH web UI: a browser signed in to DSH (the host's own check) needs no pet token.
  const signedInHeaders = { "x-test-signed-in": "yes" };
  routeDeps.signedIn = (req) => req.headers["x-test-signed-in"] === "yes";
  const webStatus = await call(PET_ROUTES.status, { headers: signedInHeaders });
  const webHistory = await call(`${PET_ROUTES.history}?limit=5`, { headers: signedInHeaders });
  const strangerAgain = await call(PET_ROUTES.status, { headers: { "x-test-signed-in": "no" } });
  check("web: a signed-in DSH page reads without the pet token; anyone else still gets 401",
    webStatus.status === 200 && webStatus.json?.ok === true && webHistory.status === 200 && Array.isArray(webHistory.json?.messages)
      && strangerAgain.status === 401, `${webStatus.status} ${webHistory.status} ${strangerAgain.status}`);
  const webStream = await new Promise((resolve) => {
    const ctl = new AbortController();
    const timer = setTimeout(() => { ctl.abort(); resolve(""); }, 3_000);
    fetch(base + PET_ROUTES.events, { headers: signedInHeaders, signal: ctl.signal }).then(async (res) => {
      const reader = res.body.getReader();
      let text = "";
      while (!text.includes("event: hello")) {
        const { value, done } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
      clearTimeout(timer);
      ctl.abort();
      resolve(`${res.status} ${text}`);
    }).catch(() => resolve(""));
  });
  check("web: …and opens the live stream the same way (hello first)", webStream.startsWith("200 ") && webStream.includes("event: hello"), webStream.slice(0, 80));
  {
    // G4 review: on DSH 0.3 the page's stream ends when its sign-in does (the Peer's signal), not only when the tab closes.
    const signIn = new AbortController();
    testPeers.set("p1", { id: "p1", signal: signIn.signal });
    const before = routeDeps.signedIn;
    routeDeps.signedIn = (req, peer) => peer !== undefined || req.headers["x-test-signed-in"] === "yes";
    const ended = await new Promise((resolve) => {
      const ctl = new AbortController();
      const timer = setTimeout(() => { ctl.abort(); resolve("timeout"); }, 4_000);
      fetch(base + PET_ROUTES.events, { headers: { "x-test-peer": "p1" }, signal: ctl.signal }).then(async (res) => {
        const reader = res.body.getReader();
        let text = "";
        let signedOutAt;
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          text += new TextDecoder().decode(value);
          if (signedOutAt === undefined && text.includes("event: hello")) { signedOutAt = Date.now(); signIn.abort(); }
        }
        clearTimeout(timer);
        resolve(signedOutAt === undefined ? "no hello" : `ended ${Date.now() - signedOutAt}`);
      }).catch((err) => resolve(`error ${String(err)}`));
    });
    const late = await call(PET_ROUTES.events, { headers: { "x-test-peer": "p1" } });
    routeDeps.signedIn = before;
    testPeers.delete("p1");
    check("web: on DSH 0.3 the page's live stream ends when its DSH sign-in ends (signing out used to leave it open)",
      /^ended \d+$/.test(ended) && Number(ended.split(" ")[1]) < 2000, ended);
    check("web: …and a sign-in already gone gets no stream (401)", late.status === 401 && late.json?.error === "signed out", `${late.status} ${JSON.stringify(late.json)}`);
  }
  routeConfig.petBridge = false;
  const webOffStatus = await call(PET_ROUTES.status, { headers: signedInHeaders });
  const webOffHistory = await call(`${PET_ROUTES.history}?limit=5`, { headers: signedInHeaders });
  const petOff = await call(PET_ROUTES.status);
  routeConfig.petBridge = true;
  check("web: with 「桌宠连接」 off the signed-in page still reads (built in); the pet's token gets 403",
    webOffStatus.status === 200 && webOffHistory.status === 200 && petOff.status === 403 && petOff.json?.error === "disabled",
    `${webOffStatus.status} ${webOffHistory.status} ${petOff.status}`);
  routeDeps.signedIn = undefined;
  routeConfig.petBridge = false;
  const off = await Promise.all([PET_ROUTES.history, PET_ROUTES.status, PET_ROUTES.events, PET_ROUTES.send].map((p) => call(p)).concat(
    call(PET_ROUTES.send, { method: "POST", body: JSON.stringify({ text: "hi" }) }),
    call(PET_ROUTES.history, { headers: {} })));
  routeConfig.petBridge = true;
  check("routes: petBridge off → every request 403, whatever the method or token (read per request, no restart)",
    off.every((r) => r.status === 403 && r.json?.error === "disabled" && /application\/json/.test(r.type)), off.map((r) => r.status).join());
  const wrongMethod = await call(PET_ROUTES.send);
  check("routes: the wrong method → 405 JSON", wrongMethod.status === 405 && wrongMethod.json?.ok === false);
  const empty = await send("  \n ");
  const notText = await call(PET_ROUTES.send, { method: "POST", body: JSON.stringify({ text: 42 }) });
  const long = await send("字".repeat(2001));
  const garbage = await call(PET_ROUTES.send, { method: "POST", body: "{nope" });
  const badId = await send("hi", { clientId: "带中文" });
  const longId = await send("hi", { clientId: "x".repeat(65) });
  const badDevice = await send("hi", { device: "Mac!" });
  check("routes: send refuses a malformed device (400 bad device)", badDevice.status === 400 && badDevice.json?.error === "bad device", badDevice.text);
  check("routes: send refuses empty (400 empty), over 2000 characters (400 too long) and a malformed clientId (400 bad clientId)",
    empty.status === 400 && empty.json?.error === "empty" && notText.json?.error === "empty"
      && long.status === 400 && long.json?.error === "too long" && garbage.status === 400
      && badId.json?.error === "bad clientId" && longId.json?.error === "bad clientId", `${empty.text} ${long.text} ${garbage.text} ${badId.text}`);
  check("routes: …and nothing reached the bot", bot.agent.deliveries.length === 0 && bot.hub.ledger.entries().length === 0);

  // An event stream open from the start, to see what live clients get.
  const stream = await openEvents(PET_ROUTES.events);

  // The owner waits on a WeChat question while typing on the computer.
  const answers = [];
  bot.pending.push({ tag: "question", sender: OWNER, resolve: (reply) => answers.push(reply) });
  let woken = 0;
  const ensure = bot.bridge.ensureAgent;
  bot.bridge.ensureAgent = async () => { woken += 1; return ensure(); };
  const sent = await send("  晚上吃什么  ", { clientId: "c-1" });
  const first = bot.agent.deliveries[0];
  check("send: the bot's agent comes from ensureAgent (a session not in memory is resumed with the bridge's own setup)", woken === 1);
  check("send: 200 with the owner's ledger entry (from me, desktop, trimmed)",
    sent.status === 200 && sent.json?.ok === true && sent.json.message?.from === "me" && sent.json.message.ch === "desktop"
      && sent.json.message.kind === "text" && sent.json.message.text === "晚上吃什么" && sent.json.message.id === 1, sent.text);
  check("send: the bot gets `[电脑消息 MM-DD HH:mm] <text>` from plugin:clawbot-pet",
    /^\[电脑消息 \d\d-\d\d \d\d:\d\d\] 晚上吃什么$/.test(textOf(first?.message ?? { content: [] })) && first.message.source?.kind === "plugin:clawbot-pet"
      && DESKTOP_SOURCE === "plugin:clawbot-pet", textOf(first?.message ?? { content: [] }));
  check("send: an idle bot is followed up (a turn of its own), and the turn is the owner's",
    first?.via === "followup" && bot.bridge.activeSender === OWNER, String(bot.bridge.activeSender));
  const retried = await send("晚上吃什么", { clientId: "c-1" });
  check("clientId: a retried send gets the first one's entry and is not delivered again",
    retried.status === 200 && retried.json?.message?.id === 1 && bot.agent.deliveries.length === 1, retried.text);
  await sleep(50); // the bot is thinking now
  const second = await send("要不要吃面");
  check("send: while the bot works on a turn, the next one is steered into it",
    second.status === 200 && bot.agent.deliveries[1]?.via === "steer" && bot.agent.status === "running", JSON.stringify(bot.agent.deliveries.map((d) => d.via)));
  check("status: thinking while a turn runs", bot.hub.status().state === "thinking");
  await bot.settle();
  const desk = bot.hub.ledger.entries().filter((e) => e.ch === "desktop");
  check("send: the bot answered both in the pet with send_desktop_text, in order after each message",
    desk.map((e) => `${e.from}:${e.text}`).join("|") === `me:晚上吃什么|me:要不要吃面|${BOT_FROM}:收到：晚上吃什么|${BOT_FROM}:收到：要不要吃面`,
    desk.map((e) => `${e.from}:${e.text}`).join("|"));
  check("send: a desktop message is never a WeChat message: nothing queued or tracked as WeChat, no WeChat reply",
    bot.bridge.queue.length === 0 && bot.bridge.inboxIds.size === 0 && bot.agent.wechatReplies.length === 0 && bot.agent.aborts === 0);
  check("send: …and never answers a WeChat question that is waiting (only WeChat can)",
    answers.length === 0 && bot.pending.hasFor(OWNER));
  const router = new InboundRouter({
    config: { allowFrom: [] }, account: { accountId: "acc", userId: OWNER, cdnBaseUrl: "http://127.0.0.1:9" },
    bridge: bot.bridge, pending: bot.pending, sendText: async () => {},
  });
  await router.handle({ from_user_id: OWNER, item_list: [{ type: 1, text_item: { text: "好" } }] });
  check("send: …the owner's WeChat reply still answers it", answers.join() === "好" && !bot.pending.hasFor(OWNER));
  check("status: idle once the turn ended normally", bot.hub.status().state === "idle");
  const fromWindows = await send("从 Windows 发的", { device: "windows" });
  check("send: a pet that says which computer it is gets it kept with the message",
    fromWindows.status === 200 && fromWindows.json?.message?.dev === "windows" && fromWindows.json.message.ch === "desktop", fromWindows.text);
  await bot.settle();
  check("send: a task the bot dispatches in such a turn says it came from that pet (the board's 「桌宠 · Windows」, not 微信)",
    bot.bridge.turnPlace() === "桌宠 · Windows", bot.bridge.turnPlace());
  // A turn that read only notes (a task's report, a finished job, 重试) names no place; the web UI's own input is 网页.
  const turnWith = (...messages) => {
    const ev = (type, data) => bot.bridge.onSessionEvent({ id: "sim-wechat" }, { type, data, seq: 0 });
    ev("turn/start", { turn: 98 });
    messages.forEach(([source, text], i) => ev("user/message", { id: `place-${i}`, source, content: [{ type: "text", text }] }));
    const place = bot.bridge.turnPlace();
    ev("turn/end", { turn: 98, reason: { kind: "completed" } });
    return place;
  };
  const note = [{ kind: "plugin:wechat-clawbot", plugin: "wechat-clawbot" }, "〔任务 #3 做完了〕整理好了，放在 notes.md"];
  const places = [turnWith(note), turnWith([{ kind: "tool-jobs" }, "job 2 finished"]), turnWith([{ kind: "retry" }, ""]),
    turnWith([{ kind: "user" }, "把下周的会整理一下"]), turnWith([{ kind: "plugin:wechat-clawbot" }, "[微信消息 12-16 10:00] 帮我查一下"], note),
    turnWith([{ kind: "schedule", plugin: "schedule" }, "[定时提醒] 看邮件"], note)];
  check("place: a turn that read only notes (a task's report, a finished job, 重试) names none rather than 网页; typed in the web UI is 网页; "
    + "微信 and 定时任务 stay when a note follows in the same turn",
    JSON.stringify(places) === JSON.stringify([undefined, undefined, undefined, "网页", "微信", "定时任务"].map((p) => p ?? null)), JSON.stringify(places));

  // History.
  const all = bot.hub.ledger.entries();
  const hist = await call(`${PET_ROUTES.history}?limit=2`);
  check("history: the newest `limit`, oldest first, with the status, the last id and the epoch",
    hist.status === 200 && hist.json?.ok === true && hist.json.messages.map((m) => m.id).join() === `${all.at(-2)?.id},${all.at(-1)?.id}`
      && hist.json.lastId === all.at(-1)?.id && hist.json.epoch === bot.hub.ledger.epoch && typeof hist.json.epoch === "string"
      && hist.json.status?.state === "idle" && typeof hist.json.status.since === "number", hist.text);
  const page = await call(`${PET_ROUTES.history}?after=1&limit=2`);
  check("history: `after` pages forward", page.json?.messages.map((m) => m.id).join() === "2,3", page.text);
  const dflt = await call(PET_ROUTES.history);
  const asOld = all.map((e) => (e.from === "me" ? e : { ...e, from: OLD_BOT_FROM }));
  check("history: default limit returns everything here (≤200), as the client decodes it; without neutral=1 the bot's messages carry the old value (the desktop apps written before 2.0 compare with it)",
    dflt.json?.messages.length === all.length && JSON.stringify(dflt.json.messages) === JSON.stringify(asOld) && all.some((e) => e.from === BOT_FROM));
  const plain = await call(`${PET_ROUTES.history}?neutral=1`);
  check("history: with neutral=1 the bot's messages say \"bot\", as stored", JSON.stringify(plain.json?.messages) === JSON.stringify(all), plain.text.slice(0, 200));
  const st = await call(PET_ROUTES.status);
  check("status route", st.status === 200 && st.json?.ok === true && st.json.status.state === "idle" && /application\/json/.test(st.type));

  // What the stream opened before the first message saw.
  await waitFor(() => stream.frames().filter((f) => f.event === "message").length >= 4);
  const frames = stream.frames();
  check("events: `hello` first, with the epoch and the newest id at connect",
    frames[0]?.event === "hello" && frames[0].data.epoch === bot.hub.ledger.epoch && frames[0].data.lastId === 0
      && stream.raw().startsWith(`event: hello\ndata: ${JSON.stringify({ epoch: bot.hub.ledger.epoch, lastId: 0, semantic: false, readId: 0, images: true, board: true, bar: true, botFrom: OLD_BOT_FROM })}\n\n`), stream.raw().slice(0, 200));
  check("events: then the current status (no id given: nothing replayed)", frames[1]?.event === "status" && frames[1].data.state === "idle", JSON.stringify(frames[1]));
  const live = frames.filter((f) => f.event === "message");
  check("events: each new entry live, as `id: <id>\\nevent: message\\ndata: <entry>`",
    live.length >= 4 && live.every((f) => f.id === String(f.data.id)) && live.map((f) => f.data.id).join() === all.slice(0, live.length).map((e) => e.id).join()
      && stream.raw().includes(`id: 1\nevent: message\ndata: ${JSON.stringify(all[0])}\n\n`), stream.raw().slice(0, 400));
  const statusFrames = frames.filter((f) => f.event === "status").map((f) => f.data.state + (f.data.ch ? `:${f.data.ch}` : "")).join(",");
  check("events: status changes live (thinking; then which turn: the desktop's; then idle)",
    statusFrames.startsWith("idle,thinking,thinking:desktop,idle"), statusFrames);
  await waitFor(() => stream.raw().includes(": ping\n\n"), 1000);
  check("events: a ping comment keeps the stream open", stream.raw().includes(": ping\n\n"));
  check("events: served as text/event-stream", /text\/event-stream/.test(stream.type));
  const listening = bot.hub.listenerCount;
  stream.close();
  await waitFor(() => bot.hub.listenerCount === listening - 4, 2000);
  check("events: a client going away unsubscribes it (messages, status, picture updates and reads)", bot.hub.listenerCount === listening - 4, `${listening} → ${bot.hub.listenerCount}`);

  // Replay after an id, by query and by Last-Event-ID (the later one wins).
  const replay = await openEvents(`${PET_ROUTES.events}?after=${all.at(-3)?.id ?? 0}`);
  await waitFor(() => replay.frames().some((f) => f.event === "bar"));
  const rf = replay.frames();
  check("events: hello, then `after` replays the entries after it, then the status, then the board, then the status bar",
    rf.length === 6 && rf[0].event === "hello" && rf[0].data.lastId === all.at(-1)?.id && rf[1].event === "message" && rf[1].data.id === all.at(-2)?.id
      && rf[2].data?.id === all.at(-1)?.id && rf[3].event === "status" && rf[4].event === "board" && Array.isArray(rf[4].data?.entries)
      && rf[5].event === "bar" && typeof rf[5].data?.rev === "number" && typeof rf[5].data?.wechat?.state === "string",
    JSON.stringify(rf.map((f) => f.event + (f.id ?? ""))));
  bot.hub.recordDesktopReply("后来的一条");
  await waitFor(() => replay.frames().some((f) => f.data?.text === "后来的一条"));
  check("events: …then live entries, none twice",
    replay.frames().filter((f) => f.event === "message").map((f) => f.data.id).join() === `${all.at(-2)?.id},${all.at(-1)?.id},${(all.at(-1)?.id ?? 0) + 1}`);
  replay.close();
  const beforeNeutral = bot.hub.listenerCount;
  const neutralStream = await openEvents(`${PET_ROUTES.events}?after=0&neutral=1`);
  await waitFor(() => neutralStream.frames().some((f) => f.event === "status"));
  const nf = neutralStream.frames();
  const botFrames = (list) => list.filter((f) => f.event === "message" && f.data.from !== "me");
  check("events: neutral=1 → hello says botFrom \"bot\" and the bot's messages carry it; without it, the old value throughout",
    nf[0]?.data?.botFrom === BOT_FROM && botFrames(nf).length > 0 && botFrames(nf).every((f) => f.data.from === BOT_FROM)
      && frames[0]?.data?.botFrom === OLD_BOT_FROM && botFrames(frames).length > 0 && botFrames(frames).every((f) => f.data.from === OLD_BOT_FROM)
      && botFrames(rf).every((f) => f.data.from === OLD_BOT_FROM), JSON.stringify(nf.slice(0, 3)));
  neutralStream.close();
  await waitFor(() => bot.hub.listenerCount <= beforeNeutral, 2000);
  const resumed = await openEvents(`${PET_ROUTES.events}?after=1`, { "last-event-id": String(all.at(-1)?.id ?? 0) });
  await waitFor(() => resumed.frames().some((f) => f.event === "status"));
  check("events: Last-Event-ID is honoured (the later of it and `after`)",
    resumed.frames().filter((f) => f.event === "message").map((f) => f.data.text).join() === "后来的一条", JSON.stringify(resumed.frames()));
  resumed.close();

  // 已读：在一端看过，别的端的「有新消息」就消掉，像微信
  const watcher = await openEvents(PET_ROUTES.events);
  await waitFor(() => watcher.frames().some((f) => f.event === "status"));
  const newest = bot.hub.ledger.lastId;
  const readFrames = () => watcher.frames().filter((f) => f.event === "read").map((f) => f.data.id);
  const postRead = (body) => call(PET_ROUTES.read, { method: "POST", body: JSON.stringify(body) });
  const r1 = await postRead({ id: newest - 1 });
  await waitFor(() => readFrames().length >= 1);
  check("read: a device says how far it has read → readId, and every open stream gets `event: read`",
    r1.status === 200 && r1.json?.readId === newest - 1 && readFrames().join() === String(newest - 1), `${r1.text} ${JSON.stringify(readFrames())}`);
  const back = await postRead({ id: 1 });
  const past = await postRead({ id: newest + 50 });
  await waitFor(() => readFrames().length >= 2);
  check("read: only forward (an older id changes nothing, nothing is sent), never past the newest entry",
    back.json?.readId === newest - 1 && past.json?.readId === newest && readFrames().join() === `${newest - 1},${newest}`, JSON.stringify(readFrames()));
  const badReads = await Promise.all([postRead({ id: 0 }), postRead({ id: "3" }), postRead({})]);
  check("read: an id that is not a positive integer → 400 bad id", badReads.every((r) => r.status === 400 && r.json?.error === "bad id"));
  const readFile = join(dirname(bot.hub.ledger.file), "chat-read.json");
  const savedRead = JSON.parse(readFileSync(readFile, "utf-8"));
  check("read: kept beside the ledger (0600), with the ledger's epoch",
    savedRead.id === newest && savedRead.epoch === bot.hub.ledger.epoch && (statSync(readFile).mode & 0o777) === 0o600, JSON.stringify(savedRead));
  const later = await openEvents(PET_ROUTES.events);
  await waitFor(() => later.frames().length > 0);
  check("read: a stream opened later is told in its hello", later.frames()[0]?.data?.readId === newest, JSON.stringify(later.frames()[0]));
  later.close();
  watcher.close();
  await waitFor(() => bot.hub.listenerCount === 0, 2000);
  check("events: every stream cleaned up after its client left", bot.hub.listenerCount === 0, String(bot.hub.listenerCount));
  const ahead = await openEvents(`${PET_ROUTES.events}?after=999999`);
  await waitFor(() => ahead.frames().some((f) => f.event === "status"));
  bot.hub.recordDesktopReply("账本重置之后");
  await waitFor(() => ahead.frames().some((f) => f.data?.text === "账本重置之后"));
  check("events: a client ahead of the ledger (the file was reset) still gets what comes next",
    ahead.frames().filter((f) => f.event === "message").map((f) => f.data.text).join() === "账本重置之后", JSON.stringify(ahead.frames()));
  ahead.close();
  await waitFor(() => bot.hub.listenerCount === 0, 2000);

  // Open streams end when the switch goes off, or when the token changes.
  const s1 = await openEvents(PET_ROUTES.events);
  await waitFor(() => s1.frames().length >= 2);
  routeConfig.petBridge = false;
  await waitFor(() => s1.ended(), 2_000);
  routeConfig.petBridge = true;
  check("events: a stream ends once the switch is off (at its next ping or write)", s1.ended() && bot.hub.listenerCount === 0);
  const s2 = await openEvents(PET_ROUTES.events);
  await waitFor(() => s2.frames().length >= 2);
  endPetStreams();
  await waitFor(() => s2.ended(), 2_000);
  check("events: switching off ends them at once (endPetStreams)", s2.ended());
  const s3 = await openEvents(PET_ROUTES.events);
  await waitFor(() => s3.frames().length >= 2);
  rmSync(tokenFile);
  const rotated = ensurePetToken();
  await waitFor(() => s3.ended(), 2_000);
  check("events: a stream ends when the token file changes", s3.ended() && rotated !== token);
  auth = { authorization: `Bearer ${rotated}` };
  check("token: the new token is the one checked from now on (read per request)",
    (await call(PET_ROUTES.status)).status === 200 && (await call(PET_ROUTES.status, { headers: { authorization: `Bearer ${token}` } })).status === 401);

  // The limit's bounds, on a ledger longer than the cap.
  const big = new PetHub(new ChatLedger(join(STATE, "big.jsonl")));
  for (let i = 1; i <= HISTORY_MAX_LIMIT + 5; i++) big.recordDesktopReply(`#${i}`);
  routeDeps.hub = big;
  const capped = await call(`${PET_ROUTES.history}?limit=5000`);
  const floor = await call(`${PET_ROUTES.history}?limit=0`);
  const junk = await call(`${PET_ROUTES.history}?limit=abc&after=x`);
  routeDeps.hub = bot.hub;
  check("history: limit is capped at 1000, at least 1, and junk means the default 200",
    capped.json?.messages.length === HISTORY_MAX_LIMIT && capped.json.messages[0].id === 6 && capped.json.lastId === HISTORY_MAX_LIMIT + 5
      && floor.json?.messages.length === 1 && junk.json?.messages.length === 200,
    `${capped.json?.messages.length} ${floor.json?.messages.length} ${junk.json?.messages.length}`);

  // Errors in a turn.
  bot.agent.failNext = true;
  const third = await send("再问一句");
  await bot.settle();
  const failed = bot.hub.status();
  check("status: a turn that ends in an error → error, with a short reason",
    third.status === 200 && failed.state === "error" && failed.detail === "模型服务器太忙", JSON.stringify(failed));
  const recovered = await send("好了吗");
  await bot.settle();
  check("status: …and back to idle after the next turn ends normally", recovered.status === 200 && bot.hub.status().state === "idle");

  // No bot: 503. A send that failed is not remembered: its retry is a real one.
  routeDeps.deliver = async () => undefined;
  const none = await send("有人吗", { clientId: "c-2" });
  routeDeps.deliver = (text, extra) => bot.bridge.deliverDesktop(text, extra);
  const deliveries = bot.agent.deliveries.length;
  const again = await send("有人吗", { clientId: "c-2" });
  check("send: no bot running → 503 bot not running, nothing in the ledger; the retry (same clientId) goes through",
    none.status === 503 && none.json?.error === "bot not running" && again.status === 200 && bot.agent.deliveries.length === deliveries + 1
      && bot.hub.ledger.entries().filter((e) => e.text === "有人吗").length === 1, none.text);
  await bot.settle();
  // Two sends with one clientId at the same time: one delivery, one entry.
  const before = bot.agent.deliveries.length;
  const [p1, p2] = await Promise.all([send("同时的", { clientId: "c-3" }), send("同时的", { clientId: "c-3" })]);
  check("clientId: two overlapping sends with one clientId deliver once and answer the same entry",
    p1.status === 200 && p2.status === 200 && p1.json?.message?.id === p2.json?.message?.id && bot.agent.deliveries.length === before + 1);
  await bot.settle();
}

// ------------------------------------------------- paging back and searching, over HTTP
{
  const ledger = bot.hub.ledger;
  ledger.append({ from: "me", kind: "text", text: "路由测试：周末去看枫叶", time: Date.now(), ch: "wechat" });
  ledger.append({ from: BOT_FROM, kind: "text", text: "路由测试：好呀，带上相机", time: Date.now(), ch: "wechat" });
  const newest = await call(`${PET_ROUTES.history}?limit=2`);
  const older = await call(`${PET_ROUTES.history}?limit=1&before=${newest.json?.messages?.[0]?.id}`);
  check("routes: history?before= pages back from the oldest a client holds, and every answer names firstId",
    older.status === 200 && older.json.messages.length === 1 && older.json.messages[0].id === newest.json.messages[0].id - 1
      && newest.json.firstId === ledger.firstId && older.json.firstId === ledger.firstId && older.json.epoch === ledger.epoch);
  const found = await call(`${PET_ROUTES.search}?q=${encodeURIComponent("路由测试 枫叶")}`);
  check("routes: search by words → the entries, newest first, with the total",
    found.status === 200 && found.json.mode === "keyword" && found.json.total === 1 && found.json.results[0].text === "路由测试：周末去看枫叶"
      && found.json.epoch === ledger.epoch, found.text.slice(0, 200));
  const empty = await call(`${PET_ROUTES.search}?q=%20%20`);
  const tooLong = await call(`${PET_ROUTES.search}?q=${encodeURIComponent("字".repeat(201))}`);
  check("routes: an empty or too long query → 400", empty.status === 400 && tooLong.status === 400);
  const offSemantic = await call(`${PET_ROUTES.search}?mode=semantic&q=x`);
  check("routes: search by meaning not set up → 409, saying so", offSemantic.status === 409 && /not set up/.test(offSemantic.json?.error ?? ""));
  const statusOff = await call(PET_ROUTES.status);
  check("routes: status says search by meaning is not set up (the pages then offer search by words only)",
    statusOff.status === 200 && statusOff.json?.semantic === false, statusOff.text);
  const calls = [];
  routeDeps.semantic = new SemanticIndex({ entries: () => ledger.entries(), epoch: () => ledger.epoch, model: () => "m", embedder: () => fakeEmbedder(calls), file: join(STATE, "route-vectors.jsonl") });
  const statusOn = await call(PET_ROUTES.status);
  check("routes: …and that it is once an embeddings API is filled in (the pages add 按意思)", statusOn.json?.semantic === true, statusOn.text);
  const byMeaning = await call(`${PET_ROUTES.search}?mode=semantic&q=${encodeURIComponent("枫叶相机")}&limit=3`);
  check("routes: search by meaning → scored results, and how much is indexed",
    byMeaning.status === 200 && byMeaning.json.mode === "semantic" && byMeaning.json.results.length === 3
      && typeof byMeaning.json.results[0].score === "number" && byMeaning.json.results[0].text.startsWith("路由测试")
      && byMeaning.json.indexed === byMeaning.json.indexable, byMeaning.text.slice(0, 300));
  check("routes: search by meaning also answers photos (none when nothing is a photo)", Array.isArray(byMeaning.json.photos) && byMeaning.json.photos.length === 0);
  routeDeps.semantic = new SemanticIndex({ entries: () => ledger.entries(), epoch: () => ledger.epoch, model: () => "m", embedder: () => ({ images: false, embed: async () => { throw new Error("upstream 503"); } }), file: join(STATE, "route-vectors-2.jsonl") });
  const broken = await call(`${PET_ROUTES.search}?mode=semantic&q=x`);
  check("routes: the embeddings endpoint failing → 502 with the reason", broken.status === 502 && /upstream 503/.test(broken.json?.error ?? ""));
  delete routeDeps.semantic;
  routeConfig.petBridge = false;
  const offSearch = await call(`${PET_ROUTES.search}?q=x`);
  routeConfig.petBridge = true;
  const noToken = await call(`${PET_ROUTES.search}?q=x`, { headers: {} });
  check("routes: search answers 403 while off and 401 without the token", offSearch.status === 403 && noToken.status === 401);
}

// ------------------------------------------------------------- pictures, over HTTP
{
  const ledger = bot.hub.ledger;
  const picDir = join(STATE, "pics");
  mkdirSync(picDir, { recursive: true });
  const png = join(picDir, "dot.png");
  writeFileSync(png, PNG_1PX);
  writeFileSync(join(picDir, "notes.txt"), "not a picture");
  const withPic = bot.hub.noteSent({ msg: { to_user_id: OWNER, item_list: [{ type: 2, image_item: {} }] } }, { name: "dot.png", bytes: PNG_1PX.length, path: png })[0];
  const textFile = bot.hub.noteSent({ msg: { to_user_id: OWNER, item_list: [{ type: 4, file_item: { file_name: "notes.txt" } }] } }, { name: "notes.txt", path: join(picDir, "notes.txt") })[0];
  const gone = bot.hub.noteSent({ msg: { to_user_id: OWNER, item_list: [{ type: 2, image_item: {} }] } }, { name: "gone.jpg", path: join(picDir, "gone.jpg") })[0];
  const raw = async (q, headers = auth) => {
    try {
      const r = await fetch(`${base}${PET_ROUTES.media}?${q}`, { headers, signal: AbortSignal.timeout(20_000) });
      return { status: r.status, type: r.headers.get("content-type") ?? "", body: Buffer.from(await r.arrayBuffer()) };
    } catch (err) { return { status: -1, type: "", body: Buffer.alloc(0), err: String(err) }; }
  };
  const thumb = await raw(`id=${withPic.id}`);
  check("routes: media gives a photo's thumbnail as a JPEG",
    thumb.status === 200 && thumb.type === "image/jpeg" && thumb.body.subarray(0, 2).toString("hex") === "ffd8", `${thumb.status} ${thumb.type} ${thumb.err ?? ""}`);
  const again = await raw(`id=${withPic.id}`);
  check("routes: …made once and kept in <state>/thumbs", again.status === 200 && existsSync(join(STATE, "thumbs")) && readdirOf(join(STATE, "thumbs")).filter((f) => f.endsWith(".jpg")).length === 1);
  const full = await raw(`id=${withPic.id}&size=full`);
  check("routes: media size=full gives a PNG as it is", full.status === 200 && full.type === "image/png" && full.body.equals(PNG_1PX));
  const none = await raw(`id=${ledger.lastId + 100}`);
  const notPic = await raw(`id=${textFile.id}`);
  const missing = await raw(`id=${gone.id}`);
  const badId = await raw("id=abc");
  check("routes: media answers 404 without a picture, 415 for a non-picture, 404 when the file is gone, 400 for a bad id",
    none.status === 404 && notPic.status === 415 && missing.status === 404 && badId.status === 400, [none.status, notPic.status, missing.status, badId.status].join());
  const page = await call(`${PET_ROUTES.history}?limit=5`);
  const served = page.json?.messages?.find((m) => m.id === withPic.id);
  check("routes: history marks entries that have a picture with media: true", served?.media === true && page.json.messages.find((m) => m.id === gone.id)?.media === true);
  routeConfig.petBridge = false;
  const off = await raw(`id=${withPic.id}`);
  routeConfig.petBridge = true;
  const noToken = await raw(`id=${withPic.id}`, {});
  check("routes: media answers 403 while off and 401 without the token", off.status === 403 && noToken.status === 401);
}

// ------------------------------------- quotes and attachments, over HTTP (the 微信 Bot page)
{
  await bot.settle();
  const ledger = bot.hub.ledger;
  const lastText = (n = 1) => textOf(bot.agent.deliveries.at(-n)?.message ?? { content: [] });
  const quoted = ledger.entries().find((e) => e.from === BOT_FROM && e.kind === "text");
  const q = await send("那就吃面吧", { quote: quoted.id, device: "web" });
  await bot.settle();
  check("quote: the entry keeps a few words of the quoted one and its id",
    q.status === 200 && q.json?.message?.quote === quoted.text && q.json.message.quoteId === quoted.id && q.json.message.dev === "web", q.text);
  check("quote: the bot reads it as a WeChat quote reads, saying whose words they were",
    new RegExp(`^\\[电脑消息 \\d\\d-\\d\\d \\d\\d:\\d\\d\\] \\[引用: 你之前说的「${quoted.text}」\\]\\n那就吃面吧$`).test(lastText(2) + "") || /\[引用: 你之前说的「/.test(bot.agent.deliveries.map((d) => textOf(d.message)).join("\n")),
    bot.agent.deliveries.map((d) => textOf(d.message)).slice(-3).join(" ‖ "));
  const unknown = await send("引用一条没有的", { quote: ledger.lastId + 999 });
  check("quote: an id the ledger does not have is left out; the message still goes", unknown.status === 200 && unknown.json?.message?.quote === undefined);
  const badQuote = await send("x", { quote: "3" });
  check("quote: a quote that is not a positive integer is refused (400 bad quote)", badQuote.status === 400 && badQuote.json?.error === "bad quote");
  await bot.settle();

  const up = async (name, body, type, headers = auth) => {
    try {
      const r = await fetch(`${base}${PET_ROUTES.upload}?name=${encodeURIComponent(name)}`, {
        method: "POST", body, headers: { ...headers, "content-type": type }, signal: AbortSignal.timeout(10_000),
      });
      return { status: r.status, json: await r.json().catch(() => undefined) };
    } catch (err) { return { status: -1, err: String(err) }; }
  };
  const photo = await up("dot.png", PNG_1PX, "image/png");
  const notes = await up("我的 笔记;rm -rf ~.txt", Buffer.from("三行笔记\n"), "text/plain");
  check("upload: a photo comes back as an upload id with its kind, name and size",
    photo.status === 200 && /^[a-f0-9]{32}$/.test(photo.json?.upload) && photo.json.kind === "photo" && photo.json.name === "dot.png" && photo.json.size === "1 KB",
    JSON.stringify(photo));
  check("upload: a file keeps its own name for people (spaces and all)",
    notes.status === 200 && notes.json?.kind === "file" && notes.json.name === "我的 笔记;rm -rf ~.txt", JSON.stringify(notes));
  const inbound = join(STATE, "inbound");
  const saved = readdirOf(inbound).filter((f) => f.startsWith("desktop-"));
  check("upload: on disk the name loses spaces and shell characters (the bot may use the path in a command)",
    saved.some((f) => f.endsWith("-我的_笔记_rm_-rf_.txt")), saved.join());
  check("upload: saved under <state>/inbound, 0600, nothing half-written left",
    saved.length === 2 && saved.every((f) => (statSync(join(inbound, f)).mode & 0o777) === 0o600) && !saved.some((f) => f.endsWith(".part")), saved.join());
  const marks = await up("a/b/\u0007假\u202e gnp.exe  ", Buffer.from("x"), "application/octet-stream");
  check("upload: path parts, control characters and invisible direction marks are dropped from the shown name",
    marks.status === 200 && marks.json?.name === "假 gnp.exe", JSON.stringify(marks));
  const noAuth = await up("dot.png", PNG_1PX, "image/png", {});
  check("upload: needs the token like every pet route (401)", noAuth.status === 401);
  const tooBig = await new Promise((resolve) => {
    const req = httpRequest(`${base}${PET_ROUTES.upload}?name=big.bin`, { method: "POST", headers: { ...auth, "content-type": "application/octet-stream", "content-length": String(30 * 1024 * 1024) } }, (res) => {
      let text = ""; res.on("data", (c) => { text += c; }); res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.on("error", (err) => resolve({ status: -1, text: String(err) }));
    req.write(Buffer.alloc(1024));
    setTimeout(() => req.destroy(), 1500);
  });
  check("upload: more than 25 MB is refused before it is read (413)", tooBig.status === 413, JSON.stringify(tooBig));

  const before = bot.agent.deliveries.length;
  const withFiles = await send("看看这两个", { uploads: [photo.json.upload, notes.json.upload], device: "web" });
  await bot.settle();
  const got = withFiles.json?.messages ?? [];
  check("send with uploads: one entry per attachment, then the words, each from me on the desktop",
    withFiles.status === 200 && got.map((m) => `${m.kind}:${m.file?.name ?? m.text}`).join("|") === "photo:dot.png|file:我的 笔记;rm -rf ~.txt|text:看看这两个"
      && got.every((m) => m.from === "me" && m.ch === "desktop" && m.dev === "web") && withFiles.json.message.id === got.at(-1).id, withFiles.text);
  check("send with uploads: the photo and the file are on disk for the page (media: true)",
    got[0]?.media === true && got[1]?.media === true && ledger.get(got[0].id)?.file?.size === "1 KB");
  const delivered = bot.agent.deliveries.slice(before).map((d) => textOf(d.message)).join("\n");
  check("send with uploads: the bot is told where each one was saved, the way a WeChat photo or file is announced",
    bot.agent.deliveries.length === before + 1 && /看看这两个\n（用户发送了一张图片，已保存到 .*inbound\/desktop-.*dot\.png。）\n（用户发送了一个文件「我的 笔记;rm -rf ~\.txt」，已保存到 \S*-我的_笔记_rm_-rf_\.txt。请查看内容并回应。）$/.test(delivered), delivered);
  const reused = await send("再发一次", { uploads: [photo.json.upload] });
  check("send with uploads: an upload is used once (410 upload expired after)", reused.status === 410 && reused.json?.error === "upload expired");
  // The pet retries a send once (same clientId) when the answer is lost: its uploads are spent by then.
  const shot = await up("截屏 01-02 03.04.png", PNG_1PX, "image/png");
  const deliveredBefore = bot.agent.deliveries.length;
  const shotSend = await send("这是什么", { uploads: [shot.json.upload], clientId: "c-shot", device: "mac" });
  await bot.settle();
  const shotRetry = await send("这是什么", { uploads: [shot.json.upload], clientId: "c-shot", device: "mac" });
  check("clientId: a retried send with uploads gets the first one's entries (not 410), and the bot gets it once",
    shotSend.status === 200 && shotRetry.status === 200
      && JSON.stringify(shotRetry.json?.messages?.map((m) => m.id)) === JSON.stringify(shotSend.json?.messages?.map((m) => m.id))
      && shotSend.json.messages.map((m) => m.kind).join() === "photo,text" && shotSend.json.messages[0].file?.name === "截屏 01-02 03.04.png"
      && bot.agent.deliveries.length === deliveredBefore + 1, `${shotSend.text} ${shotRetry.text}`);
  const unsent = await send("这是什么", { uploads: [shot.json.upload], clientId: "c-other" });
  check("clientId: another clientId with the spent upload is still 410", unsent.status === 410 && unsent.json?.error === "upload expired");
  const unknownUp = await send("", { uploads: ["0".repeat(32)] });
  const badUps = await Promise.all([send("x", { uploads: "abc" }), send("x", { uploads: ["../etc/passwd"] }), send("x", { uploads: Array.from({ length: 10 }, (_, i) => String(i).padStart(32, "0")) })]);
  check("send with uploads: an unknown id is 410; a malformed list, a bad id or more than nine is 400 bad uploads",
    unknownUp.status === 410 && badUps.every((r) => r.status === 400 && r.json?.error === "bad uploads"), badUps.map((r) => r.text).join(" "));
  const only = await up("only.png", PNG_1PX, "image/png");
  const onlyFile = await send("", { uploads: [only.json.upload], quote: quoted.id });
  await bot.settle();
  check("send with uploads: words are optional; a quote then goes with the first attachment",
    onlyFile.status === 200 && onlyFile.json?.messages?.length === 1 && onlyFile.json.message.kind === "photo" && onlyFile.json.message.quoteId === quoted.id, onlyFile.text);

  // Pictures inline (the Windows pet keeps its screenshots in memory): base64 in the send itself.
  const b64 = PNG_1PX.toString("base64");
  const inboundFiles = () => readdirOf(inbound).filter((f) => f.startsWith("desktop-"));
  const filesBefore = inboundFiles().length;
  const deliveredBeforeImages = bot.agent.deliveries.length;
  const inl = await send("这两张截图", { images: [{ type: "image/png", data: b64, width: 1, height: 1 }, { type: "IMAGE/PNG", data: b64 }], device: "windows", clientId: "c-img" });
  await bot.settle();
  const inlMsgs = inl.json?.messages ?? [];
  check("images: two pictures inline and the words → photo, photo, text, from me on Windows; the photos have their pictures",
    inl.status === 200 && inlMsgs.map((m) => m.kind).join() === "photo,photo,text" && inlMsgs.every((m) => m.from === "me" && m.ch === "desktop" && m.dev === "windows")
      && inlMsgs[0].media === true && inlMsgs[1].media === true && inl.json.message.id === inlMsgs[2].id, inl.text);
  check("images: named like the Mac's screenshots (截屏 MM-DD HH.mm.ss.png, the second with a 2)",
    /^截屏 \d\d-\d\d \d\d\.\d\d\.\d\d\.png$/.test(inlMsgs[0]?.file?.name ?? "") && /^截屏 \d\d-\d\d \d\d\.\d\d\.\d\d 2\.png$/.test(inlMsgs[1]?.file?.name ?? ""),
    inlMsgs.map((m) => m.file?.name).join(" | "));
  const inlFiles = inboundFiles().slice(filesBefore);
  check("images: written under <state>/inbound, 0600, like an upload; the bot gets one delivery that says where each was saved",
    inboundFiles().length === filesBefore + 2 && inboundFiles().every((f) => (statSync(join(inbound, f)).mode & 0o777) === 0o600)
      && bot.agent.deliveries.length === deliveredBeforeImages + 1
      && (textOf(bot.agent.deliveries.at(-1)?.message ?? { content: [] }).match(/（用户发送了一张图片，已保存到 \S*inbound\/desktop-\S*截屏_\S*\.png。）/g) ?? []).length === 2,
    `${inlFiles.join()} ‖ ${textOf(bot.agent.deliveries.at(-1)?.message ?? { content: [] }).slice(0, 300)}`);
  const inlRetry = await send("这两张截图", { images: [{ type: "image/png", data: b64 }, { type: "image/png", data: b64 }], device: "windows", clientId: "c-img" });
  check("images: a retry with the same clientId gets the same entries; nothing written again, nothing delivered again",
    inlRetry.status === 200 && JSON.stringify(inlRetry.json?.messages?.map((m) => m.id)) === JSON.stringify(inlMsgs.map((m) => m.id))
      && inboundFiles().length === filesBefore + 2 && bot.agent.deliveries.length === deliveredBeforeImages + 1, inlRetry.text);
  const inlOnly = await send("", { images: [{ type: "image/png", data: b64 }], quote: quoted.id, device: "windows" });
  await bot.settle();
  check("images: words are optional; a quote then goes with the (first) picture",
    inlOnly.status === 200 && inlOnly.json?.messages?.length === 1 && inlOnly.json.message.kind === "photo" && inlOnly.json.message.quoteId === quoted.id, inlOnly.text);
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0]).toString("base64");
  const filesAtBad = inboundFiles().length;
  const bads = await Promise.all([
    send("x", { images: [{ type: "image/gif", data: b64 }] }),
    send("x", { images: [{ type: "image/png", data: "这不是 base64!" }] }),
    send("x", { images: [{ type: "image/png", data: fakeJpeg }] }),
    send("x", { images: [{ type: "image/jpeg", data: b64 }] }),
    send("x", { images: Array.from({ length: 5 }, () => ({ type: "image/png", data: b64 })) }),
    send("x", { images: [] }),
    send("x", { images: "abc" }),
    send("x", { images: [{ type: "image/png", data: b64 }, { type: "image/gif", data: b64 }] }),
  ]);
  check("images: an unknown type, bad base64, bytes that are not what the type says, more than four, none, or not a list → 400 bad image; nothing written",
    bads.every((r) => r.status === 400 && r.json?.error === "bad image") && inboundFiles().length === filesAtBad, bads.map((r) => `${r.status} ${r.text}`).join(" | "));
  const huge = Buffer.concat([PNG_1PX, Buffer.alloc(8 * 1024 * 1024)]).toString("base64");
  const tooBigImage = await send("x", { images: [{ type: "image/png", data: huge }] });
  check("images: a picture over 8 MB decoded → 413 too large", tooBigImage.status === 413 && tooBigImage.json?.error === "too large", tooBigImage.text);
  const tooBigBody = await call(PET_ROUTES.send, { method: "POST", body: JSON.stringify({ text: "x", pad: "a".repeat(25 * 1024 * 1024) }) });
  check("images: a send body over 24 MB is refused (400 too long)", tooBigBody.status === 400 && tooBigBody.json?.error === "too long", tooBigBody.text);
  routeDeps.deliver = async () => undefined;
  const noBotImages = await send("没人", { images: [{ type: "image/png", data: b64 }], clientId: "c-img-503" });
  routeDeps.deliver = (text, extra) => bot.bridge.deliverDesktop(text, extra);
  check("images: no bot running → 503, and the pictures it wrote are removed again",
    noBotImages.status === 503 && inboundFiles().length === filesAtBad, `${noBotImages.status} ${inboundFiles().length} ${filesAtBad}`);

  const dl = async (id) => {
    const r = await fetch(`${base}${PET_ROUTES.media}?id=${id}&size=file`, { headers: auth, signal: AbortSignal.timeout(5_000) });
    return { status: r.status, type: r.headers.get("content-type") ?? "", disp: r.headers.get("content-disposition") ?? "", body: Buffer.from(await r.arrayBuffer()) };
  };
  const fileDl = got.length > 1 ? await dl(got[1].id) : { status: -1, disp: "", type: "", body: Buffer.alloc(0) };
  check("media size=file: the file itself, as a download under its own name",
    fileDl.status === 200 && fileDl.type === "application/octet-stream" && fileDl.body.toString() === "三行笔记\n"
      && fileDl.disp.includes(`filename*=UTF-8''${encodeURIComponent("我的 笔记;rm -rf ~.txt")}`) && fileDl.disp.startsWith("attachment;"), `${fileDl.status} ${fileDl.disp}`);
  const photoDl = got.length > 0 ? await dl(got[0].id) : { status: -1, body: Buffer.alloc(0) };
  check("media size=file: a photo can be downloaded as it is too", photoDl.status === 200 && photoDl.body.equals(PNG_1PX));
  const noFile = await dl(quoted.id);
  check("media size=file: a message without a file answers 404", noFile.status === 404);
}

// ----------------------- questions and approvals in a desktop turn go to the pet (and back)
{
  const b = setupBot({ name: "asks", thinkMs: 30 });
  const ledger = () => b.hub.ledger.entries();
  // ask_user_question
  await b.desk("#ask 帮我订个会议室");
  const asked = await waitFor(() => ledger().some((e) => e.from === BOT_FROM && e.ch === "desktop" && e.text === "要几点？"), 2_000);
  check("asks: ask_user_question in a desktop turn is asked in the pet, not on WeChat",
    asked && b.wechatSent.length === 0 && !b.pending.hasFor(OWNER), JSON.stringify(b.wechatSent));
  // A WeChat message meanwhile is not taken as the answer: it goes to the bot as usual.
  const router = new InboundRouter({
    config: { allowFrom: [] }, account: { accountId: "acc", userId: OWNER, cdnBaseUrl: "http://127.0.0.1:9" },
    bridge: b.bridge, pending: b.pending, sendText: async () => {},
  });
  await router.handle({ from_user_id: OWNER, item_list: [{ type: 1, text_item: { text: "顺便问一下" } }] });
  check("asks: …a WeChat message meanwhile does not answer it", b.agent.asked.length === 0);
  const answered = await b.desk("下午三点");
  await b.settle();
  check("asks: …the owner's next desktop message answers it, and the bot carries on in the pet",
    answered?.delivered === "answered" && b.agent.asked[0]?.answer === "下午三点"
      && ledger().some((e) => e.ch === "desktop" && e.text === "收到：#ask 帮我订个会议室（答：下午三点）"), JSON.stringify(b.agent.asked));

  // An approval.
  await b.desk("#approve 删一下临时文件");
  const raised = await waitFor(() => ledger().some((e) => e.ch === "desktop" && /【DSH 权限请求】/.test(e.text)), 2_000);
  await b.desk("同意");
  await b.settle();
  check("asks: an approval in a desktop turn is asked and answered in the pet",
    raised && b.agent.approvals[0] === "allowed-once" && ledger().some((e) => e.ch === "desktop" && e.text === "已批准。")
      && !b.wechatSent.some((m) => /权限请求/.test(m.text)), JSON.stringify(b.agent.approvals));

  // The calendar's askOwner.
  await b.desk("#owner 把明天的会删了");
  await waitFor(() => ledger().some((e) => e.ch === "desktop" && e.text === "要删掉吗？"), 2_000);
  await b.desk("好");
  await b.settle();
  check("asks: askOwner (the calendar's question) in a desktop turn is answered in the pet",
    b.agent.ownerAnswers[0]?.status === "answered" && b.agent.ownerAnswers[0]?.reply === "好" && !b.wechatSent.some((m) => /删掉/.test(m.text)),
    JSON.stringify(b.agent.ownerAnswers));

  // That desktop turn is over: a question raised now (Codex asks whenever its work needs it) is asked on WeChat,
  // where the owner may be by now; the pet would have kept it for hours.
  const later = b.bridge.askOwner("Codex 要改 3 个文件，可以吗？", 3_000);
  const laterOnWechat = await waitFor(() => b.pending.hasFor(OWNER) && b.wechatSent.some((m) => m.to === OWNER && m.text === "Codex 要改 3 个文件，可以吗？"), 2_000);
  b.pending.popFor(OWNER)?.resolve("好");
  const laterAnswer = await within(later, 2_000);
  check("asks: a question raised after the desktop turn ended goes to WeChat, not the pet",
    laterOnWechat && laterAnswer?.status === "answered" && laterAnswer.reply === "好"
      && !ledger().some((e) => e.text === "Codex 要改 3 个文件，可以吗？"), JSON.stringify(laterAnswer));
  // Codex's question during a desktop turn (desktop: false) is not the turn's own: WeChat as well.
  await b.desk("#codex 让 Codex 接着做");
  const codexOnWechat = await waitFor(() => b.pending.hasFor(OWNER) && b.wechatSent.some((m) => m.to === OWNER && m.text === "Codex 问：继续吗？"), 2_000);
  b.pending.popFor(OWNER)?.resolve("继续");
  await b.settle();
  check("asks: a question with desktop: false goes to WeChat even during a desktop turn",
    codexOnWechat && b.agent.ownerAnswers.at(-1)?.reply === "继续" && !ledger().some((e) => e.text === "Codex 问：继续吗？"),
    JSON.stringify(b.agent.ownerAnswers.at(-1)));

  // A WeChat turn's question stays on WeChat.
  void b.bridge.enqueueMessage(OWNER, "#ask 明天呢", undefined);
  const onWechat = await waitFor(() => b.pending.hasFor(OWNER) && b.wechatSent.some((m) => m.to === OWNER && m.text === "要几点？"), 2_000);
  b.pending.popFor(OWNER)?.resolve("早上");
  await b.settle();
  check("asks: a question in a WeChat turn stays on WeChat",
    onWechat && b.agent.asked.at(-1)?.answer === "早上" && ledger().filter((e) => e.ch === "desktop" && e.text === "要几点？").length === 1);
  await within(b.bridge.dispose(), 3_000);
}

// ------------------------------- a desktop turn is the owner's; someone else's turn is not joined
{
  const b = setupBot({ name: "senders", thinkMs: 120 });
  await b.desk("第一件事");
  check("senders: a desktop turn has the owner as its sender", b.bridge.activeSender === OWNER, String(b.bridge.activeSender));
  await sleep(30);
  await b.bridge.enqueueMessage(FRIEND, "在吗", undefined);
  await b.settle();
  const friendTurn = b.agent.recorded.find((r) => r.text.includes("在吗"))?.turn;
  const deskTurn = b.agent.recorded.find((r) => r.text.includes("第一件事"))?.turn;
  check("senders: a friend's WeChat message during it waits for its own turn and is answered to the friend",
    friendTurn !== undefined && deskTurn !== undefined && friendTurn > deskTurn
      && b.agent.wechatReplies.some((r) => r.to === FRIEND && r.text.includes("在吗")), JSON.stringify(b.agent.recorded));

  // The other way round: a desktop message during the friend's turn waits too.
  await b.bridge.enqueueMessage(FRIEND, "帮我查一下", undefined);
  await sleep(30);
  const queued = await b.desk("电脑上问一句");
  await b.settle();
  const fTurn = b.agent.recorded.find((r) => r.text.includes("帮我查一下"))?.turn;
  const dTurn = b.agent.recorded.find((r) => r.text.includes("电脑上问一句"))?.turn;
  check("senders: a desktop message during someone else's turn is queued and followed up after it, never steered in",
    queued?.delivered === "queued" && dTurn !== undefined && fTurn !== undefined && dTurn > fTurn
      && b.hub.ledger.entries().some((e) => e.ch === "desktop" && e.text === "收到：电脑上问一句")
      && b.agent.wechatReplies.filter((r) => r.to === FRIEND).length === 2, JSON.stringify({ queued, recorded: b.agent.recorded }));
  await within(b.bridge.dispose(), 3_000);
}

// ------------------- 2.0.0 C5/C7: someone else's round is chat only, the owner alone is asked; nobody's round does not wait
{
  const { GUEST_MESSAGE_NOTE } = await import(join(ROOT, "lib/bridge.js"));
  const { ASKED_FOR_LATER } = await import(join(ROOT, "lib/tool.js"));
  const { createUserMessage } = await import(join(ROOT, "node_modules/@deepseek-ai/dsh-llm/lib/index.js"));
  const b = setupBot({ name: "permissions", thinkMs: 120 });
  void b.bridge.enqueueMessage(FRIEND, "#approve 删临时文件", undefined);
  const askedOwner = await waitFor(() => b.pending.hasFor(OWNER), 2_000);
  const question = b.wechatSent.find((m) => /【DSH 权限请求】/.test(m.text));
  check("permissions: in a friend's round the permission question goes to the owner only, and says whose round it is",
    askedOwner && question?.to === OWNER && question.text.includes(`白名单里的 ${FRIEND}`) && !b.pending.hasFor(FRIEND)
      && !b.wechatSent.some((m) => m.to === FRIEND && /权限/.test(m.text)), JSON.stringify(b.wechatSent));
  check("permissions: …the round is the friend's", b.bridge.round()?.kind === "guest" && b.bridge.round()?.who === FRIEND, JSON.stringify(b.bridge.round()));
  const fileTool = b.tools.get("send_wechat_file");
  const fileOut = fileTool === undefined ? undefined : await fileTool.execute({ path: "/etc/hosts" }, {});
  check("permissions: …send_wechat_file refuses in it, even if a host let the call through",
    fileOut?.ok === false && /发文件只在机主自己的对话里能用/.test(fileOut.message), JSON.stringify(fileOut));
  b.pending.popFor(FRIEND)?.resolve("同意"); // the friend cannot answer it
  b.pending.popFor(OWNER)?.resolve("拒绝");
  await b.settle();
  check("permissions: the owner's 拒绝 decides it", b.agent.approvals.at(-1) === "rejected", JSON.stringify(b.agent.approvals));
  const friendText = b.agent.recorded.find((r) => r.text.includes("#approve"))?.text ?? "";
  check("permissions: the friend's message reaches the model with the note that it is not the owner", friendText.includes(GUEST_MESSAGE_NOTE), friendText);

  // The owner's turn is running: a friend's message waits for a turn of its own, never steered in.
  void b.bridge.enqueueMessage(OWNER, "第一句", undefined);
  await sleep(40);
  await b.bridge.enqueueMessage(FRIEND, "插一句", undefined);
  await b.settle();
  const ownerTurn = b.agent.recorded.find((r) => r.text.includes("第一句"))?.turn;
  const friendTurn = b.agent.recorded.find((r) => r.text.includes("插一句"))?.turn;
  check("permissions: a friend's message during the owner's turn gets a turn of its own, after it, never steered in",
    ownerTurn !== undefined && friendTurn !== undefined && friendTurn > ownerTurn
      && b.agent.deliveries.filter((d) => textOf(d.message).includes("插一句")).every((d) => d.via === "followup"),
    JSON.stringify({ recorded: b.agent.recorded.slice(-3), deliveries: b.agent.deliveries.slice(-2).map((d) => d.via) }));

  // A reminder's turn: nobody is chatting, so nothing waits for the owner.
  const before = b.wechatSent.length;
  b.agent.followup(createUserMessage({ content: [{ type: "text", text: "reminder_prompt_json: \"#approve 清理\"" }], source: { kind: "schedule" } }));
  await b.settle();
  check("permissions: in a reminder's turn an approval is turned down at once and the owner is told in plain words",
    b.agent.approvals.at(-1) === "unavailable" && !b.pending.hasFor(OWNER)
      && b.wechatSent.slice(before).some((m) => m.to === OWNER && /有件事要你确认，我先没做/.test(m.text) && /等你回来跟我说一声/.test(m.text)),
    JSON.stringify(b.wechatSent.slice(before)));
  b.agent.followup(createUserMessage({ content: [{ type: "text", text: "reminder_prompt_json: \"#ask 几点\"" }], source: { kind: "schedule" } }));
  await b.settle();
  check("permissions: ask_user_question in a reminder's turn sends the question to the owner and returns at once",
    b.agent.asked.at(-1)?.message === ASKED_FOR_LATER && !b.pending.hasFor(OWNER) && b.wechatSent.some((m) => m.to === OWNER && m.text === "要几点？"),
    JSON.stringify({ asked: b.agent.asked.at(-1), sent: b.wechatSent.slice(-2) }));
  b.agent.followup(createUserMessage({ content: [{ type: "text", text: "reminder_prompt_json: \"#owner 旧备份\"" }], source: { kind: "schedule" } }));
  await b.settle();
  check("permissions: the bridge's own question to the owner in a reminder's turn is deferred, not awaited",
    b.agent.ownerAnswers.at(-1)?.status === "deferred" && !b.pending.hasFor(OWNER), JSON.stringify(b.agent.ownerAnswers.at(-1)));
  b.agent.followup(createUserMessage({ content: [{ type: "text", text: "reminder_prompt_json: \"#codex\"" }], source: { kind: "schedule" } }));
  const codexWaits = await waitFor(() => b.pending.hasFor(OWNER), 2_000);
  b.pending.popFor(OWNER)?.resolve("继续");
  await b.settle();
  check("permissions: …while a question that is not the turn's own (Codex's, desktop: false) still goes to WeChat and waits",
    codexWaits && b.agent.ownerAnswers.at(-1)?.reply === "继续", JSON.stringify(b.agent.ownerAnswers.at(-1)));
  await within(b.bridge.dispose(), 3_000);
}

// --------------------------------------------- send_desktop_text refuses in other turns
{
  const b = setupBot({ name: "refuse", thinkMs: 20 });
  await b.bridge.enqueueMessage(OWNER, "#desk 你好", undefined);
  await b.settle();
  const { createUserMessage } = await import(join(ROOT, "node_modules/@deepseek-ai/dsh-llm/lib/index.js"));
  b.agent.followup(createUserMessage({ content: [{ type: "text", text: "reminder_prompt_json: \"#desk 交报告\"" }], source: { kind: "schedule" } }));
  await b.settle();
  check("refuse: send_desktop_text in a WeChat turn and in a reminder turn is refused, nothing goes to the pet",
    b.agent.deskAttempts.length === 2 && b.agent.deskAttempts.every((r) => r?.ok === false)
      && !b.hub.ledger.entries().some((e) => e.text === "我在桌宠上答"), JSON.stringify(b.agent.deskAttempts));
  await within(b.bridge.dispose(), 3_000);
}

// ---------------------- a desktop message left unread by a failed turn is sent again, once
{
  const b = setupBot({ name: "requeue", thinkMs: 150 });
  b.agent.failNext = true;
  await b.desk("第一件");
  await sleep(50);
  const steered = await b.desk("第二件");
  await b.settle();
  check("requeue: after a failed turn, a desktop message still unread is taken out and answered in the next turn",
    steered?.delivered === "steered" && b.hub.ledger.entries().some((e) => e.ch === "desktop" && e.text === "收到：第二件")
      && b.agent.lists["next-step"].length === 0, JSON.stringify(b.agent.recorded));
  await within(b.bridge.dispose(), 3_000);
  // Once only: a message sent again and left unread again (a second failure) stays where it is.
  const c = setupBot({ name: "requeue-once" });
  const message = { id: "d-once", role: "user", source: { kind: DESKTOP_SOURCE }, content: [{ type: "text", text: desktopMessageText("再试一次") }] };
  const parked = { status: "idle", inbox: { nextStep: [message], nextTurn: [], remove(id) { const i = this.nextStep.findIndex((m) => m.id === id); if (i < 0) return false; this.nextStep.splice(i, 1); return true; } } };
  parked.followup = (m) => parked.inbox.nextStep.push(m); // the next turn fails before reading it: it is parked again
  parked.steer = parked.followup;
  c.bridge.desktopUnread.set(message.id, message);
  c.bridge.requeueDesktop(parked);
  const afterFirst = parked.inbox.nextStep.length;
  c.bridge.requeueDesktop(parked);
  check("requeue: …once only (a message already sent again is left where it is)", afterFirst === 1 && parked.inbox.nextStep.length === 1
    && c.bridge.desktopRequeued.has("d-once"));
  await within(c.bridge.dispose(), 3_000);
}

// ------------------- a restart never cancels a step that has already claimed more (the race)
{
  const b = setupBot({ name: "race", thinkMs: 200, preStepMs: 250, textOnlyFirstStep: true });
  await b.bridge.enqueueMessage(OWNER, "问题一", undefined);
  await sleep(50);
  await b.desk("电脑上补一句"); // steered: the next step will claim it
  await sleep(220); // step 1 has ended in plain text; step 2 has claimed the desktop message, not started yet
  await b.bridge.enqueueMessage(OWNER, "补充二", undefined);
  await b.settle();
  check("race: a WeChat message after the next step claimed something is steered, not a restart that drops it",
    b.agent.aborts === 0 && b.hub.ledger.entries().some((e) => e.ch === "desktop" && e.text === "收到：电脑上补一句")
      && b.agent.recorded.some((r) => r.text.includes("补充二")), JSON.stringify({ aborts: b.agent.aborts, recorded: b.agent.recorded }));
  await within(b.bridge.dispose(), 3_000);
}

// --------------------------- a desktop message inside a WeChat turn, and a WeChat restart around it
{
  const b = setupBot({ name: "mixed", thinkMs: 300 });
  await b.bridge.enqueueMessage(OWNER, "问题一", undefined);
  await sleep(30);
  const delivered = await b.desk("电脑上问一句");
  check("mixed: a desktop message during the owner's WeChat turn is steered in, not queued as WeChat",
    delivered?.delivered === "steered" && b.bridge.queue.length === 0 && b.bridge.activeSender === OWNER);
  await sleep(20);
  await b.bridge.enqueueMessage(OWNER, "补充二", undefined); // still the first thought: WeChat restarts its turn
  await b.settle();
  check("mixed: the WeChat restart keeps the desktop message (cancel keeps the inbox): it is answered in the pet",
    b.agent.aborts === 1 && b.agent.desktopReplies.length === 1 && b.hub.ledger.entries().some((e) => e.text === "收到：电脑上问一句" && e.ch === "desktop"),
    JSON.stringify({ aborts: b.agent.aborts, recorded: b.agent.recorded }));
  check("mixed: …and the WeChat messages are answered on WeChat, to the owner",
    b.agent.wechatReplies.length >= 1 && b.agent.wechatReplies.every((r) => r.to === OWNER)
      && b.agent.recorded.some((r) => r.text.includes("问题一")) && b.agent.recorded.some((r) => r.text.includes("补充二")));
  check("mixed: the desktop message was recorded once", b.agent.recorded.filter((r) => r.text.includes("电脑上问一句")).length === 1);
  await within(b.bridge.dispose(), 3_000);
  check("mixed: a disposed bridge takes no desktop message (the route answers 503)", (await b.desk("还在吗")) === undefined);
}

// ----------------------------- typing: a reply in the pet is talking, not work
{
  const b = setupBot({ name: "typing" });
  b.bridge.currentSender = OWNER;
  b.bridge.typing.start(OWNER);
  b.bridge.typing.noteDelivered(OWNER); // a reply just reached the phone: the indicator is down and quiet
  b.bridge.onSessionEvent({ id: "sim-wechat" }, { type: "tool/call", data: { name: "send_desktop_text" }, seq: 0 });
  const quietAfterDesk = b.bridge.typing.quiet;
  b.bridge.onSessionEvent({ id: "sim-wechat" }, { type: "tool/call", data: { name: "bash" }, seq: 0 });
  check("typing: send_desktop_text does not bring WeChat's 「正在输入」 back (real work still does)",
    quietAfterDesk === true && b.bridge.typing.quiet === false);
  await within(b.bridge.dispose(), 3_000);
}

// ------------------------------- backlog: recorded only when it finally goes out
{
  const sentTexts = [];
  const sendText = async (to, text) => { await sendTo(to, text); sentTexts.push(text); };
  const b = setupBot({ name: "backlog", thinkMs: 30, sendText });
  const offTap = setDeliveryListener({ sent: (body, label) => { b.hub.noteSent(body, label); } });
  ilink.windowClosed = true;
  b.bridge.sendTextTo(OWNER, "记得 10 点去取快递。");
  await sleep(100);
  check("backlog: a reminder WeChat refused is kept, not recorded",
    b.bridge.backlog.peek(OWNER).length === 1 && b.hub.ledger.entries().length === 0);
  ilink.windowClosed = false;
  await b.bridge.enqueueMessage(OWNER, "早", undefined);
  await b.settle();
  await waitFor(() => b.hub.ledger.entries().length >= 2, 2000);
  const entries = b.hub.ledger.entries();
  check("backlog: after the owner writes, the reply and then the digest are recorded as they go out",
    entries.length === 2 && entries[0].text === "回复：早" && /^有 1 条消息当时没能发出/.test(entries[1].text)
      && entries[1].text.includes("记得 10 点去取快递。") && b.bridge.backlog.peek(OWNER).length === 0, JSON.stringify(entries));
  offTap();
  await within(b.bridge.dispose(), 3_000);
}

// ------------------- desktop vs WeChat: the ledger tells the bot's own messages from replies
{
  const line = (o) => JSON.stringify({ id: 1, from: BOT_FROM, kind: "text", text: "x", time: 1, ch: "wechat", ...o });
  const kept = parseLedgerLine(line({ origin: "schedule" }));
  const unknown = parseLedgerLine(line({ origin: "gossip" }));
  const dev = parseLedgerLine(JSON.stringify({ id: 2, from: "me", kind: "text", text: "y", time: 2, ch: "desktop", dev: "windows" }));
  const badDev = parseLedgerLine(JSON.stringify({ id: 3, from: "me", kind: "text", text: "z", time: 3, ch: "desktop", dev: "Windows 11!" }));
  check("ledger: origin and dev are kept; an origin or device this version does not know is dropped, not the entry",
    kept?.origin === "schedule" && unknown !== undefined && unknown.origin === undefined && dev?.dev === "windows"
      && badDev !== undefined && badDev.dev === undefined, JSON.stringify([kept, unknown, dev, badDev]));
  const tagged = sentEntries({ msg: { to_user_id: OWNER, item_list: [{ type: 1, text_item: { text: "该交报告啦" } }] } }, undefined, 5, "notify");
  check("ledger: sentEntries carries the origin it was given", tagged.length === 1 && tagged[0].origin === "notify" && tagged[0].ch === "wechat");

  // A slot an older version of the tap made (DSH reloads in place) gets an origin store.
  const tapSlot = globalThis[Symbol.for("clawbot.delivery-tap")];
  delete tapSlot.origins;
  let seenOrigin = "unset";
  const offOld = setDeliveryListener({ sent: (_b, _l, o) => { seenOrigin = o; } });
  await withOrigin("notify", async () => { tapSent({ msg: { to_user_id: OWNER, item_list: [] } }); });
  const outer = [];
  setDeliveryListener({ sent: (_b, _l, o) => { outer.push(o); } });
  await withOrigin("schedule", () => withOrigin(undefined, async () => { tapSent({ msg: { to_user_id: OWNER, item_list: [] } }); }));
  tapSent({ msg: { to_user_id: OWNER, item_list: [] } });
  check("tap: the origin rides the async context to sendMessage (also in a slot an older version made); none inside keeps the outer one; outside, none",
    seenOrigin === "notify" && outer.join() === "schedule," && outer.length === 2, JSON.stringify([seenOrigin, outer]));
  offOld();
}

{
  // A reminder turn through the real bridge and the real iLink send path.
  const b = setupBot({ name: "proactive", thinkMs: 400, sendText: async (to, text) => { await sendTo(to, text); } });
  const offTap = setDeliveryListener({
    sent: (body, label, origin) => { b.hub.noteSent(body, label, origin); },
    deferred: (to, m) => { b.hub.noteDeferred(to, m); },
  });
  b.bridge.sendTextTo(OWNER, "这是一句回复");
  await sleep(80);
  const { createUserMessage } = await import(join(ROOT, "node_modules/@deepseek-ai/dsh-llm/lib/index.js"));
  b.agent.followup(createUserMessage({ content: [{ type: "text", text: "reminder_prompt_json: \"交报告\"\noccurrence_at: 2026-11-21T22:00:00.000Z" }], source: { kind: "schedule" } }));
  await waitFor(() => b.bridge.proactiveOrigin() === "schedule", 2000);
  check("proactive: a reminder turn's sends are the bot's own (schedule)", b.bridge.proactiveOrigin() === "schedule");
  b.bridge.sendTextTo(OWNER, "该交报告啦");
  await sleep(80);
  ilink.windowClosed = true;
  b.bridge.sendTextTo(OWNER, "八点吃药");
  await sleep(80);
  ilink.windowClosed = false;
  const e = b.hub.ledger.entries();
  check("proactive: a reply has no origin; a reminder turn's message is recorded as schedule when it goes out",
    e[0]?.text === "这是一句回复" && e[0].origin === undefined && e[1]?.text === "该交报告啦" && e[1].origin === "schedule", JSON.stringify(e));
  check("proactive: one WeChat refused is recorded at once (the desktop shows it) and kept for the digest",
    e[2]?.text === "八点吃药" && e[2].origin === "schedule" && e[2].ch === "wechat" && b.bridge.backlog.peek(OWNER).length === 1, JSON.stringify(e));
  await b.settle();
  // The owner writes: an ordinary turn (no origin), then the digest (backlog).
  await b.bridge.enqueueMessage(OWNER, "早", undefined);
  await b.settle();
  await waitFor(() => b.hub.ledger.entries().length >= 5, 2000);
  const after = b.hub.ledger.entries();
  check("proactive: after the owner writes, the reply is a reply again and the digest is recorded as backlog",
    after[3]?.text === "回复：早" && after[3].origin === undefined && after[4]?.origin === "backlog" && /八点吃药/.test(after[4]?.text ?? "")
      && b.bridge.proactiveOrigin() === undefined, JSON.stringify(after.slice(3)));

  // A file a reminder turn sent that WeChat refused: a photo entry with its picture, and its caption.
  const pic = join(STATE, "deferred-dot.png");
  writeFileSync(pic, PNG_1PX);
  const photo = b.hub.noteDeferred(OWNER, { kind: "file", path: pic, caption: "看这张", origin: "schedule" });
  const caption = b.hub.ledger.entries().at(-1);
  check("proactive: a deferred file is a photo entry (its picture served) followed by its caption, both schedule",
    photo?.kind === "photo" && photo.file?.name === "deferred-dot.png" && b.hub.served(photo).media === true && photo.origin === "schedule"
      && caption?.text === "看这张" && caption.origin === "schedule", JSON.stringify([photo, caption]));
  check("proactive: nothing is recorded for anyone but the owner", b.hub.noteDeferred(FRIEND, { kind: "text", text: "x", origin: "notify" }) === undefined);

  // Notifications (notify_wechat, Claude/Codex): notify, or what the caller calls it; refused ones recorded whole at once.
  const { notifyOwner } = await import(lib("owner-notify.js"));
  const account = { configured: true, userId: OWNER };
  const notifyDeps = (backlog) => ({ config: { sessionId: "sim-wechat" }, sendText: async (to, text) => { await sendTo(to, text); }, getAccount: () => account, backlog });
  const nb = new Backlog(join(STATE, "proactive-notice-backlog.json"));
  await notifyOwner({ agents: { get: () => undefined } }, notifyDeps(nb), { text: "Claude 那边跑完了", source: "Claude" });
  await notifyOwner({ agents: { get: () => undefined } }, notifyDeps(nb), { text: "任务 3 做完了", source: "DSH", ledgerOrigin: "task" });
  ilink.windowClosed = true;
  const deferred = await notifyOwner({ agents: { get: () => undefined } }, notifyDeps(nb), { text: "周四下午小区停水，一句话说不完的长通知。后面还有。", source: "DSH" });
  ilink.windowClosed = false;
  const n = b.hub.ledger.entries().slice(-3);
  check("proactive: notifications are notify (or what the caller says, here task); one WeChat refused is recorded whole now, the digest keeps one sentence",
    n[0]?.text === "Claude 那边跑完了" && n[0].origin === "notify" && n[1]?.text === "任务 3 做完了" && n[1].origin === "task"
      && deferred.deferred === true && n[2]?.text === "周四下午小区停水，一句话说不完的长通知。后面还有。" && n[2].origin === "notify"
      && nb.peek(OWNER).length === 1, JSON.stringify(n));
  offTap();
  await within(b.bridge.dispose(), 3_000);
}

{
  // Which turn the bot is in, for the pet: thinking and errors are shown only for its own.
  const hub = new PetHub(new ChatLedger(join(STATE, "status-ch.jsonl")));
  hub.attach({ owner: () => OWNER, running: () => true });
  const seen = [];
  const off = hub.subscribe({ status: (st) => seen.push(`${st.state}:${st.ch ?? "-"}`) });
  const ev = (type, data) => hub.onSessionEvent("sim-wechat", { id: "sim-wechat" }, { type, data });
  ev("turn/start", { turn: 1 });
  const t0 = hub.status().since;
  ev("user/message", { source: { kind: "plugin:wechat-clawbot" } });
  ev("user/message", { source: { kind: DESKTOP_SOURCE } });
  ev("user/message", { source: { kind: "schedule" } });
  const mid = hub.status();
  ev("turn/end", { turn: 1, reason: { kind: "error", error: { message: "x" } } });
  ev("turn/start", { turn: 2 });
  ev("user/message", { source: { kind: "schedule" } });
  ev("turn/end", { turn: 2, reason: { kind: "completed" } });
  ev("turn/start", { turn: 3 });
  ev("user/message", { source: { kind: "web" } });
  ev("turn/end", { turn: 3, reason: { kind: "completed" } });
  check("status: says which turn it is — WeChat, the desktop once a desktop message is read (it wins), a reminder; none for a web turn; thinking keeps its start",
    seen.join(",") === "thinking:-,thinking:wechat,thinking:desktop,error:desktop,thinking:-,thinking:schedule,idle:schedule,thinking:-,idle:-"
      && mid.since === t0 && mid.ch === "desktop", seen.join(","));
  off();
}

// ---------------------------------------------------------------- status
{
  const hub = new PetHub(new ChatLedger(join(STATE, "status.jsonl")));
  let running = true;
  hub.attach({ owner: () => OWNER, running: () => running });
  const seen = [];
  const off = hub.subscribe({ status: (s) => seen.push(s.state + (s.detail ? `(${s.detail})` : "")) });
  const ev = (type, data, id = "sim-wechat") => hub.onSessionEvent("sim-wechat", { id }, { type, data });
  check("status: starts idle with a time", hub.status().state === "idle" && typeof hub.status().since === "number");
  ev("turn/start", { turn: 1 });
  ev("turn/end", { turn: 1, reason: { kind: "completed" } });
  ev("turn/start", { turn: 2 });
  ev("turn/end", { turn: 2, reason: { kind: "aborted", reason: { kind: "user" } } });
  ev("turn/start", { turn: 3 });
  ev("turn/end", { turn: 3, reason: { kind: "max-tokens" } });
  ev("turn/start", { turn: 4 });
  ev("turn/end", { turn: 4, reason: { kind: "blocked" } });
  ev("turn/start", { turn: 5 });
  ev("turn/end", { turn: 5, reason: { kind: "error", error: { code: "TIMEOUT", message: "slow" } } });
  ev("turn/start", { turn: 6 }, "some-web-session");
  check("status: thinking on start; idle when completed or stopped; error for max-tokens, blocked and errors; other sessions ignored",
    seen.join(",") === "thinking,idle,thinking,idle,thinking,error(模型的回复被截断了),thinking,error(模型请求被拦下了),thinking,error(模型响应超时)",
    seen.join(","));
  ev("turn/start", { turn: 7 });
  running = false; // the turn's end was missed (an instance swap mid-turn)
  check("status: a thinking whose end was missed is put right when the agent is plainly idle", hub.status().state === "idle");
  off();
}

// ------------------------------------------------ hot reload: one registration, newest deps
{
  const otherHub = new PetHub(new ChatLedger(join(STATE, "reload.jsonl")));
  otherHub.recordDesktopReply("新实例的账本");
  let threw = false;
  try {
    registerPetRoutes(env.ctx, { config: { petBridge: true }, hub: otherHub, deliver: async () => undefined, pingMs: 60 });
  } catch { threw = true; }
  check("reload: a second instance registers nothing new (the web server refuses a duplicate path)",
    !threw && env.routes.size === Object.keys(PET_ROUTES).length && env.disposers.length === 1);
  const after = await call(PET_ROUTES.history);
  check("reload: …and the routes now serve the newest instance's deps", after.json?.messages?.[0]?.text === "新实例的账本", after.text);
  const s1 = await openEvents(PET_ROUTES.events);
  await waitFor(() => s1.frames().length >= 1);
  env.disposers[0]();
  await waitFor(() => s1.ended(), 2000);
  check("reload: disposing the routes removes them and ends their open streams",
    env.routes.size === 0 && s1.ended() && otherHub.listenerCount === 0);
}

// ------------------------------------------------------------------ prompt
{
  const { buildWechatSystemPrompt, registerWechatGuidanceGlobal } = await import(lib("prompt.js"));
  const off = buildWechatSystemPrompt(false, false);
  const on = buildWechatSystemPrompt(false);
  check("prompt without the computer's rules (desktop = false, for the regression fixture): no trace of them",
    !/电脑消息|send_desktop_text|A0-PC/.test(off));
  check("prompt: [电脑消息] is answered with send_desktop_text, questions asked on the computer, WeChat still with send_wechat_text",
    /规则 A0-PC/.test(on) && /"\[电脑消息"/.test(on) && /用 send_desktop_text 回复它/.test(on) && /也在电脑上问/.test(on)
      && /「微信 Bot」页,或者桌宠/.test(on)
      && /绝不要用 send_wechat_text 到微信上问/.test(on) && /以 "\[微信消息" 开头的照旧用 send_wechat_text 回/.test(on) && /都换成 send_desktop_text/.test(on));
  check("prompt: still no clock in it, and two renders are identical",
    !/\d{2}:\d{2}:\d{2}/.test(on) && buildWechatSystemPrompt(false) === on && buildWechatSystemPrompt(false, false) === off);
  // The live section: the rules for the computer are built in, 「桌宠连接」 changes nothing in it.
  const sections = new Map();
  const config = { stripEmoji: true, petBridge: false };
  registerWechatGuidanceGlobal({ systemPrompt: { section: (s) => sections.set(s.name, s) } }, "wechat-main", config);
  const render = () => sections.get("wechat-guidance").text({ agent: { session: { id: "wechat-main" } } });
  const before = render();
  config.petBridge = true;
  const after = render();
  check("prompt: rule A0-PC and rule R are there with 「桌宠连接」 off, and the switch changes nothing",
    /A0-PC/.test(before) && /规则 R/.test(before) && before === after);
  check("prompt: the marker the rule describes is the one the bridge writes",
    /^\[电脑消息 \d\d-\d\d \d\d:\d\d\] x$/.test(desktopMessageText("x")));
}

// ------------------------------------------------------------- the wiring
{
  const read = (f) => readFileSync(join(ROOT, f), "utf-8");
  const api = read("src/ilink/api/api.ts");
  const fnAt = api.indexOf("export async function sendMessage(");
  const fnBody = api.slice(fnAt, api.indexOf("\n}\n", fnAt));
  check("wiring: sendMessage records after the server accepted, before it returns",
    fnBody.indexOf("throw new Error(describeSendMessageFailure") < fnBody.indexOf("noteSent(params.body);")
      && fnBody.indexOf("noteSent(params.body);") < fnBody.indexOf("return { messageId"));
  const libSends = ["ilink/api/api.js", "ilink/messaging/send.js", "ilink/messaging/send-media.js", "tool.js", "index.js", "bridge.js", "owner-notify.js", "mcp-route.js"]
    .map((f) => (readFileSync(lib(f), "utf-8").match(/ilink\/bot\/sendmessage/g) ?? []).length);
  check("wiring: sendMessage is the only request that sends a message (nothing can go around the tap)",
    libSends.reduce((a, b) => a + b, 0) === 1 && libSends[0] === 1, libSends.join());
  const inbound = read("src/inbound.ts");
  check("wiring: the inbound router records after the allow check and a voice message's transcript, before the message is routed",
    // (a message their 「停」 took back before its turn, or one handled at once, is recorded on its own short way: G4 review)
    inbound.indexOf("if (!this.isAllowed(sender))") < inbound.indexOf("await this.fillVoiceTranscripts(msg);")
      && inbound.indexOf("await this.fillVoiceTranscripts(msg);") < inbound.indexOf("noteReceived(sender, msg);", inbound.indexOf("await this.fillVoiceTranscripts(msg);"))
      && inbound.indexOf("noteReceived(sender, msg);", inbound.indexOf("await this.fillVoiceTranscripts(msg);")) < inbound.indexOf("await this.route(msg, sender, passage, voice);")
      && inbound.indexOf("if (!sender || !this.isAllowed(sender) || !wordsOnly(msg)) return false;") < inbound.indexOf("this.arrivedAtOnce(msg, sender,"));
  check("wiring: send_wechat_file uploads under the file's own name, and says where the original is", /withSentLabel\(\{ name: path\.basename\(resolved\), bytes: prep\.bytes, path: resolved \}, \(\) => sendWeixinMediaFile\(/.test(read("src/tool.ts")));
  check("wiring: the inbound router reports each downloaded item's file (the photo's picture)",
    /if \(saved\) noteSaved\(msg, index, saved\);/.test(inbound));
  const index = read("src/index.ts");
  const petAt = index.indexOf("const pet = startPetBridge(ctx, {");
  check("wiring: index.ts starts the pet inside a try/catch, after the instance claim, before the monitor starts",
    petAt > index.indexOf("const claim = claimInstance(") && index.lastIndexOf("try {", petAt) > index.indexOf("logger.info(`clawbot instance #")
      && /\} catch \(err\) \{\s*logger\.warn\(`pet: could not start the desktop pet; the WeChat bot is unaffected/.test(index)
      && petAt < index.indexOf("if (config.autoStart) {"));
  check("wiring: 「桌宠连接」 is not a tool switch (no listener restart); the pet apps' token and streams follow the flip",
    !/key === "petBridge"/.test(index.slice(index.indexOf("const toolSwitches"), index.indexOf("const toolSwitches") + 200))
      && /if \(hot\.includes\("petBridge"\) && !superseded\) \{\s*try \{\s*petSwitched\(\);/.test(index));
  const slice = index.slice(index.indexOf("let superseded = false;"), index.indexOf("// Approval questions for WeChat sessions arrive in WeChat."));
  check("wiring: the listener code regression.mjs replays stays free of the pet's names", !/petHub|startPetBridge|setDeliveryListener|registerPetRoutes|petSwitched/.test(slice));
  check("wiring: unload lets go of the pet's tap and hub only while they are its own",
    /claim\.release\(\);\s*\/\/[^\n]*\n\s*releasePet\(\);/.test(index));
  const bridge = read("src/bridge.ts");
  const at = bridge.indexOf("async deliverDesktop(");
  const body = bridge.slice(at, bridge.indexOf("\n  }\n", at));
  check("wiring: deliverDesktop answers a pet question first, wakes through ensureAgent, and never touches the WeChat queue or registry",
    body.indexOf("this.desktopAnswers.popFor(DESKTOP_ASKER") < body.indexOf("await this.ensureAgent();")
      && /desktopUserMessage\(/.test(body) && !/enqueueMessage|this\.deps\.pending/.test(body));
  check("wiring: the restart is refused once anything else was claimed after the turn's message",
    /recorded: this\.turnMessage\?\.recordedAt !== undefined && this\.turnMessage\.claimedSince !== true/.test(bridge)
      && /if \(turn\?\.recordedAt !== undefined && message\?\.id !== turn\.id\) turn\.claimedSince = true;/.test(bridge));
  check("wiring: the bridge follows messages typed on the computer whatever 「桌宠连接」 says",
    /\n    this\.trackDesktop\(event\);/.test(bridge) && !/petBridge/.test(bridge.slice(bridge.indexOf("asksGoToDesktop(): boolean"), bridge.indexOf("private desktopHub()"))));
  check("wiring: Codex's approvals and questions are asked on WeChat (index.ts passes desktop: false)",
    /bridge\?\.askOwner\(question, timeoutMs > 0 \? timeoutMs : 2_147_483_647, signal, \{ desktop: false \}\)/.test(index));
  const client = read("src/client.js");
  check("card: a 「桌宠连接」 switch whose hint says it is for the pet apps and the 微信 Bot page does not need it, writing petBridge",
    /label: "桌宠连接",\s*hint: "让电脑上的桌宠 App 连上小bot[^"]*「微信 Bot」页是内置的，不用开它。"/.test(client) && /set\("petBridge", next\)/.test(client));
  const cfg = await import(lib("config.js"));
  check("config: petBridge defaults off and is hot (.volatile())",
    cfg.DEFAULT_CONFIG.petBridge === false && cfg.HOT_FIELDS.has("petBridge") && cfg.Config.dict?.petBridge?.meta?.volatile === true
      && cfg.normalizeConfig({ petBridge: true }).petBridge === true && cfg.normalizeConfig({}).petBridge === false);
  check("the shared hub is per process and per ledger path", petHub(join(STATE, "x.jsonl")) === petHub(join(STATE, "x.jsonl"))
    && petHub(join(STATE, "x.jsonl")) !== petHub(join(STATE, "y.jsonl")) && petHub().ledger.file === join(STATE, "chat-ledger.jsonl"));
}

/** An event stream read over HTTP: frames as they arrive. */
async function openEvents(path, headers = {}) {
  const abort = new AbortController();
  const headersDue = setTimeout(() => abort.abort(), 5_000);
  let res;
  try {
    res = await fetch(base + path, { headers: { ...auth, ...headers }, signal: abort.signal });
  } catch {
    return { type: "", frames: () => [], raw: () => "", close: () => {}, ended: () => true };
  } finally {
    clearTimeout(headersDue);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let raw = "";
  let ended = false;
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        raw += decoder.decode(value, { stream: true });
      }
    } catch { /* aborted */ }
    ended = true;
  })();
  const parse = () => raw.split("\n\n").slice(0, -1).filter((block) => !block.startsWith(":")).map((block) => {
    const frame = {};
    for (const line of block.split("\n")) {
      const i = line.indexOf(": ");
      const key = line.slice(0, i);
      const value = line.slice(i + 2);
      if (key === "data") frame.data = JSON.parse(value);
      else frame[key] = value;
    }
    return frame;
  });
  return { type: res.headers.get("content-type") ?? "", frames: parse, raw: () => raw, close: () => abort.abort(), ended: () => ended };
}

// A stream a broken build left open must not keep the suite alive.
httpServer.closeAllConnections();
ilinkServer.closeAllConnections();
await Promise.race([new Promise((resolve) => httpServer.close(resolve)), sleep(2_000)]);
await Promise.race([new Promise((resolve) => ilinkServer.close(resolve)), sleep(2_000)]);
rmSync(STATE, { recursive: true, force: true });
console.log(results.join("\n"));
console.log(`\n${pass} 通过, ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
