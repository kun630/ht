/**
 * Minimal logger for the self-test runner. Writes `[timestamp] LEVEL msg` to an
 * optional file stream and to stderr — never stdout, which carries the strict
 * JSON the orchestrator parses.
 */
import fs from 'node:fs';

/** Format a Date as `YYYY-MM-DD HH:MM:SS`. Shared with self-test-runner's status log. */
export function formatLogTimestamp(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

export interface Logger {
  info(msg: string): void;
  warning(msg: string): void;
  error(msg: string): void;
  debug(msg: string): void;
}

type Level = 'DEBUG' | 'INFO' | 'WARNING' | 'ERROR';
const LEVEL_RANK: Record<Level, number> = { DEBUG: 0, INFO: 1, WARNING: 2, ERROR: 3 };

/** Logger writing to `stream` (if non-null) and stderr; drops messages below `minLevel`. */
export function createLogger(
  stream: fs.WriteStream | null,
  minLevel: 'DEBUG' | 'INFO' = 'DEBUG',
): Logger {
  const rank = LEVEL_RANK[minLevel];
  const write = (level: Level, msg: string): void => {
    if (LEVEL_RANK[level] < rank) return;
    const line = `[${formatLogTimestamp(new Date())}] ${level} ${msg}`;
    if (stream) stream.write(line + '\n');
    process.stderr.write(line + '\n');
  };
  return {
    info: (m) => write('INFO', m),
    warning: (m) => write('WARNING', m),
    error: (m) => write('ERROR', m),
    debug: (m) => write('DEBUG', m),
  };
}
