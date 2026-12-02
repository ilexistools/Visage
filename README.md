# Visage

**Design agent workflows as state machines of Skills using the visual editor, its chat, or MCP. Ship them as Claude Code and Codex plugins.**

Long, multi-step instructions are fragile: agents skip steps, merge them, or carry on after a check has failed. Visage makes the process explicit. Each step is a Skill with its own instructions, each decision is a typed result, and a small runner tells the agent which step comes next, so the order and the checks hold every time.

![The Visage editor with a blog-post workflow: Plan, Draft and Review steps, a Revise loop and two final states, with the Inspector showing the Review step's choice evaluation](docs/images/editor.png)

## How it works

1. **Design** the workflow on the canvas, ask the editor chat to build it, or connect an agent to the `visage` MCP server. Each executable step gets a `SKILL.md` with its instructions and reference files.
2. **Decide** with typed results. A step can answer a yes/no question, pick one option, or give a score, and arcs route on that result.
3. **Export** a plugin. The agent follows an orchestrator Skill, executes one step at a time, and submits each result to a runner that validates it, retries with feedback when it is invalid, and picks the next step.

The workflow in the screenshot:

```mermaid
flowchart LR
  plan[Plan] --> draft[Draft]
  draft --> review{"Review<br/>Ready to publish?"}
  review -- approved --> publish([Published])
  review -- changes --> draft
  review -- rejected --> archive([Archived])
```

## Features

- **Visual editor**: drag steps, connect them, choose curved, straight or orthogonal lines, and edit each step's Skill in a Markdown editor with its reference files (PDFs, examples, code).
- **Workflow chat** lets you create and edit workflows, use attachments, resume conversations and undo changes made by the agent.
- **Typed evaluations**: `predicate` (true or false), `choice` (one option from a list) or `score` (0 to 1), with retries, failure routes, and warnings for results that have nowhere to go.
- **MCP server**: 19 tools let Claude Code, Codex or any MCP client create, edit, validate and export workflows, and open the editor on the project they are working on.
- **Portable plugins**: an export runs without Visage. It needs only Node.js, in Claude Code, in Codex, or with any agent that can run shell commands.
- **Testing**: scenarios check that scripted results take the path you designed, instantly and without an agent; a conformance kit runs a probe workflow through Claude Code, Codex or any CLI and audits that the agent followed every transition.
- **Shareable output**: export the canvas as a PNG or the flow as a Mermaid diagram for READMEs and pull requests.
- **Single process**: one Node.js file serves the editor, a REST API and MCP over stdio and HTTP. Visage itself installs as a plugin.

## Quick start

Requires [Node.js](https://nodejs.org) 20 or later.

```bash
git clone https://github.com/ilexistools/Visage.git
cd Visage
(cd frontend && npm install)  # the package step builds the editor
cd server
npm install
npm run package            # builds dist/visage (the plugin) and dist/visage-<version>.zip
```

**Claude Code**: start a session with the plugin, then ask for a workflow:

```bash
claude --plugin-dir dist/visage
```
> Create a Visage workflow that plans, writes and reviews a blog post, and open it in the editor.

**Codex**: add `server/dist/visage` as a local plugin.

**Editor only**: `node dist/visage/server/visage.js --open` opens [http://127.0.0.1:4317](http://127.0.0.1:4317).

**Other MCP clients**:

```bash
claude mcp add visage -- node /path/to/Visage/server/dist/visage/server/visage.js --stdio
```

## Using the editor

- In the Explorer, click **New project**, enter a name and open **Choose folder**. Browse to the parent folder or enter its path directly. Use **Create folder** to make a subfolder, then **Use this folder** to select it. Visage creates the project in its own subfolder at that location.
- Right-click a node and open **Node state** to set it to **Normal**, **Initial** or **Final**. The check mark shows its current state. You can also change the state in the Inspector.
- Use the expand icon in the **Inspector** or **Markdown editor** header for more room. In the Markdown editor, it works in both **Edit** and **Preview**. Click the icon again to restore the previous size.
- The **Explorer** toggle is in the canvas toolbar. `Ctrl+B` on Windows and Linux or `⌘B` on macOS also toggles it.

### Workflow chat

Open **Chat** at the bottom of the Explorer. In **Chat settings**, choose a provider and save the configuration.

| Provider | Setup |
| --- | --- |
| OpenAI, Claude (Anthropic API), DeepSeek | Enter a model ID with tool support and an API key. The server also accepts `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` or `DEEPSEEK_API_KEY` for the corresponding provider. |
| LM Studio | Start the local server, enter its model ID and check the port (default `1234`). Enter an API key if the local server requires one. |
| Codex / ChatGPT (CLI) | Install `codex` where the Visage server runs and sign in with `codex login`. Leave **Model ID** blank to use the CLI default. |
| Claude Code (CLI) | Install `claude` where the Visage server runs and sign in with `claude auth login`. Leave **Model ID** blank to use the CLI default. |

The CLI providers use the local CLI's authentication. If a CLI is outside `PATH`, set `VISAGE_CODEX_BIN` or `VISAGE_CLAUDE_BIN` to its executable path before starting Visage. Provider settings and any API keys entered in the editor are saved in `chat-settings.json` under the server's data directory. The editor can replace or remove a saved key.

Open a project and describe a change, for example, “Add a review step that sends the draft back for revision when it needs changes.” If there are no projects yet, you can ask the chat to create one. The chat uses Visage tools to edit nodes, transitions, evaluations, Skills and project files. The changes appear on the canvas after the reply. Run exported workflows separately in an agent harness.

Use the paperclip or drag files into the message box. You can attach up to **four files**, with a limit of **8 MB per file** and **16 MB total** per message. The agent can read text attachments and copy originals into the project on request. Compatible OpenAI and Claude API models can also inspect images and PDFs. LM Studio and DeepSeek can inspect images with a supported model. CLI providers can read text attachments and import other file types as project references. Uploaded files remain available for download from the conversation.

**New conversation** opens a blank chat and preserves the current one. **Conversation history** lists saved conversations for the open project. Use the trash icon next to a conversation to delete it, or **Clear all conversations** to remove saved conversations across projects in this browser. Deletion also removes the chat's uploaded copies. Files already imported into a project stay there. Conversation history is stored in the browser, while uploaded files are stored on the local Visage server.

After the agent changes a project, **Undo changes** below the reply restores the affected workflow and files. If one of those files has changed since the reply, Visage reports the conflict before restoring anything. Undoing creation of an untouched project moves its folder into the server's `chat-undo` directory and removes it from the Explorer.

## Evaluations

An evaluated step ends with a JSON object such as `{"result": "approved", "reason": "Covers the brief"}`. It can also write files and return other keys, but only `result` chooses the next step.

| Type | `result` | Arcs route on |
| --- | --- | --- |
| `predicate` | `true` or `false` | `output.result == true`, `output.result == false` |
| `choice` | one of `options` | `output.result == "approved"` |
| `score` | a number from 0 to 1 | `output.result >= 0.8`, best threshold first |

The last arc of a step can have no condition and act as *otherwise*. When a result is invalid, the step is tried again with the validation error as feedback, up to `max_attempts` times in total, then goes to `on_fail`.

A project is a folder you can version with Git:

```
blog-post/
  workflow.yaml             # steps, evaluations and arcs
  skills/plan/SKILL.md      # instructions for each step
  skills/review/SKILL.md
  skills/review/checklist.md
  dist/blog-post/           # exported plugin
```

## Testing

**Scenarios** script each step's result and the path you expect. They run in the editor (flask button), through the `test_workflow` MCP tool, or in CI, with the same rules as the exported runner:

```yaml
scenarios:
  - name: Approved after one revision
    results: {review: [changes, approved]}
    expect: {path: [plan, draft, review, draft, review, publish]}
```

**Conformance** checks a harness with real runs of a probe workflow. Random canaries prove each step was read, and the runner's audit trail proves every transition was followed:

```bash
node server/build/visage.js conformance --harness claude --model claude-sonnet-5-5
```

## Documentation

| | |
| --- | --- |
| [Visage for agent harnesses](docs/harness/README.md) | Installation in Claude Code, Codex and other MCP clients, options, troubleshooting |
| [MCP tools](docs/harness/references/mcp-tools.md) | Every tool with arguments, results, errors and examples |
| [Workflow format](docs/harness/references/workflow-format.md) | `workflow.yaml`, evaluations, condition expressions, validation messages |
| [Authoring guide](docs/harness/references/authoring-guide.md) | How to design steps, write their Skills and handle loops, with patterns |
| [Exported plugins](docs/harness/references/exported-plugins.md) | Plugin contents and the runner protocol |
| [Testing](docs/harness/references/testing.md) | Workflow scenarios and the harness conformance kit |

These files also ship inside the Visage plugin, so agents read them directly.

## Development

```bash
cd server && npm install && npm run dev      # API + MCP on :4317, reloads on change
cd frontend && npm install && npm run dev    # editor on :5173 with hot reload
cd server && npm test && npm run typecheck   # tests, including documentation checks
```

| Path | Contents |
| --- | --- |
| `frontend/` | React + React Flow editor |
| `server/src/engine.ts` | Expressions, evaluation and transitions, shared with the exported runner |
| `server/src/workflow.ts`, `projects.ts`, `store.ts` | Validation, project and file operations, catalog |
| `server/src/mcp.ts`, `http.ts`, `main.ts` | MCP tools, REST API and static editor, process entry point |
| `server/src/chat*.ts` | Chat providers, settings, attachments and undo |
| `server/src/exporter.ts`, `runner/flow.ts`, `mermaid.ts` | Plugin export, the runner bundled as `flow.mjs`, Mermaid diagrams |
| `server/build.mjs` | Bundles the server into one `visage.js` and assembles the plugin |
| `docs/harness/` | Documentation for harnesses, packaged into the plugin |

Projects are listed in `~/.visage/projects.json`; set `VISAGE_DATA_DIR` to use another folder.

**Releasing**: the version lives in `server/package.json` (keep `frontend/package.json` equal). Bump both with `npm version <x.y.z> --no-git-tag-version`, move the *Unreleased* changelog entries under the new version, commit, then tag `v<x.y.z>`. Builds record the commit hash (`-dirty` when there are uncommitted changes) in the generated `server/src/version.ts`.

## Security

Visage listens on `127.0.0.1` only and rejects requests from other websites, because its API writes files. Project files stay inside their project folder. When you use a cloud chat provider, it receives your messages and the attachment and project content used for that request. API keys entered in the editor are stored in a local file without encryption and are kept out of chat messages. Exported workflows run with the permissions of the agent that runs them, so review a workflow's Skills before running it.

## License

[MIT](LICENSE) © 2026 Ilexis Tools. Workflows you build and export with Visage are yours.

## Status

Visage is in early development and evolving quickly; the workflow format may still change. Releases are listed in the [changelog](CHANGELOG.md) and tagged on GitHub. The editor shows its version in the footer. Hover over the version to see the build commit.
