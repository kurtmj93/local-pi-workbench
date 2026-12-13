import { homedir } from "node:os";
import path from "node:path";
import { WorkbenchDaemonServer } from "./server.js";

function parseArgs(argv: string[]): { port: number; dataDir: string; token: string } {
  let port = Number(process.env.PI_WORKBENCH_PORT ?? "41920");
  let dataDir =
    process.env.PI_WORKBENCH_DATA_DIR ?? path.join(homedir(), ".local-pi-workbench");
  let token = process.env.PI_WORKBENCH_TOKEN ?? "";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--port" && argv[i + 1]) {
      port = Number(argv[++i]);
    } else if (arg === "--data-dir" && argv[i + 1]) {
      dataDir = argv[++i];
    } else if (arg === "--token" && argv[i + 1]) {
      token = argv[++i];
    }
  }

  return {
    port: Number.isFinite(port) && port >= 0 ? port : 41920,
    dataDir,
    token,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const daemon = new WorkbenchDaemonServer(opts);
  const { port } = await daemon.start();
  // Machine-readable readiness line for Tauri parent process
  process.stdout.write(`READY:${JSON.stringify({ port, dataDir: opts.dataDir })}\n`);

  const shutdown = async () => {
    await daemon.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

void main();
