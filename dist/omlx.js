import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
const positive = (n) => Number.isSafeInteger(n) && Number(n) > 0;
export function describe(row) {
    const type = row.config_model_type;
    const levels = new Set(Array.isArray(row.reasoning_levels)
        ? row.reasoning_levels.filter(v => typeof v === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(v)) : []);
    // oMLX 0.8.8 misses the GLM template's default branch and advertises
    // a switch that MiniMax M3.1's adaptive-only template ignores.
    if (type === "glm5_next" && levels.has("high"))
        levels.add("max");
    if (type === "minimax_m3_vl" && /M3[.]1/i.test(row.id))
        levels.delete("off");
    const variants = [...levels].map(level => {
        const off = level === "off" || level === "none";
        const kwargs = {
            ...(off || level === "on" || levels.has("off") ? { enable_thinking: !off } : {}),
            ...(level !== "on" && (!off || type === "qwen4_moe") ? { reasoning_effort: level } : {}),
        };
        return { id: level, body: { chat_template_kwargs: kwargs } };
    });
    // The VLM engine also hosts Liquid's text-only tower.
    return { variants, image: row.model_type === "vlm" && type !== "lfm3",
        context: row.max_context_window, output: row.max_tokens };
}
// Use the user's global connection only. A workspace override must never
// redirect a global credential or change which key file is opened.
async function connection(providerID) {
    const file = join(homedir(), ".config/opencode/opencode.json");
    const settings = JSON.parse(await readFile(file, "utf8")).providers?.[providerID]?.settings;
    if (typeof settings?.baseURL !== "string")
        return;
    const base = new URL(settings.baseURL);
    if (base.username || base.password || base.search || base.hash ||
        !(base.protocol === "https:" || (base.protocol === "http:" &&
            ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname))))
        return;
    // Only an omitted key opts into anonymous discovery. Never downgrade a
    // configured connection if its key file is invalid or unavailable.
    if (settings.apiKey === undefined)
        return { baseURL: settings.baseURL, key: undefined };
    if (typeof settings.apiKey !== "string")
        return;
    const ref = /^\{file:([^}]+)\}$/.exec(settings.apiKey)?.[1]?.replace(/^~\//, homedir() + "/");
    if (!ref || !isAbsolute(ref) || /(^|\/)\.env(\.|$)/i.test(ref))
        return;
    const path = await realpath(ref);
    if (/(^|\/)\.env(\.|$)/i.test(path))
        return;
    const key = (await readFile(path, "utf8")).trim();
    if (!key)
        return;
    return { baseURL: settings.baseURL, key };
}
export async function discover(ctx) {
    const providerID = String(ctx.options.providerID ?? "omlx");
    const source = await connection(providerID).catch(() => undefined);
    if (!source)
        return;
    const { baseURL, key } = source;
    let rows = new Map();
    let fetching = false, checked = 0, stopped = false, inventory = "";
    async function refresh(notify) {
        if (fetching || stopped)
            return;
        fetching = true;
        try {
            const response = await fetch(baseURL.replace(/\/$/, "") + "/models/status", {
                headers: key === undefined ? undefined : { Authorization: "Bearer " + key },
                redirect: "error", signal: AbortSignal.timeout(4000),
            });
            if (!response.ok)
                return;
            const data = await response.json();
            if (!Array.isArray(data?.models))
                return;
            const next = new Map();
            for (const row of data.models) {
                if (typeof row?.id !== "string" || !["llm", "vlm"].includes(row.model_type))
                    continue;
                const info = describe(row);
                next.set(row.id, info);
                if (row.model_alias)
                    next.set(row.model_alias, info);
            }
            if (stopped || JSON.stringify([...rows]) === JSON.stringify([...next]))
                return;
            rows = next;
            if (notify)
                await ctx.model.reload();
        }
        catch {
            // A timeout or inference-only key must not disable discovery or reviews.
        }
        finally {
            checked = Date.now();
            fetching = false;
        }
    }
    await refresh(false);
    const registration = await ctx.model.transform(editor => {
        const settings = editor.provider.get(providerID)?.provider.settings;
        if (settings?.baseURL !== baseURL || settings.apiKey !== key)
            return;
        const models = editor.list(providerID);
        const ids = JSON.stringify(models.map(m => m.id).sort());
        const changed = inventory && inventory !== ids;
        inventory = ids;
        if (changed || Date.now() - checked > 60000)
            void refresh(true);
        for (const model of models) {
            const info = rows.get(model.id);
            if (!info)
                continue;
            editor.update(providerID, model.id, m => {
                if (positive(info.context))
                    m.limit.context = info.context;
                if (positive(info.output))
                    m.limit.output = Math.min(info.output, m.limit.context);
                if (info.image && !m.capabilities.input.includes("image"))
                    m.capabilities.input.push("image");
                if (!m.variants.length && info.variants.length) {
                    m.variants = info.variants;
                }
            });
        }
    });
    return { dispose: async () => { stopped = true; await registration.dispose(); } };
}
