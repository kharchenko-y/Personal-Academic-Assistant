import { pathToFileURL } from "node:url";
import { executeLocalVerifierRequest } from "./local-verifier-executor.mjs";

export const LOCAL_VERIFIER_MAX_REQUEST_BYTES = 16 * 1024;

export class LocalVerifierInputError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "LocalVerifierInputError";
    this.code = code;
  }
}

export async function readBoundedLocalVerifierInput(stream, {
  maxBytes = LOCAL_VERIFIER_MAX_REQUEST_BYTES,
} = {}) {
  if (!stream || typeof stream[Symbol.asyncIterator] !== "function") {
    throw new TypeError("stream must be async iterable");
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new TypeError("maxBytes must be a positive safe integer");
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += bytes.length;
    if (total > maxBytes) {
      throw new LocalVerifierInputError(
        "Local verifier request exceeds the input bound.",
        "request_too_large",
      );
    }
    chunks.push(bytes);
  }

  if (total === 0) {
    throw new LocalVerifierInputError("Local verifier request is empty.", "request_empty");
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

export function parseLocalVerifierRequestText(text) {
  if (typeof text !== "string") throw new TypeError("request text must be a string");
  try {
    return JSON.parse(text);
  } catch {
    throw new LocalVerifierInputError("Local verifier request is not valid JSON.", "request_json_invalid");
  }
}

export function formatLocalVerifierResponse(response) {
  return `JARVIS_LOCAL_VERIFIER ${JSON.stringify(response)}`;
}

export function formatLocalVerifierRejection(error) {
  return `JARVIS_LOCAL_VERIFIER_REJECTED ${normalizeErrorCode(error?.code)}`;
}

export async function runLocalVerifierOnce({
  input = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  execute = executeLocalVerifierRequest,
} = {}) {
  try {
    const text = await readBoundedLocalVerifierInput(input);
    const request = parseLocalVerifierRequestText(text);
    const response = execute(request);
    stdout.write(`${formatLocalVerifierResponse(response)}\n`);
    return response.status === "verified" ? 0 : 1;
  } catch (error) {
    stderr.write(`${formatLocalVerifierRejection(error)}\n`);
    return 1;
  }
}

function normalizeErrorCode(value) {
  const normalized = String(value ?? "request_rejected")
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "_")
    .slice(0, 128);
  return normalized.length > 0 ? normalized : "request_rejected";
}

const invokedAsScript = process.argv[1]
  ? pathToFileURL(process.argv[1]).href === import.meta.url
  : false;

if (invokedAsScript) {
  process.exitCode = await runLocalVerifierOnce();
}
