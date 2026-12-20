# Knowledge DSH

Standalone native **DeepSeek Harness 0.3.0-rc.1** plugin for automatic Knowledge.
It has no runtime npm dependencies and does not import or load `harness-dsh`.
The Python Knowledge package and the separate readonly `knowledge-mcp` server
remain the only storage/retrieval implementation.

## Install on Windows

Run from the current Knowledge checkout (substitute your actual path).
Use the installed Python 3.12 environment, not a Python in the agent's project.

```powershell
Set-Location C:\LLM\Plugins\Knowledge
$Python = Join-Path (Get-Location).Path '.venv\Scripts\python.exe'
& $Python -m pip install --no-build-isolation .
Set-Location dsh
& $Dsh plugin --profile desktop add (Get-Location).Path
& $Dsh plugin --profile desktop list --depth 0
```

If the checkout has no Python environment, create `.venv` using Python 3.12
and install `requirements-dev.lock` before the package. Restart DSH. Keep
`harness-dsh-engineering` disabled, or disable its old automatic Knowledge
configuration; otherwise both lifecycle owners can run. Keep the existing
`knowledge-mcp` registration in readonly mode. No change to Superpowers or
TDD Enforcer is necessary.

Run an ordinary DSH task from the project root with an existing
`.knowledge/store.sqlite3`. There is no new initialization command or mandatory
agent prompt. Use **`/knowledge-status`** to see the latest phases, elapsed
milliseconds, remote revision, candidate counts and any failure/skip reason.
The same completions are logged to the DSH host log.

Configuration keys of the native plugin (in the DSH plugin configuration):

| Key | Default | Meaning |
| --- | --- | --- |
| `python` | Knowledge's sibling `.venv` Python | Absolute trusted installed executable; override if your installation uses a different location. |
| `timeoutMs` | 180000 | Per backend command timeout; an interrupted scan retains compatible durable checkpoints. |
| `reviewTimeoutMs` | 60000 | Deadline for a single independent review. |
| `semanticLearning` | true | When false, retain automatic Discovery, context and explicit user-rule learning but no additional model requests. |

The plugin is a trusted host operation, like the previous automatic Knowledge
stage. It launches the configured Python directly using the DSH managed
subprocess service (no agent shell/tool approval or arbitrary command). Install
only in a trusted profile. It acts on the current local workspace root only;
uninitialized projects and non-local execution hosts are skipped.

## Lifecycle

- **Discovery**: before the first model call of each root turn with direct user
  input, refresh current committed remote-default source. In-process project
  commands are serialized; identical revisions skip extraction in Python,
  including concurrent sessions and feature checkouts. Backend writer leasing
  applies across processes. A full first scan can take longer than later turns.
- **Context**: read confirmed, currently valid claims and bounded passive user
  rules using the actual task, and deliver them through DSH's native runtime
  context before the first model request. A steering message refreshes context.
  Children working in the same project can use this advisory context without
  triggering duplicate scans. The MCP remains available for targeted, fresh
  retrieval after source edits.
- **Learning**: at the serial root turn-stopping boundary, persist explicit
  durable user instructions with their original quotation. A single optional
  independent review uses the current model route, no tools, no entire
  transcript, and only bounded direct user quotations / verified native read
  lines. It runs only for eligible source reads or possible durable corrections.
  Failed/blocked turns may retain explicitly admitted user instructions;
  canceled turns do not trigger further writes. Feature-only or changed files,
  invented paths/anchors and detected secrets are ineligible. The backend
  rechecks primary proofs during submission and pending candidates still require
  explicit approval. Lexical scans are not semantic/runtime proof.
- **Recovery**: cancellation stops the managed Python/Git process range.
  Failures do not fail the engineering turn. A fresh turn retries Discovery,
  reusing normal durable checkpoints and exact candidate deduplication.
  Unchanged source is not re-extracted. Model review failure does not prevent
  learning explicit direct instructions.

A DSH turn is a lifecycle boundary, not proof that an engineering task succeeded.
Technical suggestions are advisory and do not change task acceptance. The
independent semantic pass only uses successful native `read` tool results
(currently C#, .csproj, .props, .targets); other tool outputs remain ineligible
rather than being guessed from an assistant summary. It is bounded to eight
source windows and eight selected messages/observations. The read-only context
is refreshed at direct-user boundaries, not every tool call.

## Tests

After installing the Python backend into `../.venv` (or set
`KNOWLEDGE_TEST_PYTHON` to its absolute executable):

```powershell
npm ci
npm test
```

The suite mounts the actual published DSH AgentLoop, native file tools, command
and managed subprocess services, and runs the actual Python CLI on disposable
Git repositories. Only model responses are scripted. The ordinary Python
functional suite also verifies primary evidence, compatibility with historical
Harness learning, candidate approval and retrieval freshness.
