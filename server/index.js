const fs = require("fs");
const http = require("http");
const path = require("path");
const { Alchemy, Network } = require("alchemy-sdk");

const ROOT_DIR = path.resolve(__dirname, "..");
const BUILD_DIR = path.join(ROOT_DIR, "build");
const MAX_BODY_BYTES = 16 * 1024;
const WAIT_TIMEOUT_MS = 30 * 1000;
const MAX_CONCURRENT_WAITS = 8;
const TX_HASH_PATTERN = /^0x[0-9a-fA-F]{64}$/;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = 60;
const serveFrontend =
  process.argv.includes("--serve") || process.env.NODE_ENV === "production";
let activeWaits = 0;
const requestCounts = new Map();

loadDotEnv(path.join(ROOT_DIR, ".env"));

const apiKey =
  process.env.ALCHEMY_API_KEY || process.env.REACT_APP_ALCHEMY_API_KEY;

if (!apiKey) {
  console.error(
    "Missing ALCHEMY_API_KEY. Set it in the server environment or .env file."
  );
  process.exit(1);
}

if (process.env.REACT_APP_ALCHEMY_API_KEY && !process.env.ALCHEMY_API_KEY) {
  console.warn(
    "REACT_APP_ALCHEMY_API_KEY is deprecated. Rename it to ALCHEMY_API_KEY so Create React App cannot inline it into the browser bundle."
  );
}

const alchemy = new Alchemy({
  apiKey,
  network: Network.ETH_MAINNET,
  maxRetries: 2,
});

const handlers = {
  getBlockNumber: () => alchemy.core.getBlockNumber(),
  getBlockWithTransactions: (blockHashOrBlockTag) =>
    alchemy.core.getBlockWithTransactions(blockHashOrBlockTag),
  getTransactionReceipt: (transactionHash) =>
    alchemy.core.getTransactionReceipt(transactionHash),
  getBalance: (address) => alchemy.core.getBalance(address),
  getTokenMetadata: (address) => alchemy.core.getTokenMetadata(address),
  getAssetTransfers: (params) => alchemy.core.getAssetTransfers(params),
  getFloorPrice: (contractAddress) => alchemy.nft.getFloorPrice(contractAddress),
  waitForTransaction: async (transactionHash) => {
    if (typeof transactionHash !== "string" || !TX_HASH_PATTERN.test(transactionHash)) {
      throw Object.assign(new Error("Invalid transaction hash"), { statusCode: 400 });
    }
    if (activeWaits >= MAX_CONCURRENT_WAITS) {
      throw Object.assign(new Error("Too many pending transaction waits"), {
        statusCode: 429,
      });
    }

    activeWaits += 1;
    try {
      return await alchemy.core.waitForTransaction(
        transactionHash,
        1,
        WAIT_TIMEOUT_MS
      );
    } finally {
      activeWaits -= 1;
    }
  },
};

function loadDotEnv(envPath) {
  if (!fs.existsSync(envPath)) {
    return;
  }

  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const separator = trimmed.indexOf("=");
    if (separator === -1) {
      continue;
    }

    const key = trimmed.slice(0, separator).trim();
    let value = trimmed.slice(separator + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function sanitizeError(error) {
  let message =
    error && error.message ? String(error.message) : "Alchemy request failed";
  if (apiKey) {
    message = message.split(apiKey).join("[redacted]");
  }
  return message.replace(
    /https?:\/\/[^\s"'\\]+alchemy\.com\/[^\s"'\\]*/gi,
    "[alchemy-url]"
  );
}

function serialize(value) {
  return JSON.parse(
    JSON.stringify(value, (_key, nested) => {
      if (
        nested &&
        typeof nested === "object" &&
        nested.type === "BigNumber" &&
        typeof nested.hex === "string"
      ) {
        return BigInt(nested.hex).toString();
      }
      if (nested && typeof nested.toHexString === "function") {
        return nested.toString();
      }
      return nested;
    })
  );
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;

    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function clientIp(req) {
  return (req.socket && req.socket.remoteAddress) || "unknown";
}

function allowRequest(req) {
  const ip = clientIp(req);
  const now = Date.now();

  if (requestCounts.size > 1000) {
    for (const [key, entry] of requestCounts) {
      if (now - entry.start >= RATE_LIMIT_WINDOW_MS) {
        requestCounts.delete(key);
      }
    }
  }

  const entry = requestCounts.get(ip);
  if (!entry || now - entry.start >= RATE_LIMIT_WINDOW_MS) {
    requestCounts.set(ip, { start: now, count: 1 });
    return true;
  }

  entry.count += 1;
  return entry.count <= RATE_LIMIT_MAX;
}

async function handleAlchemyRequest(req, res) {
  if (req.method !== "POST") {
    sendJson(res, 405, { error: "Method not allowed" });
    return;
  }

  if (!allowRequest(req)) {
    sendJson(res, 429, { error: "Rate limit exceeded" });
    return;
  }

  let payload;
  try {
    payload = JSON.parse((await readBody(req)) || "{}");
  } catch (error) {
    sendJson(res, error.statusCode || 400, {
      error: error.statusCode === 413 ? error.message : "Invalid JSON body",
    });
    return;
  }

  const method = payload && payload.method;
  const params = Array.isArray(payload && payload.params) ? payload.params : [];

  if (typeof method !== "string" || !handlers[method]) {
    sendJson(res, 400, { error: "Unsupported Alchemy method" });
    return;
  }

  if (params.length > 4 || params.some((param) => typeof param === "string" && param.length > 256)) {
    sendJson(res, 400, { error: "Invalid parameters" });
    return;
  }

  if (method === "getAssetTransfers" && params[0] !== undefined && !isPlainObject(params[0])) {
    sendJson(res, 400, { error: "Invalid parameters" });
    return;
  }

  try {
    const result = await handlers[method](...params);
    sendJson(res, 200, serialize(result === undefined ? null : result));
  } catch (error) {
    const statusCode =
      error && error.statusCode && error.statusCode < 500 ? error.statusCode : 502;
    sendJson(res, statusCode, { error: sanitizeError(error) });
  }
}

function contentTypeFor(filePath) {
  switch (path.extname(filePath)) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
      return "application/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".ico":
      return "image/x-icon";
    case ".txt":
      return "text/plain; charset=utf-8";
    case ".map":
      return "application/json; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}

function resolveBuildPath(urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent((urlPath || "/").split("?")[0]);
  } catch (error) {
    return null;
  }
  const relativePath = decoded === "/" ? "/index.html" : decoded;
  const resolved = path.normalize(path.join(BUILD_DIR, relativePath));
  if (resolved !== BUILD_DIR && !resolved.startsWith(BUILD_DIR + path.sep)) {
    return null;
  }
  return resolved;
}

function serveStatic(req, res) {
  const filePath = resolveBuildPath(req.url);
  if (!filePath) {
    res.writeHead(400);
    res.end("Bad request");
    return;
  }

  fs.stat(filePath, (statError, stats) => {
    const targetPath =
      !statError && stats.isFile() ? filePath : path.join(BUILD_DIR, "index.html");

    fs.readFile(targetPath, (readError, data) => {
      if (readError) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      res.writeHead(200, { "Content-Type": contentTypeFor(targetPath) });
      res.end(data);
    });
  });
}

function createServer() {
  return http.createServer((req, res) => {
    try {
      const urlPath = (req.url || "/").split("?")[0];

      if (urlPath === "/api/alchemy") {
        handleAlchemyRequest(req, res);
        return;
      }

      if (serveFrontend) {
        serveStatic(req, res);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(400);
        res.end("Bad request");
      }
    }
  });
}

function start() {
  const port =
    Number(process.env.PORT) || (serveFrontend ? 3000 : 3001);
  const server = createServer();
  server.listen(port, () => {
    console.log(`Alchemy proxy listening on port ${port}`);
  });
  return server;
}

if (require.main === module) {
  start();
}

module.exports = {
  createServer,
  handlers,
  sanitizeError,
  serialize,
};
