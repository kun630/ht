import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import { access, copyFile, mkdir } from "node:fs/promises";
import path, { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { buildOpenCommand, createStaticServer } from "./agent-render/serve.ts";

const DASHBOARD_TEMPLATE = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "assets",
  "dashboard.html"
);

const USAGE = `Usage:
  npm run dashboard -- --input <completed-stagem-run-directory>

Options:
  --input      StageM-completed run directory (required)
  --rendering  Explicit rendering directory (default: <input>/generation/rendering)
  --port       Server port (default: 0 for ephemeral)
  --host       Bind address (default: 127.0.0.1)
  --no-open    Do not open a browser automatically`;

class DashboardUsageError extends Error {}

interface DashboardOptions {
  readonly inputDir: string;
  readonly renderingDir?: string;
  readonly port: number;
  readonly host: string;
  readonly open: boolean;
}

function parseOptions(argv: readonly string[]): DashboardOptions {
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  const values = new Map<string, string>();
  let noOpen = false;

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === "--no-open") {
      noOpen = true;
      continue;
    }
    if (!token.startsWith("--")) {
      throw new DashboardUsageError(`Unexpected argument: ${token}`);
    }
    const separator = token.indexOf("=");
    const name = token.slice(2, separator === -1 ? undefined : separator);
    const supported = new Set(["input", "rendering", "port", "host"]);
    if (!supported.has(name)) {
      throw new DashboardUsageError(`Unknown option: --${name}`);
    }
    if (values.has(name)) {
      throw new DashboardUsageError(`Option may be provided once: --${name}`);
    }
    const inline = separator === -1 ? undefined : token.slice(separator + 1);
    const value = inline ?? args[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new DashboardUsageError(`Option requires a value: --${name}`);
    }
    values.set(name, value);
    if (inline === undefined) index += 1;
  }

  const input = values.get("input");
  if (input === undefined) {
    throw new DashboardUsageError("Missing required option: --input");
  }

  const port = values.has("port")
    ? validPort(values.get("port") as string)
    : 0;
  const host = values.get("host") ?? "127.0.0.1";

  return {
    inputDir: resolve(input),
    renderingDir: values.has("rendering")
      ? resolve(values.get("rendering") as string)
      : undefined,
    port,
    host,
    open: !noOpen
  };
}

function positiveInteger(value: string, name: string): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result <= 0) {
    throw new DashboardUsageError(`--${name} must be a positive integer, got ${value}`);
  }
  return result;
}

function validPort(value: string): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 0 || result > 65535) {
    throw new DashboardUsageError(`--port must be 0-65535, got ${value}`);
  }
  return result;
}

async function pathExists(candidate: string): Promise<boolean> {
  try {
    await access(candidate, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolveRenderingDir(inputDir: string): Promise<string> {
  if (path.basename(inputDir) === "rendering") {
    return inputDir;
  }
  const candidates = [
    join(inputDir, "rendering"),
    join(inputDir, "generation", "rendering")
  ];
  for (const candidate of candidates) {
    if (await pathExists(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

async function ensureDashboardHtml(renderingDir: string): Promise<void> {
  await mkdir(renderingDir, { recursive: true });
  const target = join(renderingDir, "dashboard.html");
  try {
    await access(DASHBOARD_TEMPLATE, constants.F_OK);
  } catch {
    throw new DashboardUsageError(`Dashboard template not found: ${DASHBOARD_TEMPLATE}`);
  }
  await copyFile(DASHBOARD_TEMPLATE, target);
}

async function main(argv: readonly string[]): Promise<number> {
  let options: DashboardOptions;
  try {
    options = parseOptions(argv);
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    console.error(USAGE);
    return 2;
  }

  const renderingDir = options.renderingDir ?? await resolveRenderingDir(options.inputDir);
  await ensureDashboardHtml(renderingDir);

  const server = createStaticServer(renderingDir);
  await server.listen(options.port, options.host);
  const address = server.address();
  if (address === null) {
    throw new Error("Server did not bind to a socket");
  }
  const url = `http://${address.address}:${address.port}/dashboard.html`;
  console.log(JSON.stringify({ status: "starting", renderingDir, dashboard: url }));

  if (options.open) {
    try {
      const { command, args } = buildOpenCommand(process.platform, url);
      spawnSync(command, args, { stdio: "ignore" });
    } catch (error) {
      console.error(
        `Could not open browser (${error instanceof Error ? error.message : String(error)}). Open ${url} manually.`
      );
    }
  }

  process.once("SIGINT", async () => {
    await server.close();
    console.log("\nDashboard server stopped.");
    process.exit(0);
  });

  return new Promise(() => {
    // Keep the process alive until SIGINT.
  });
}

main(process.argv.slice(2)).then((code) => process.exit(code), (error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
