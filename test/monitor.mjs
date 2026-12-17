#!/usr/bin/env node
/**
 * Offline checks for the monitor's at-least-once bookkeeping (`src/monitor.ts`).
 *
 * The cursor fix only works if a replayed batch is recognised, so the two keys
 * it relies on are pinned here: the client id (stable) is preferred, `seq` is
 * namespaced, and the numeric `message_id` is never used — it exceeds 2^53 and
 * arrives rounded, which would make two different messages look identical.
 *
 *   node test/monitor.mjs
 *
 * Exits non-zero when any check fails.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

const { messageKey, SeenSet } = await import(join(ROOT, "lib/monitor.js"));

let pass = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) pass += 1;
  else failures.push(`${name}${detail === undefined ? "" : `\n      ${detail}`}`);
}
function equal(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  check(name, ok, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

// ---------------------------------------------------------------- the key

equal("client id wins", messageKey({ client_id: "mmassistant_1", seq: 7 }), "mmassistant_1");
equal("seq is namespaced", messageKey({ seq: 7 }), "seq:7");
equal("an empty client id falls back to seq", messageKey({ client_id: "  ", seq: 8 }), "seq:8");
equal("no id at all", messageKey({}), null);
// The whole point: the rounded numeric id must never be the key.
equal("message_id is not used", messageKey({ message_id: 7522692611398973000 }), null);

// ---------------------------------------------------------------- the set

const DIR = mkdtempSync(join(tmpdir(), "clawbot-seen-"));
const FILE = join(DIR, "sync-buf.json.seen.json");

const seen = new SeenSet(FILE);
check("nothing seen yet", seen.has("a") === false);
seen.add("a");
check("an added key is seen", seen.has("a"));
check("it reaches the disk", readFileSync(FILE, "utf-8").includes('"a"'));

const reopened = new SeenSet(FILE);
check("a new instance remembers", reopened.has("a"));
reopened.add("b");
check("and keeps growing", reopened.has("a") && reopened.has("b"));

// The set is bounded: the oldest ids fall off, the newest stay.
const big = new SeenSet(join(DIR, "big.json"));
for (let i = 0; i < 600; i++) big.add(`key-${i}`);
check("the newest survives", big.has("key-599"));
check("the oldest is forgotten", big.has("key-0") === false);
check("the file stays bounded", JSON.parse(readFileSync(join(DIR, "big.json"), "utf-8")).ids.length === 500);

// Adding the same key twice must not grow the set or rewrite differently.
const twice = new SeenSet(join(DIR, "twice.json"));
twice.add("x");
twice.add("x");
equal("duplicates collapse", JSON.parse(readFileSync(join(DIR, "twice.json"), "utf-8")).ids, ["x"]);

// A corrupt file degrades to "nothing seen" — at-least-once, never a crash.
writeFileSync(join(DIR, "bad.json"), "not json at all", "utf-8");
const broken = new SeenSet(join(DIR, "bad.json"));
check("a corrupt file yields an empty set", broken.has("a") === false);
broken.add("a");
check("and recovers on the next write", JSON.parse(readFileSync(join(DIR, "bad.json"), "utf-8")).ids.includes("a"));

// A directory that does not exist yet is created on the first write.
const nested = new SeenSet(join(DIR, "deep", "deeper", "seen.json"));
nested.add("z");
check("nested paths are created", nested.has("z"));

check("the seen file is private (0600)", (statSync(join(DIR, "twice.json")).mode & 0o777) === 0o600);

rmSync(DIR, { recursive: true, force: true });

// ---------------------------------------------------------------- the loop
// runMonitor against a fake iLink server on this machine: a batch interrupted
// by a stop does not move the cursor, the replay is absorbed by the seen set,
// a handler that throws does not wedge later messages, and a cursor that
// cannot be written does not stop the loop. No WeChat, no network beyond
// 127.0.0.1.
{
  const STATE = mkdtempSync(join(tmpdir(), "clawbot-monitor-loop-"));
  process.env.CLAWBOT_STATE_DIR = STATE;
  const { runMonitor } = await import(join(ROOT, "lib/monitor.js"));
  const { getSyncBufFilePath, loadGetUpdatesBuf } = await import(join(ROOT, "lib/ilink/storage/sync-buf.js"));
  const { setLogLevel } = await import(join(ROOT, "lib/ilink/util/logger.js"));
  setLogLevel("error");

  const msg = (n) => ({ seq: n, client_id: `client-${n}`, message_id: 7522692611398973000 + n, from_user_id: "u1",
    item_list: [{ type: 1, text_item: { text: `m${n}` } }] });
  // What the fake server answers for each cursor; anything else is an empty poll.
  let batches = { "": { msgs: [msg(1), msg(2), msg(3)], next: "buf-1" } };
  const asked = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (!req.url.endsWith("/ilink/bot/getupdates")) { res.end('{"ret":0}'); return; }
      const cursor = JSON.parse(body).get_updates_buf ?? "";
      asked.push(cursor);
      const batch = batches[cursor];
      if (batch) { res.end(JSON.stringify({ ret: 0, msgs: batch.msgs, get_updates_buf: batch.next })); return; }
      setTimeout(() => res.end(JSON.stringify({ ret: 0, msgs: [], get_updates_buf: cursor })), 30);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const account = { accountId: "loop-test", baseUrl: `http://127.0.0.1:${server.address().port}`, cdnBaseUrl: "http://127.0.0.1:9",
    token: "t", enabled: true, configured: true };
  const syncPath = getSyncBufFilePath(account.accountId);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const run = async (onMessage, until) => {
    const controller = new AbortController();
    const handled = [];
    const done = runMonitor({ account, signal: controller.signal, onStop: () => {},
      onMessage: async (m) => { handled.push(m.client_id); await onMessage(m, controller); } });
    for (let i = 0; i < 200 && !until(handled, controller); i++) await sleep(10);
    controller.abort();
    let rejected = null;
    await done.catch((err) => { rejected = err; });
    return { handled, rejected };
  };

  // 1. Stopped while handling the second message of three.
  const first = await run(async (m, controller) => { if (m.client_id === "client-2") controller.abort(); },
    (_handled, controller) => controller.signal.aborted);
  check("loop: a stop in the middle of a batch leaves the rest of it unhandled",
    first.handled.join(",") === "client-1,client-2", first.handled.join(","));
  check("loop: …and does not move the cursor past it", loadGetUpdatesBuf(syncPath) === undefined || loadGetUpdatesBuf(syncPath) === "",
    String(loadGetUpdatesBuf(syncPath)));

  // 2. The next start gets the same batch again: the two handled ones are skipped.
  const second = await run(async () => {}, () => asked.includes("buf-1"));
  check("loop: the next start replays the batch and answers only the message it never handled",
    second.handled.join(",") === "client-3", second.handled.join(","));
  check("loop: …then the cursor moves on", loadGetUpdatesBuf(syncPath) === "buf-1", String(loadGetUpdatesBuf(syncPath)));
  check("loop: the seen file next to the cursor is private (0600)",
    (statSync(`${syncPath}.seen.json`).mode & 0o777) === 0o600);

  // 3. A message whose handler throws is skipped, not retried forever, and the next one is answered.
  batches = { "buf-1": { msgs: [msg(4), msg(5)], next: "buf-2" } };
  const third = await run(async (m) => { if (m.client_id === "client-4") throw new Error("broken media"); },
    () => asked.includes("buf-2"));
  check("loop: a handler that throws does not hold up the next message or the cursor",
    third.handled.join(",") === "client-4,client-5" && loadGetUpdatesBuf(syncPath) === "buf-2" && third.rejected === null,
    JSON.stringify({ handled: third.handled, cursor: loadGetUpdatesBuf(syncPath), rejected: String(third.rejected) }));

  // 4. The cursor file cannot be written (a directory in its place): the loop keeps polling.
  // (With no readable cursor the next start asks from the beginning.)
  rmSync(syncPath, { force: true });
  mkdirSync(syncPath);
  batches = { "": { msgs: [msg(6)], next: "buf-3" } };
  const polls = asked.length;
  const fourth = await run(async () => {}, () => asked.includes("buf-3"));
  check("loop: a cursor that cannot be saved is logged, and polling goes on",
    fourth.rejected === null && fourth.handled.join(",") === "client-6" && asked.slice(polls).includes("buf-3"),
    JSON.stringify({ handled: fourth.handled, rejected: String(fourth.rejected), asked: asked.slice(polls) }));

  await new Promise((resolve) => server.close(resolve));
  rmSync(STATE, { recursive: true, force: true });
}

// ---------------------------------------------------------------- network waits (audit B4)
// Every wait on the network has a time limit, the body included, and a clear failure; a photo whose
// download hangs holds up only its sender's later messages, never the long poll or anyone else's.
{
  const STATE = mkdtempSync(join(tmpdir(), "clawbot-monitor-b4-"));
  process.env.CLAWBOT_STATE_DIR = STATE;
  const { runMonitor } = await import(join(ROOT, "lib/monitor.js"));
  const { getSyncBufFilePath, loadGetUpdatesBuf } = await import(join(ROOT, "lib/ilink/storage/sync-buf.js"));
  const { downloadMediaFromItem, MEDIA_MAX_BYTES } = await import(join(ROOT, "lib/inbound-media.js"));
  const { apiPostFetch } = await import(join(ROOT, "lib/ilink/api/api.js"));
  const { uploadBufferToCdn } = await import(join(ROOT, "lib/ilink/cdn/cdn-upload.js"));
  const { InboundRouter } = await import(join(ROOT, "lib/inbound.js"));
  const { PendingRegistry } = await import(join(ROOT, "lib/pending.js"));
  const { sendFailure } = await import(join(ROOT, "lib/send-outcome.js"));

  let requests = 0;
  const open = new Set();
  const cdn = createServer((req, res) => {
    requests += 1;
    open.add(res);
    res.on("close", () => open.delete(res));
    req.on("data", () => {});
    if (req.url.startsWith("/hang")) return; // never answers
    if (req.url.startsWith("/big")) { res.writeHead(200, { "content-length": String(200 * 1024 * 1024) }); res.write(Buffer.alloc(1024)); return; }
    if (req.url.startsWith("/endless")) {
      res.writeHead(200);
      const more = () => { if (!res.destroyed && res.write(Buffer.alloc(64 * 1024))) setImmediate(more); else if (!res.destroyed) res.once("drain", more); };
      more();
      return;
    }
    // headers and a first kilobyte, then nothing (what the audit reproduced)
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.write(Buffer.alloc(1024));
  });
  await new Promise((resolve) => cdn.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${cdn.address().port}`;
  const image = (path, extra = {}) => ({ type: 2, image_item: { media: { full_url: `${base}${path}` }, ...extra } });
  const key = Buffer.from("0123456789abcdef").toString("base64");

  let t0 = Date.now();
  const stalled = await downloadMediaFromItem(image("/stall"), { cdnBaseUrl: base, label: "t", timeoutMs: 300 });
  check("download: a CDN that sends headers and then nothing ends at the time limit, said as such",
    stalled.failed === "timeout" && Date.now() - t0 < 3000, JSON.stringify({ stalled, ms: Date.now() - t0 }));
  {
    // G4 review: every timeout used to be told as 两分钟, while a photo of known size is given about a minute.
    const { unreadableNotice, missedMediaNote, waitedPhrase } = await import(join(ROOT, "lib/inbound.js"));
    const { downloadTimeLimitMs } = await import(join(ROOT, "lib/time-limit.js"));
    const photo = { item_list: [{ type: 2 }] };
    const known = unreadableNotice(photo, undefined, { failed: "timeout", limitMs: downloadTimeLimitMs(300000) });
    const unknown = unreadableNotice(photo, undefined, { failed: "timeout", limitMs: downloadTimeLimitMs(undefined) });
    const toBot = missedMediaNote("image", { failed: "timeout", limitMs: downloadTimeLimitMs(8 * 1024 * 1024) }, false);
    check("download: the time a download was given is said as it was (a photo of 300 KB: 一分钟; size unknown: 两分钟; 8 MB: 一分半钟), never more",
      stalled.limitMs === 300 && waitedPhrase(stalled.limitMs) === "1 秒" && /一分钟内没下载下来/.test(known) && /两分钟内没下载下来/.test(unknown)
        && /一分半钟内没下载下来/.test(toBot) && waitedPhrase(89_999) === "一分钟" && waitedPhrase(119_999) === "一分半钟",
      JSON.stringify({ limit: stalled.limitMs, known, unknown, toBot }));
  }

  let before = requests;
  const huge = await downloadMediaFromItem({ type: 4, file_item: { file_name: "big.zip", len: String(MEDIA_MAX_BYTES + 1), media: { full_url: `${base}/stall`, aes_key: key } } },
    { cdnBaseUrl: base, label: "t" });
  check("download: a file WeChat says is over 100 MB is not fetched at all",
    huge.failed === "too-big" && requests === before && huge.name === "big.zip" && huge.bytes === MEDIA_MAX_BYTES + 1, JSON.stringify(huge));

  const big = await downloadMediaFromItem(image("/big"), { cdnBaseUrl: base, label: "t", maxBytes: 1024 * 1024, timeoutMs: 5000 });
  check("download: a reply that says it is over the cap is stopped at its headers", big.failed === "too-big", JSON.stringify(big));
  const endless = await downloadMediaFromItem(image("/endless"), { cdnBaseUrl: base, label: "t", maxBytes: 1024 * 1024, timeoutMs: 5000 });
  check("download: one that does not say, and keeps sending, is stopped at the cap (not held in memory)",
    endless.failed === "too-big" && endless.bytes > 1024 * 1024, JSON.stringify(endless));

  const stop = new AbortController();
  setTimeout(() => stop.abort(), 100);
  t0 = Date.now();
  const stoppedDl = await downloadMediaFromItem(image("/stall"), { cdnBaseUrl: base, label: "t", signal: stop.signal, timeoutMs: 60_000 });
  check("download: the listener's stop ends a download under way", stoppedDl.failed === "stopped" && Date.now() - t0 < 3000, JSON.stringify(stoppedDl));

  t0 = Date.now();
  let postError;
  try {
    await apiPostFetch({ baseUrl: base, endpoint: "ilink/bot/sendmessage", body: "{}", timeoutMs: 300, label: "t" });
  } catch (err) {
    postError = err;
  }
  check("iLink: the time limit covers the body too (headers and then nothing used to hold every send ~300 s)",
    postError !== undefined && Date.now() - t0 < 3000, String(postError));

  before = requests;
  t0 = Date.now();
  let uploadError;
  try {
    await uploadBufferToCdn({ buf: Buffer.alloc(1024), uploadFullUrl: `${base}/hang`, filekey: "k", cdnBaseUrl: base, label: "t",
      aeskey: Buffer.alloc(16), signal: AbortSignal.timeout(300) });
  } catch (err) {
    uploadError = err;
  }
  check("upload: a try that hangs ends with the send's own limit, and no new try starts after it",
    uploadError?.name === "TimeoutError" && requests - before === 1 && Date.now() - t0 < 3000,
    JSON.stringify({ name: uploadError?.name, tries: requests - before, ms: Date.now() - t0 }));
  check("upload: out of time reads as not sent (so it is kept and sent again, not 'maybe twice')",
    sendFailure(uploadError).unsure === false && /超过时限/.test(sendFailure(uploadError).reason), JSON.stringify(sendFailure(uploadError)));

  // The router: what did not arrive is said, to the bot when there is more to answer, else to the sender.
  {
    const make = (signal) => {
      const notices = [];
      const enqueued = [];
      const router = new InboundRouter({
        config: { allowFrom: [] },
        account: { accountId: "acc", userId: "u1", cdnBaseUrl: base },
        bridge: { enqueueMessage: async (...args) => { enqueued.push(args); }, noteIncoming: () => {}, lookupQuoteByTime: () => undefined },
        pending: new PendingRegistry(),
        sendText: async (_to, text) => { notices.push(text); },
        ...(signal === undefined ? {} : { signal }),
      });
      return { router, notices, enqueued };
    };
    const tooBig = { type: 4, file_item: { file_name: "录像.mp4", len: String(150 * 1024 * 1024), media: { full_url: `${base}/stall`, aes_key: key } } };
    let h = make();
    await h.router.handle({ from_user_id: "u1", item_list: [tooBig] });
    check("router: a file alone that is too big gets one line saying so, not 'send it again'",
      h.enqueued.length === 0 && h.notices.length === 1 && /录像\.mp4/.test(h.notices[0]) && /太大了/.test(h.notices[0]) && /100 MB/.test(h.notices[0])
        && !/再发/.test(h.notices[0]), JSON.stringify(h.notices));
    h = make();
    await h.router.handle({ from_user_id: "u1", item_list: [{ type: 1, text_item: { text: "帮我看看这个" } }, tooBig] });
    check("router: with words beside it, the bot is told the file was too big and not taken",
      h.notices.length === 0 && h.enqueued.length === 1 && /录像\.mp4/.test(h.enqueued[0][1]) && /没有收下/.test(h.enqueued[0][1]), JSON.stringify(h.enqueued));
    h = make();
    await h.router.handle({ from_user_id: "u1", item_list: [{ type: 1, text_item: { text: "这是什么花" } }, { type: 2, image_item: { media: { full_url: "http://127.0.0.1:9/x" } } }] });
    check("router: a picture that could not be downloaded is not silently dropped (the bot learns of it)",
      h.enqueued.length === 1 && /一张图片/.test(h.enqueued[0][1]) && /没能下载下来/.test(h.enqueued[0][1]), JSON.stringify(h.enqueued));
    const stopped = new AbortController();
    stopped.abort();
    h = make(stopped.signal);
    let thrown;
    try {
      await h.router.handle({ from_user_id: "u1", item_list: [image("/stall")] });
    } catch (err) {
      thrown = err;
    }
    check("router: a download cut by the listener stopping fails the message, so the next start gets it again",
      thrown !== undefined && h.notices.length === 0 && h.enqueued.length === 0, String(thrown));
  }

  // Lanes: one sender's slow message holds up only that sender's next ones; the poll and other senders go on.
  {
    const msg = (n, from) => ({ seq: 100 + n, client_id: `lane-${n}`, from_user_id: from, item_list: [{ type: 1, text_item: { text: `m${n}` } }] });
    let served = false;
    const asked = [];
    const ilink = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (!req.url.endsWith("/ilink/bot/getupdates")) { res.end('{"ret":0}'); return; }
        const cursor = JSON.parse(body).get_updates_buf ?? "";
        asked.push(cursor);
        if (!served) {
          served = true;
          res.end(JSON.stringify({ ret: 0, msgs: [msg(1, "a"), msg(2, "b"), msg(3, "a")], get_updates_buf: "lanes-1" }));
          return;
        }
        setTimeout(() => res.end(JSON.stringify({ ret: 0, msgs: [], get_updates_buf: cursor })), 20);
      });
    });
    await new Promise((resolve) => ilink.listen(0, "127.0.0.1", resolve));
    const account = { accountId: "lanes", baseUrl: `http://127.0.0.1:${ilink.address().port}`, cdnBaseUrl: base, token: "t", enabled: true, configured: true };
    const events = [];
    let release;
    const slow = new Promise((resolve) => { release = resolve; });
    const controller = new AbortController();
    const done = runMonitor({ account, signal: controller.signal, onStop: () => {},
      onMessage: async (m) => {
        events.push(`start ${m.client_id}`);
        if (m.client_id === "lane-1") await slow;
        events.push(`end ${m.client_id}`);
      } });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < 200 && !(events.includes("end lane-2") && asked.includes("lanes-1")); i++) await sleep(10);
    check("lanes: another sender's message is handled while the first sender's is still under way",
      events.includes("end lane-2") && !events.includes("end lane-1"), events.join(","));
    check("lanes: the long poll goes on meanwhile", asked.includes("lanes-1"), asked.join(","));
    check("lanes: the cursor is not saved while a message before it is still under way",
      (loadGetUpdatesBuf(getSyncBufFilePath("lanes")) ?? "") === "", String(loadGetUpdatesBuf(getSyncBufFilePath("lanes"))));
    check("lanes: the same sender's next message waits its turn (with no atOnce, or one that does not take it)", !events.includes("start lane-3"), events.join(","));
    release();
    for (let i = 0; i < 200 && !events.includes("end lane-3"); i++) await sleep(10);
    for (let i = 0; i < 100 && loadGetUpdatesBuf(getSyncBufFilePath("lanes")) !== "lanes-1"; i++) await sleep(10);
    check("lanes: then it runs, in order", events.indexOf("end lane-1") < events.indexOf("start lane-3"), events.join(","));
    check("lanes: and the cursor moves once all of the batch is handled", loadGetUpdatesBuf(getSyncBufFilePath("lanes")) === "lanes-1");
    controller.abort();
    await done;
    await new Promise((resolve) => ilink.close(resolve));
  }

  // At once (G4 review): a lone 「停」, or an answer to a question asked meanwhile, behind the sender's photo whose download
  // hangs, is handled within a second, through the real monitor and router wired as index.ts wires them; the 「停」 takes
  // back what they sent before it (no "could not download" line, nothing for the bot). An ordinary message still waits.
  {
    const OWNER = "owner@im.wechat";
    const stalledPhoto = (n) => ({ seq: 200 + n, client_id: `once-${n}`, message_id: 200 + n, from_user_id: OWNER, create_time_ms: Date.now(),
      item_list: [image(`/stall-once-${n}`, { hd_size: 300000 })] });
    const words = (n, text) => ({ seq: 200 + n, client_id: `once-${n}`, message_id: 200 + n, from_user_id: OWNER, create_time_ms: Date.now(),
      item_list: [{ type: 1, text_item: { text } }] });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const run = async (name, script) => {
      const batches = [];
      const ilink = createServer((req, res) => {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
          res.setHeader("content-type", "application/json");
          if (!req.url.endsWith("/ilink/bot/getupdates")) { res.end('{"ret":0}'); return; }
          const cursor = JSON.parse(body).get_updates_buf ?? "";
          const next = batches.shift();
          if (next !== undefined) { res.end(JSON.stringify({ ret: 0, msgs: next, get_updates_buf: `${name}-${cursor.length + 1}` })); return; }
          setTimeout(() => { if (!res.destroyed) res.end(JSON.stringify({ ret: 0, msgs: [], get_updates_buf: cursor })); }, 20);
        });
      });
      await new Promise((resolve) => ilink.listen(0, "127.0.0.1", resolve));
      const account = { accountId: name, userId: OWNER, baseUrl: `http://127.0.0.1:${ilink.address().port}`, cdnBaseUrl: base, token: "t", enabled: true, configured: true };
      const t0 = Date.now();
      const log = [];
      const at = () => Date.now() - t0;
      const pending = new PendingRegistry();
      const controller = new AbortController();
      const router = new InboundRouter({
        config: { allowFrom: [] },
        account,
        bridge: {
          enqueueMessage: async (_s, text) => { log.push({ at: at(), what: "enqueue", text }); },
          noteIncoming: () => {}, lookupQuoteByTime: () => undefined,
          stopRound: (s, takenBack) => { log.push({ at: at(), what: "stop", takenBack: takenBack ?? 0 }); return (takenBack ?? 0) > 0; },
        },
        pending,
        sendText: async (_to, text) => { log.push({ at: at(), what: "notice", text }); },
        signal: controller.signal,
      });
      const done = runMonitor({ account, signal: controller.signal, onStop: () => {},
        onMessage: (m) => router.handle(m), atOnce: (m, ahead) => router.handleAtOnce(m, ahead) });
      try {
        await script({ batches, log, pending, at, until: async (ok, ms = 3000) => { for (let i = 0; i < ms / 10 && !ok(); i++) await sleep(10); return ok(); } });
      } finally {
        controller.abort();
        await done;
        await new Promise((resolve) => ilink.close(resolve));
      }
      return log;
    };
    // The download began: its request reached the CDN.
    const asked = (n) => [...open].some((res) => res.req?.url?.startsWith(`/stall-once-${n}`));

    let firstStop;
    const lone = await run("once-stop", async ({ batches, log, until }) => {
      batches.push([stalledPhoto(1), words(2, "停")]);
      await until(() => log.some((e) => e.what === "stop"));
      firstStop = log.find((e) => e.what === "stop");
      await sleep(150);
    });
    check("at once: 「停」 right behind a photo whose download hangs stops the round within a second (it waited 62 s)",
      firstStop !== undefined && firstStop.at < 1000, JSON.stringify(lone));
    check("at once: …and takes the photo back: no 'could not download' line, nothing for the bot",
      firstStop?.takenBack === 1 && !lone.some((e) => e.what === "notice" || e.what === "enqueue"), JSON.stringify(lone));

    const double = await run("once-double", async ({ batches, log, until }) => {
      batches.push([stalledPhoto(11), words(12, "停"), words(13, "停")]);
      await until(() => log.filter((e) => e.what === "stop").length >= 2);
      await sleep(150);
    });
    const taken = double.filter((e) => e.what === "stop").map((e) => e.takenBack);
    check("at once: a double-tapped 「停」 behind the photo takes back only the photo, never the first 「停」 (one answer, the bridge takes the second as the same)",
      taken[0] === 1 && taken.slice(1).every((n) => n === 0), JSON.stringify(double));

    const three = await run("once-three", async ({ batches, log, until }) => {
      batches.push([stalledPhoto(3)]);
      await until(() => asked(3));
      batches.push([words(4, "这是什么花")]);
      await sleep(80);
      batches.push([words(5, "停下")]);
      await until(() => log.some((e) => e.what === "stop"));
      await sleep(150);
    });
    const stop3 = three.find((e) => e.what === "stop");
    check("at once: in later batches too, the 「停」 takes back the downloading photo and the words waiting behind it",
      stop3 !== undefined && stop3.at < 1500 && stop3.takenBack === 2 && !three.some((e) => e.what === "notice" || e.what === "enqueue"), JSON.stringify(three));

    let answer;
    let enqueuedEarly;
    const asking = await run("once-answer", async ({ batches, log, pending, until }) => {
      batches.push([stalledPhoto(6)]);
      await until(() => asked(6));
      // The round (about something else) asks while the photo downloads; the owner answers.
      pending.push({ tag: "question", sender: OWNER, notBefore: Date.now() - 1000, resolve: (reply) => { answer = reply; log.push({ at: Date.now(), what: "answered" }); } });
      const askedAt = Date.now();
      batches.push([words(7, "好的")]);
      await until(() => answer !== undefined);
      answer = answer === undefined ? undefined : { reply: answer, ms: Date.now() - askedAt };
      batches.push([words(8, "顺便问一下明天天气")]);
      await sleep(300);
      enqueuedEarly = log.some((e) => e.what === "enqueue");
    });
    check("at once: an answer to a question asked while their photo downloads reaches the question within a second",
      answer?.reply === "好的" && answer.ms < 1000, JSON.stringify({ answer, asking }));
    check("at once: an ordinary message behind the photo still waits its turn (the bot reads them in order)",
      enqueuedEarly === false && !asking.some((e) => e.what === "stop"), JSON.stringify(asking));

    const behindIdle = await run("once-idle", async ({ batches, log, until }) => {
      batches.push([words(9, "在吗")]);
      await until(() => log.some((e) => e.what === "enqueue"));
      batches.push([words(10, "停")]);
      await until(() => log.filter((e) => e.what === "enqueue").length === 2);
    });
    check("at once: with nothing of theirs ahead, 「停」 goes the usual way (nothing to stop: on to the bot like any message)",
      behindIdle.filter((e) => e.what === "stop").length === 1 && behindIdle.filter((e) => e.what === "enqueue").length === 2, JSON.stringify(behindIdle));
    const index = readFileSync(join(ROOT, "src/index.ts"), "utf-8");
    check("at once: the plugin wires it as tested here (runMonitor's atOnce is the router's handleAtOnce)",
      /onMessage: \(msg\) => router!\.handle\(msg\),[\s\S]{0,200}atOnce: \(msg, ahead\) => router!\.handleAtOnce\(msg, ahead\)/.test(index));
  }

  for (const res of open) res.destroy();
  await new Promise((resolve) => cdn.close(resolve));
  rmSync(STATE, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`monitor: ${pass} passed, ${failures.length} failed`);
  for (const failure of failures) console.error(`  ✗ ${failure}`);
  process.exit(1);
}
console.log(`monitor: ${pass} passed, 0 failed`);
