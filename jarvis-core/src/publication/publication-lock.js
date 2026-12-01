// Shared publication lock (#181): one IPC endpoint per canonical publication root, derived from
// the root only (never from metadata), held by listening on it.
//
// Windows (production): the named pipe \\.\pipe\jarvis-publication-<32 hex>. Node creates the first
// instance with FILE_FLAG_FIRST_PIPE_INSTANCE, so a second listener fails with EADDRINUSE; a
// PowerShell holder (maxNumberOfServerInstances = 1) surfaces as EBUSY.
// Linux (CI only): an abstract Unix socket with the same name; a second bind fails with EADDRINUSE
// and the kernel frees it when the holder exits. Other platforms are unsupported (fail closed).
//
// The endpoint carries no data and accepts no commands: every connection is destroyed at once.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createHash } from "node:crypto";

export const PUBLICATION_LOCK_NAME_DOMAIN = "jarvis-publication-lock-v1";
const HELD_CODES = new Set(["EADDRINUSE", "EBUSY"]);
const WINDOWS_ROOT = /^[A-Za-z]:\\[ -~]*$/;
const POSIX_ROOT = /^\/[ -~]*$/;
export const PUBLICATION_PIPE_PATTERN = /^\\\\\.\\pipe\\jarvis-publication-[0-9a-f]{32}$/;
export const PUBLICATION_ABSTRACT_PATTERN = /^\0jarvis-publication-[0-9a-f]{32}$/;

export class PublicationLockError extends Error {
  constructor(code) {
    super(code);
    this.name = "PublicationLockError";
    this.code = code;
  }
}

/** Final path of an existing plain directory; no reparse/symlink component; printable ASCII. */
export function canonicalPublicationRoot(root, { platform = process.platform } = {}) {
  if (typeof root !== "string" || root.length === 0 || root.length > 1_024 || !path.isAbsolute(root)) {
    throw new PublicationLockError("publication_root_invalid");
  }
  const assertPlain = (start) => {
    let current = start;
    for (;;) {
      let st;
      try { st = fs.lstatSync(current); } catch { throw new PublicationLockError("publication_root_invalid"); }
      if (st.isSymbolicLink() || !st.isDirectory()) throw new PublicationLockError("publication_root_reparse_or_not_directory");
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  };
  assertPlain(path.resolve(root));
  let finalPath;
  try { finalPath = fs.realpathSync.native(root); } catch { throw new PublicationLockError("publication_root_invalid"); }
  assertPlain(finalPath);
  if (platform === "win32") {
    if (!WINDOWS_ROOT.test(finalPath)) throw new PublicationLockError("publication_root_unsupported_format");
    return finalPath.toUpperCase();
  }
  if (platform === "linux") {
    if (!POSIX_ROOT.test(finalPath)) throw new PublicationLockError("publication_root_unsupported_format");
    return finalPath;
  }
  throw new PublicationLockError("publication_lock_platform_unsupported");
}

export function publicationLockName(root, { platform = process.platform } = {}) {
  const canonicalRoot = canonicalPublicationRoot(root, { platform });
  const hex = createHash("sha256").update(`${PUBLICATION_LOCK_NAME_DOMAIN}\n${canonicalRoot}`, "utf8").digest("hex").slice(0, 32);
  const name = `jarvis-publication-${hex}`;
  return Object.freeze({
    canonicalRoot,
    name,
    endpoint: platform === "win32" ? `\\\\.\\pipe\\${name}` : `\0${name}`,
  });
}

function validEndpoint(endpoint) {
  return typeof endpoint === "string"
    && (PUBLICATION_PIPE_PATTERN.test(endpoint) || PUBLICATION_ABSTRACT_PATTERN.test(endpoint));
}

function tryListen(endpoint) {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => socket.destroy());
    const onError = (error) => resolve({ server: null, code: error?.code ?? "unknown" });
    server.once("error", onError);
    try {
      server.listen(endpoint, () => {
        server.off("error", onError);
        resolve({ server, code: null });
      });
    } catch (error) {
      resolve({ server: null, code: error?.code ?? "unknown" });
    }
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

/**
 * Bounded acquisition. Returns { status: "acquired", release() } | { status: "contended" } |
 * { status: "unavailable", code }. A listen that completes after the deadline is closed at once.
 */
export async function acquirePublicationLock(endpoint, { deadlineAt, now = Date.now, pollMs = 10 } = {}) {
  if (!Number.isFinite(deadlineAt)) throw new PublicationLockError("publication_lock_deadline_required");
  if (!validEndpoint(endpoint)) return { status: "unavailable", code: "publication_lock_name_invalid" };
  for (;;) {
    if (now() >= deadlineAt) return { status: "contended" };
    const { server, code } = await tryListen(endpoint);
    if (server) {
      if (now() >= deadlineAt) {
        await closeServer(server);
        return { status: "contended" };
      }
      let released = false;
      return {
        status: "acquired",
        async release() {
          if (released) return;
          released = true;
          await closeServer(server);
        },
      };
    }
    if (!HELD_CODES.has(code)) return { status: "unavailable", code: "publication_lock_unavailable" };
    await new Promise((resolve) => setTimeout(resolve, Math.max(1, Math.min(pollMs, deadlineAt - now()))));
  }
}
