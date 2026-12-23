// OpenCode persists "\n\n" before a tool as its own text part (T3 Code #63648).
// Hold only leading blank deltas until we can distinguish indentation from a
// tool separator. Keep the original bytes for every frame we don't change.
const limit = 64 * 1024;
const decoder = new TextDecoder();
const encoder = new TextEncoder();
function inspect(frame) {
    const text = decoder.decode(frame);
    if (text.startsWith(":") && !/^data:/m.test(text))
        return { kind: "keep" };
    const line = /^data: *([^\r\n]+)(\r?\n\r?\n)$/.exec(text);
    if (!line)
        return;
    try {
        const body = JSON.parse(line[1]);
        const choice = body.choices?.[0];
        const delta = choice?.delta;
        if (body.choices?.length !== 1 || choice.index !== 0 || !delta)
            return;
        const content = delta.content;
        if (content != null && (typeof content !== "string" || content.trim()))
            return;
        const tool = Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0;
        if (choice.finish_reason && !tool)
            return;
        if (!content)
            return { kind: tool ? "tool" : "keep" };
        delete delta.content;
        // Preserve role, reasoning, usage and any tool calls in the same frame.
        return { kind: tool ? "tool" : "blank", clean: encoder.encode("data: " + JSON.stringify(body) + line[2]) };
    }
    catch {
        // Includes [DONE]. Forward unrecognized data without trying to repair it.
        return;
    }
}
function filter() {
    const pending = [];
    let held = 0;
    let partial = new Uint8Array(0);
    let passthrough = false;
    function release(controller, tool) {
        for (const frame of pending)
            controller.enqueue(tool ? frame.clean : frame.original);
        pending.length = 0;
        passthrough = true;
    }
    return new TransformStream({
        transform(chunk, controller) {
            if (passthrough)
                return controller.enqueue(chunk);
            // UTF-8 and CRLF may both be split across HTTP chunks.
            const data = partial.length ? Buffer.concat([partial, chunk]) : chunk;
            let start = 0;
            for (let i = partial.length; i < data.length; i++) {
                if (i - start + held >= limit) {
                    release(controller, false);
                    break;
                }
                if (data[i] !== 10 || (data[i - 1] !== 10 &&
                    !(data[i - 1] === 13 && data[i - 2] === 10)))
                    continue;
                const frame = data.subarray(start, i + 1);
                start = i + 1;
                const result = inspect(frame);
                if (result?.kind === "blank" || (pending.length && result?.kind === "keep")) {
                    pending.push({ original: frame, clean: result.clean ?? frame });
                    held += frame.length;
                    continue;
                }
                if (result?.kind !== "keep")
                    release(controller, result?.kind === "tool");
                controller.enqueue(result?.clean ?? frame);
                if (passthrough)
                    break;
            }
            partial = new Uint8Array(0);
            if (start < data.length) {
                if (passthrough)
                    controller.enqueue(data.subarray(start));
                else
                    partial = new Uint8Array(data.subarray(start));
            }
        },
        flush(controller) {
            release(controller, false);
            if (partial.length)
                controller.enqueue(partial);
        },
    });
}
export function filterToolWhitespace(event) {
    const { request, response } = event;
    if (!response.ok || !response.body || response.bodyUsed || response.body.locked ||
        !/^text\/event-stream(?:;|$)/i.test(response.headers.get("content-type") ?? "") ||
        !new URL(request.url).pathname.endsWith("/chat/completions"))
        return;
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    event.response = new Response(response.body.pipeThrough(filter()), {
        status: response.status, statusText: response.statusText, headers,
    });
}
