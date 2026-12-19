import { readContract, sessionRoot } from './config.js';
import { validateTransition } from './validate.js';

export const name = 'tdd-red-validator';
export const inject = ['tools', 'sessions', 'subprocess'];

const reason = error => name + ': ' + String(error?.message ?? error).slice(0, 2500);

export function apply(ctx) {
  const busy = new Set();
  // DSH 0.3 uses the same invocation object throughout prepare -> guard ->
  // dispatch. Weak keys mean a later policy denial leaves no durable receipt.
  const verified = new WeakMap();
  function requireFresh(exec) {
    const proof = verified.get(exec);
    if (!proof) throw Error('Transition has no verified test result. Retry next_tdd_phase.');
    if (busy.has(proof.root)) throw Error('Another TDD transition is running for this workspace.');
    if (sessionRoot(ctx, exec) !== proof.root || readContract(proof.root).stamp !== proof.stamp)
      throw Error('TDD state, contract or configured source files changed during validation. Retry.');
    return proof;
  }
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name !== 'next_tdd_phase') return next();
    if (exec.signal?.aborted) return { kind: 'cancel' };
    let root;
    let ownsCheck = false;
    try {
      const decision = await next();
      // Respect other policies before running builds. An ask without our
      // receipt cannot subsequently pass the final guard.
      if (decision.kind !== 'allow') return decision;
      root = sessionRoot(ctx, exec);
      if (busy.has(root)) throw Error('Another TDD transition is running for this workspace.');
      busy.add(root);
      ownsCheck = true;
      const contract = readContract(root);
      if (!contract.enabled) throw Error('TDD is disabled. Run /tdd-on first.');
      await validateTransition(ctx.subprocess, root, contract, exec.signal);
      if (exec.signal?.aborted) return { kind: 'cancel' };
      if (readContract(root).stamp !== contract.stamp)
        throw Error('TDD state, contract or configured source files changed during validation. Retry.');
      verified.set(exec, { root, stamp: contract.stamp });
      return decision;
    } catch (error) {
      if (exec.signal?.aborted) return { kind: 'cancel' };
      return { kind: 'deny', reason: reason(error) };
    } finally {
      if (ownsCheck) busy.delete(root);
    }
  });

  // An earlier middleware can short-circuit the waterfall with 'allow'.
  // The monotonic guard still requires our fresh proof before dispatch.
  ctx.tools.guard(exec => {
    if (exec.name !== 'next_tdd_phase') return;
    try { requireFresh(exec); } catch (error) { return reason(error); }
  });

  // Serialize validation and actual upstream transitions in this host.
  ctx.on('tools/execute', async (exec, next) => {
    if (exec.name !== 'next_tdd_phase') return next();
    const proof = requireFresh(exec);
    verified.delete(exec);
    busy.add(proof.root);
    try { return await next(); }
    finally { busy.delete(proof.root); }
  });
}
