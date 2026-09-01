import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".ndjson": "application/x-ndjson; charset=utf-8",
  ".json": "application/json; charset=utf-8"
};

export interface OpenCommand {
  readonly command: string;
  readonly args: readonly string[];
}

export function buildOpenCommand(platform: string, url: string): OpenCommand {
  if (platform === "win32") {
    return { command: "cmd", args: ["/c", "start", "", url] };
  }
  if (platform === "darwin") {
    return { command: "open", args: [url] };
  }
  return { command: "xdg-open", args: [url] };
}

export interface StaticServer {
  readonly listen: (
    port: number,
    hostname: string
  ) => Promise<void>;
  readonly close: () => Promise<void>;
  readonly address: () => { readonly port: number; readonly address: string } | null;
}

class NodeStaticServer implements StaticServer {
  private readonly server: ReturnType<typeof createServer>;
  private socket: { readonly port: number; readonly address: string } | null = null;

  constructor(rootDir: string) {
    const resolvedRoot = path.resolve(rootDir);
    this.server = createServer(async (req, res) => {
      const urlPath = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
      const filePath = path.join(resolvedRoot, urlPath === "/" ? "dashboard.html" : urlPath);
      if (
        filePath !== resolvedRoot &&
        !filePath.startsWith(resolvedRoot + path.sep)
      ) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      try {
        const info = await stat(filePath);
        if (!info.isFile()) {
          throw new Error("not a file");
        }
        const content = await readFile(filePath);
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, {
          "Content-Type": CONTENT_TYPES[ext] ?? "application/octet-stream"
        });
        res.end(content);
      } catch {
        res.writeHead(404);
        res.end("Not found");
      }
    });
  }

  listen(port: number, hostname: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, hostname, () => {
        const address = this.server.address();
        if (address !== null && typeof address !== "string") {
          this.socket = { port: address.port, address: address.address };
        }
        this.server.off("error", reject);
        resolve();
      });
    });
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  address(): { readonly port: number; readonly address: string } | null {
    return this.socket;
  }
}

export function createStaticServer(rootDir: string): StaticServer {
  return new NodeStaticServer(rootDir);
}
