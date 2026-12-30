# Knowledge DSH

Standalone native **DeepSeek Harness 0.3.0-rc.1** plugin for automatic Knowledge.
It has no runtime npm dependencies and does not import or load `harness-dsh`.
The plugin provides automatic collection, one Confluence collection tool, and the existing five readonly
`mcp__knowledge__…` tools. They share the Python MCP adapter's implementation
and schema (no duplicate retrieval logic). No separate MCP entry or static
project path is required in DSH.

## Install on Windows

Run from the current Knowledge checkout (substitute your actual path).
Use the installed Python 3.12 environment, not a Python in the agent's project.

```powershell
Set-Location C:\LLM\Plugins\Knowledge
$Python = Join-Path (Get-Location).Path '.venv\Scripts\python.exe'
& $Python -m pip install --no-build-isolation '.[mcp]'
```

Register a single entry in the profile's `cordis.patch.yml`:

```yaml
- insert:
    - id: knowledge-dsh
      name: 'C:/LLM/Plugins/Knowledge/dsh/index.js'
      config:
        python: 'C:/LLM/Plugins/Knowledge/.venv/Scripts/python.exe'
```

Alternatively add the local `dsh` bundle with the DSH plugin CLI; do not use
both installation methods. Remove the old separate `knowledge-mcp` profile
entry before starting (the native tools intentionally keep its names).

If the checkout has no Python environment, create `.venv` using Python 3.12
and install `requirements-dev.lock` before the package. Restart DSH. Keep
`harness-dsh-engineering` disabled, or disable its old automatic Knowledge
configuration; otherwise both lifecycle owners can run. No change to
Superpowers or TDD Enforcer is necessary.

Open the desired local project root in DSH. Native human commands include:

| Command | Behavior |
| --- | --- |
| `/knowledge-init` | Create the database if absent, discover the configured remote default, validate and import eligible candidates. Safe to repeat; does not erase existing data. |
| `/knowledge-confluence [page URLs or IDs]` | With arguments, read the specified pages through the configured MCP. Without arguments, resume analysis of already registered snapshots directly from SQLite. Requires an existing store. Does not import candidates. |
| `/knowledge-update [--force-repack]` | Refresh Discovery, recover interrupted acknowledgment, validate and import eligible candidates. Skip physical compaction only on verified unchanged storage with no free pages; force lossless repack and VACUUM with `--force-repack`. Requires an existing store. |

Init and update run directly in the current local workspace, without a model call. Confluence study uses the current agent and its configured MCP/model.
Invoking either explicitly authorizes applying the exact validated candidate plan
for that run; stale/rejected/deferred candidates are not forced through checks.
If the plan is blocked, no candidate from that plan is imported; Update can
still compact the database. The result reports the Discovery state, import
counts, skipped reasons, blocked codes, and bytes before and after maintenance.
Failed compaction does not undo an already acknowledged import.
Automatic Discovery and Learning continue to **collect** candidates only.
By default, native `knowledge_context` returns a bounded machine-readable
`maintenance` directive when the verified primary snapshot is stale or its
captured lexical candidates have not been published. DSH refreshes Discovery
and imports only the eligible candidates of the verified scan, or imports
that scan without fetching if it is already current. It never automatically
applies unrelated queued candidates, human review decisions, or Confluence
candidates, and does not compact the database on a read. An overlapping
pending review or an unresolved validation conflict blocks automatic import.
Automatic refresh/import is a project-scoped background job. Context reads
return immediately after their bounded local query with a progress receipt
instead of waiting for the write. Concurrent readers of the same project
and revision share one maintenance job; turn completion, cancellation or
mailbox overflow never blocks a foreground request or cancels that job.
An active matching task may receive the verified result on a later model
step. Completed turns and switched workspaces never receive deferred results;
a future explicit read can see the updated snapshot. No polling.
An unresolved update is reported explicitly; an unchanged blocked plan is
not retried automatically. Follow the user's scope when falling back to code.

On the first actual context read after the remote check interval, DSH schedules
a check of the configured origin primary through an isolated fetch ref.
The local read can proceed during that check with an explicit freshness gap.
If origin advanced, the same scoped background refresh/import is scheduled.
Failure to reach origin leaves the last verified local snapshot usable with
a freshness warning. Greetings, capability checks and status never initiate
this check; disable it independently with `remoteCheckIntervalMs: 0`.

Context retrieval has no agent lifecycle role: the request's task, explicit
byte/item budgets, source hints and verified evidence determine the result.
Delta delivery is still opt-in using exact client-held fingerprints in `known`.
A single `contextTimeoutMs` budget (5 seconds by default, capped by
`readTimeoutMs`) covers preparation and local retrieval. On expiry the
managed transport is aborted and the agent receives a bounded
`context-timeout` partial result, not an assertion that facts do not exist.
The deprecated `updateWaitMs` configuration no longer has any effect.

The managed context and engineering workers reuse a signed, disposable read projection
across Python/DSH restarts. `/knowledge-init`, `/knowledge-update` and scoped
automatic maintenance prime it automatically; the first unprimed native context read
can also build it. To prime an existing database without importing candidates,
run `python -m knowledge.core.cli prime-context --root <project>` with the
installed Knowledge virtual environment.

The projection lives outside the repository in the current OS user's
`~/.knowledge-read-cache-v1` (Windows: `%USERPROFILE%\.knowledge-read-cache-v1`).
It is a cache, not a second canonical database. A local HMAC key, project
identity, exact SQL content and installed validator code/schema bind each
projection. The OS account and installed code are the trust boundary; do not
copy this cache/key between accounts or grant the cache directory to other
users. A missing, altered or incompatible seal causes full validation.
Only independently checked committed graph bytes can be reused after
pending-only changes; live publication diagnostics are reconstructed. Large
databases use streaming logical hashing and SQLite integrity checks, rather
than an unbounded allocation. Current Git revision, source policy, and
selected evidence are always verified. The cache is bounded to 12 sealed entries (read models and maintenance proofs)
and 512 MiB, and can be deleted without losing any knowledge.
Restart DSH after installing new Knowledge code.
Hypothesis and exclusion diagnostics distinguish confidence policy, stale
evidence and publication gaps. A matching Confluence paraphrase can return
`documented` with its exact registered quote, revision and source while the
summary remains inferred. Document text is not proof of implementation.

Set `autoUpdateOnStale: false` if imports must remain exclusively human-initiated. For recovery from older store
formats use the existing explicit migration workflows. Before first compaction
of an important legacy store, make a verified SQLite backup and upgrade every
Knowledge consumer (see [storage guide](../docs/KNOWLEDGE-STORAGE.md)).

Use **`/knowledge-status`** for read-only database statistics: physical database
size, active/confirmed claims, evidence, pending/imported/rejected/deferred
candidates, latest canonical revision and captured primary snapshot. The `confluence` object reports registered pages and snapshots, current analyzed/applied versions, pages needing analysis/import, candidate counts, and processing states. Pending
candidates with a recorded replacement remain in history; only
`pending_unreplaced` are candidates for the next import (eligibility is checked
during update). The snapshot is compared against the **local** remote-tracking
ref, never fetched; `last_successful_fetch` records the last verified fetch.
`primary_snapshot.publication` separately reports `NO_CHANGES`, `PENDING`,
`BLOCKED`, `COMMITTED` (waiting for acknowledgment), `APPLIED`,
`REVIEW_REQUIRED` or `UNKNOWN`, with exact scan candidates, plan references
and conflict reasons. Confluence and explicit user rules have independent
status. `CURRENT_WITH_GAPS` is not full coverage. Counts describe
stored records, not validation of every claim. The `phases` object reports the
latest automatic phases for the current workspace and session; phase completions
are also logged to the DSH host log. The command never starts Discovery, changes
the database, imports candidates or calls a model. Existing CLI `status` keeps
its detailed contract; use `status-summary` for the compact CLI view.

The `storage` summary uses SQLite page counts and the last recorded repack
baseline (no expensive preview or automatic compaction). It recommends manual
`/knowledge-update` for at least 16 MiB of free pages and 15% free space, substantial
growth since a repack (32 MiB and at least 1,000 additional revisions or candidates),
or a database at least 128 MiB without a baseline. These are advisory thresholds,
not guaranteed savings. Automatic refresh/import never physically compacts the store.
The Confluence scheduler reports ready and delayed analyses, capture issues and
the next retry time; see [Confluence operations](../docs/CONFLUENCE.md).

When the native plugin is active, do not also register the external Knowledge
MCP using the same tool names. The engineering Harness automatically defers
Discovery and Learning ownership to the native plugin. See
[Harness settings](../../harness-dsh/docs/SETTINGS.md).

Configuration keys of the native plugin (in the DSH plugin configuration):

| Key | Default | Meaning |
| --- | --- | --- |
| `python` | Knowledge's sibling `.venv` Python | Absolute trusted installed executable; override if your installation uses a different location. |
| `timeoutMs` | 180000 | Per backend command timeout; an interrupted scan retains compatible durable checkpoints. |
| `maintenanceTimeoutMs` | 1800000 | Manual maintenance timeout (30 minutes by default); also the inherited default for automatic updates. |
| `readTimeoutMs` | `timeoutMs` | Read-only tool deadline, independent of maintenance. |
| `updateTimeoutMs` | `maintenanceTimeoutMs` | Deadline for automatic refresh/import. |
| `contextTimeoutMs` | 5000 | End-to-end foreground context deadline, capped by `readTimeoutMs`; returns a partial receipt without waiting for subprocess cleanup. |
| `persistentReads` | true | Fixed-project managed readonly workers for context and canonical engineering reads; false restores one-shot reads. |
| `readWorkerIdleMs` | 60000 | Retire an unused worker after this interval. At most four resident workers globally, independent context/engineering lanes per root; concurrent busy reads use one-shot transport. |
| `remoteCheckIntervalMs` | 900000 | Share the persisted remote check across Context and automatic Learning. 0 disables on-demand Context polling and forces Learning to fetch when it scans. Manual maintenance always refreshes. |
| `backgroundLearning` | true | Queue completed turns and perform semantic Learning outside the foreground turn; a new turn preempts the managed backend/model work. False restores serial compatibility behavior. |
| `persistentLearning` | true | Reuse a managed, fixed-root Python process for Discovery, review input, reviewed admission and review acknowledgement. Same idle timeout as read workers; no reused SQLite transaction. |
| `learningMaxFiles` | 100 | Maximum extracted files per automatic Learning invocation (25 per internal chunk). |
| `learningBudgetMs` | 15000 | Cooperative elapsed budget between Discovery checkpoints; inventory, Git and atomic completion may exceed it. |
| `profileLearning` | true | Numeric per-phase backend, startup/transport, validation and admission timing in `/knowledge-status` and host logs. |
| `profileReads` | false | Log bounded numeric timings for the read transport and verified backend phases (no query text, paths or claims). |
| `autoUpdateOnStale` | true | Schedule scoped background refresh/import of stale primary snapshots or eligible scan candidates; false restores manual-only maintenance. |
| `reviewTimeoutMs` | 300000 | Deadline for a single independent model review (5 minutes); increase for slower local models. |
| `semanticMcp` | true | Consult visible existing Serena/Roslyn tools for advisory worktree navigation when primary coverage is insufficient. |
| `semanticMcpTimeoutMs` | 15000 | Shared live provider lookup deadline. |
| `semanticLearning` | true | When false, retain context, collection/configured maintenance and direct user-rule learning but no automatic technical or Confluence review. |
| `confluenceInstance` | Optional | Stable approved site instance ID for automatic capture. Prefer setting the same ID already used in existing Confluence Knowledge; otherwise capture uses the native cloud/site ID when supplied or the page URL origin. |

The plugin is a trusted host operation, like the previous automatic Knowledge
stage. It launches the configured Python directly using the DSH managed
subprocess service (no agent shell/tool approval or arbitrary command). Install
only in a trusted profile. It acts on the current local workspace root only;
uninitialized projects are skipped by automatic hooks; the explicit init command
can create their store. Non-local execution hosts are not supported.

## Readonly tools

The native registry resolves tools for each Agent from its actual current
local workspace. There is no global selected-project state. The five readonly tool
names and argument/result contracts remain compatible with the former MCP
connection. Each call runs the same Python MCP readonly handler through a
managed one-shot subprocess; the project root comes only from the host. The DSH
wrapper can perform the configured stale-snapshot maintenance before retrying context;
standalone MCP reads remain readonly.
A workspace switch invalidates the previous tool definitions and in-flight
results, and a workspace with no database exposes no Knowledge tools. This
does not start an MCP connection per project or allow a model to pass a
project root. The external fixed-root MCP server remains supported for
other clients and explicitly authorized maintenance. Its MCP resources
are not separately mounted by this native plugin.

The checked-in `read-tools.json` is generated from the Python adapter; the
Python tests enforce exact parity. After changing its public readonly
schemas, regenerate it from the Knowledge directory:

```sh
python -m knowledge.adapters.dsh.native_read --root . --catalog
```

Save the UTF-8 JSON output as `dsh/read-tools.json`.

## Confluence learning

Ask the agent to read Confluence normally, or use `/knowledge-confluence <URL or ID>`.
Successful recognized full-page MCP reads are captured from actual tool results,
not the agent's final summary. Common JSON page responses with native page ID,
version, title, URL and Markdown/text/storage body are supported (including
`confluence_get_page` and `getConfluencePage`, with the full page nested in
`page` or the Confluence Server MCP's `metadata` envelope). Search results and page writes are
not source snapshots. Truncated, incomplete, conflicting, oversized or
unrecognized responses are reported as gaps rather than certified as complete.
Automatic capture is bounded to eight pages per turn and 60 KB serialized source
per page; use smaller study batches or the explicit collection workflow for other
formats or larger pages (explicit snapshot registration accepts up to the core's 16 MiB content limit, subject to the host's tool input capacity). Set `confluenceInstance` if a site uses a different stable ID than the
returned cloud ID/origin.

After a successfully completed turn, the background job first registers all immutable snapshots, then
reviews the durable analysis queue (including previously registered snapshots) using
the current model. No extra live Confluence fetch is needed for these snapshots.
The model selects numbered, contiguous source segments and a documentation role;
the host reconstructs the exact quote from immutable source text (never from
model-transcribed text), and the existing core validates coverage, version and
candidate graph. Invalid output or output-token limits trigger bounded recovery:
retry a failed group as individual 2,000-code-point coverage chunks and give a
failed individual chunk one correction attempt. Successful individual chunks are
saved immediately; terminal failures remain pending instead of certifying
unreviewed content. Status reports review retry reasons, failed page IDs,
versions and review offsets when available, without logging page text or model output. Re-reading the same analyzed revision
reuses it. Incomplete analysis remains pending and resumes from verified coverage
without re-fetching pages: run `/knowledge-confluence` without arguments, or
perform another Confluence study turn. Each pass handles up to eight pending pages
and 60,000 Unicode code points per page; repeat to process a larger backlog.
Conflicting same-version bodies are never overwritten or selected automatically
in the conflicting turn. A no-argument command reviews stored snapshots, not live content. Changed pages aren't automatically treated as code facts or
negative evidence. No plan is applied. `/knowledge-update` imports eligible
candidates using the existing exact-plan lifecycle.

The native `mcp__knowledge__knowledge_confluence` tool exposes only
`register_snapshot`, `inventory`, `snapshot`, `observe`, `analyze`,
`resume_analysis`, and `related` to support agent-mediated collection and
nonstandard MCP responses. It uses the actual workspace and the existing
Confluence backend; no canonical apply/approval, deletion confirmation, or
arbitrary project selection is exposed. Submitted native metadata and bytes
remain client-reported, not independently authenticated by Knowledge.
See [the Confluence contract](../docs/CONFLUENCE.md) for exact coverage descriptors.

## Lifecycle

- **Discovery**: the root turn starts without Python or Git. Readonly data
  queries never wait for candidate-only Discovery; a stale verified context can
  trigger automatic maintenance. Eligible technical Learning
  (actual source reads) refreshes committed remote-default source at the
  background boundary; maintenance refreshes and imports. Greetings, capability
  requests and current-snapshot context queries never start Discovery.
  In-process project commands are serialized; identical revisions skip
  extraction in Python. Backend writer leasing applies across processes.
- **Context**: a lightweight runtime instruction directs the agent to request
  Knowledge before project-specific work. After the first project-data call,
  confirmed claims and bounded passive user rules for the actual task become
  available as advisory native runtime context. The rules query does not repeat
  claim retrieval; the actual bounded readonly context result is reused. A steering message invalidates
  that snapshot until the next project-data call. Children in the same project
  share it. Native `knowledge_context` ranks canonical claims before checking
  their supporting sources. When a verified scan of the configured remote-default
  commit is available, it verifies a bounded shortlist and dependencies against
  that immutable snapshot, rather than re-inventorying the working tree.
  `diagnostics.verification_scope` identifies the commit and search coverage;
  if the primary ref has advanced, automatic /knowledge-update runs before retrying
  that context query (unless disabled). The `Auto Update` phase appears in
  `/knowledge-status`. Stores without a verified
  primary scan retain the original working-tree checks. Direct claim/evidence
  reads and standalone CLI/MCP retain their existing freshness contract.
  No automatic context query occurs before the initial model request.
- **Learning**: after a successful root turn, spool bounded intents locally and process them when no foreground turn is active. Durable user instructions retain their original quotation. A single optional
  independent review uses the current model route, no tools, no entire
  transcript, and only bounded direct user quotations / verified native read
  lines. It runs only for eligible source reads or possible durable corrections.
  Failed/blocked turns may retain explicitly admitted user instructions;
  canceled turns do not create background intents. A new foreground turn cancels in-flight managed Python and signals model cancellation; committed work remains durable. Feature-only or changed files,
  invented paths/anchors and detected secrets are ineligible. The backend
  rechecks primary proofs during submission; pending candidates are applied only
  by validated maintenance, never by Learning. Lexical scans are not semantic/runtime proof.
- **Recovery**: cancellation stops the managed Python/Git process range.
  Failures do not fail the engineering turn. Deferred background jobs resume when the root becomes active again and the host is idle, reusing normal
  durable checkpoints and exact candidate deduplication.
  Unchanged source is not re-extracted; incomplete scans reuse only exactly
  verified cached C# observations and still report gaps. Model review failure does not prevent
  learning explicit direct instructions.

A DSH turn is a lifecycle boundary, not proof that an engineering task succeeded.
Technical suggestions are advisory and do not change task acceptance. The
independent semantic pass only uses successful native `read` tool results
(currently C#, .csproj, .props, .targets); other tool outputs remain ineligible for code review
rather than being guessed from an assistant summary. It is bounded to eight
source windows and eight selected messages/observations. The read-only
advisory context is refreshed on demand within a direct-user turn, not on
every message or tool call.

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

Technical observations produced by the independent model review are stored as
`INFERRED`, even if they cite intact primary source lines. They are excluded
from confirmed retrieval; the Knowledge operator can inspect and explicitly
confirm or reject a particular revision using `lesson-review-inventory`,
`lesson-review-preview` and `lesson-review-submit`. The native commands will
not silently rebind a database after a Git history conflict or approve such a
human decision themselves.


### K22–K28 engineering intelligence

See [K22–K28 operations](../docs/ENGINEERING-K22-K28.md) for the new readonly engineering tools and explicit overlay, term, evaluation, architecture, monitoring import and gap commands. Context results that already appear in the model tool history are referenced rather than duplicated in each native system prompt.

### Optional semantic C# navigation

Set `semanticAnalyzer` to the absolute, trusted external
`Knowledge.SemanticAnalyzer.dll` path built with .NET SDK 10 (not inside the
project being analyzed). No project path is configured in the plugin.
Run `/knowledge-semantic-index` in the current workspace; it chooses the sole
primary solution, or accepts its repo-relative path. For a different config:
`/knowledge-semantic-index {"solution":"Product.sln","configuration":"Release","target":"net10.0"}`.
The new readonly `knowledge_symbols` tool matches an exact symbol/signature,
optionally narrows by project/source path, and traverses at most two hops.
It does not issue automatic builds or update canonical knowledge. When the
primary revision changes, rebuild explicitly; stale graphs are not delivered.
With Harness, add `mcp__knowledge__knowledge_symbols` to the approved
`readOnlyTools` list to let its managed agents use the optional tool.
See [semantic index operations](../docs/SEMANTIC-INDEX.md) and [K17–K21 engineering operations](../docs/ENGINEERING-K17-K21.md) for evaluated/working graphs, the four additional readonly engineering tools and explicit decision, trace and NUnit result commands.

### Existing Serena / Roslyn MCP navigation

No separate Roslyn analyzer installation is required for **live navigation**.
If `serena` and/or `roslyn` are already connected to DSH and visible to the
current agent, `knowledge_symbols` automatically consults them when the
verified primary index is absent, partial or has no match. It uses normal DSH
tool dispatch (including permissions), never a new MCP client or server.
The verified offline index remains the stronger source for primary facts.
A live result appears separately in `provider_navigation`, never in compiler
`symbols`, `relationships`, canonical claims or evidence. It is partial,
does not attest a compilation configuration or the server's analyzed Git
revision, and cannot establish absence, calls, or runtime behavior.

* Roslyn uses `search_symbols`, `find_references`, `find_implementations`
  when supported by the server's live schemas. For versions requiring
  `solutionPath`, the plugin resolves a single local .sln/.slnx (root-level
  preferred); pass the repo-relative `solution` if ambiguous. Absolute
  source locations must be inside the current workspace.
* Serena uses `find_symbol`, `find_referencing_symbols`, and optional
  `find_implementations`. The active project's root is verified using
  `get_current_config` and, if needed, `list_queryable_projects` or
  `initial_instructions` (only the activation message is parsed; no
  instructions are forwarded). Activate the current workspace in Serena
  yourself if needed; Knowledge never changes the active project.
  Versions that cannot prove the active root may only return absolute local
  source paths. A Serena reference location identifies the referencing
  symbol, not necessarily the precise usage line.
* The bridge does not run on greetings, status, initialization or updates.
  It bounds the live lookup to 20 observations, one reference/implementation
  hop, and a shared deadline. Unknown schemas, denied tools, unavailable
  providers, ambiguous solutions or changed source produce partial or
  unavailable results, not failures of ordinary Knowledge retrieval.
* Up to 128 deduplicated observation batches are stored with source hashes,
  local capture HEAD and provider identity in the separate
  `semantic_navigation_observations` table of the rebuildable semantic
  SQLite sidecar. They are revalidated before storage and **not replayed
  as current relationships**: other source files or server state may change.
  `/knowledge-status` exposes the count under `semantic_index.navigation_observations`.

Configuration (existing DSH plugin config, no project paths):

```yaml
semanticMcp: true
semanticMcpTimeoutMs: 15000
```

Set `semanticMcp: false` to disable live navigation and use the verified
offline index/lexical fallback only. Inspect
`mcp__knowledge__knowledge_capabilities` → `semantic_mcp` for the currently
visible recognized tools. With managed Harness roles, the provider tools
must also be permitted by the role policy; Knowledge does not bypass it.
The supported tool names use the DSH server IDs `roslyn` and `serena`.

See [K42–K44 qualification](../docs/ENGINEERING-K42-K44.md) for the exact permission categories, archive command, Turn Timing and `evaluationProfile` settings.


### Background learning status (K48–K54)

`/knowledge-status` reports `background_learning` and the latest session phases.
An idle Python learning worker is not an active scan; it exits after the configured
`readWorkerIdleMs`. Source review cache keys cover the verified path, content hash,
exact selected source lines, model/provider, project and review contract. Cached
empty results are valid only after successful full-output review and acknowledgment.
Unverified source lines and model reasoning are not written to the spool. Bounded
review proposals can be checkpointed without raw source anchors; Python verifies
source evidence again before admission. Exact eligible user quotations and bounded
native Confluence captures are queued for backend validation; no automatic candidate
import is introduced.

Jobs are project-local under `.knowledge/learning-jobs`, with bounded individual
intents and a disk-backed backlog. They are replayable, not exactly-once: a process crash after commit
and before acknowledgment can re-run an idempotent admission. A new foreground
turn preempts the current job; retries back off and the next active root after
restart resumes queued work. Pending snapshots are not reported as source-verified.
The cooperative budget does not interrupt atomic publication or an individual Git
operation. Manual update still finishes a complete scan. This scheduler coordinates
one DSH host; separate concurrently running hosts can replay the same intent,
with the existing database/Git checks protecting authoritative state.

See [K48–K54 learning qualification](../docs/ENGINEERING-K48-K54.md) for the
paired benchmark and operational limits.

### Background learning reliability (K55–K65)

The durable local queue splits explicit rules into batches, keeps phase receipts and
uses a bounded retry policy. /knowledge-status shows pending/failed/unsaved work,
age, retries and recent timings. Use /knowledge-learning-retry after correcting a
persistent problem. Set both learningProvider and learningModel to a registered
provider/model to offload semantic and Confluence review; otherwise the agent's
current model is used. learningPreemptAll defaults to true to protect a shared local
model. Set false only if concurrent workspaces can safely share runtime resources.
See [K55–K65 details](../docs/ENGINEERING-K55-K65.md).

## Shared SQL Server mode (preview)

Set serverUrl and serverProjects to use the HTTP Knowledge server instead of
starting local Python. See [server deployment, migration and limits](../docs/ENGINEERING-K66-K80.md).
The server mode has a reduced tool catalog; it never silently falls back to
local SQLite.
