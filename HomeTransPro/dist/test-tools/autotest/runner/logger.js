/** Format a Date as `YYYY-MM-DD HH:MM:SS`. Shared with self-test-runner's status log. */
export function formatLogTimestamp(d) {
    const pad = (n) => String(n).padStart(2, '0');
    return (`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
        `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`);
}
const LEVEL_RANK = { DEBUG: 0, INFO: 1, WARNING: 2, ERROR: 3 };
/** Logger writing to `stream` (if non-null) and stderr; drops messages below `minLevel`. */
export function createLogger(stream, minLevel = 'DEBUG') {
    const rank = LEVEL_RANK[minLevel];
    const write = (level, msg) => {
        if (LEVEL_RANK[level] < rank)
            return;
        const line = `[${formatLogTimestamp(new Date())}] ${level} ${msg}`;
        if (stream)
            stream.write(line + '\n');
        process.stderr.write(line + '\n');
    };
    return {
        info: (m) => write('INFO', m),
        warning: (m) => write('WARNING', m),
        error: (m) => write('ERROR', m),
        debug: (m) => write('DEBUG', m),
    };
}
