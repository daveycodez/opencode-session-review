# OpenCode Session Review

Review permission requests with the model already working on your task. The plugin runs in the OpenCode 2 server, before a permission prompt reaches T3 Code. Routine actions can proceed silently. When the reviewer asks for input, the usual approval card appears.

The plugin uses the provider and model from the exact message that made the tool call. Changing models, opening parallel threads, or discovering new oMLX models requires no reviewer configuration. The review is a separate, stateless generation with no tools.

## Cleaner tool calls in T3 Code

Some models stream blank lines before a tool call. OpenCode can save those lines as a separate message that T3 displays as `(empty response)`. This plugin filters that separator automatically for the configured provider. No extra plugin, setting, or T3 modification is needed.

The filter handles single-choice Chat Completions streams over HTTP with one JSON data line per event. It preserves leading whitespace when real text follows, as well as reasoning and tool calls. It passes through unrecognized or oversized events and stops inspecting the stream at the first visible text or tool call. Existing messages stay unchanged. This workaround tracks [T3 Code #63648](https://github.com/pingdotgg/t3code/issues/63648).

## Install

Run this with the OpenCode 2 installation that T3 Code uses. Tested with OpenCode 2.6.7.

```sh
opencode plugin add opencode-session-review
```

Use only one automatic permission reviewer. If you previously installed this plugin from a local directory, remove its old entry. Restart OpenCode when idle. In T3 Code, refresh providers, select **OpenCode**, choose an oMLX model and use **Auto**.

The default review effort is `lowest`. To keep reasoning enabled for reviews, replace the installed entry in the `plugins` array of `opencode.json` with the following object.

```json
{
  "plugins": [
    {
      "package": "opencode-session-review",
      "options": { "reviewEffort": "low" }
    }
  ]
}
```

To uninstall, run `opencode plugin remove opencode-session-review` and restart the server. The plugin does not write OpenCode configuration or patch T3.

## Optional oMLX discovery

To enable automatic model settings, add `"omlxDiscovery": true` alongside `"reviewEffort": "low"` in the plugin options. Discovery is off by default. Leave the provider's `discovery` set to `{"format":"openai"}`. OpenCode chooses the visible models. The plugin reads `/v1/models/status` on startup to fill in token limits, image support and reasoning variants. Refresh the provider after a download. A running server also checks for new model IDs on catalog rebuilds and requests a reload when metadata changes. There is no background service.

Configure the provider in the global `~/.config/opencode/opencode.json` file in JSON format. Use HTTPS or a loopback address. For keyless oMLX, omit `apiKey` entirely. The plugin sends no Authorization header. For authenticated oMLX, set `apiKey` to `{file:/absolute/path}` with permission to read model status. An invalid or unreadable key file disables metadata discovery.

For keyless Responses requests in OpenCode 2.6.7, use the native Responses adapter with your explicit oMLX base URL. The `openai-compatible/responses` adapter in this version requires a key for generation. Merge these settings into your config and replace the example URL with your server's address.

```json
{
  "providers": {
    "omlx": {
      "name": "oMLX",
      "package": "@opencode/ai/providers/openai",
      "settings": { "baseURL": "http://127.0.0.1:8000/v1" },
      "discovery": { "format": "openai" }
    }
  },
  "plugins": [
    {
      "package": "opencode-session-review",
      "options": { "reviewEffort": "low", "omlxDiscovery": true }
    }
  ]
}
```

The plugin never follows redirects. If metadata is unavailable, OpenCode keeps normal discovery and the reviewer still runs. The plugin only adjusts models on the matching connection. Remove old manual model entries to let OpenCode follow removals as well as downloads.

Reasoning options follow oMLX's reported levels with corrections for the GLM 5.3 and MiniMax M3.1 templates. Text LFM3 uses a vision engine but accepts text only. A new model's quality, sampling settings and tool support still depend on the server and checkpoint.

## One effort setting for every model

`reviewEffort` changes only the review call. All models use the same setting.

- `low` picks the lowest recognized effort that keeps reasoning enabled. It skips Off and None and recognizes On for toggle-only models.
- `lowest` (default) includes Off and None for compatibility with v0.1.0.
- `inherit` uses the effort you selected in the thread.

The plugin checks advertised variants in the following order. The `low` setting starts at `minimal`.

```text
off → none → minimal → low → medium → high → xhigh → max → on
```

| Available variants | Coding effort | `low` | `lowest` | `inherit` |
| --- | --- | --- | --- | --- |
| Off, Low, High | High | Low | Off | High |
| Off, High | High | High | Off | High |
| Off, On | Off | On | Off | Off |
| None, Minimal, Low | Low | Minimal | None | Low |
| Low, High | High | Low | Low | High |

If no known variant exists, the original selection or model default stays in effect. The plugin cannot tell whether an unlabelled model default includes reasoning. If `low` finds no recognized reasoning level and the catalog or thread explicitly indicates Off or None, it leaves the decision to you.

Two optional settings apply globally. `providerID` limits reviews to one provider ID (default `omlx`). `timeoutMs` sets the total review deadline for all actions. The defaults are 60 seconds for edit permissions and 30 seconds otherwise. Check that the provider points to your intended endpoint. The provider ID alone cannot guarantee local inference.

## What can be approved

- OpenCode evaluates its rules first. Existing allows and denials are unchanged. Only pending `ask` decisions for matched tool calls are reviewed.
- For an ordinary single replacement in an existing workspace source file, the model decides whether the user authorized editing that path. This lets a refactor remove an old implementation before a later edit adds its replacement. Repeated eligible edits to the same file share a single review within that user turn, even when submitted together. An edit approval never grants permission to run a command, commit, or push.
- Only a model's Allow is retained, in memory, for the same session, user message, agent, model, effort and file. New user input or session idle clears the approval and invalidates pending approvals. A new tool call must pass the path and input checks again. Up to 64 sessions with 64 files each can reuse decisions. Beyond those limits each call receives its own review.
- File-level review requires one matching path and a regular, non-executable file inside the workspace. Bulk replacements, empty replacements, whole-file writes, hidden paths, and other tools keep the full operational review. If the file cannot be checked, OpenCode asks you.
- Other actions receive one decision each. Missing context, oversized input, unrecognized responses, timeouts and errors leave the prompt in place. The plugin never saves a workspace or cross-turn grant.
- T3's OpenCode adapter can issue the same requests in **Supervised** and **Auto**. The plugin cannot tell those modes apart. Disable the plugin if you need manual approval for every request. T3's own separate approval checks remain in effect.

## Trust and privacy

Enabling the plugin delegates real permission decisions to a model. Models can make mistakes or follow malicious instructions embedded in data. Keep explicit deny rules and isolation for anything the model must never authorize. Use a trusted provider and workspace.

The reviewer receives up to 16 preceding user messages in chronological order. The newest four must fit with the action. Older messages are added whole until the next one would exceed the size limit. File-level review sends the relative path and omits the replacement text, so it cannot judge the contents of the proposed change. Full operational review sends the requested action, resources, tool name and full tool input. Neither includes assistant reasoning, tool results or attachments. The plugin skips some common secret patterns and inputs over 24,000 serialized characters. Those checks cannot detect all sensitive information. The plugin writes no review logs. OpenCode and the chosen provider may log requests.

## Development

Use Node.js 22.13+ and npm. Run `npm ci` and `npm test` to rebuild and run the offline tests. Commit both `src/` and `dist/` so Git installations work without a build. Run `npm pack --dry-run` to check package contents.

See [OpenCode server plugin hooks](https://opencode.ai/docs/build/plugins/server/#permissions) and [T3 Code's OpenCode adapter guide](https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-opencode.md).
