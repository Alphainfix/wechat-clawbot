/**
 * State persistence helpers for the DSH plugin side (context tokens, session
 * marker, file watching). Credentials and sync buffers live in the vendored
 * `ilink/storage` layer under the same state directory.
 */
import fs from "node:fs";
import path from "node:path";

import { resolveStateDir } from "./ilink/storage/state-dir.js";
import { logger } from "./ilink/util/logger.js";
import { renameSyncRetry } from "./fs-retry.js";

/**
 * Only the owner may read the state folder: it holds chats, memory and tokens.
 * Files there are written 0600 and folders made 0700; `lockStateDir` makes the
 * folder itself 0700 at start and takes away what older versions left readable
 * by others. Until now only `~/.dsh` being 0700 kept others out, which does not
 * hold once CLAWBOT_STATE_DIR or DSH_HOME points elsewhere. Not on Windows,
 * where these modes mean nothing.
 */
export const PRIVATE_DIR_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

/** Folders under the state folder that older versions made readable by others. */
const OPEN_FOLDERS = ["accounts", "inbound", "inbox", "sessions", "session-backup", "openclaw-weixin", "openclaw-weixin/accounts"];
/** Files at the top of the state folder that older versions wrote readable by others. */
const OPEN_FILES = ["quote-history.json", "memory.md"];

/** Clears the group and other bits of one file or folder (never follows a link). Returns whether it changed. */
function ownerOnly(target: string): boolean {
  try {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink() || (st.mode & 0o077) === 0) return false;
    fs.chmodSync(target, st.mode & 0o700);
    return true;
  } catch {
    return false; // gone, or not ours to change: leave it
  }
}

/**
 * Makes the state folder 0700 (creating it if missing) and tightens the folders
 * and files older versions left open: the ones listed above, and the per-account
 * and per-session files below them. Never throws; returns how many it changed.
 */
export function lockStateDir(platform: NodeJS.Platform = process.platform): number {
  if (platform === "win32") return 0;
  const dir = resolveStateDir();
  try {
    fs.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  } catch (err) {
    logger.warn(`lockStateDir: could not create the state folder err=${String(err)}`);
    return 0;
  }
  let changed = ownerOnly(dir) ? 1 : 0;
  for (const name of OPEN_FOLDERS) if (ownerOnly(path.join(dir, name))) changed++;
  for (const name of OPEN_FILES) if (ownerOnly(path.join(dir, name))) changed++;
  // Context tokens, session markers, the WeChat sync cursors (the login files there are 0600 already).
  for (const folder of ["accounts", "sessions", "openclaw-weixin/accounts"]) {
    let names: string[] = [];
    try { names = fs.readdirSync(path.join(dir, folder)); } catch { continue; }
    for (const name of names) if (name.endsWith(".json") && ownerOnly(path.join(dir, folder, name))) changed++;
  }
  if (changed > 0) logger.info(`state folder: ${changed} files and folders made readable by the owner only`);
  return changed;
}

/** Directory holding per-account runtime data (context tokens etc.). */
export function accountsRuntimeDir(accountId: string): string {
  return path.join(resolveStateDir(), "accounts");
}

export function contextTokensPath(accountId: string): string {
  return path.join(accountsRuntimeDir(accountId), `${accountId}.context-tokens.json`);
}

type ContextTokensFile = {
  /** WeChat user id → last seen context token from inbound messages. */
  tokens?: Record<string, string>;
};

/**
 * Normalize peer ids for context-token keys: OpenClaw (and the iLink server)
 * can supply the same peer id with mixed case, so lookups must be
 * case-insensitive (sync from openclaw-weixin 3.1.0).
 */
function tokenKey(userId: string): string {
  return userId.toLowerCase();
}

/**
 * Read the stored context token for a sender (empty string when absent).
 * Falls back to a case-insensitive scan so tokens persisted by pre-3.1.0
 * builds (mixed-case keys) keep working after the normalization upgrade.
 */
export function loadContextToken(accountId: string, userId: string): string {
  try {
    const raw = fs.readFileSync(contextTokensPath(accountId), "utf-8");
    const data = JSON.parse(raw) as ContextTokensFile;
    const tokens = data.tokens ?? {};
    const hit = tokens[tokenKey(userId)];
    if (hit) return hit;
    const lower = userId.toLowerCase();
    for (const key of Object.keys(tokens)) {
      if (key.toLowerCase() === lower) return tokens[key];
    }
    return "";
  } catch {
    return "";
  }
}

/** Persist a sender's latest context token. */
export function saveContextToken(accountId: string, userId: string, token: string): void {
  if (!token) return;
  try {
    let data: ContextTokensFile = {};
    try {
      data = JSON.parse(fs.readFileSync(contextTokensPath(accountId), "utf-8")) as ContextTokensFile;
    } catch {
      // fresh file
    }
    data.tokens = { ...(data.tokens ?? {}), [tokenKey(userId)]: token };
    fs.mkdirSync(accountsRuntimeDir(accountId), { recursive: true, mode: PRIVATE_DIR_MODE });
    const tmp = `${contextTokensPath(accountId)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf-8", mode: PRIVATE_FILE_MODE });
    renameSyncRetry(tmp, contextTokensPath(accountId));
  } catch (err) {
    logger.warn(`saveContextToken: failed userId=${userId} err=${String(err)}`);
  }
}

/** Path of the marker recording that we created the WeChat session. */
export function sessionMarkerPath(sessionId: string): string {
  return path.join(resolveStateDir(), "sessions", `${sessionId}.json`);
}

/** Whether the WeChat session was previously created by this plugin. */
export function wasSessionCreated(sessionId: string): boolean {
  try {
    return fs.existsSync(sessionMarkerPath(sessionId));
  } catch {
    return false;
  }
}

/** Record that the WeChat session was created by this plugin. */
export function markSessionCreated(sessionId: string): void {
  try {
    const p = sessionMarkerPath(sessionId);
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: PRIVATE_DIR_MODE });
    fs.writeFileSync(p, JSON.stringify({ created: true, at: new Date().toISOString() }, null, 2), { encoding: "utf-8", mode: PRIVATE_FILE_MODE });
  } catch (err) {
    logger.warn(`markSessionCreated: failed sessionId=${sessionId} err=${String(err)}`);
  }
}

export type StateWatcher = {
  close(): void;
};

/**
 * Watch the ClawBot state directory for account credential changes made by
 * the `clawbot` CLI while the profile is running (login/logout). Callbacks
 * are debounced to collapse rename-then-write sequences.
 */
export function watchAccountStore(onChange: () => void): StateWatcher {
  const dir = resolveStateDir();
  const accountsDir = path.join(dir, "accounts");
  try {
    fs.mkdirSync(accountsDir, { recursive: true, mode: PRIVATE_DIR_MODE });
  } catch {
    // ignore
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      try {
        onChange();
      } catch (err) {
        logger.warn(`watchAccountStore: onChange failed err=${String(err)}`);
      }
    }, 500);
  };
  /** Each live watcher, with how to replace it and the folder's identity when it started. */
  const watchers = new Map<fs.FSWatcher, { target: string; ino: bigint | undefined; rewatch: (why: string) => void }>();
  let closed = false;
  const identity = (target: string): bigint | undefined => {
    try {
      return fs.statSync(target, { bigint: true }).ino;
    } catch {
      return undefined;
    }
  };
  const watch = (target: string): void => {
    if (closed) return;
    let w: fs.FSWatcher;
    // Drop this watcher and watch the folder again in 30 s (re-created if it
    // went away), then look at the accounts once more.
    const rewatch = (why: string): void => {
      if (!watchers.delete(w)) return;
      logger.warn(`watchAccountStore: ${why}; watching ${target} again in 30s`);
      try {
        w.close();
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (closed) return;
        try {
          fs.mkdirSync(target, { recursive: true });
        } catch {
          // ignore
        }
        watch(target);
        schedule();
      }, 30_000).unref();
    };
    try {
      w = fs.watch(target, (_event, filename) => {
        if (!filename) return;
        const name = String(filename);
        // Entries arrive as bare names. When the watched folder itself is
        // deleted, Windows libuv 1.49-1.52 (Node 22.19+, 24, 26; Electron 44)
        // reports the folder's own full path instead, again and again without
        // end, keeping a core busy (libuv 1.53 follows it with ENOENT).
        if (path.isAbsolute(name) || /[\\/]/.test(name)) {
          rewatch("the watched folder is gone");
          return;
        }
        if (name.endsWith(".json")) schedule();
      });
      // An 'error' with no listener is thrown from the native callback, and
      // the host's fail-loud handler then exits the process.
      w.on("error", (err) => rewatch(`watching failed err=${String(err)}`));
      watchers.set(w, { target, ino: identity(target), rewatch });
    } catch (err) {
      logger.warn(`watchAccountStore: cannot watch ${target} err=${String(err)}`);
    }
  };
  for (const target of [dir, accountsDir]) watch(target);
  // A folder moved away (Explorer's Delete sends it to the Recycle Bin, Finder
  // to the Trash) tells its watcher nothing: look every minute whether each
  // watched folder is still the one being watched.
  const check = setInterval(() => {
    for (const { target, ino, rewatch } of [...watchers.values()]) {
      const now = identity(target);
      if (now === undefined || (ino !== undefined && now !== ino)) rewatch("the watched folder was moved or deleted");
    }
  }, 60_000);
  check.unref();
  return {
    close(): void {
      closed = true;
      clearInterval(check);
      if (timer !== undefined) clearTimeout(timer);
      for (const w of watchers.keys()) {
        try {
          w.close();
        } catch {
          // ignore
        }
      }
      watchers.clear();
    },
  };
}
