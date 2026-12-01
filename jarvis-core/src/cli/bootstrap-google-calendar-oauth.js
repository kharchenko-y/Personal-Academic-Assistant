import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  buildGoogleCalendarAuthorizationUrl,
  createPkcePair,
  exchangeGoogleAuthorizationCode,
  readGoogleDesktopClientCredentials,
  writeGoogleCalendarEnvFile,
} from "../connectors/google-oauth-bootstrap.js";

const DEFAULT_ENV_PATH = "./data/credentials/google-calendar.env";

let server;
try {
  const args = parseArgs(process.argv.slice(2));
  const credentials = readGoogleDesktopClientCredentials(args.clientJson);
  const state = crypto.randomBytes(24).toString("base64url");
  const pkce = createPkcePair();
  const callback = createCallbackServer({ expectedState: state });
  server = callback.server;
  const address = await listenLoopback(server);
  const redirectUri = `http://127.0.0.1:${address.port}/oauth2/callback`;
  const authorizationUrl = buildGoogleCalendarAuthorizationUrl({
    clientId: credentials.clientId,
    redirectUri,
    state,
    codeChallenge: pkce.challenge,
  });

  process.stdout.write(`${JSON.stringify({
    event: "google_calendar_oauth_waiting_for_consent",
    readOnlyScope: "calendar.readonly",
    redirectOrigin: `http://127.0.0.1:${address.port}`,
    authorizationUrl,
    secretsPrinted: false,
  })}\n`);

  if (!args.noOpenBrowser) openBrowser(authorizationUrl);
  const authorizationCode = await callback.waitForCode(args.timeoutMs);
  const tokens = await exchangeGoogleAuthorizationCode({
    clientId: credentials.clientId,
    clientSecret: credentials.clientSecret,
    code: authorizationCode,
    codeVerifier: pkce.verifier,
    redirectUri,
  });

  const resolvedEnvPath = path.resolve(args.outEnv);
  fs.mkdirSync(path.dirname(resolvedEnvPath), { recursive: true });
  const written = writeGoogleCalendarEnvFile({
    filePath: resolvedEnvPath,
    clientId: credentials.clientId,
    clientSecret: credentials.clientSecret,
    refreshToken: tokens.refreshToken,
    connectionId: args.connectionId,
  });

  process.stdout.write(`${JSON.stringify({
    event: "google_calendar_oauth_bootstrap_complete",
    connectionId: written.connectionId,
    credentialFile: written.filePath,
    readOnlyScope: "calendar.readonly",
    refreshTokenStored: true,
    accessTokenStored: false,
    secretsPrinted: false,
  })}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    level: "error",
    event: "google_calendar_oauth_bootstrap_failed",
    error_code: error.code || "internal_error",
    message: error.message,
  })}\n`);
  process.exitCode = 1;
} finally {
  if (server?.listening) await closeServer(server);
}

function parseArgs(args) {
  let clientJson = null;
  let outEnv = DEFAULT_ENV_PATH;
  let connectionId = "default";
  let noOpenBrowser = false;
  let timeoutMs = 5 * 60_000;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--client-json") {
      clientJson = args[++index] || null;
    } else if (arg === "--out-env") {
      outEnv = args[++index] || null;
    } else if (arg === "--connection-id") {
      connectionId = args[++index] || null;
    } else if (arg === "--no-open-browser") {
      noOpenBrowser = true;
    } else if (arg === "--timeout-seconds") {
      const seconds = Number(args[++index]);
      if (!Number.isInteger(seconds) || seconds < 30 || seconds > 900) throw new RangeError("OAuth timeout must be 30-900 seconds");
      timeoutMs = seconds * 1000;
    } else {
      throw new RangeError(`Unknown OAuth bootstrap argument: ${arg}`);
    }
  }
  if (!clientJson) throw new RangeError("--client-json <path> is required");
  if (!outEnv) throw new RangeError("--out-env must not be empty");
  if (!connectionId || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(connectionId)) {
    throw new RangeError("--connection-id has an invalid format");
  }
  return { clientJson, outEnv, connectionId, noOpenBrowser, timeoutMs };
}

function createCallbackServer({ expectedState }) {
  let settle;
  let settled = false;
  const promise = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  const serverInstance = http.createServer((request, response) => {
    try {
      const requestUrl = new URL(request.url || "/", "http://127.0.0.1");
      if (request.method !== "GET" || requestUrl.pathname !== "/oauth2/callback") {
        response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        response.end("Not found");
        return;
      }
      const state = requestUrl.searchParams.get("state");
      const code = requestUrl.searchParams.get("code");
      const providerError = requestUrl.searchParams.get("error");
      if (state !== expectedState) throw new Error("OAuth state mismatch");
      if (providerError) throw new Error(`Google OAuth returned: ${providerError}`);
      if (!code || code.length < 8) throw new Error("OAuth callback did not contain an authorization code");
      response.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end("<!doctype html><meta charset=\"utf-8\"><title>Jarvis Calendar connected</title><p>Google Calendar read-only access is connected. You can close this tab.</p>");
      if (!settled) {
        settled = true;
        settle.resolve(code);
      }
    } catch (error) {
      response.writeHead(400, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      response.end("Jarvis Google Calendar authorization failed. Return to the terminal.");
      if (!settled) {
        settled = true;
        settle.reject(error);
      }
    }
  });

  return {
    server: serverInstance,
    async waitForCode(timeoutMs) {
      let timer;
      try {
        return await Promise.race([
          promise,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("Google OAuth consent timed out")), timeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

function listenLoopback(serverInstance) {
  return new Promise((resolve, reject) => {
    serverInstance.once("error", reject);
    serverInstance.listen(0, "127.0.0.1", () => {
      serverInstance.off("error", reject);
      const address = serverInstance.address();
      if (!address || typeof address === "string") return reject(new Error("Could not determine OAuth callback port"));
      resolve(address);
    });
  });
}

function closeServer(serverInstance) {
  return new Promise((resolve) => serverInstance.close(() => resolve()));
}

function openBrowser(url) {
  try {
    if (process.platform === "win32") {
      spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch {
    // The safe authorization URL is already printed for manual opening.
  }
}
