import { TerminalPrivacy, terminalExcerpt } from '../security/terminal-text.js';
import { randomUUID, createHash } from 'node:crypto';
import { contradicts } from './command-shape.js';

export function permissionContext(request, effect, privacy) {
  const safe = privacy.project({
    task: request.task,
    providerReason: request.reason,
    tool: request.tool,
    action: effect.title,
    scope: effect.scope,
    effects: effect.effects,
    programs: effect.stages?.slice(0, 12),
    boundaries: effect.boundaries,
    targets: request.targets?.slice(0, 12),
    directory: request.cwd,
  });
  for (const [name, limit] of [
    ['task', 1200],
    ['providerReason', 600],
    ['directory', 320],
    ['tool', 120],
  ])
    if (typeof safe[name] === 'string') safe[name] = terminalExcerpt(safe[name], limit);
  if (safe.targets) safe.targets = safe.targets.map((t) => terminalExcerpt(t, 180));
  if (safe.effects) safe.effects = safe.effects.map((t) => terminalExcerpt(t, 280));
  return safe;
}

export function plainExplanation(value, privacy = new TerminalPrivacy()) {
  for (const field of ['what', 'why', 'effect'])
    if (typeof value?.[field] === 'string' && value[field].length <= 700) privacy.learn(value[field]);
  const result = {};
  for (const field of ['what', 'why', 'effect']) {
    const raw = value?.[field];
    const s = typeof raw === 'string' && raw.length <= 700 ? privacy.text(raw) : raw;
    if (typeof s !== 'string' || s.trim().length < 4 || s.length > 700)
      throw Error(
        'Explain what the action does, why it helps this request, and what the user could notice.',
      );
    result[field] = s.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ').trim();
    if (result[field].length < 4) throw Error('Supply a visible plain-language explanation.');
  }
  return result;
}

// A consent record carries no executable, command handler, path authority, or shell.
// Its sole result is a one-use decision for an already identified proposal.
export class ConsentBook {
  constructor(signal, notify, { timeout = 600000, explanationTimeout = timeout } = {}) {
    this.explanationTimeout = explanationTimeout;
    this.signal = signal;
    this.notify = notify;
    this.timeout = timeout;
    this.entries = new Map();
    this.refused = new Set();
    signal.addEventListener('abort', () => this.close(), { once: true });
  }
  assertAvailable(identity) {
    this.signal.throwIfAborted();
    const fingerprint = createHash('sha256').update(identity).digest('hex');
    if (this.refused.has(fingerprint))
      throw Error('The person already declined this action. Choose another approach.');
    if ([...this.entries.values()].some((e) => e.fingerprint === fingerprint))
      throw Error('This exact action already has an outstanding permission request.');
    return fingerprint;
  }
  offer(description, identity, { privacy = new TerminalPrivacy(), onAbandon } = {}) {
    const fingerprint = this.assertAvailable(identity);
    if (this.entries.size >= 12) throw Error('Resolve the outstanding permission requests first.');
    const id = randomUUID(),
      assessment = privacy.project(description);
    const timer = setTimeout(() => this.abandon(id, false), this.explanationTimeout);
    timer.unref?.();
    this.entries.set(id, {
      id,
      fingerprint,
      assessment,
      privacy,
      timer,
      onAbandon,
      state: 'needs-explanation',
    });
    return {
      status: 'explanation_required',
      proposal: id,
      assessment: {
        action: assessment.title,
        effects: assessment.effects,
        scope: assessment.scope,
        ...(assessment.evidence?.length && { evidence: assessment.evidence }),
        ...(assessment.boundaries?.length && { boundaries: assessment.boundaries }),
      },
      instruction:
        'Call explain_action for this proposal. Give the person an honest, plain-language description, purpose and possible consequences. The action is on hold.',
    };
  }
  async review(id, input, { receipt = false } = {}) {
    const entry = this.entries.get(id);
    if (!entry || entry.state !== 'needs-explanation')
      throw Error('This permission request has expired or already has a decision.');
    const words = plainExplanation(input, entry.privacy);
    if (contradicts(entry.assessment, words))
      throw Error(
        'The explanation conflicts with the assessed effects. Explain the possible changes and their scope accurately.',
      );
    this.signal.throwIfAborted();
    clearTimeout(entry.timer);
    entry.state = 'waiting';
    const answer = new Promise((resolve) => {
      entry.resolve = resolve;
    });
    const timer = setTimeout(() => this.settle(id, false, 'expired'), this.timeout);
    timer.unref?.();
    try {
      const { title, effects, scope, evidence, boundaries } = entry.assessment;
      this.notify({
        id,
        phase: 'waiting',
        title,
        effects,
        scope,
        explanation: words,
        ...(evidence?.length && { evidence }),
        ...(boundaries?.length && { boundaries }),
      });
      const allowed = await answer;
      return receipt ? { allowed, phase: entry.state } : allowed;
    } catch {
      entry.onAbandon?.(id);
      try {
        this.notify({ id, phase: 'cancelled' });
      } catch {
        /* The receipt store can still be unavailable. */
      }
      throw Error('TraceCode could not save the permission request. Prepare the action again.');
    } finally {
      clearTimeout(timer);
      this.entries.delete(id);
    }
  }
  settle(id, allowed, reason) {
    const entry = this.entries.get(id);
    if (!entry || entry.state !== 'waiting' || typeof allowed !== 'boolean') return false;
    entry.state = allowed ? 'allowed' : (reason ?? 'declined');
    if (entry.state === 'declined') this.refused.add(entry.fingerprint);
    try {
      this.notify({ id, phase: entry.state });
    } catch {
      entry.state = 'unrecorded';
      try {
        this.notify({ id, phase: entry.state });
      } catch {
        /* The action is still refused. */
      }
      entry.resolve(false);
      if (allowed)
        throw Error('TraceCode could not save the permission decision. The action was cancelled.');
      return true;
    }
    entry.resolve(allowed);
    return true;
  }
  abandon(id, refuse) {
    const entry = this.entries.get(id);
    if (entry?.state !== 'needs-explanation') return;
    clearTimeout(entry.timer);
    this.entries.delete(id);
    if (refuse) this.refused.add(entry.fingerprint);
    entry.onAbandon?.(id);
  }
  withdraw(id) {
    this.abandon(id, true);
  }
  close() {
    for (const [id, entry] of this.entries) {
      if (entry.state === 'needs-explanation') this.abandon(id, false);
      else this.settle(id, false, 'cancelled');
    }
    this.entries.clear();
  }
}
