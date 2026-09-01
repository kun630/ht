import { createServer, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import { parseAreaGraphArtifact } from "./artifact-data.ts";
import {
  createSourceProject,
  MAX_PREVIEW_BYTES,
  MAX_PREVIEW_LINES,
  SourceProjectError
} from "./source-project.ts";

const DEFAULT_ASSET_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "assets"
);

const STATIC_FILES = new Set([
  "viz.html",
  "viz.css",
  "viz-api.js",
  "viz-state.js",
  "viz-virtual-list.js",
  "viz-tree.js",
  "viz-code-view.js",
  "viz-format.js",
  "viz-handoff.js",
  "viz-splitters.js",
  "viz.js"
]);

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8"
};

export interface ArtifactVizServerOptions {
  readonly inputDir: string;
  readonly sourceRoot: string;
  readonly assetDir?: string;
}

export interface ArtifactVizServer {
  readonly listen: (port: number, hostname: string) => Promise<void>;
  readonly close: () => Promise<void>;
  readonly address: () => {
    readonly port: number;
    readonly address: string;
  } | null;
}

export class ArtifactVizError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArtifactVizError";
  }
}

const serverOptionsSchema = z.object({
  inputDir: z.string().trim().min(1).max(32_768),
  sourceRoot: z.string().trim().min(1).max(32_768),
  assetDir: z.string().trim().min(1).max(32_768).optional()
}).strict();

function sendJsonText(
  response: ServerResponse,
  status: number,
  json: string
): void {
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(json);
}

function sendJson(
  response: ServerResponse,
  status: number,
  value: unknown
): void {
  sendJsonText(response, status, JSON.stringify(value));
}

function errorStatus(error: SourceProjectError): number {
  switch (error.code) {
    case "not-found":
      return 404;
    case "no-preview":
      return 422;
    default:
      return 400;
  }
}

function sourceError(error: SourceProjectError): Record<string, unknown> {
  return {
    error: error.code === "no-preview"
      ? "Source file is unavailable for preview"
      : error.message,
    code: error.code,
    ...(error.reason ? { reason: error.reason } : {})
  };
}

async function requiredArtifact(inputDir: string, filename: string): Promise<string> {
  try {
    return await readFile(join(inputDir, filename), "utf8");
  } catch (error) {
    throw new ArtifactVizError(
      `${filename} is required in the finalized StageM run directory: ${inputDir}`
    );
  }
}

export async function createArtifactVizServer(
  options: ArtifactVizServerOptions
): Promise<ArtifactVizServer> {
  const parsedOptions = serverOptionsSchema.safeParse(options);
  if (!parsedOptions.success) {
    throw new ArtifactVizError(`Invalid Artifact Viz server options: ${z.prettifyError(parsedOptions.error)}`);
  }
  options = parsedOptions.data;
  const [dumpText, covText, sourceProject] = await Promise.all([
    requiredArtifact(options.inputDir, "area-graph.dump.txt"),
    requiredArtifact(options.inputDir, "area-graph.cov.txt"),
    createSourceProject(options.sourceRoot)
  ]);
  const artifactJson = JSON.stringify(parseAreaGraphArtifact(dumpText, covText));
  const metaJson = JSON.stringify({
    artifact: "area-graph",
    project: sourceProject.rootName,
    limits: {
      maxPreviewBytes: MAX_PREVIEW_BYTES,
      maxPreviewLines: MAX_PREVIEW_LINES
    }
  });
  const assetDir = options.assetDir ?? DEFAULT_ASSET_DIR;

  const server = createServer(async (request, response) => {
    if ((request.url?.length ?? 0) > 8_192) {
      sendJson(response, 414, { error: "Request URL is too long" });
      return;
    }
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://localhost");
    } catch {
      sendJson(response, 400, { error: "Invalid request URL" });
      return;
    }
    if (request.method !== "GET") {
      sendJson(response, 405, { error: "Method not allowed" });
      return;
    }

    try {
      if (url.pathname === "/api/meta") {
        sendJsonText(response, 200, metaJson);
        return;
      }
      if (url.pathname === "/api/artifact/area-graph") {
        sendJsonText(response, 200, artifactJson);
        return;
      }
      if (url.pathname === "/api/source/tree") {
        const path = url.searchParams.get("path") ?? "";
        const entries = await sourceProject.listDirectory(path);
        sendJson(response, 200, { path, entries });
        return;
      }
      if (url.pathname === "/api/source/file") {
        const path = url.searchParams.get("path");
        if (path === null || path.length === 0) {
          sendJson(response, 400, { error: "Missing source file path", code: "invalid-path" });
          return;
        }
        sendJson(response, 200, await sourceProject.readFile(path));
        return;
      }
      if (url.pathname.startsWith("/api/")) {
        sendJson(response, 404, { error: "Unknown API route" });
        return;
      }

      const filename = url.pathname === "/"
        ? "viz.html"
        : url.pathname.slice(1);
      if (!STATIC_FILES.has(filename)) {
        response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        response.end("Not found");
        return;
      }
      const content = await readFile(join(assetDir, filename));
      response.writeHead(200, {
        "Cache-Control": "no-cache",
        "Content-Type": CONTENT_TYPES[extname(filename)] ?? "application/octet-stream",
        "X-Content-Type-Options": "nosniff"
      });
      response.end(content);
    } catch (error) {
      if (error instanceof SourceProjectError) {
        sendJson(response, errorStatus(error), sourceError(error));
        return;
      }
      if (url.pathname.startsWith("/api/")) {
        sendJson(response, 500, { error: "Artifact Viz request failed" });
      } else {
        response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        response.end("Not found");
      }
    }
  });

  let socket: { readonly port: number; readonly address: string } | null = null;
  return {
    listen: (port, hostname) => new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, hostname, () => {
        const address = server.address();
        if (address !== null && typeof address !== "string") {
          socket = { port: address.port, address: address.address };
        }
        server.off("error", reject);
        resolve();
      });
    }),
    close: () => new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
    address: () => socket
  };
}
