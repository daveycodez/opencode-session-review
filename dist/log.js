import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
const maxBytes = 1_000_000;
/**
 * Append one JSON line per decision, so an unexpected prompt can be explained.
 * Commands and user messages are left out, but a reviewer's short reason can mention
 * them. Logging never affects a decision.
 */
export function openLog(option) {
    if (option === false)
        return () => { };
    const file = typeof option === "string" && isAbsolute(option) ? option
        : join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "log", "session-review.log");
    let queue = Promise.resolve();
    return entry => {
        const line = JSON.stringify({ time: new Date().toISOString(), ...entry }) + "\n";
        queue = queue.then(async () => {
            await mkdir(dirname(file), { recursive: true });
            const size = await stat(file).then(s => s.size, () => 0);
            // Keep one previous file, so the log can't grow without limit.
            if (size > maxBytes)
                await rename(file, `${file}.1`);
            await appendFile(file, line, { mode: 0o600 });
        }).catch(() => { });
    };
}
