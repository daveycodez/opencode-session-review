import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, symlink, rm, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../dist/index.js";
import { readsProject } from "../dist/reads.js";

const signal = new AbortController().signal;

async function project(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "reads-test-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "project");
  for (const folder of ["src/game", "lib", "links", "config", "app/[id]", "node_modules/pkg/dist", "bare/objects", "bare/refs"]) {
    await mkdir(join(root, folder), { recursive: true });
  }
  for (const file of ["README.md", "package.json", "src/main.ts", "src/game/a.ts", "lib/x.d.ts", "config/server.pem",
    "config/app.ts", "node_modules/pkg/dist/i.mjs", "app/[id]/page.tsx", ".env", ".env.example", "bare/HEAD"]) {
    await writeFile(join(root, file), "text\n");
  }
  await writeFile(join(dir, "outside.txt"), "outside");
  await symlink(join(dir, "outside.txt"), join(root, "links/out.txt"));
  await symlink(dir, join(root, "links/up"));
  await symlink(join(root, ".env"), join(root, "links/settings.txt"));
  return { dir, root, reads: (command, input = {}) => readsProject(root, { command, ...input }, signal) };
}

async function check(reads, commands, expected) {
  const wrong = [];
  for (const command of commands) if (await reads(command) !== expected) wrong.push(command);
  assert.deepEqual(wrong, [], `should ${expected ? "pass" : "be reviewed"}`);
}

test("the three commands that prompted needlessly now pass", async t => {
  const { reads } = await project(t);
  await check(reads, [
    String.raw`grep -n "class View3DPipe\|var View3DPipe\|_renderView3D" node_modules/pkg/dist/i.mjs | head -60`,
    String.raw`grep -n "interface A\|alphaMode" node_modules/pkg/dist/i.mjs | head -40; grep -n "interface B" lib/x.d.ts`,
    "ls node_modules/pkg && find node_modules/pkg -maxdepth 3 -type f | head -100",
  ], true);
});

test("ordinary project reads pass", async t => {
  const { reads, root } = await project(t);
  await check(reads, [
    "ls -la", "ls -la .env", "pwd && ls -la && git status && git log --oneline -5", `cat ${root}/README.md`,
    "cat package.json 2>/dev/null | head -60", "cat missing.txt || true", "cat .env.example",
    "sed -n 1,120p README.md; echo '---'; sed -n '40,120p' src/main.ts", "sed -n '/start/,/end/p;5p' src/main.ts",
    "grep -rn 'foo' src lib", "grep -rn foo . --include='*.ts'", "grep -rn foo --include=*.ts src", "grep -A3 -B 2 foo src/main.ts",
    'grep -E "foo$|bar$" src/main.ts', "rg -n foo src", "grep -rn foo src/**/*.ts", "rg -n --glob '!*.md' foo src", "rg --files | wc -l",
    "find src -name '*.ts' -not -path '*/node_modules/*' | sort | uniq -c | sort -rn", "find . \\( -name a -o -name b \\) -print",
    "wc -l src/game/*.ts", "ls src/**/*.ts", "cat src/*/*.ts", "cat 'app/[id]/page.tsx'", "cd src && cat main.ts && ls ../lib",
    "git diff --stat; git diff -- src/main.ts | sed -n 1,240p", "git show HEAD:src/main.ts | grep -n x", "git show HEAD~1 --stat",
    "git log main..origin/main --oneline", "git branch -vv; git remote -v", "git branch --show-current", "git stash list", "git -C src status -sb",
    "git blame -L 1,20 src/main.ts", "git worktree list", "git tag -l", "git log -S foo --since '2 weeks ago'",
    "cat package.json | jq -r '.scripts'", "cut -d , -f 1,2 README.md", "diff -u README.md package.json", "[ -f README.md ] && cat README.md",
    "stat -f '%z' README.md", "tail -n +5 README.md", "node --version", "which node", "ls > /dev/null 2>&1 && echo yes || echo no",
    "head -5 README.md\nhead -5 package.json\n", "du -sh src", "file README.md", "date +%s", "printf '%s\\n' done",
  ], true);
  assert.equal(await reads("cat main.ts", { workdir: join(root, "src"), timeout: 1000 }), true);
});

test("commands that write, run programs or use the network are reviewed", async t => {
  const { reads } = await project(t);
  await check(reads, [
    "", "rm README.md", "ls; rm README.md", "ls && npm test", "ls | xargs rm", "ls | sh", "ls\nrm README.md", "ls & rm README.md",
    "cat README.md > out", "cat README.md >> out", "cat README.md >| out", "ls 2> err", "ls &> out", "ls 3>/dev/null", "ls >/dev/nullx",
    "ls |& tee out", "cat < README.md", "cat <<EOF\nEOF", "cat <(ls)", "echo $(rm x)", "echo `rm x`", 'echo "$(rm x)"', 'echo "`rm x`"',
    "echo $HOME", 'echo "$HOME"', 'echo "${x}"', "(ls)", "{ ls; }", "for x in a; do ls; done", "X=1 ls", "PATH=. ls", "eval ls", "exec ls",
    "sudo ls", "env", "printenv", "/bin/ls", "./ls", "\\ls", "'ls'", "l*", "! ls", "ls #x", "ls ;; ls", "ls |", "ls &&", "| ls", "ls 'x",
    "find . -delete", "find . -exec rm {} +", "find . -name x -exec rm '{}' ';'", "find . -fprint out", "find . -ok rm ';'", "find -f x", "find . -name *.ts",
    "sed -i s/a/b/ README.md", "sed -i '' 1p README.md", "sed 's/a/b/w out' README.md", "sed -n '1w out' README.md", "sed '1e ls' README.md",
    "sed -n '/[/]w out;/p' README.md", "sed -f x README.md", "sed -n '1p\nw out' README.md", "sed -n '1r x' README.md",
    "sort -o out README.md", "sort --output=out README.md", "sort --compress-program=sh README.md", "uniq README.md out", "tree -o out",
    "awk '{print}' README.md", "tee out", "tail -f README.md", "less README.md", "rg --pre sh foo", "rg --pre=sh foo", "rg -z foo", "grep --filter=sh x README.md",
    "printf -v PATH x", "printf '%d' 'a[$(id)]'", "git commit -m x", "git push", "git fetch", "git reset --hard", "git checkout .", "git branch new",
    "git branch -D main", "git branch -m x", "git branch -l new", "git tag v1", "git tag -d v1", "git tag -v v1", "git stash", "git stash drop", "git stash pop", "git remote add x y",
    "git remote show origin", "git -c core.pager=sh log", "git --exec-path=. log", "git --git-dir=x log", "git diff --output=out", "git log --output out",
    "git diff --outpu=out", "git diff --ext-diff", "git diff --no-index a b", "git grep -O x", "git reflog expire --all", "git reflog delete", "git config -l",
    "git worktree add x", "git submodule foreach ls", "git status *", "node -e 1", "node x --version", "date 0101", "curl localhost", "jq env package.json",
    "jq '$ENV' package.json", "jq -f x package.json", "jq --rawfile a .env . package.json", "test -v 'a[$(id)]'", "ls | cd src", "ls; cd src; cat main.ts", "cd src || cat x", "cd; ls", "cd -; ls",
  ], false);
  assert.equal(await reads("ls", { background: true }), false);
  assert.equal(await reads("ls", { env: { PATH: "." } }), false);
});

test("reads outside the project are reviewed", async t => {
  const { reads, dir } = await project(t);
  await check(reads, [
    "cat /etc/passwd", "cat ../outside.txt", "cat src/../../outside.txt", "ls ..", "ls /", "ls ~", "cat ~/.zshrc", "cat =ls", "cat --  /etc/passwd",
    "cat links/out.txt", "ls links/up", "cat links/up/outside.txt", "cat links/*.txt", "cat links/*", "ls */up", "cat links/up/missing/../outside.txt",
    "cat missing/../../outside.txt", "grep -r foo ..", "grep -R foo links", "grep -f /etc/passwd README.md", "grep -f../outside.txt README.md", "rg foo /etc",
    "cd .. && ls", "cd links/up && cat outside.txt", "cd src/game && cat ../../../outside.txt", "cd missing; cat ../outside.txt", "git diff /etc/passwd README.md",
    "git diff ../outside.txt README.md", "git -C .. log", "git -C src -C ../.. log", "[ -f ../outside.txt ]", "find / -name x", "find .. -name x",
    "diff README.md /etc/passwd", "stat -f /etc", "cat a:~/x", "cat \"\"~/x", "cat ''~/x", "cat \"\"=ls", "ls ***/x",
  ], false);
  assert.equal(await reads("ls", { workdir: dir }), false);
  assert.equal(await reads("ls", { workdir: ".." }), false);
});

test("possible secrets are reviewed", async t => {
  const { reads, root } = await project(t);
  await check(reads, [
    "cat .env", "cat ./.env", "cat .ENV", "cat '.env'", "cat .e\\nv", "cat .en*", "cat .*", "head -1 .env.local", `cat ${root}/.env`, "cat links/settings.txt",
    "grep -r foo .", "grep -rn foo", "grep -r foo config", "cat config/*", "cat config/*.pem", "cat */server.pem", "cat config/server.pem", "rg --hidden foo", "rg -uu foo",
    "rg foo config", "rg foo", "grep -r foo c*", "grep -r foo config/*", "rg -g '.env' foo", "git show HEAD:.env", "git log -p -- .env", "git diff config/server.pem", "cat .git/config", "cat .npmrc", "cat id_rsa",
    "cat .aws/credentials", "cat credentials.json", "sort .env", "sed -n 1p .env", "jq . secrets.json", "diff .env.example .env", "grep -rn foo . --include='.env*'",
    "grep -rn foo . --include='*' --exclude='*.md'",
  ], false);
  await check(reads, ["grep -rn foo config --include='*.ts'", "cat config/*.ts", "grep -rn foo . --exclude-dir=config --include='*.ts'"], true);
});

test("a folder posing as a bare repository, or a file posing as an option, is reviewed", async t => {
  const { reads, root } = await project(t);
  await check(reads, ["cd bare && git status", "git -C bare status", "git -C bare/refs log"], false);
  assert.equal(await reads("wc *.md"), true);
  await writeFile(join(root, "-o.md"), "");
  assert.equal(await reads("wc *.md"), false);
  assert.equal(await reads("wc -l src/game/*.ts"), true);
});

test("no project boundary, a home folder, or cancellation means review", async t => {
  const { root } = await project(t);
  const input = { command: "ls" };
  for (const directory of [undefined, "relative", "/", homedir(), "/missing"]) assert.equal(await readsProject(directory, input, signal), false);
  assert.equal(await readsProject(root, { command: "grep -r foo src" }, AbortSignal.abort()), false);
});

async function mount(root, input, options = {}, generate = () => '{"decision":"ask","reason":"Unsure"}') {
  let evaluate;
  let calls = 0;
  await plugin.setup({
    options, location: { directory: root },
    permission: { hook: (_, fn) => { evaluate = fn; return { dispose() {} }; } },
    session: { hook: () => ({ dispose() {} }), context: () => [
      { type: "user", id: "task", text: "Look around." },
      { type: "assistant", id: "turn", model: { providerID: "omlx", id: "demo" }, content: [
        { type: "tool", id: "call", name: "shell", state: { status: "running", input } }] },
    ] },
    model: { list: () => ({ data: [] }) },
    experimental: { generate: { async text() { calls++; return { text: await generate() }; } } },
  });
  return async (resources, change = {}) => {
    const event = { sessionID: "one", effect: "ask", action: "shell", resources, source: { type: "tool", messageID: "turn", id: "call" }, ...change };
    calls = 0;
    await evaluate(event);
    return { effect: event.effect, calls };
  };
}

test("reads skip the model, and nothing else borrows that approval", async t => {
  const { root } = await project(t);
  const input = { command: "cat README.md | head -5" };
  const run = await mount(root, input, { log: false });
  assert.deepEqual(await run(["cat README.md", "head -5"]), { effect: "allow", calls: 0 });
  // OpenCode asks separately before leaving the workspace. That still gets a review.
  assert.deepEqual(await run(["/elsewhere/*"], { action: "external_directory" }), { effect: "ask", calls: 1 });
  assert.deepEqual(await run(["rm README.md"]), { effect: "ask", calls: 1 });
  const off = await mount(root, input, { log: false, allowReads: false });
  assert.deepEqual(await off(["cat README.md", "head -5"]), { effect: "ask", calls: 1 });
});

test("the log explains each outcome without the command", async t => {
  const { root, dir } = await project(t);
  const file = join(dir, "logs", "review.log");
  const steps = [
    ["cat README.md", undefined, {}, { outcome: "read", decision: "allow" }],
    ["npm test", undefined, {}, { outcome: "reviewed", decision: "ask", reason: "Unsure" }],
    ["npm test", () => "Sure, go ahead", {}, { outcome: "unreadable reply (14 characters)", decision: "ask" }],
    ["npm test", () => new Promise(() => {}), { timeoutMs: 20 }, { outcome: "timeout", decision: "ask" }],
    ["npm test", () => { throw new TypeError("private detail"); }, {}, { outcome: "error", decision: "ask", reason: "TypeError" }],
  ];
  for (const [index, [command, generate, options, expected]] of steps.entries()) {
    const run = await mount(root, { command }, { log: file, ...options }, generate);
    await run([command]);
    let lines = [];
    for (let i = 0; i < 100 && lines.length <= index; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
      lines = (await readFile(file, "utf8").catch(() => "")).trim().split("\n").filter(Boolean);
    }
    const entry = JSON.parse(lines[index]);
    for (const [key, value] of Object.entries(expected)) assert.equal(entry[key], value);
    assert.equal(entry.call, "call");
    assert.ok(Number.isFinite(entry.ms) && entry.time);
  }
  assert.doesNotMatch(await readFile(file, "utf8"), /README|npm test|private detail|Look around/);
  assert.equal((await stat(file)).mode & 0o077, 0);
});
