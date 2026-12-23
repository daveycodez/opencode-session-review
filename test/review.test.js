import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../dist/index.js";

const allowed = JSON.stringify({ decision: "allow", reason: "Routine check" });
const model = { providerID: "omlx", id: "demo", variant: "high" };

function request(overrides = {}) {
  return {
    sessionID: "one", effect: "ask", action: "shell", resources: ["pwd"],
    source: { type: "tool", messageID: "turn", id: "call" }, ...overrides,
  };
}

function messages(selected = model) {
  return [
    { type: "user", id: "task", text: "Show the working directory." },
    { type: "assistant", id: "turn", model: selected, content: [
      { type: "reasoning", text: "private reasoning" },
      { type: "tool", id: "call", name: "shell", state: { status: "running", input: { command: "pwd" } } },
    ] },
    { type: "user", id: "later", text: "unrelated later turn" },
  ];
}

async function mount({ options = {}, history = () => messages(), generate = () => allowed,
                       variants = ["low", "high"] } = {}) {
  let evaluate;
  const calls = [];
  const dispose = await plugin.setup({
    options,
    permission: { hook(name, fn) {
      assert.equal(name, "evaluate");
      evaluate = fn;
      return { dispose() { evaluate = undefined; } };
    } },
    session: {
      hook: () => ({ dispose() {} }),
      context: ({ sessionID }) => history(sessionID),
    },
    model: { list: () => ({ data: [{ ...model, variants: variants.map(id => ({ id })) }] }) },
    experimental: { generate: { async text(input, { signal }) {
      calls.push(input);
      return { text: await generate(signal) };
    } } },
  });
  return { calls, dispose, async run(event = request()) { await evaluate(event); return event; } };
}

test("decides before the hook returns, using the originating tool and user text only", async () => {
  const { run, calls } = await mount();
  assert.equal((await run()).effect, "allow");
  assert.deepEqual(calls[0].model, { ...model, variant: "low" });
  assert.match(calls[0].prompt, /Show the working directory/);
  assert.match(calls[0].prompt, /"command":"pwd"/);
  assert.doesNotMatch(calls[0].prompt, /private reasoning|unrelated later turn/);
});

test("keeps sessions and model switches isolated", async () => {
  const { run, calls } = await mount({ history: id => messages({ ...model, id }) });
  await Promise.all(["one", "two"].map(sessionID => run(request({ sessionID }))));
  assert.deepEqual(calls.map(c => c.model.id).sort(), ["one", "two"]);
});

test("existing rules and unmatched requests do not reach the reviewer", async () => {
  const { run, calls } = await mount();
  for (const change of [{ effect: "allow" }, { effect: "deny" }, { source: undefined },
      { source: { messageID: "turn", id: "other" } }, { resources: [] }]) {
    const event = request(change);
    const original = structuredClone(event);
    assert.deepEqual(await run(event), original);
  }
  assert.equal(calls.length, 0);
});

test("no fallback provider, incomplete context, or oversized action", async () => {
  for (const history of [() => messages({ ...model, providerID: "other" }),
                         () => messages().slice(1), () => []]) {
    const { run, calls } = await mount({ history });
    assert.equal((await run()).effect, "ask");
    assert.equal(calls.length, 0);
  }
  const { run, calls } = await mount();
  await run(request({ resources: ["a".repeat(25000)] }));
  assert.equal(calls.length, 0);
});

test("uncertainty and explicit refusals carry a reason", async () => {
  for (const decision of ["ask", "deny"]) {
    const { run } = await mount({ generate: () => JSON.stringify({ decision, reason: "Outside scope" }) });
    const event = await run();
    assert.equal(event.effect, decision);
    assert.equal(event.message, "Outside scope");
  }
});

test("bad output and provider errors leave the original prompt intact", async () => {
  for (const generate of [() => "allow", () => '{}', () => '{"decision":"allow"}',
       () => JSON.stringify({ decision: "allow", reason: "fine", extra: true }),
       () => { throw Error("offline"); }]) {
    const { run } = await mount({ generate });
    assert.deepEqual(await run(), request());
  }
});

test("late approval cannot change the decision after timeout", async () => {
  const late = Promise.withResolvers();
  let signal;
  const { run } = await mount({ options: { timeoutMs: 10 }, generate: s => {
    signal = s;
    return late.promise;
  } });
  const event = await run();
  assert.equal(signal.aborted, true);
  late.resolve(allowed);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(event.effect, "ask");
});

test("lowest adapts to the live catalog without changing the session", async () => {
  for (const [variants, expected] of [
    [["high", "off"], "off"], [["low", "none", "high"], "none"],
    [["high", "low"], "low"], [["minimal", "xhigh"], "minimal"],
    [["high"], "high"], [[], "high"], [["custom"], "high"],
  ]) {
    const { run, calls } = await mount({ variants });
    await run();
    assert.deepEqual(calls[0].model, { ...model, variant: expected });
    assert.equal(model.variant, "high");
  }
});

test("low chooses the least reasoning-enabled variant, even when the thread is off", async () => {
  const selected = { ...model, variant: "off" };
  for (const [variants, expected] of [
    [["high", "off", "low"], "low"], [["high", "off"], "high"],
    [["none", "low", "minimal"], "minimal"], [["xhigh", "medium"], "medium"],
  ]) {
    const { run, calls } = await mount({
      options: { reviewEffort: "low" }, variants, history: () => messages(selected),
    });
    assert.equal((await run()).effect, "allow");
    assert.deepEqual(calls[0].model, { ...selected, variant: expected });
    assert.equal(selected.variant, "off");
  }
});

test("low asks the user if only disabled reasoning is available", async () => {
  for (const variants of [["off"], ["none"]]) {
    const { run, calls } = await mount({ options: { reviewEffort: "low" }, variants });
    assert.equal((await run()).effect, "ask");
    assert.equal(calls.length, 0);
  }
});

test("no variant is invented for a model with no effort controls", async () => {
  const plain = { id: "demo", providerID: "omlx" };
  for (const reviewEffort of ["low", "lowest"]) {
    const { run, calls } = await mount({ options: { reviewEffort }, history: () => messages(plain), variants: [] });
    await run();
    assert.deepEqual(calls[0].model, plain);
  }
});

test("inherit follows the thread effort even if Off is available", async () => {
  const { run, calls } = await mount({ options: { reviewEffort: "inherit" }, variants: ["off", "high"] });
  await run();
  assert.deepEqual(calls[0].model, model);
});

test("accepts one fenced JSON decision, never a fragment of a longer reply", async () => {
  const block = ["```json", allowed, "```"].join("\n");
  for (const [reply, expected] of [[block, "allow"], ["comment\n" + block, "ask"],
      [block + "\n" + block, "ask"], [block + " trailing text", "ask"]]) {
    const { run } = await mount({ generate: () => reply });
    assert.equal((await run()).effect, expected);
  }
});
