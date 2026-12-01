const SECRET_KEY = /(?:token|password|secret|authorization|cookie)/i;
const TOKEN_IN_URL = /([?&](?:wstoken|token)=)[^&#\s]+/gi;
const HEX_TOKEN = /\b[0-9a-f]{32}\b/gi;
const LEVEL_WEIGHT = Object.freeze({ debug: 10, info: 20, warn: 30, error: 40 });

export function createLogger({ level = "info", sink = (line) => process.stderr.write(`${line}\n`), secrets = [] } = {}) {
  const exactSecrets = [...new Set(secrets.filter((value) => typeof value === "string" && value.length >= 8))]
    .sort((left, right) => right.length - left.length);

  function write(entryLevel, event, fields = {}) {
    if (LEVEL_WEIGHT[entryLevel] < LEVEL_WEIGHT[level]) return;
    const payload = redact({
      timestamp: new Date().toISOString(),
      level: entryLevel,
      event,
      ...fields,
    }, exactSecrets);
    sink(JSON.stringify(payload));
  }

  return Object.freeze({
    debug: (event, fields) => write("debug", event, fields),
    info: (event, fields) => write("info", event, fields),
    warn: (event, fields) => write("warn", event, fields),
    error: (event, fields) => write("error", event, fields),
  });
}

export function redact(value, exactSecrets = []) {
  if (Array.isArray(value)) return value.map((item) => redact(item, exactSecrets));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, nested]) => [
      key,
      SECRET_KEY.test(key) ? "[REDACTED]" : redact(nested, exactSecrets),
    ]));
  }
  if (typeof value !== "string") return value;
  let output = value.replace(TOKEN_IN_URL, "$1[REDACTED]").replace(HEX_TOKEN, "[REDACTED]");
  for (const secret of exactSecrets) output = output.split(secret).join("[REDACTED]");
  return output;
}

