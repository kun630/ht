export class VizApiError extends Error {
    status;
    code;
    reason;
    constructor(message, options = {}) {
        super(message);
        this.name = "VizApiError";
        this.status = options.status ?? 0;
        this.code = options.code;
        this.reason = options.reason;
    }
}
async function requestJson(path, options = {}) {
    const response = await fetch(path, {
        cache: "no-store",
        ...options
    });
    let value;
    try {
        value = await response.json();
    }
    catch {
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
    return value;
}
export function createVizApi() {
    let sourceController = null;
    return {
        meta: () => requestJson("/api/meta"),
        artifact: () => requestJson("/api/artifact/area-graph"),
        sourceTree: (path = "") => requestJson(`/api/source/tree?path=${encodeURIComponent(path)}`),
        sourceFile: (path) => {
            sourceController?.abort();
            sourceController = new AbortController();
            return requestJson(`/api/source/file?path=${encodeURIComponent(path)}`, { signal: sourceController.signal });
        },
        cancelSource: () => sourceController?.abort()
    };
}
