// GENERATED from @bpc-oss/dsh-verification 1.0.0 (Apache-2.0).
// Unmodified upstream library sections; excluded DSH plugin wiring.
// See vendor/THIRD_PARTY_NOTICES.md and tools/release/portable-verification.mjs.
// src/binders.ts
import { CapturedEvidenceSchema, evidenceTypesCompatible, selectorKey, selectorRefOf } from "@bpc-oss/dsh-evidence";
var FILE_FAMILY_TYPES = ["file_diff", "file_exists", "quote_with_location"];
function identityMatches(ref, identity) {
  return ref.contractIdentity.contractId === identity.contractId && ref.contractIdentity.revision === identity.revision && ref.contractIdentity.contractContentHash === identity.contractContentHash && ref.contractIdentity.basisHash === identity.basisHash && ref.contractIdentity.sessionId === identity.sessionId;
}
function refMatchesSelector(ref, selector, identity) {
  return identityMatches(ref, identity) && evidenceTypesCompatible(ref.evidenceType, selector.evidenceType) && ref.toolIdentity === selector.toolIdentity && ref.normalizedArgsHash === selector.normalizedArgsHash;
}
function failureMatchesSelector(failure, selector, identity) {
  return identityMatches(failure, identity) && evidenceTypesCompatible(failure.evidenceType, selector.evidenceType) && failure.toolIdentity === selector.toolIdentity && failure.normalizedArgsHash === selector.normalizedArgsHash;
}
async function parseCaptured(bytes) {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    const valid = CapturedEvidenceSchema.safeParse(parsed);
    return valid.success ? valid.data : null;
  } catch {
    return null;
  }
}
async function bindSelectorForAc(ac, ctx, evidenceTypeFor, opts = {}) {
  const selector = ac.selector;
  if (!selector) {
    return { kind: "not-harnessed", reason: `AC ${ac.id} has no frozen exact selector; route to T2/T4` };
  }
  const matchingRefs = ctx.refs.filter((ref) => refMatchesSelector(ref, selector, ctx.contractIdentity));
  const matchingFailures = ctx.captureFailures.filter((failure) => failureMatchesSelector(failure, selector, ctx.contractIdentity));
  let topSeq = -1;
  let topKind;
  for (const ref of matchingRefs) {
    if (ref.resultSeq > topSeq) {
      topSeq = ref.resultSeq;
      topKind = "ref";
    }
  }
  for (const failure of matchingFailures) {
    if (failure.resultSeq > topSeq) {
      topSeq = failure.resultSeq;
      topKind = "failure";
    }
  }
  if (topKind === void 0) {
    if (opts.familyFallback) {
      const family = await bindFamilyFallback(ac, ctx, selector, opts.familyExtraHints);
      if (family !== void 0) {
        return family;
      }
    }
    return { kind: "no-evidence", reason: `AC ${ac.id}: no committed run for selector (${selector.toolIdentity}, ${selector.normalizedArgsHash.slice(0, 8)}, ${selector.evidenceType})` };
  }
  if (topKind === "failure") {
    return { kind: "capture-failure", reason: `AC ${ac.id}: latest committed run failed to capture (seq ${topSeq})` };
  }
  const chosen = matchingRefs.find((ref) => ref.resultSeq === topSeq);
  const bytes = await ctx.loadBlob(chosen.blobHash);
  if (!bytes) {
    return { kind: "missing-blob", reason: `AC ${ac.id}: blob ${chosen.blobHash.slice(0, 8)} missing/corrupt (seq ${topSeq})` };
  }
  const captured = await parseCaptured(bytes);
  if (!captured || captured.toolIdentity !== selector.toolIdentity || captured.normalizedArgsHash !== selector.normalizedArgsHash) {
    return { kind: "missing-blob", reason: `AC ${ac.id}: blob content does not match selector (seq ${topSeq})` };
  }
  const bound = {
    ...captured,
    callId: chosen.callId,
    acId: ac.id,
    selectorRef: selectorRefOf(ctx.contractIdentity, ac.id)
  };
  return { kind: "bound", evidence: bound, resultSeq: topSeq };
}
function deliverableHints(desc) {
  const out = /* @__PURE__ */ new Set();
  const tokens = desc.match(
    /[A-Za-z0-9_\-./\\]+\.(?:md|js|ts|json|py|txt|yml|yaml|toml|cfg|sh|ps1|css|html)\b|(?:docs|src|lib|config|test|scripts|build|dist|report)(?:[/\\][A-Za-z0-9_\-./\\]*)?/g
  ) ?? [];
  for (const t of tokens) {
    const norm = t.replace(/\\/g, "/");
    if (norm.length >= 3) {
      out.add(norm);
    }
  }
  return [...out];
}
function payloadPath(captured) {
  const p = captured.payload?.path;
  return typeof p === "string" ? p.replace(/\\/g, "/") : "";
}
function payloadCommand(captured) {
  const p = captured.payload?.command;
  return typeof p === "string" ? p : "";
}
var RUN_FAMILY_TYPES = ["command_output", "test_run"];
function isRunFamilyType(t) {
  return RUN_FAMILY_TYPES.includes(t);
}
var RUN_STOPWORDS = /* @__PURE__ */ new Set([
  "python",
  "shell",
  "bash",
  "pwsh",
  "powershell",
  "cmd",
  "command",
  "run",
  "output",
  "stdout",
  "stderr",
  "\u8FD0\u884C",
  "\u8F93\u51FA",
  "\u6D4B\u8BD5",
  "\u547D\u4EE4",
  "\u6267\u884C",
  "\u9A8C\u8BC1",
  "\u68C0\u67E5",
  "\u8FD4\u56DE",
  "\u7ED3\u679C",
  "test",
  "tests",
  "suite",
  "all",
  "pass",
  "passes",
  "exit",
  "code",
  "the",
  "and",
  "that",
  "with",
  "using",
  "should",
  "must"
]);
function commandHints(desc) {
  const out = /* @__PURE__ */ new Set();
  for (const m of desc.matchAll(/"([^"]{2,})"/g)) out.add(m[1].toLowerCase());
  for (const m of desc.matchAll(/'([^']{2,})'/g)) out.add(m[1].toLowerCase());
  for (const m of desc.matchAll(/[A-Za-z_][A-Za-z0-9_]{2,}/g)) {
    const w = m[0].toLowerCase();
    if (!RUN_STOPWORDS.has(w)) out.add(w);
  }
  return [...out];
}
async function familyCandidates(ac, ctx, selector) {
  const isFile = FILE_FAMILY_TYPES.includes(selector.evidenceType);
  const isRun = isRunFamilyType(selector.evidenceType);
  if (!isFile && !isRun) {
    return [];
  }
  const hints = isFile ? deliverableHints(ac.desc) : commandHints(ac.desc);
  const candidates = ctx.refs.filter(
    (ref) => identityMatches(ref, ctx.contractIdentity) && evidenceTypesCompatible(ref.evidenceType, selector.evidenceType) && !(ref.toolIdentity === selector.toolIdentity && ref.normalizedArgsHash === selector.normalizedArgsHash)
  ).sort((a, b) => b.resultSeq - a.resultSeq);
  const out = [];
  for (const chosen of candidates) {
    const bytes = await ctx.loadBlob(chosen.blobHash);
    if (!bytes) {
      continue;
    }
    const captured = await parseCaptured(bytes);
    if (!captured || !evidenceTypesCompatible(captured.evidenceType, selector.evidenceType)) {
      continue;
    }
    if (hints.length > 0) {
      if (isFile) {
        const p = payloadPath(captured);
        if (p === "" || !hints.some((h) => p.includes(h))) {
          continue;
        }
      } else {
        const c = payloadCommand(captured).toLowerCase();
        if (c === "" || !hints.some((h) => c.includes(h))) {
          continue;
        }
      }
    }
    const bound = {
      ...captured,
      callId: chosen.callId,
      acId: ac.id,
      selectorRef: selectorRefOf(ctx.contractIdentity, ac.id)
    };
    out.push({ evidence: bound, resultSeq: chosen.resultSeq });
  }
  return out;
}
async function bindFamilyFallback(ac, ctx, selector, extraHints) {
  const isFile = FILE_FAMILY_TYPES.includes(selector.evidenceType);
  const isRun = isRunFamilyType(selector.evidenceType);
  if (!isFile && !isRun) {
    return void 0;
  }
  const hints = isFile ? deliverableHints(ac.desc) : [.../* @__PURE__ */ new Set([...commandHints(ac.desc), ...extraHints ?? []])];
  const candidates = ctx.refs.filter(
    (ref) => identityMatches(ref, ctx.contractIdentity) && evidenceTypesCompatible(ref.evidenceType, selector.evidenceType) && !(ref.toolIdentity === selector.toolIdentity && ref.normalizedArgsHash === selector.normalizedArgsHash)
  ).sort((a, b) => b.resultSeq - a.resultSeq);
  for (const chosen of candidates) {
    const bytes = await ctx.loadBlob(chosen.blobHash);
    if (!bytes) {
      continue;
    }
    const captured = await parseCaptured(bytes);
    if (!captured || !evidenceTypesCompatible(captured.evidenceType, selector.evidenceType)) {
      continue;
    }
    if (hints.length > 0) {
      if (isFile) {
        const p = payloadPath(captured);
        if (p === "" || !hints.some((h) => p.includes(h))) {
          continue;
        }
      } else {
        const c = payloadCommand(captured).toLowerCase();
        if (c === "" || !hints.some((h) => c.includes(h))) {
          continue;
        }
      }
    }
    const bound = {
      ...captured,
      callId: chosen.callId,
      acId: ac.id,
      selectorRef: selectorRefOf(ctx.contractIdentity, ac.id)
    };
    return { kind: "bound", evidence: bound, resultSeq: chosen.resultSeq, familyFallback: true };
  }
  return void 0;
}
function findDuplicateSelectors(acs) {
  const seen = /* @__PURE__ */ new Map();
  const duplicates = [];
  for (const ac of acs) {
    if (!ac.selector) {
      continue;
    }
    const key = selectorKey(ac.selector);
    const existing = seen.get(key);
    if (existing !== void 0) {
      duplicates.push({ acId: ac.id, selectorKey: key });
    } else {
      seen.set(key, ac.id);
    }
  }
  return duplicates;
}

// src/contract-authority.ts
import { randomUUID } from "crypto";
import { stableHash, textHash as textHash2 } from "@bpc-oss/dsh-evidence";
import { computeBasisHash, computeContractContentHash } from "@bpc-oss/dsh-evidence";
var MAX_SOURCE_BASIS_ENTRIES = 200;
var BasisTooLargeError = class extends Error {
  constructor(count) {
    super(`sourceBasis exceeds maxEntries ${MAX_SOURCE_BASIS_ENTRIES} (got ${count}); split the task`);
    this.name = "BasisTooLargeError";
  }
};
function collectBasisEntries(messages) {
  if (messages.length > MAX_SOURCE_BASIS_ENTRIES) {
    throw new BasisTooLargeError(messages.length);
  }
  return messages.map((message) => ({
    kind: "user-message",
    eventRef: message.eventRef,
    seq: message.seq,
    text: message.text
  })).sort((a, b) => a.seq - b.seq);
}
function materializeBasis(sessionId, entries) {
  return {
    sessionId,
    entries: entries.map((entry) => ({
      kind: entry.kind,
      eventRef: entry.eventRef,
      seq: entry.seq,
      contentHash: textHash2(entry.text)
    })),
    basisHash: computeBasisHash(
      sessionId,
      entries.map((entry) => ({
        kind: entry.kind,
        eventRef: entry.eventRef,
        seq: entry.seq,
        contentHash: textHash2(entry.text)
      }))
    )
  };
}
function basisPromptText(entries) {
  return entries.map((entry) => `[${entry.kind} @seq${entry.seq}] ${entry.text}`).join("\n\n");
}
function mintContract(options) {
  const contentBody = {
    goal: options.goal,
    acceptanceCriteria: options.acceptanceCriteria,
    constraints: options.constraints,
    inputs: options.inputs,
    outOfScope: options.outOfScope
  };
  const contractContentHash = options.contentHashOverride ?? computeContractContentHash(contentBody);
  const sourceBasis = materializeBasis(options.sessionId, options.basis);
  const contractId = stableHash({
    kind: "verification-contract",
    sessionId: options.sessionId,
    contractContentHash,
    basisHash: sourceBasis.basisHash,
    revision: 0
  });
  return {
    ref: {
      contractId,
      revision: 0,
      contractContentHash,
      sourceBasis
    },
    origin: options.origin,
    ...contentBody
  };
}
function rebaseContract(previous) {
  const contentBody = {
    goal: previous.goal,
    acceptanceCriteria: previous.acceptanceCriteria,
    constraints: previous.constraints,
    inputs: previous.inputs,
    outOfScope: previous.outOfScope
  };
  const contractContentHash = computeContractContentHash(contentBody);
  const contractId = stableHash({
    kind: "verification-contract",
    sessionId: previous.ref.sourceBasis.sessionId,
    contractContentHash,
    basisHash: previous.ref.sourceBasis.basisHash,
    revision: 0,
    rebased: randomUUID()
  });
  return {
    ref: {
      contractId,
      revision: 0,
      contractContentHash,
      sourceBasis: previous.ref.sourceBasis
    },
    origin: previous.origin,
    ...contentBody
  };
}
function createContractChallenge(contract, questionId) {
  return { questionId, contract };
}

// src/oracle.ts
var ORDER = ["T0", "T1", "T2", "T3", "T4"];
function tierRank(tier) {
  return ORDER.indexOf(tier);
}
function stampVerdict(body, identity) {
  return { ...body, contractIdentity: identity };
}

// src/engine.ts
var VerificationEngine = class {
  constructor(oracles) {
    this.oracles = oracles;
  }
  oracles;
  async verify(ac, evidence, contractIdentity) {
    const boundEvidence = evidence.filter((entry) => entry.acId === ac.id);
    const usableOracles = this.oracles.filter((oracle) => oracle.canJudge(ac, boundEvidence)).sort((a, b) => tierRank(a.tier) - tierRank(b.tier));
    if (usableOracles.length === 0) {
      throw new Error(`no oracle can judge AC ${ac.id}`);
    }
    return stampVerdict(await usableOracles[0].judge(ac, boundEvidence), contractIdentity);
  }
};

// src/evidence-store.ts
import { mkdir, readFile, rename, rm, writeFile } from "fs/promises";
import { dirname, join } from "path";
import { MAX_EVIDENCE_PAYLOAD_BYTES, contentHash } from "@bpc-oss/dsh-evidence";
function createMemoryBlobStore() {
  const map = /* @__PURE__ */ new Map();
  return {
    async write(bytes) {
      const key = contentHash(bytes);
      map.set(key, bytes);
      return key;
    },
    async read(key) {
      return map.get(key) ?? null;
    },
    async has(key) {
      return map.has(key);
    },
    async delete(key) {
      map.delete(key);
    }
  };
}
function createFileBlobStore(dir) {
  return {
    async write(bytes) {
      const key = contentHash(bytes);
      const target = join(dir, key);
      const tmp = `${target}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
      await mkdir(dir, { recursive: true });
      await writeFile(tmp, Buffer.from(bytes));
      await rename(tmp, target);
      return key;
    },
    async read(key) {
      try {
        const data = await readFile(join(dir, key));
        if (contentHash(new Uint8Array(data)) !== key) {
          return null;
        }
        return new Uint8Array(data);
      } catch {
        return null;
      }
    },
    async has(key) {
      const data = await this.read(key);
      return data !== null;
    },
    async delete(key) {
      await rm(join(dir, key), { force: true });
    }
  };
}
async function storePayload(store, payload, maxBytes = MAX_EVIDENCE_PAYLOAD_BYTES) {
  const text = JSON.stringify(payload);
  const raw = new TextEncoder().encode(text);
  const rawHash = contentHash(raw);
  if (raw.byteLength <= maxBytes) {
    const blobKey2 = await store.write(raw);
    return { blobKey: blobKey2, originalLength: raw.byteLength, rawHash, truncated: false, completeness: "complete" };
  }
  const truncatedText = text.slice(0, maxBytes);
  const truncated = new TextEncoder().encode(truncatedText);
  const blobKey = await store.write(truncated);
  return { blobKey, originalLength: raw.byteLength, rawHash, truncated: true, completeness: "truncated" };
}

// src/gate.ts
var CompletionGate = class {
  evaluate(contract, verdicts, constraints) {
    const reasons = [];
    let failed = false;
    let blocked = false;
    for (const ac of contract.acceptanceCriteria) {
      const verdict = verdicts.get(ac.id);
      if (!verdict) {
        failed = true;
        reasons.push(`Missing verdict for AC ${ac.id}`);
        continue;
      }
      if (verdict.result === "fail") {
        failed = true;
        reasons.push(`AC ${ac.id} failed: ${verdict.detail ?? "no details provided"}`);
      } else if (verdict.result === "need_human") {
        blocked = true;
        reasons.push(`AC ${ac.id} needs human confirmation`);
      }
    }
    for (const constraint of constraints) {
      if (constraint.result === "fail") {
        failed = true;
        reasons.push(`Constraint ${constraint.id} failed: ${constraint.detail ?? "no details provided"}`);
      } else if (constraint.result === "need_human") {
        blocked = true;
        reasons.push(`Constraint ${constraint.id} needs human confirmation`);
      }
    }
    return {
      status: failed ? "failed" : blocked ? "blocked" : "done",
      reasons
    };
  }
};

// src/oracles/deterministic.ts
function contentOf(payload) {
  if (typeof payload.content === "string" && payload.content.length > 0) {
    return payload.content;
  }
  if (typeof payload.quote === "string" && payload.quote.length > 0) {
    return payload.quote;
  }
  return void 0;
}
function extractExactText(desc) {
  const quoted = desc.match(/exactly\s+(?:the\s+(?:text|string)\s+)?['"`]([^'"`]+)['"`]/i);
  if (quoted?.[1] !== void 0) {
    return quoted[1];
  }
  const bare = desc.match(/exactly\s+([A-Za-z0-9._-]+)(?=[\s).,;:]|$)/i);
  return bare?.[1];
}
function extractContainsText(desc) {
  const quoted = desc.match(/(?:contain(?:s|ing)?|include(?:s|ing)?)\s+(?:the\s+(?:word|text|string)\s+)?(["'`])([^"'`]+)\1/i);
  if (quoted?.[2] !== void 0 && quoted[2].length > 0) {
    return quoted[2];
  }
  const bare = desc.match(/(?:contain(?:s|ing)?|include(?:s|ing)?)\s+(?:the\s+(?:word|text|string)\s+)?([A-Za-z0-9._-]*)/i);
  if (bare?.[1] !== void 0 && bare[1].length > 0) {
    return bare[1];
  }
  return void 0;
}
function exactStdoutFailure(payload, expected) {
  if (expected === void 0) {
    return false;
  }
  return payload.stdout !== expected;
}
var CommandExitOracle = class {
  tier = "T0";
  name = "command-exit";
  canJudge(_ac, evidence) {
    return evidence.some((entry) => entry.evidenceType === "command_output");
  }
  async judge(ac, evidence) {
    const commandEvidences = evidence.filter((entry) => entry.evidenceType === "command_output");
    const expected = extractExactText(ac.desc);
    const firstBadEvidence = commandEvidences.find((entry) => {
      const payload = entry.payload ?? {};
      return typeof payload.exitCode !== "number" || payload.exitCode !== 0 || exactStdoutFailure(payload, expected);
    });
    const pass = commandEvidences.length > 0 && firstBadEvidence === void 0;
    return {
      claimId: commandEvidences[0]?.callId ?? ac.id,
      acId: ac.id,
      oracleTier: "T0",
      result: pass ? "pass" : "fail",
      detail: this.detail(pass, firstBadEvidence, expected)
    };
  }
  detail(pass, firstBadEvidence, expected) {
    if (pass) {
      return void 0;
    }
    if (expected !== void 0) {
      return `stdout did not match exact expected text ${JSON.stringify(expected)}: ${JSON.stringify(firstBadEvidence?.payload ?? {})}`;
    }
    return `command output indicates non-zero or missing exitCode: ${JSON.stringify(firstBadEvidence?.payload ?? {})}`;
  }
};
var FileExistsOracle = class {
  tier = "T0";
  name = "file-exists";
  canJudge(_ac, evidence) {
    return evidence.some((entry) => entry.evidenceType === "file_exists");
  }
  async judge(ac, evidence) {
    const fileEvidences = evidence.filter((entry) => entry.evidenceType === "file_exists");
    const firstBadEvidence = fileEvidences.find((entry) => {
      const payload = entry.payload ?? {};
      return payload.exists !== true;
    });
    const pass = fileEvidences.length > 0 && firstBadEvidence === void 0;
    return {
      claimId: fileEvidences[0]?.callId ?? ac.id,
      acId: ac.id,
      oracleTier: "T0",
      result: pass ? "pass" : "fail",
      detail: pass ? void 0 : `file existence check failed: ${JSON.stringify(firstBadEvidence?.payload ?? {})}`
    };
  }
};
var FileDiffOracle = class {
  tier = "T0";
  name = "file-diff";
  canJudge(_ac, evidence) {
    return evidence.some((entry) => entry.evidenceType === "file_diff" || entry.evidenceType === "quote_with_location");
  }
  async judge(ac, evidence) {
    const fileEvidences = evidence.filter(
      (entry) => entry.evidenceType === "file_diff" || entry.evidenceType === "quote_with_location"
    );
    const expected = extractExactText(ac.desc);
    const contains = expected === void 0 ? extractContainsText(ac.desc) : void 0;
    const firstBadEvidence = fileEvidences.find((entry) => {
      const payload = entry.payload ?? {};
      if (typeof payload.path !== "string" || payload.path.trim().length === 0) {
        return true;
      }
      const hasBytes = typeof payload.bytes === "number" && Number.isFinite(payload.bytes) && payload.bytes > 0;
      const hasDiff = typeof payload.diff === "string" && payload.diff.length > 0;
      const content = contentOf(payload);
      if (!hasBytes && !hasDiff && content === void 0) {
        return true;
      }
      if (expected !== void 0) {
        return content !== expected;
      }
      if (contains !== void 0) {
        return content === void 0 || !content.includes(contains);
      }
      return false;
    });
    const pass = fileEvidences.length > 0 && firstBadEvidence === void 0;
    return {
      claimId: fileEvidences[0]?.callId ?? ac.id,
      acId: ac.id,
      oracleTier: "T0",
      result: pass ? "pass" : "fail",
      detail: this.detail(pass, firstBadEvidence, expected)
    };
  }
  detail(pass, firstBadEvidence, expected) {
    if (pass) {
      return void 0;
    }
    if (expected !== void 0) {
      return `file content did not match exact expected text ${JSON.stringify(expected)}: ${JSON.stringify(firstBadEvidence?.payload ?? {})}`;
    }
    return `file evidence check failed: ${JSON.stringify(firstBadEvidence?.payload ?? {})}`;
  }
};

// src/oracles/run-based.ts
var TestRunOracle = class {
  tier = "T0";
  name = "test-run";
  canJudge(ac, evidence) {
    return evidence.some((entry) => entry.evidenceType === "test_run");
  }
  async judge(ac, evidence) {
    const testEvidences = evidence.filter((entry) => entry.evidenceType === "test_run");
    const firstBad = testEvidences.find((entry) => {
      const payload = entry.payload ?? {};
      if (payload.exitCode !== 0) {
        return true;
      }
      return typeof payload.failCount === "number" && payload.failCount > 0;
    });
    const pass = testEvidences.length > 0 && firstBad === void 0;
    return {
      claimId: testEvidences[0]?.callId ?? ac.id,
      acId: ac.id,
      oracleTier: "T0",
      result: pass ? "pass" : "fail",
      detail: pass ? void 0 : `test run indicates failure: ${JSON.stringify(firstBad?.payload ?? {})}`
    };
  }
};
var SchemaValidOracle = class {
  tier = "T0";
  name = "schema-valid";
  canJudge(ac, evidence) {
    return evidence.some((entry) => entry.evidenceType === "schema_valid");
  }
  async judge(ac, evidence) {
    const schemaEvidences = evidence.filter((entry) => entry.evidenceType === "schema_valid");
    const firstBad = schemaEvidences.find((entry) => {
      const payload = entry.payload ?? {};
      return payload.valid !== true;
    });
    const pass = schemaEvidences.length > 0 && firstBad === void 0;
    return {
      claimId: schemaEvidences[0]?.callId ?? ac.id,
      acId: ac.id,
      oracleTier: "T0",
      result: pass ? "pass" : "fail",
      detail: pass ? void 0 : `schema validation failed: ${JSON.stringify(firstBad?.payload ?? {})}`
    };
  }
};
var CoverageOracle = class {
  tier = "T3";
  name = "coverage";
  canJudge(ac, evidence) {
    return ac.oracleHint === "file" && evidence.some((entry) => entry.evidenceType === "file_diff" || entry.evidenceType === "file_exists");
  }
  async judge(ac, evidence) {
    const fileEvidences = evidence.filter(
      (entry) => entry.evidenceType === "file_diff" || entry.evidenceType === "file_exists"
    );
    const pass = fileEvidences.length > 0;
    return {
      claimId: fileEvidences[0]?.callId ?? ac.id,
      acId: ac.id,
      oracleTier: "T3",
      result: pass ? "pass" : "fail",
      detail: pass ? void 0 : "no file evidence recorded for this acceptance criterion"
    };
  }
};

export {createMemoryBlobStore,mintContract,storePayload,bindSelectorForAc,TestRunOracle,FileExistsOracle,CommandExitOracle,VerificationEngine,CompletionGate}
