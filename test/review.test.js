import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, symlink, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

async function mount({ options = {}, directory, history = () => messages(), generate = () => allowed,
                       variants = ["low", "high"] } = {}) {
  let evaluate;
  const calls = [];
  const hooks = new Map();
  const dispose = await plugin.setup({
    options: { log: false, ...options },
    location: { directory },
    permission: { hook(name, fn) {
      assert.equal(name, "evaluate");
      evaluate = fn;
      return { dispose() { evaluate = undefined; } };
    } },
    session: {
      hook(name, callback) {
        hooks.set(name, callback);
        return { dispose: () => hooks.delete(name) };
      },
      context: ({ sessionID }) => history(sessionID),
    },
    model: { list: () => ({ data: [{ ...model, variants: variants.map(id => ({ id })) }] }) },
    experimental: { generate: { async text(input, { signal }) {
      calls.push(input);
      return { text: await generate(signal) };
    } } },
  });
  return { calls, dispose, hooks, async run(event = request()) { await evaluate(event); return event; } };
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
    [["off", "on"], "on"], [["high", "off", "low"], "low"], [["high", "off"], "high"],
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

async function workspace(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "review-test-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const directory = join(dir, "workspace");
  const path = "src/Scene.ts";
  await mkdir(join(directory, "src"), { recursive: true });
  await writeFile(join(directory, path), "class Scene {\n  shadow = setupShadow();\n  draw() {}\n}\n");
  const input = { path: join(directory, path), oldString: "shadow = setupShadow();", newString: "drawLayer = makeLayer();" };
  const event = request({ action: "edit", resources: [path] });
  const history = () => [
    { type: "user", id: "task", text: "Fix the lighting." },
    { type: "user", id: "permission", text: "I approve you to edit the game files. Don't push." },
    { type: "user", id: "last", text: "Don't commit either." },
    { type: "assistant", id: "turn", model, content: [
      { type: "tool", name: "edit", id: "call", state: { status: "running", input } },
    ] },
  ];
  return { directory, input, event, history };
}

test("a partial source edit reviews file scope without judging the code being replaced", async t => {
  const fixture = await workspace(t);
  const { run, calls } = await mount(fixture);
  assert.equal((await run(fixture.event)).effect, "allow");
  const { requests, path } = JSON.parse(calls[0].prompt.split("\n\n").at(-1));
  assert.equal(path, "src/Scene.ts");
  assert.equal(requests.length, 3);
  assert.match(requests[1], /Don't push/);
  assert.match(requests[2], /Don't commit/);
  assert.doesNotMatch(calls[0].prompt, /setupShadow|makeLayer/);
  assert.deepEqual(calls[0].model, { ...model, variant: "low" });
});

test("both reviews explain requests relayed from the user's other threads", async t => {
  const fixture = await workspace(t);
  const relayed = "[T3 Code: the agent in T3 thread \"x\" sent this message, not the user.]\n\nFix the lighting. Don't push.";
  const tool = { type: "tool", name: "shell", id: "other", state: { status: "running", input: { command: "npm test" } } };
  const turn = fixture.history().at(-1);
  const history = () => [{ type: "user", id: "a", text: relayed }, { type: "user", id: "b", text: "continue" },
    { ...turn, content: [...turn.content, tool] }];
  const { run, calls } = await mount({ ...fixture, history });
  await run(fixture.event);
  await run(request({ resources: ["npm test"], source: { messageID: "turn", id: "other" } }));
  assert.equal(calls.length, 2);
  for (const { prompt } of calls) {
    assert.match(prompt, /still the task the user delegated/);
    // The label itself stays, so the model can tell the two apart.
    assert.match(prompt, /sent this message, not the user.*Don't push.*continue/);
  }
  assert.match(calls[1].prompt, /labelled request alone never authorizes/);
});

test("workspace edits require authorization and cannot overrule a denial", async t => {
  const fixture = await workspace(t);
  const noEdit = () => [{ type: "user", text: "Only inspect the file. No edits." }, fixture.history().at(-1)];
  const { run, calls } = await mount({ ...fixture, history: noEdit, generate: () =>
    JSON.stringify({ decision: "deny", reason: "Read only" }) });
  assert.equal((await run(fixture.event)).effect, "deny");
  assert.match(calls[0].prompt, /No edits/);
  const failed = await mount({ ...fixture, generate: () => "invalid" });
  assert.equal((await failed.run({ ...fixture.event, effect: "ask" })).effect, "ask");
});

test("file approval never carries over to shell actions", async t => {
  const fixture = await workspace(t);
  const records = fixture.history();
  const command = "npm run check";
  records.at(-1).content.push({ type: "tool", id: "other", name: "shell",
    state: { status: "running", input: { command } } });
  const { run, calls } = await mount({ ...fixture, history: () => records });
  await run(fixture.event);
  await run(request({ resources: [command], source: { messageID: "turn", id: "other" } }));
  assert.equal(calls.length, 2);
  assert.match(calls[1].prompt, /npm run check/);
  assert.match(calls[1].prompt, /Don't commit/);
});

test("keep full review for bulk edits, sensitive paths, mismatches and symlink escapes", async t => {
  const { directory, event, history, input } = await workspace(t);
  const file = join(directory, "..", "other.ts");
  await writeFile(file, "external file");
  await symlink(file, join(directory, "outside.ts"));
  const { run, calls } = await mount({ directory, history });
  for (const [path, resources, change] of [
    ["src/Scene.ts", ["other.ts"], {}],
    ["src/Scene.ts", ["src/Scene.ts", "extra.ts"], {}],
    ["src/Scene.ts", null, { replaceAll: true }],
    ["src/Scene.ts", null, { newString: "" }],
    ["src/Scene.ts", null, { oldString: "x".repeat(100) }],
    ["vite.config.ts"], [".github/build.ts"], ["../other.ts"], ["outside.ts"],
  ]) {
    const h = history();
    h.at(-1).content[0].state.input = { ...input, path, ...change };
    const check = await mount({ directory, history: () => h });
    await check.run({ ...event, resources: resources ?? [path] });
    assert.match(check.calls[0].prompt, /"oldString"/, path);
  }
  await run({ ...event, resources: ["src/Scene.ts"], effect: "deny" });
  assert.equal(calls.length, 0);
});

test("three edits share a single review with the approval nine messages back", async t => {
  const f = await workspace(t);
  const history = f.history();
  const assistant = history.pop();
  for (let i = 1; i <= 7; i++) history.push({ type: "user", id: "follow" + i, text: "More variation " + i });
  const edits = ["a", "b", "c"].map(id => ({
    ...assistant.content[0], id, state: {
      status: "running", input: { ...f.input, newString: "update" + id + "();" },
    },
  }));
  history.push({ ...assistant, content: edits });
  const { run, calls } = await mount({ directory: f.directory, history: () => history });
  const results = await Promise.all(edits.map(({ id }) =>
    run({ ...f.event, source: { id, messageID: assistant.id } })));
  assert.deepEqual(results.map(r => r.effect), ["allow", "allow", "allow"]);
  assert.equal(calls.length, 1);
  assert.match(calls[0].prompt, /approve you to edit the game files/);
  assert.match(calls[0].prompt, /Don't commit either/);
  assert.match(calls[0].prompt, /Don't push/);
  // Later tools in the same user turn can arrive in a new assistant message.
  history.push({ ...assistant, id: "next" });
  assert.equal((await run({ ...f.event, source: { id: "call", messageID: "next" } })).effect, "allow");
  assert.equal(calls.length, 1);
});

test("new instructions and idle boundaries invalidate previous file permissions", async t => {
  const f = await workspace(t);
  const history = f.history();
  const { run, calls, hooks } = await mount({ directory: f.directory, history: () => history,
    generate: () => history.length === 4 ? allowed : '{"decision":"deny","reason":"Read only"}' });
  assert.equal((await run({ ...f.event })).effect, "allow");
  await hooks.get("experimental.idle")({ sessionID: "one" });
  assert.equal((await run({ ...f.event })).effect, "allow");
  assert.equal(calls.length, 2);
  history.push({ type: "user", id: "stop", text: "Read only from here." });
  assert.equal((await run({ ...f.event })).effect, "ask");
  history.push({ ...history[3], id: "after" });
  const next = await run({ ...f.event, source: { id: "call", messageID: "after" } });
  assert.equal(next.effect, "deny");
  assert.equal(calls.length, 3);
  assert.match(calls.at(-1).prompt, /Read only from here/);
});

test("steering while a decision is pending discards the late allow", async t => {
  const f = await workspace(t);
  const started = Promise.withResolvers(), late = Promise.withResolvers();
  const { hooks, calls, run } = await mount({ ...f, generate: () => {
    started.resolve();
    return late.promise;
  } });
  const pending = run({ ...f.event });
  await started.promise;
  await hooks.get("prompt")({ sessionID: "one" });
  late.resolve(allowed);
  assert.equal((await pending).effect, "ask");
  await run({ ...f.event });
  assert.equal(calls.length, 2);
});

test("file grants are isolated across sessions, models, files, and non-routine edits", async t => {
  const f = await workspace(t);
  const history = f.history();
  const { run, calls } = await mount({ directory: f.directory, history: () => history });
  await run({ ...f.event });
  await run({ ...f.event, sessionID: "two" });
  history.at(-1).model = { ...model, id: "other-model" };
  await run({ ...f.event });
  const other = "src/Other.ts";
  await writeFile(join(f.directory, other), "class Other {\n  shadow = setupShadow();\n}\n");
  f.input.path = other;
  await run({ ...f.event, resources: [other] });
  f.input.replaceAll = true;
  await run({ ...f.event, resources: [other] });
  assert.equal(calls.length, 5);
  assert.match(calls.at(-1).prompt, /replaceAll/);
});

test("never save an ask, deny, failed or malformed review as a file grant", async t => {
  const f = await workspace(t);
  const answers = ["bad", '{"decision":"ask","reason":"unclear"}', '{"decision":"deny","reason":"no"}', allowed];
  const { run, calls } = await mount({ ...f, generate: () => answers.shift() });
  for (const expected of ["ask", "ask", "deny", "allow", "allow"]) {
    assert.equal((await run({ ...f.event })).effect, expected);
  }
  assert.equal(calls.length, 4);
});

test("late file decisions cannot seed the next edit after timeout", async t => {
  const f = await workspace(t);
  const late = Promise.withResolvers();
  const { run, calls } = await mount({ ...f, options: { timeoutMs: 50 }, generate: () => late.promise });
  assert.equal((await run({ ...f.event })).effect, "ask");
  late.resolve(allowed);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await run({ ...f.event })).effect, "allow");
  assert.equal(calls.length, 2);
});

test("large older messages do not displace the last four instructions", async t => {
  const f = await workspace(t);
  const history = () => [
    { type: "user", id: "paste", text: "x".repeat(25000) },
    { type: "user", id: "first", text: "Make a local change." },
    ...f.history(),
  ];
  const { run, calls } = await mount({ ...f, history });
  assert.equal((await run(f.event)).effect, "allow");
  const payload = JSON.parse(calls[0].prompt.split("\n\n").at(-1));
  assert.equal(payload.requests.length, 4);
  assert.equal(payload.requests.at(-1), "Don't commit either.");
});
