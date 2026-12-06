# OpenCode V2 — qualification installation

Status: implementation for qualification, NOT production-qualified. Do not use
the first run in IPM. Use a disposable regular Git repository (not a worktree).
Target: Windows x64, OpenCode V2 (Stage A: 2.4.5), Node ^24.22.3 or >=26.13.1,
Git, supported .NET SDK, locally restored NuGet dependencies.

From a clean, committed harness-dsh source directory:

    npm ci --offline
    npm run test:universal
    npm run test:universal:boundaries
    npm run release:opencode -- C:\LLM\Releases
    npm run release:core -- C:\LLM\Releases

The two release scripts generate independent, offline-installed directories
from the same source. They verify SHA-256 and locked SHA-512 archives, install
only the common library dependency closure (no DeepSeek/OpenCode SDK), and
run a module import smoke test before publishing. Failed packaging does not
publish a completed release. Existing DSH release command remains separate.

In the disposable target repository's opencode.json, merge the following
entry into the existing plugins array (do not overwrite other settings):

    {
      "package": "C:/LLM/Releases/harness-opencode-0.2.3",
      "options": {
        "workspace": "C:/Git/HarnessQualification",
        "trustedLocalExecution": true,
        "readOnlyTools": [],
        "planApproval": "auto",
        "subagentReasoningEffort": "inherit"
      }
    }

The opt-in means trusted-local Host execution, NOT OS sandbox isolation.
Only the shared Harness guard can authorize source edits; model-visible
shell/patch/delegation/MCP tools are denied. Builds execute trusted repository
MSBuild targets with the user's Windows token and the shared native Job Object.
A malicious checkout or another process with write access is outside this
boundary. Do not enable for untrusted source or concurrently run a second agent.
No ACL reset, permission escalation, worktree or Git reset is performed.

The plugin scopes all tool calls to the exact repository and its owned child
sessions. The five engineering tools are registered from the common engine.
Repository operations use harness_read/glob/grep/write/edit. The parent
selected model is inherited; optional opencodeAgents maps Harness role names
to existing OpenCode agent IDs. DSH presets do not configure OpenCode agents.
Provider reasoning settings are inherited; no unsupported off capability is
invented.

Check the OpenCode plugin activation logs before sending a task. Run the
Calculator and Orders tasks in qualification/local in a disposable checkout.
Capture native transcript, console, TRX and Harness host status. Verify
Planning -> Testing -> Coding -> verification/review, genuine RED/GREEN,
out-of-scope writes denied, shell denied, cancellation, resume and lock cleanup.
A native idle=succeeded is not acceptance. Read the host result and journal.

The OpenCode tool progress carries a bounded journal projection (last eight
handoffs). The ./tui entry adds a session sidebar with live handoffs and the
persisted authoritative Host result. The SDK supplies TUI/Solid at runtime;
no agent SDK is installed in the offline Core package. TUI event delivery,
rendering and Desktop parity still require native qualification. No native OS
sandbox or MCP parity is claimed.

Rollback: remove only the plugin entry from opencode.json, restart OpenCode.
Do not delete a retained workspace lock until process cleanup is established.
