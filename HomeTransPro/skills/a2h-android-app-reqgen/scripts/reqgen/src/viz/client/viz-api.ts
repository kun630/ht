import type {
  AreaGraphArtifactView,
  ArtifactMeta,
  SourceFilePreview,
  SourceTreeResponse
} from "../contracts.js";

export class VizApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly reason?: string;

  constructor(
    message: string,
    options: { readonly status?: number; readonly code?: string; readonly reason?: string } = {}
  ) {
    super(message);
    this.name = "VizApiError";
    this.status = options.status ?? 0;
    this.code = options.code;
    this.reason = options.reason;
  }
}

async function requestJson<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    cache: "no-store",
    ...options
  });
  let value;
  try {
    value = await response.json();
  } catch {
    throw new VizApiError(`服务器返回了无法解析的响应 (${response.status})`, {
      status: response.status
    });
  }
  if (!response.ok) {
    throw new VizApiError(value.error ?? `请求失败 (${response.status})`, {
      status: response.status,
      code: value.code,
      reason: value.reason
    });
  }
  return value as T;
}

export interface VizApi {
  readonly meta: () => Promise<ArtifactMeta>;
  readonly artifact: () => Promise<AreaGraphArtifactView>;
  readonly sourceTree: (path?: string) => Promise<SourceTreeResponse>;
  readonly sourceFile: (path: string) => Promise<SourceFilePreview>;
  readonly cancelSource: () => void;
}

export function createVizApi(): VizApi {
  let sourceController: AbortController | null = null;
  return {
    meta: () => requestJson<ArtifactMeta>("/api/meta"),
    artifact: () => requestJson<AreaGraphArtifactView>("/api/artifact/area-graph"),
    sourceTree: (path = "") => requestJson<SourceTreeResponse>(
      `/api/source/tree?path=${encodeURIComponent(path)}`
    ),
    sourceFile: (path) => {
      sourceController?.abort();
      sourceController = new AbortController();
      return requestJson<SourceFilePreview>(
        `/api/source/file?path=${encodeURIComponent(path)}`,
        { signal: sourceController.signal }
      );
    },
    cancelSource: () => sourceController?.abort()
  };
}
