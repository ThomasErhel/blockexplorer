const { spawn } = require("child_process");

const server = spawn(process.execPath, ["server/index.js"], {
  stdio: "inherit",
  env: { ...process.env, PORT: process.env.ALCHEMY_PROXY_PORT || "3001" },
});

const client = spawn(
  process.platform === "win32" ? "npm.cmd" : "npm",
  ["run", "start:client"],
  {
    stdio: "inherit",
    env: { ...process.env, BROWSER: process.env.BROWSER || "none" },
  }
);

function shutdown(code = 0) {
  server.kill("SIGTERM");
  client.kill("SIGTERM");
  process.exit(code);
}

server.on("exit", (code) => {
  if (code) {
    shutdown(code);
  }
});

client.on("exit", (code) => {
  shutdown(code || 0);
});

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
