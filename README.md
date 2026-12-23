# OpenCode Session Review

Review permission requests with the model already working on your task. The plugin runs in the OpenCode 2 server, before a permission prompt reaches T3 Code. Routine actions can proceed silently. When the reviewer asks for input, the usual approval card appears.

The plugin uses the provider and model from the exact message that made the tool call. Changing models, opening parallel threads, or discovering new oMLX models requires no reviewer configuration. The review is a separate, stateless generation with no tools.

## Cleaner tool calls in T3 Code

Some models stream blank lines before a tool call. OpenCode can save those lines as a separate message that T3 displays as `(empty response)`. This plugin filters that separator automatically for the configured provider. No extra plugin, setting, or T3 modification is needed.

The filter handles single-choice Chat Completions streams over HTTP with one JSON data line per event. It preserves leading whitespace when real text follows, as well as reasoning and tool calls. It passes through unrecognized or oversized events and stops inspecting the stream at the first visible text or tool call. Existing messages stay unchanged. This workaround tracks [T3 Code #63648](https://github.com/pingdotgg/t3code/issues/63648).

## Install from GitHub

Use the OpenCode 2 installation that T3 Code runs. This plugin was tested with OpenCode 2.6.7. The compiled JavaScript is included in the repository, with no runtime package dependencies.

```sh
git clone --branch v0.3.0 --depth 1 https://github.com/daveycodez/opencode-session-review.git
cd opencode-session-review
node -p "require('node:url').pathToFileURL(process.cwd()).href"
```

In the OpenCode global configuration for that installation, add the **directory URL** printed above to the existing `plugins` array. Replace any other automatic permission reviewer so two reviewers cannot act on the same request.

```json
{
  "plugins": [
    {
      "package": "file:///absolute/path/to/opencode-session-review",
      "options": { "reviewEffort": "low" }
    }
  ]
}
```

Keep the directory in place. Restart the OpenCode server when idle. If T3 manages the server, refresh the provider and open a fresh thread. If necessary, relaunch T3 Code when other work has finished.

In T3 Code, select **OpenCode**, choose an oMLX model, and leave permissions on **Auto**. To uninstall, remove this entry and restart the server. The plugin does not change your model catalog, discovery settings, or T3 installation.

## One effort setting for every model

`reviewEffort` changes only the review call. All models use the same setting.

- `low` picks the lowest recognized effort that keeps reasoning enabled. It skips Off and None.
- `lowest` (default) includes Off and None for compatibility with v0.1.0.
- `inherit` uses the effort you selected in the thread.

The plugin checks advertised variant IDs in this order, starting at `minimal` for `low`:

```text
off → none → minimal → low → medium → high → xhigh → max
```

| Available variants | Coding effort | `low` | `lowest` | `inherit` |
| --- | --- | --- | --- | --- |
| Off, Low, High | High | Low | Off | High |
| Off, High | High | High | Off | High |
| None, Minimal, Low | Low | Minimal | None | Low |
| Low, High | High | Low | Low | High |

If no known variant exists, the original selection or model default stays in effect. The plugin cannot tell whether an unlabelled model default includes reasoning. If `low` finds no recognized reasoning level and the catalog or thread explicitly indicates Off or None, it leaves the decision to you.

Two optional settings apply globally. `providerID` limits reviews to one provider ID (default `omlx`). `timeoutMs` sets the total review deadline (default 30000). Check that the provider points to your intended endpoint. The provider ID alone cannot guarantee local inference.

## What can be approved

- OpenCode evaluates its rules first. Existing allows and denials are unchanged. Only pending `ask` decisions for matched tool calls are reviewed.
- A review can allow this action once, deny it with a reason, or leave it for a person. Missing context, oversized input, unrecognized responses, timeouts and errors leave the prompt in place. No ongoing grants are created.
- T3's OpenCode adapter can issue the same requests in **Supervised** and **Auto**. The plugin cannot tell those modes apart. Disable the plugin if you need manual approval for every request. T3's own separate approval checks remain in effect.

## Trust and privacy

Enabling the plugin delegates real permission decisions to a model. Models can make mistakes or follow malicious instructions embedded in data. Keep explicit deny rules and isolation for anything the model must never authorize. Use a trusted provider and workspace.

The reviewer receives up to four preceding user messages, the requested action, resources, tool name and full tool input. It receives no assistant reasoning, tool results or attachments. The plugin skips some common secret patterns and inputs over 24,000 serialized characters. Those checks cannot detect all sensitive information. The plugin writes no review logs. OpenCode and the chosen provider may log requests.

## Development

Use Node.js 22.13+ and npm. Run `npm ci` and `npm test` to rebuild and run the offline tests. Commit both `src/` and `dist/` so Git installations work without a build. Run `npm pack --dry-run` to check package contents.

See [OpenCode server plugin hooks](https://opencode.ai/docs/build/plugins/server/#permissions) and [T3 Code's OpenCode adapter guide](https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-opencode.md).
