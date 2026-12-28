import { lstat, opendir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, sep } from "node:path";
const separators = /^(?:&&|\|\||[;|\n])/;
/** Split a command line using only syntax that bash, zsh and sh agree on. */
export function parseShell(source) {
    if (/[^\P{Cc}\n\t]/u.test(source))
        return;
    const commands = [];
    let words = [];
    let word;
    let piped = false;
    let i = 0;
    const current = () => word ??= { text: "", glob: false, equals: false, plain: true };
    const endWord = () => { if (word)
        words.push(word); word = undefined; };
    const endCommand = (next) => {
        endWord();
        if (words.length)
            commands.push({ words, piped, next });
        else if (next !== "\n" && next !== "")
            return false;
        words = [];
        piped = next === "|";
        return true;
    };
    while (i < source.length) {
        const char = source[i];
        if (char === " " || char === "\t") {
            endWord();
            i++;
            continue;
        }
        const separator = separators.exec(source.slice(i, i + 2))?.[0];
        if (separator) {
            if (source.startsWith("|&", i))
                return;
            // A newline after an operator continues the same list.
            if (separator === "\n" && !word && !words.length) {
                i++;
                continue;
            }
            if (!endCommand(separator))
                return;
            i += separator.length;
            continue;
        }
        // The only redirects are discarding output and joining stderr to stdout.
        if (char === ">" || source.startsWith("&>", i)) {
            const match = /^(?:&>[ \t]*\/dev\/null|>[ \t]*\/dev\/null|>&[12])(?=[\s;|&]|$)/.exec(source.slice(i));
            if (!match)
                return;
            if (word && !(char === ">" && word.plain && /^[12]$/.test(word.text)))
                return;
            word = undefined;
            i += match[0].length;
            continue;
        }
        if (char === "'") {
            const end = source.indexOf("'", i + 1);
            // fish would treat a backslash before the closing quote as an escape.
            if (end < 0 || source[end - 1] === "\\")
                return;
            const target = current();
            target.text += source.slice(i + 1, end);
            target.plain = false;
            i = end + 1;
            continue;
        }
        if (char === '"') {
            const target = current();
            target.plain = false;
            for (i++; source[i] !== '"'; i++) {
                const inner = source[i];
                if (inner === undefined || inner === "`")
                    return;
                // A regex's trailing $ is literal. Anything else might expand.
                if (inner === "$" && !/["\s|)\\]/.test(source[i + 1] ?? "a"))
                    return;
                if (inner === "\\" && /["\\$`\n]/.test(source[i + 1] ?? "")) {
                    if (source[i + 1] === "\n")
                        return;
                    i++;
                }
                target.text += source[i];
            }
            i++;
            continue;
        }
        if (char === "\\") {
            if (source[i + 1] === undefined || source[i + 1] === "\n")
                return;
            const target = current();
            target.text += source[i + 1];
            target.plain = false;
            i += 2;
            continue;
        }
        if (/[$`&<(){}#]/.test(char))
            return;
        // HEAD~1 is literal, but a leading ~ is a home directory. In zsh that holds after "" too.
        if (char === "~" && (!word?.text || /[=:]$/.test(word.text)))
            return;
        if (char === "=" && !word?.text)
            current().equals = true;
        if (/[*?[\]]/.test(char))
            current().glob = true;
        current().text += char;
        i++;
    }
    // A command can end with ; or a newline, but not with an unfinished pipe.
    const last = commands.at(-1);
    if (!word && !words.length)
        return last && /^[;\n]?$/.test(last.next) ? commands : undefined;
    endCommand("");
    return commands;
}
// Names whose contents could hold secrets. Listing the names is still fine.
const secretName = new RegExp([
    String.raw `\.env(?:rc|\..+)?`, String.raw `.+\.env`, String.raw `\.dev\.vars(?:\..+)?`,
    String.raw `\.(?:npmrc|netrc|pypirc|pgpass|htpasswd|git-credentials|yarnrc(?:\.yml)?)`, "_netrc",
    String.raw `\.(?:ssh|aws|gnupg|kube|docker|azure|gcloud)`,
    String.raw `id_(?:rsa|dsa|ecdsa|ed25519)(?:[._-].*)?`,
    String.raw `.+\.(?:pem|key|p8|p12|pfx|jks|keystore|kdbx|ppk|tfstate|tfvars|mobileprovision)(?:\.(?:bak|backup|old))?`,
    String.raw `(?:.*[._-])?(?:secrets?|credentials?|service[-_]?account.*)(?:\.(?:json|ya?ml|toml|txt|ini|cfg|conf|properties|xml|plist))?`,
].map(p => `(?:${p})`).join("|").replace(/^/, "^(?:").concat(")$"), "i");
const safeTemplate = /^\.env\.(?:example|sample|template)$/i;
const isSecret = (name) => secretName.test(name) && !safeTemplate.test(name);
const secretPath = (path) => {
    const parts = path.split("/");
    // Remote URLs in a repository's config can carry a token.
    return parts.some(isSecret) || /(?:^|\/)\.git\/(?:.*\/)?config(?:\.worktree)?$/i.test(path);
};
const numeric = new Set(["A", "B", "C", "m", "n", "c", "d", "U", "L",
    "max-count", "max-depth", "context", "before-context", "after-context", "lines", "bytes", "skip", "unified"]);
function parseOptions(words, spec) {
    const flags = new Set();
    const values = [];
    const operands = [];
    const addValue = (name, value) => {
        if (!value || value.glob || value.equals)
            return false;
        if (numeric.has(name) && !spec.textual?.includes(name) && !/^[+-]?\d+$/.test(value.text))
            return false;
        flags.add(name);
        values.push([name, value]);
        return true;
    };
    for (let i = 0; i < words.length; i++) {
        const word = words[i];
        const { text } = word;
        if (text === "--") {
            operands.push(...words.slice(i + 1));
            break;
        }
        if (!text.startsWith("-") || text === "-") {
            operands.push(word);
            continue;
        }
        if (spec.count && /^-\d+$/.test(text))
            continue;
        if (text.startsWith("--")) {
            const equals = text.indexOf("=");
            const name = text.slice(2, equals < 0 ? undefined : equals);
            if (spec.longValued?.includes(name)) {
                const value = equals < 0 ? words[++i] : { ...word, text: text.slice(equals + 1), glob: false };
                // --include=*.ts can only expand to a name that also starts with --include=.
                if (!addValue(name, value))
                    return;
            }
            else if (spec.long?.includes(name) && !word.glob)
                flags.add(name);
            else
                return;
            continue;
        }
        if (word.glob)
            return;
        for (let j = 1; j < text.length; j++) {
            const name = text[j];
            if (spec.valued?.includes(name)) {
                const rest = text.slice(j + 1);
                if (!addValue(name, rest ? { ...word, text: rest } : words[++i]))
                    return;
                break;
            }
            if (!spec.short?.includes(name))
                return;
            flags.add(name);
        }
    }
    return { flags, values, operands };
}
/** A filename pattern as a regex that matches at least what the shell would. */
function globPattern(glob) {
    if (/[{}\\]/.test(glob))
        return /^/;
    const source = glob.replace(/\[[^\]]*\]|[\s\S]/g, part => part === "*" ? "[\\s\\S]*" : part === "?" || part.length > 1 ? "[\\s\\S]"
        : part.replace(/[.+^$()|[\]]/g, "\\$&"));
    return new RegExp(`^${source}$`, "i");
}
const maxEntries = 20000;
class Unsafe extends Error {
}
class Scope {
    root;
    cwd;
    signal;
    entries = 0;
    constructor(root, cwd, signal) {
        this.root = root;
        this.cwd = cwd;
        this.signal = signal;
    }
    inside(path) {
        const rest = relative(this.root, path);
        return rest !== ".." && !rest.startsWith(".." + sep) && !isAbsolute(rest);
    }
    /** Resolve a path as the kernel would. Names alone may include secret files. */
    async path(text, contents) {
        if (!text)
            throw new Unsafe();
        // Don't normalize: link/.. isn't the directory that contains link.
        const full = isAbsolute(text) ? text : `${this.cwd}/${text}`;
        let actual;
        try {
            actual = await realpath(full);
        }
        catch (error) {
            if (error.code !== "ENOENT" || text.split("/").includes(".."))
                throw new Unsafe();
            // A dangling link could point anywhere. A missing file fails harmlessly.
            if (await lstat(full).then(() => true, () => false))
                throw new Unsafe();
            const parent = full.replace(/\/+[^/]*\/*$/, "") || "/";
            if (parent === full)
                throw new Unsafe();
            actual = `${await this.parent(parent)}/${full.slice(parent.length).replace(/^\/+/, "")}`;
        }
        if (!this.inside(actual))
            throw new Unsafe();
        if (contents && (secretPath(relative(this.root, actual)) || (!isAbsolute(text) && secretPath(text))))
            throw new Unsafe();
        return actual;
    }
    async parent(path) {
        try {
            return await realpath(path);
        }
        catch (error) {
            if (error.code !== "ENOENT")
                throw new Unsafe();
            const up = path.replace(/\/+[^/]*\/*$/, "") || "/";
            return `${await this.parent(up)}/${path.slice(up.length).replace(/^\/+/, "")}`;
        }
    }
    /** Check everything a recursive read or a glob could reach. */
    async walk(base, options) {
        const visit = async (directory, depth) => {
            let handle;
            try {
                handle = await opendir(directory);
            }
            catch {
                return;
            }
            const folders = [];
            for await (const entry of handle) {
                this.signal.throwIfAborted();
                if (++this.entries > maxEntries)
                    throw new Unsafe();
                const { name } = entry;
                if (!options.hidden && name.startsWith("."))
                    continue;
                const full = `${directory}/${name}`;
                const directoryEntry = entry.isDirectory();
                if (directoryEntry && options.skip?.some(p => p.test(name)))
                    continue;
                const matches = !options.only?.length || options.only.some(p => p.test(name));
                // A file named -x would become an option when a glob expands to it.
                if (options.expanded && depth === 1 && directory === this.cwd && name.startsWith("-"))
                    throw new Unsafe();
                if (options.contents && (directoryEntry || matches) && secretPath(relative(this.root, full)))
                    throw new Unsafe();
                if (entry.isSymbolicLink()) {
                    if (options.links === "ignore")
                        continue;
                    if (options.links === "reject")
                        throw new Unsafe();
                    const target = await this.path(full, options.contents);
                    // A deeper glob or a recursive program would continue through a linked folder.
                    if ((options.recursive || options.depth === undefined || depth < options.depth) &&
                        await lstat(target).then(s => s.isDirectory(), () => false))
                        throw new Unsafe();
                }
                else if (directoryEntry)
                    folders.push(full);
            }
            if (options.depth !== undefined && depth >= options.depth)
                return;
            for (const folder of folders)
                await visit(folder, depth + 1);
        };
        await visit(base, 1);
    }
    /** Resolve operands, including globs, and return the paths they start from. */
    async operands(words, contents, recursive = false) {
        const bases = [];
        for (const word of words) {
            if (word.equals)
                throw new Unsafe();
            if (word.text === "-" && !word.glob)
                continue;
            if (!word.glob) {
                bases.push(await this.path(word.text, contents));
                continue;
            }
            const parts = word.text.split("/");
            const first = parts.findIndex(p => /[*?[\]]/.test(p));
            const pattern = parts.slice(first);
            // Hidden files need an explicit dot, so a glob can't reach them otherwise.
            if (pattern.some(p => p.startsWith(".") || !p || p.includes("***")))
                throw new Unsafe();
            const prefix = parts.slice(0, first).join("/");
            const base = await this.path(prefix || (word.text.startsWith("/") ? "/" : "."), contents);
            const deep = pattern.some(p => p.includes("**"));
            await this.walk(base, {
                contents, hidden: false, links: "resolve", expanded: true, recursive,
                depth: deep ? undefined : pattern.length, only: [globPattern(pattern.at(-1))],
            });
            bases.push(base);
        }
        return bases;
    }
}
const literal = (words) => words.every(w => !w.glob && !w.equals);
/** A program whose operands are all paths. */
const files = (spec, contents = true, max = Infinity) => async (words, scope) => {
    const parsed = parseOptions(words, spec);
    if (!parsed || parsed.operands.length > max || (max < Infinity && !literal(parsed.operands)))
        return false;
    await scope.operands(parsed.operands, contents);
    return true;
};
/** A program that only transforms its arguments or stdin. */
const text = (spec, max = Infinity) => words => {
    const parsed = parseOptions(words, spec);
    return !!parsed && parsed.operands.length <= max && literal(parsed.operands);
};
const contextLong = ["context", "before-context", "after-context", "max-count"];
const grep = async (words, scope) => {
    const parsed = parseOptions(words, {
        short: "inrREFGPvwlLcohHsqaIxybTZ", valued: "eABCmf", count: true,
        long: ["ignore-case", "line-number", "recursive", "dereference-recursive", "extended-regexp", "fixed-strings",
            "perl-regexp", "basic-regexp", "invert-match", "word-regexp", "line-regexp", "files-with-matches",
            "files-without-match", "count", "only-matching", "no-filename", "with-filename", "no-messages", "quiet",
            "silent", "text", "color", "colour", "null", "byte-offset", "initial-tab"],
        longValued: ["regexp", "file", "include", "exclude", "exclude-dir", ...contextLong],
    });
    if (!parsed)
        return false;
    const { flags, values, operands } = parsed;
    await scope.operands(values.filter(([n]) => n === "f" || n === "file").map(([, w]) => w), true);
    const paths = [...operands];
    if (!["e", "regexp", "f", "file"].some(f => flags.has(f))) {
        const pattern = paths.shift();
        if (!pattern || pattern.glob || pattern.equals)
            return false;
    }
    const follow = flags.has("R") || flags.has("dereference-recursive");
    const recursive = follow || flags.has("r") || flags.has("recursive");
    const bases = await scope.operands(paths, true, recursive);
    if (!recursive)
        return true;
    const globs = (name) => values.filter(([n]) => n === name).map(([, w]) => w.text);
    // Published packages aren't searched for secret files, unless links can lead out.
    const skip = globs("exclude-dir").filter(g => /^[\w.-]+$/.test(g)).map(g => new RegExp(`^${g.replace(/\./g, "\\.")}$`));
    if (!follow)
        skip.push(/^node_modules$/);
    for (const base of paths.length ? bases : [scope.cwd]) {
        if (!follow && base.split("/").includes("node_modules"))
            continue;
        await scope.walk(base, {
            contents: true, hidden: true, links: follow ? "reject" : "ignore", skip,
            // With an exclude as well, whichever comes last can win. Check every name.
            only: flags.has("exclude") ? undefined : globs("include").map(globPattern),
        });
    }
    return true;
};
const rg = async (words, scope) => {
    const parsed = parseOptions(words, {
        short: "inNSsFwxvlcoHIhPUpau.", valued: "egtTABCmdrf", count: false,
        long: ["ignore-case", "line-number", "no-line-number", "smart-case", "case-sensitive", "fixed-strings",
            "word-regexp", "line-regexp", "invert-match", "files-with-matches", "files-without-match", "count",
            "count-matches", "only-matching", "with-filename", "no-filename", "pcre2", "multiline", "multiline-dotall",
            "pretty", "text", "hidden", "no-ignore", "no-ignore-vcs", "unrestricted", "files", "heading", "no-heading",
            "color", "column", "json", "stats", "trim", "vimgrep", "no-messages", "no-config", "type-list", "quiet"],
        longValued: ["regexp", "file", "glob", "iglob", "type", "type-not", "max-depth", "replace", "sort", "sortr",
            "max-columns", ...contextLong],
    });
    if (!parsed)
        return false;
    const { flags, values, operands } = parsed;
    const names = flags.has("files") || flags.has("type-list");
    await scope.operands(values.filter(([n]) => n === "f" || n === "file").map(([, w]) => w), true);
    const paths = [...operands];
    if (!names && !["e", "regexp", "f", "file"].some(f => flags.has(f))) {
        const pattern = paths.shift();
        if (!pattern || pattern.glob || pattern.equals)
            return false;
    }
    const bases = await scope.operands(paths, !names, true);
    if (names)
        return true;
    // A positive --glob overrides both hidden and ignore rules.
    const hidden = [".", "hidden", "u", "unrestricted", "no-ignore", "no-ignore-vcs"].some(f => flags.has(f)) ||
        values.some(([n, w]) => ["g", "glob", "iglob"].includes(n) && !w.text.startsWith("!"));
    for (const base of paths.length ? bases : [scope.cwd]) {
        if (base.split("/").includes("node_modules"))
            continue;
        await scope.walk(base, { contents: true, hidden, links: "ignore", skip: [/^node_modules$/] });
    }
    return true;
};
const sedAddress = String.raw `(?:\d+|\$|\/(?:[^\/\\\[\n]|\\[^\n])*\/)`;
const sedStatement = String.raw `(?:${sedAddress}(?:,[ ]*(?:${sedAddress}|\+\d+))?)?[ ]*!?[pqd=]`;
// Printing and deleting lines only. sed can also write files and run programs.
const sedScript = new RegExp(String.raw `^\s*${sedStatement}(?:\s*[;\n]\s*${sedStatement})*\s*;?\s*$`);
const sed = async (words, scope) => {
    const parsed = parseOptions(words, { short: "nEru", valued: "e", long: ["quiet", "silent", "regexp-extended"], longValued: ["expression"] });
    if (!parsed)
        return false;
    const scripts = parsed.values.map(([, w]) => w);
    const paths = [...parsed.operands];
    if (!scripts.length) {
        const script = paths.shift();
        if (!script)
            return false;
        scripts.push(script);
    }
    if (!literal(scripts) || !scripts.every(s => s.text.length < 500 && sedScript.test(s.text)))
        return false;
    await scope.operands(paths, true);
    return true;
};
const findFlags = new Set(["-print", "-print0", "-ls", "-prune", "-empty", "-not", "!", "-a", "-o", "-and", "-or",
    "(", ")", "-true", "-false", "-readable", "-writable", "-executable", "-depth", "-xdev", "-mount"]);
const findValues = new Set(["-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename", "-regex", "-iregex",
    "-type", "-maxdepth", "-mindepth", "-size", "-mtime", "-mmin", "-ctime", "-cmin", "-atime", "-amin", "-perm", "-links"]);
// Only file names are printed. -exec, -delete and -fprint aren't listed above.
const find = async (words, scope) => {
    let i = 0;
    while (["-E", "-x", "-s", "-H", "-P"].includes(words[i]?.text))
        i++;
    const paths = [];
    while (words[i] && !/^[-(!]/.test(words[i].text))
        paths.push(words[i++]);
    for (; i < words.length; i++) {
        const word = words[i];
        if (word.glob || word.equals)
            return false;
        if (findFlags.has(word.text))
            continue;
        if (!findValues.has(word.text))
            return false;
        const value = words[++i];
        if (!value || value.glob || value.equals)
            return false;
    }
    await scope.operands(paths, false);
    return true;
};
const revisionOptions = {
    short: "pzswbuWacRitEFPgM", valued: "nSGLU", textual: "L", count: true,
    long: ["oneline", "stat", "shortstat", "numstat", "name-only", "name-status", "summary", "patch", "no-patch", "graph",
        "decorate", "no-decorate", "all", "branches", "tags", "remotes", "merges", "no-merges", "first-parent", "reverse",
        "follow", "format", "pretty", "abbrev", "abbrev-commit", "no-abbrev-commit", "date", "relative-date", "cached",
        "staged", "merge-base", "word-diff", "color", "no-color", "color-words", "no-ext-diff", "no-textconv", "no-renames",
        "find-renames", "ignore-all-space", "ignore-space-change", "ignore-blank-lines", "raw", "minimal", "patience",
        "histogram", "check", "exit-code", "quiet", "topo-order", "date-order", "author-date-order", "cherry-pick",
        "cherry-mark", "left-right", "left-only", "right-only", "boundary", "count", "pickaxe-regex", "ignore-case",
        "compact-summary", "dirstat", "full-index", "binary", "text", "function-context", "relative", "root", "cc"],
    longValued: ["since", "until", "after", "before", "author", "committer", "grep", "max-count", "skip", "diff-filter", "unified"],
};
const listOptions = {
    short: "arvil", valued: "n",
    long: ["all", "remotes", "verbose", "show-current", "list", "sort", "format", "column", "no-column", "color", "no-color",
        "ignore-case", "merged", "no-merged", "contains", "no-contains", "points-at"],
};
const gitCommands = new Map([
    ["log", revisionOptions], ["show", revisionOptions], ["diff", revisionOptions], ["rev-list", revisionOptions],
    ["shortlog", { ...revisionOptions, short: "sne", valued: "" }],
    ["status", { short: "sbuvz", long: ["short", "branch", "porcelain", "long", "untracked-files", "ignored", "verbose", "show-stash", "ahead-behind", "no-renames"] }],
    ["ls-files", { short: "cdmosuktvz", valued: "x", long: ["cached", "deleted", "modified", "others", "ignored", "stage", "unmerged", "exclude-standard", "full-name", "error-unmatch", "directory", "deduplicate"], longValued: ["exclude"] }],
    ["ls-tree", { short: "drtlz", long: ["name-only", "name-status", "long", "full-name", "full-tree", "abbrev"] }],
    ["rev-parse", { long: ["show-toplevel", "show-prefix", "show-cdup", "git-dir", "git-common-dir", "is-inside-work-tree", "is-bare-repository", "abbrev-ref", "short", "verify", "symbolic-full-name", "quiet", "all", "branches", "tags", "remotes"], short: "q" }],
    ["blame", { short: "eflnpstwMC", valued: "L", textual: "L", long: ["line-porcelain", "porcelain", "show-email", "show-name", "show-number", "date", "abbrev", "root"] }],
    ["cat-file", { short: "tspe" }],
    ["merge-base", { short: "a", long: ["all", "is-ancestor", "fork-point", "octopus", "independent"] }],
    ["describe", { long: ["tags", "all", "always", "abbrev", "long", "exact-match", "dirty", "contains", "first-parent"], longValued: ["match", "exclude"] }],
    ["name-rev", { long: ["name-only", "tags", "always"] }],
    ["show-ref", { short: "dsq", long: ["heads", "branches", "tags", "head", "dereference", "hash", "abbrev", "verify", "quiet"] }],
    ["for-each-ref", { long: ["format", "sort", "count", "merged", "no-merged", "contains", "no-contains", "points-at"] }],
]);
const git = async (words, scope) => {
    if (!literal(words))
        return false;
    let i = 0;
    for (; words[i]?.text.startsWith("-"); i++) {
        if (words[i].text === "--no-pager" || words[i].text === "-P")
            continue;
        if (words[i].text !== "-C" || !words[i + 1])
            return false;
        // More than one -C accumulates.
        if (words.slice(0, i).some(w => w.text === "-C"))
            return false;
        scope = new Scope(scope.root, await scope.path(words[++i].text, false), scope.signal);
    }
    // A folder laid out like a bare repository brings its own config, which can run programs.
    for (let folder = scope.cwd; scope.inside(folder); folder = dirname(folder)) {
        const parts = await Promise.all(["HEAD", "objects", "refs"].map(n => lstat(`${folder}/${n}`).then(() => true, () => false)));
        if (parts.every(Boolean))
            return false;
        if (folder === scope.root)
            break;
    }
    const name = words[i]?.text;
    const rest = words.slice(i + 1);
    const first = rest[0]?.text;
    // These subcommands also change things, so only their listing forms pass.
    if (name === "branch" || name === "tag") {
        const parsed = parseOptions(rest, listOptions);
        // In git tag, -v runs a signature program, and in old versions branch -l creates one.
        if (!parsed || (name === "tag" ? parsed.flags.has("v") : ["l", "n"].some(f => parsed.flags.has(f))))
            return false;
        return !parsed.operands.length || ["list", "merged", "no-merged", "contains", "no-contains", "points-at"].some(f => parsed.flags.has(f)) ||
            (name === "tag" && parsed.flags.has("l"));
    }
    if (name === "remote")
        return !rest.length || (rest.length === 1 && /^(?:-v|--verbose)$/.test(first)) ||
            (first === "get-url" && rest.length === 2 && !rest[1].text.startsWith("-"));
    if (name === "worktree")
        return first === "list" && rest.slice(1).every(w => /^(?:--porcelain|-v|-z)$/.test(w.text));
    if (name === "stash")
        return (first === "list" || first === "show") && gitOperands(parseOptions(rest.slice(1), revisionOptions));
    if (name === "reflog")
        return (!first || first.startsWith("-") || first === "show") &&
            gitOperands(parseOptions(first === "show" ? rest.slice(1) : rest, revisionOptions), first !== "show");
    const spec = gitCommands.get(name ?? "");
    return !!spec && gitOperands(parseOptions(rest, spec));
};
/** Revisions and paths share one syntax. Git reads outside a repository only through these. */
function gitOperands(parsed, none = false) {
    if (!parsed || (none && parsed.operands.length))
        return false;
    return [...parsed.operands, ...parsed.values.filter(([n]) => n === "L").map(([, w]) => w)].every(({ text }) => !/^[/~]|:\/(?!\/)|[*?[\\(]/.test(text) && !text.split(/[/:]/).includes("..") && !text.split(":").some(secretPath));
}
const jq = async (words, scope) => {
    const parsed = parseOptions(words, { short: "rcSesMCnja", long: ["raw-output", "compact-output", "sort-keys", "slurp", "null-input", "exit-status", "monochrome-output", "join-output", "tab"] });
    const filter = parsed?.operands.shift();
    // Filters can read the environment and load modules.
    if (!parsed || !filter || !literal([filter]) || /env|import|include|input_filename|get_search_list/i.test(filter.text))
        return false;
    await scope.operands(parsed.operands, true);
    return true;
};
const test = async (words, scope) => {
    const args = words[0]?.text === "!" ? words.slice(1) : words;
    if (args.length !== 2 || !/^-[edfrswxLh]$/.test(args[0].text) || args[1].glob)
        return false;
    await scope.operands([args[1]], false);
    return true;
};
const diff = async (words, scope) => {
    const parsed = parseOptions(words, { short: "uqwbBisyNaTt", valued: "U", long: ["brief", "unified", "color", "ignore-all-space", "ignore-space-change", "side-by-side", "stat"] });
    if (!parsed || parsed.operands.length !== 2 || !literal(parsed.operands))
        return false;
    await scope.operands(parsed.operands, true);
    // Comparing two directories also reads the files directly inside them.
    for (const word of parsed.operands)
        if (word.text !== "-") {
            await scope.walk(await scope.path(word.text, true), { contents: true, hidden: true, depth: 1, links: "resolve" });
        }
    return true;
};
const programs = new Map([
    // zsh evaluates numeric printf arguments as arithmetic, so only text formats pass.
    ["echo", () => true],
    ["printf", words => literal(words) && !!words[0] && !words[0].text.startsWith("-") && !/%(?![s%])/.test(words[0].text)],
    ["pwd", text({ short: "LP" }, 0)],
    ["true", words => !words.length], ["false", words => !words.length], [":", words => !words.length],
    ["date", words => literal(words) && words.every(w => w.text === "-u" || w.text.startsWith("+"))],
    ["basename", text({ short: "a", valued: "s" })], ["dirname", text({})],
    ["which", text({ short: "as" })], ["type", text({ short: "at" })],
    ["command", words => words.length === 2 && /^-[vV]$/.test(words[0].text) && literal(words)],
    ["uname", text({ short: "asrmnpv" }, 0)],
    ["cat", files({ short: "nbsAveEtTu" })], ["nl", files({ short: "p", valued: "bnwsv" })],
    ["tac", files({})], ["rev", files({})],
    ["head", files({ short: "qv", valued: "nc", count: true, longValued: ["lines", "bytes"] })],
    ["tail", files({ short: "qvr", valued: "nc", count: true, longValued: ["lines", "bytes"] })],
    ["wc", files({ short: "lwcmL", long: ["lines", "words", "bytes", "chars", "max-line-length"] })],
    ["cut", files({ short: "sn", valued: "dfbc", textual: "dfbc", long: ["complement"] })],
    ["sort", files({ short: "nrufhVbdgMcs", valued: "kt", long: ["numeric-sort", "reverse", "unique", "human-numeric-sort", "version-sort", "ignore-case"] })],
    // A second operand is an output file.
    ["uniq", files({ short: "cdui", valued: "fsw", long: ["count", "repeated", "unique", "ignore-case"] }, true, 1)],
    ["tr", text({ short: "cCdsu" }, 2)],
    ["column", files({ short: "tx", valued: "sc" })],
    ["comm", files({ short: "123i" }, true, 2)], ["cmp", files({ short: "ls" }, true, 2)],
    ["shasum", files({ valued: "a" })], ["sha256sum", files({})], ["md5", files({ short: "qr" })], ["cksum", files({})],
    ["file", files({ short: "bihIL", long: ["brief", "mime", "mime-type"] })],
    ["ls", files({
            short: "aAlhHLRrtSdFGpi1TtkmnogsUucxqB@Oef",
            long: ["all", "almost-all", "human-readable", "recursive", "reverse", "color", "sort", "time", "directory", "classify", "size", "inode", "group-directories-first", "full-time"],
        }, false)],
    // -f takes a format on macOS but not on Linux, where a path could follow it.
    ["stat", (words, scope) => words.every((w, i) => !/^-[a-zA-Z]*[fc]$/.test(w.text) || !!words[i + 1]?.text.includes("%")) &&
            files({ short: "xLlnrsq", valued: "fc", textual: "c", longValued: ["format", "printf"] }, false)(words, scope)],
    ["du", files({ short: "hsackmgxLHP", valued: "d", long: ["human-readable", "summarize", "all", "total", "apparent-size"], longValued: ["max-depth"] }, false)],
    ["tree", files({ short: "adfhspDFCin", valued: "LIP", long: ["dirsfirst", "noreport", "gitignore", "prune", "du"], longValued: ["filelimit"] }, false)],
    ["readlink", files({ short: "fnem" }, false)], ["realpath", files({ short: "qem" }, false)],
    ["grep", grep], ["egrep", grep], ["fgrep", grep], ["rg", rg],
    ["sed", sed], ["find", find], ["git", git], ["jq", jq], ["diff", diff], ["test", test],
    ["[", (words, scope) => words.at(-1)?.text === "]" && test(words.slice(0, -1), scope)],
    ...["node", "npm", "bun", "deno"].map((name) => [name, words => words.length === 1 && /^(?:-v|--version)$/.test(words[0].text)]),
]);
/**
 * True only when every part of a shell command reads ordinary project files.
 * Never throws for a command it can't vouch for.
 */
export async function readsProject(directory, input, signal) {
    const { command, workdir } = input;
    if (process.platform === "win32" || !directory || !isAbsolute(directory) || typeof command !== "string" || command.length > 8000 ||
        (workdir !== undefined && typeof workdir !== "string") || (input.background !== undefined && input.background !== false) ||
        Object.keys(input).some(k => !["command", "workdir", "timeout", "description", "background"].includes(k)))
        return false;
    const commands = parseShell(command);
    if (!commands?.length)
        return false;
    try {
        const root = await realpath(directory);
        const home = await realpath(homedir()).catch(() => homedir());
        // A thread opened on the home folder or above has no meaningful project boundary.
        const above = relative(root, home);
        if (above === "" || (!above.startsWith("..") && !isAbsolute(above)))
            return false;
        let scope = new Scope(root, root, signal);
        if (workdir)
            scope = new Scope(root, await scope.path(workdir, false), signal);
        for (const [index, { words: [name, ...args], next }] of commands.entries()) {
            if (name.equals || (!name.plain) || (name.glob && name.text !== "["))
                return false;
            for (const word of args)
                if (word.text === "]" && word.plain)
                    word.glob = false;
            if (name.text === "cd") {
                // Later paths depend on this succeeding, so it must come first and exist.
                if (index || !/^(?:&&|;|\n|)$/.test(next) || args.length !== 1 || !literal(args) ||
                    args[0].text.startsWith("-") || args[0].text.split("/").includes(".."))
                    return false;
                const target = await scope.path(args[0].text, false);
                if (!(await lstat(target)).isDirectory())
                    return false;
                scope = new Scope(root, target, signal);
                continue;
            }
            const check = programs.get(name.text);
            if (!check || !await check(args, scope))
                return false;
        }
        return true;
    }
    catch {
        // Missing directories, permission errors and unsafe paths all get reviewed.
        return false;
    }
}
