import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Command, CommanderError, InvalidArgumentError } from "commander";
import { z } from "zod";

import { buildOpenCommand } from "./agent-render/serve.ts";
import { createArtifactVizServer } from "./viz/index.ts";

export const VIZ_USAGE = `Usage:
  npm run viz -- --input <completed-stagem-directory> --source <source-project-root>

Options:
  --input      Finalized StageM run containing area-graph.dump.txt and area-graph.cov.txt
  --source     Source project root
  --port       Server port (default: 0 for ephemeral)
  --host       Bind address (default: 127.0.0.1)
  --no-open    Do not open a browser automatically`;

export class VizCliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VizCliError";
  }
}

export interface VizOptions {
  readonly inputDir: string;
  readonly sourceRoot: string;
  readonly port: number;
  readonly host: string;
  readonly open: boolean;
}

const portSchema = z.coerce.number().int().min(0).max(65_535);
const rawVizOptionsSchema = z.object({
  input: z.string().trim().min(1).max(32_768),
  source: z.string().trim().min(1).max(32_768),
  port: z.number().int().min(0).max(65_535),
  host: z.string().trim().min(1).max(253),
  open: z.boolean()
}).strict();

function portNumber(value: string): number {
  const parsed = portSchema.safeParse(value);
  if (!parsed.success) {
    throw new VizCliError(`--port must be 0-65535, got ${value}`);
  }
  return parsed.data;
}

function commanderMessage(error: CommanderError): string {
  if (error.code === "commander.unknownOption") {
    const option = /unknown option '([^']+)'/u.exec(error.message)?.[1];
    return option ? `Unknown option: ${option}` : error.message;
  }
  return error.message.replace(/^error: /u, "");
}

export function parseVizArguments(argv: readonly string[]): VizOptions {
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  const command = new Command()
    .name("viz")
    .exitOverride()
    .configureOutput({ writeOut: () => undefined, writeErr: () => undefined })
    .allowExcessArguments(false)
    .option("--input <directory>")
    .option("--source <directory>")
    .option("--port <port>", "Server port", (value: string) => {
      try {
        return portNumber(value);
      } catch (error) {
        throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
      }
    }, 0)
    .option("--host <address>", "Bind address", "127.0.0.1")
    .option("--no-open");
  const seen = new Set<string>();
  for (const name of ["input", "source", "port", "host", "open"] as const) {
    command.on(`option:${name}`, () => {
      if (seen.has(name)) {
        const display = name === "open" ? "no-open" : name;
        throw new VizCliError(`Option may be provided once: --${display}`);
      }
      seen.add(name);
    });
  }
  try {
    command.parse(args, { from: "user" });
  } catch (error) {
    if (error instanceof VizCliError) throw error;
    if (error instanceof CommanderError) {
      throw new VizCliError(commanderMessage(error));
    }
    throw error;
  }

  const raw = command.opts();
  if (typeof raw.input !== "string" || raw.input.length === 0) {
    throw new VizCliError("Missing required option: --input");
  }
  if (typeof raw.source !== "string" || raw.source.length === 0) {
    throw new VizCliError("Missing required option: --source");
  }
  const parsed = rawVizOptionsSchema.safeParse(raw);
  if (!parsed.success) {
    throw new VizCliError(`Invalid Viz options: ${z.prettifyError(parsed.error)}`);
  }
  return {
    inputDir: resolve(parsed.data.input),
    sourceRoot: resolve(parsed.data.source),
    port: parsed.data.port,
    host: parsed.data.host,
    open: parsed.data.open
  };
}

export interface VizCliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

const defaultIo: VizCliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text)
};

function urlHost(address: string): string {
  return address.includes(":") ? `[${address}]` : address;
}

export async function runVizCli(
  argv: readonly string[],
  io: VizCliIo = defaultIo
): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    io.stdout(`${VIZ_USAGE}\n`);
    return 0;
  }
  let options: VizOptions;
  try {
    options = parseVizArguments(argv);
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n\n${VIZ_USAGE}\n`);
    return 2;
  }

  try {
    const server = await createArtifactVizServer({
      inputDir: options.inputDir,
      sourceRoot: options.sourceRoot
    });
    await server.listen(options.port, options.host);
    const address = server.address();
    if (!address) throw new Error("Artifact Viz server did not bind to a socket");
    const url = `http://${urlHost(address.address)}:${address.port}/`;
    io.stdout(`${JSON.stringify({ status: "starting", artifact: "area-graph", dashboard: url })}\n`);
    if (options.open) {
      try {
        const open = buildOpenCommand(process.platform, url);
        spawnSync(open.command, open.args, { stdio: "ignore" });
      } catch (error) {
        io.stderr(`Could not open browser: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
    process.once("SIGINT", async () => {
      await server.close();
      io.stdout("Artifact Viz server stopped.\n");
      process.exit(0);
    });
    return await new Promise<number>(() => {
      // Keep the local server alive until SIGINT.
    });
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

const isDirectExecution = process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirectExecution) {
  process.exitCode = await runVizCli(process.argv.slice(2));
}
