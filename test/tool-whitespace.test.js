import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../dist/index.js";

const tool_calls = [{ index: 0, id: "a", type: "function", function: { name: "read", arguments: "{}" } }];
const frame = (delta, finish_reason = null) =>
  "data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + "\n\n";
const blank = frame({ content: "\n" });
const tool = frame({ tool_calls });
const done = "data: [DONE]\n\n";
const reasoning = frame({ reasoning_content: "Inspect 🔍" });
const request = new Request("http://localhost/v1/chat/completions");

async function mount(providerID = "omlx") {
  const hooks = new Map();
  function hook(name, fn) {
    hooks.set(name, fn);
    return { dispose: async () => { hooks.delete(name); } };
  }
  const dispose = await plugin.setup({ options: { providerID }, session: { hook }, permission: { hook } });
  return {
    hooks, dispose,
    apply(response, overrides = {}) {
      const event = { request, response, model: { providerID: "omlx" }, ...overrides };
      hooks.get("http.response")(event);
      return event.response;
    },
  };
}

function response(body, options = {}) {
  return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8", "x-test": "present" }, ...options });
}

test("drops blank content before tools across chunk boundaries, preserving metadata and UTF-8", async () => {
  const { apply } = await mount();
  for (const ending of ["\n", "\r\n"]) {
    const stream = reasoning + blank + blank + tool + frame({}, "tool_calls") + done;
    const bytes = new TextEncoder().encode(stream.replaceAll("\n", ending));
    const split = new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    const res = apply(response(split));
    assert.equal(res.headers.get("x-test"), "present");
    const output = await res.text();
    assert.equal(output, (reasoning + frame({}) + frame({}) + tool + frame({}, "tool_calls") + done).replaceAll("\n", ending));
  }
});

test("only removes the content field in mixed role and tool frames", async () => {
  const { apply } = await mount();
  const stream = frame({ role: "assistant", content: " " }) + frame({ content: "\n", tool_calls });
  assert.equal(await apply(response(stream)).text(), frame({ role: "assistant" }) + tool);
});

test("preserves indentation, prose, later whitespace, terminal blanks and incomplete streams", async () => {
  const { apply } = await mount();
  for (const stream of [
    blank + frame({ content: "  real text" }) + blank + tool + done,
    frame({ content: " " }) + frame({ content: "  code" }) + frame({}, "stop") + done,
    blank + frame({}, "stop") + done,
    blank + done, blank, blank + "data: incomplete",
    blank + "data: malformed\n\n" + tool,
    blank + ": ping\n\n" + frame({ content: "answer" }),
    blank + frame({ content: "x".repeat(70000) }) + tool,
    blank + 'data: {"choices":[{"index":1,"delta":{"tool_calls":[{}]}}]}\n\n',
  ]) {
    assert.equal(await apply(response(stream)).text(), stream);
  }
});

test("passes end of reasoning through immediately and isolates concurrent responses", async () => {
  const { apply } = await mount();
  let source;
  const res = apply(response(new ReadableStream({ start(controller) { source = controller; } })));
  const reader = res.body.getReader();
  source.enqueue(new TextEncoder().encode(reasoning + blank));
  assert.equal(new TextDecoder().decode((await reader.read()).value), reasoning);
  assert.equal(await apply(response(tool + done)).text(), tool + done);
  source.enqueue(new TextEncoder().encode(frame({ content: "text" })));
  source.close();
  assert.equal(new TextDecoder().decode((await reader.read()).value), blank);
  assert.equal(new TextDecoder().decode((await reader.read()).value), frame({ content: "text" }));
  assert.equal((await reader.read()).done, true);
});

test("scopes to the configured provider and successful Chat Completions streams, and disposes both hooks", async () => {
  const { apply, hooks, dispose } = await mount("custom");
  const res = response(blank + tool);
  const model = { providerID: "custom" };
  assert.equal(apply(res), res);
  assert.equal(apply(res, { model, request: new Request("http://localhost/v1/responses") }), res);
  for (const untouched of [response("error", { status: 500 }), new Response("{}")]) {
    assert.equal(apply(untouched, { model }), untouched);
  }
  assert.equal(await apply(res, { model }).text(), frame({}) + tool);
  await dispose();
  assert.equal(hooks.size, 0);
});
