/**
 * Process helpers for the self-test runner: native liveness + tree-kill.
 */
import { execFileSync } from 'node:child_process';
const IS_WIN = process.platform === 'win32';
/** Whether `pid` is alive, via `kill(pid, 0)`: ESRCH = dead, EPERM = alive. */
export function pidAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (e) {
        return e.code === 'EPERM';
    }
}
/** Kill `pid` + descendants. Windows: `taskkill /F /T`; POSIX: SIGKILL the group then the pid. Best-effort. */
export function killProcessTree(pid) {
    if (IS_WIN) {
        try {
            execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
                timeout: 10000,
                windowsHide: true,
                stdio: 'ignore',
            });
        }
        catch {
            // best effort
        }
        return;
    }
    try {
        process.kill(-pid, 'SIGKILL');
    }
    catch {
        try {
            process.kill(pid, 'SIGKILL');
        }
        catch {
            // best effort
        }
    }
}
