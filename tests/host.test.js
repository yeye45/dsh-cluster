import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { apply } from '../lib/index.js';

test('DSH host enforces the split flow and routes through real activation contracts', { timeout: 5000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-cluster-host-'));
  const effects = [];
  t.after(() => {
    for (const dispose of effects.reverse()) dispose?.();
    rmSync(home, { recursive: true, force: true });
  });

  const agents = new Map();
  const handlers = new Map();
  const registrations = new Map();
  const routes = new Map();
  const masks = new Map();
  const removedInboxMessages = [];
  const nativeNames = [
    'pwsh', 'write', 'browser_eval', 'subagent', 'send_message',
    'read', 'glob', 'grep', 'read_image', 'web_fetch', 'web_search', 'ask_user_question',
  ];
  const starts = [];
  const messages = [];
  const planActivated = Promise.withResolvers();
  const nextInstruction = Promise.withResolvers();
  const workerFinished = Promise.withResolvers();
  let rejectMainDelivery = false;
  const jobs = [];
  let guard;
  let roleSection;

  function addAgent(id, header, source = 'startup') {
    const agent = {
      id,
      status: 'running',
      session: { id, header },
      inbox: { remove(id) { removedInboxMessages.push(id); return true; } },
      ctx: {
        tools: {
          restrict({ deny }) {
            masks.set(id, deny);
            return () => masks.delete(id);
          },
        },
      },
    };
    agents.set(id, agent);
    for (const handler of handlers.get('agent/created') || []) handler({ agent, source });
    return agent;
  }

  const main = addAgent('main', {});
  const observer = addAgent('other-session', {});
  const subagents = {
    async startActivation(spec) {
      const role = spec.label.slice('cluster:'.length);
      const child = addAgent(spec.childId, { parentSession: spec.parent.id, origin: 'subagent' });
      starts.push({
        spec,
        child,
        firstPrompt: roleSection.text({ agent: child }),
        blocked: guard({ name: 'subagent', agent: child }),
        admitted: registrations.get(role === 'plan' ? 'cluster_inbox_pull' : 'cluster_report').when({ agent: child }),
      });
      if (role === 'plan') planActivated.resolve(child);
      return {
        childId: child.id,
        result: role === 'plan' ? Promise.resolve({ stopReason: 'completed', output: [] }) :
          starts.length === 2 ? workerFinished.promise : new Promise(() => {}),
      };
    },
    async sendMessage(sender, target, blocks, options) {
      if (target === main.id && rejectMainDelivery) throw new Error('Main inbox unavailable');
      messages.push({ sender, target, blocks, options });
      nextInstruction.resolve();
      return { messageId: `message-${messages.length}` };
    },
    interrupt() {},
  };
  const ctx = {
    get: name => name === 'subagents' ? subagents : name === 'jobs' ? { list: () => jobs } : undefined,
    on(name, listener) {
      if (!handlers.has(name)) handlers.set(name, new Set());
      handlers.get(name).add(listener);
      return () => handlers.get(name).delete(listener);
    },
    effect(factory) { effects.push(factory()); },
    agents: { list: () => [...agents.values()], get: id => agents.get(id) },
    systemPrompt: { section: section => { roleSection = section; } },
    commands: { register() {} },
    webServer: { register: route => { routes.set(route.path, route); } },
    tools: {
      guard(handler) { guard = handler; return () => {}; },
      view: () => ({ restrictableNames: new Set([...nativeNames, 'wait_agent', ...registrations.keys()]) }),
      register(tool, { when }) { registrations.set(tool.name, { tool, when }); },
    },
  };
  const { orchestrator } = apply(ctx, { homeDir: home, dshHome: home });

  function api(body) {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), {
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1' },
    });
    return new Promise(resolve => routes.get('/api/dsh-cluster').handler(req, {
      writeHead(status) { assert.equal(status, 200); },
      end(raw) { resolve(JSON.parse(raw)); },
    }));
  }
  const invoke = (agent, name, args) => registrations.get(name).tool.execute(args, { agent, name });
  const claim = (agent, turn, source = 'user') => {
    const message = { role: 'user', source: { kind: source } };
    for (const handler of handlers.get('agent/inbox/claimed') || []) handler({ agent, turn, message });
  };

  const draft = addAgent('draft-created-before-arming', {});
  await api({ op: 'upsertTemplate', template: { id: 'draft-review', name: 'Draft review', requireReview: true } });
  const initialArm = await api({ op: 'armStatus' });
  assert.equal(initialArm.armedNextSession, null);
  assert.equal(initialArm.defaultTemplateId, 'async-standard');
  assert.ok(initialArm.templates.some(t => t.id === 'draft-review' && t.name === 'Draft review'));
  const defaultArm = await api({ op: 'armNext', enabled: true, once: true });
  assert.equal(defaultArm.armedNextSession.templateId, 'async-standard');
  const selectedArm = await api({ op: 'armNext', enabled: true, templateId: 'draft-review', once: true });
  assert.equal(selectedArm.armedNextSession.templateId, 'draft-review');
  const secondDraft = addAgent('unused-draft-created-after-arming', {});
  claim(observer, 2);
  claim(draft, 1, 'agent-instructions');
  claim(addAgent('ordinary-child', { parentSession: main.id, origin: 'subagent' }), 1);
  const pendingArm = await api({ op: 'armStatus' });
  assert.equal(pendingArm.armedNextSession.once, true);
  assert.equal(pendingArm.armedNextSession.templateId, 'draft-review');
  assert.equal(registrations.get('cluster_send_plan').when({ agent: draft }), false);

  claim(draft, 1);
  assert.equal(registrations.get('cluster_send_plan').when({ agent: draft }), true);
  assert.equal(masks.get(draft.id).includes('pwsh'), true);
  assert.match(roleSection.text({ agent: draft }), /当前角色：Main/);
  const draftSnapshot = (await api({ op: 'snapshot', sessionId: draft.id })).snapshot;
  assert.equal(draftSnapshot.templateId, 'draft-review');
  assert.equal(draftSnapshot.policy.requireReview, true);
  const consumedArm = await api({ op: 'armStatus' });
  assert.equal(consumedArm.armedNextSession, null);
  assert.equal(consumedArm.defaultTemplateId, 'async-standard');
  claim(secondDraft, 1);
  assert.equal(registrations.get('cluster_send_plan').when({ agent: secondDraft }), false);

  assert.equal(registrations.get('cluster_send_plan').when({ agent: main }), false);
  assert.equal((await api({ op: 'enable', sessionId: main.id, templateId: 'async-strict-review' })).ok, true);
  assert.equal(registrations.get('cluster_send_plan').when({ agent: main }), true);
  assert.equal(registrations.get('cluster_spawn').when({ agent: main }), false);
  assert.equal(masks.get(main.id).includes('pwsh'), true);
  assert.equal(masks.get(main.id).includes('browser_eval'), true);
  assert.equal(guard({ name: 'pwsh', agent: observer }), undefined);
  assert.match(guard({ name: 'pwsh', agent: main }), /cluster_send_plan/);
  assert.match(guard({ name: 'run_code', agent: main }), /cluster_send_plan/);

  const first = await invoke(main, 'cluster_send_plan', { content: 'Summarize a sample document' });
  assert.equal(first.queued, true);
  const plan = await planActivated.promise;
  assert.ok(starts[0].spec.signal instanceof AbortSignal);
  assert.equal(starts[0].spec.parent, main);
  assert.equal(starts[0].spec.delivery, 'caller');
  assert.match(starts[0].firstPrompt, /当前角色：Plan/);
  assert.ok(starts[0].blocked && starts[0].admitted);
  const insert = (agent, message) => {
    for (const handler of handlers.get('agent/inbox/inserted') || []) handler({ agent, message });
  };
  const settlement = { id: 'settlement-plan', source: { kind: 'subagent-settled', senderSessionId: plan.id } };
  main.status = 'idle';
  insert(main, settlement);
  insert(observer, settlement);
  insert(main, { id: 'explicit-notice', source: { kind: 'agent-message', senderSessionId: plan.id } });
  assert.deepEqual(removedInboxMessages, ['settlement-plan']);
  const preStep = [...(handlers.get('agent/pre-step') || [])][0];
  const silent = await preStep({ agent: main, step: 1, messages: [] }, () => ({ kind: 'enter', messages: ['new runtime context'] }));
  assert.deepEqual(silent, { kind: 'enter', messages: [] });
  const userMessage = { id: 'work-request', source: { kind: 'user' } };
  const claimed = [settlement, userMessage];
  const mixed = await preStep({ agent: main, step: 1, messages: claimed }, () => ({ kind: 'enter', messages: claimed }));
  assert.deepEqual(mixed.messages, [userMessage]);
  main.status = 'running';
  for (const name of nativeNames) {
    assert.equal(masks.get(plan.id).includes(name), true, `Plan must not be offered ${name}`);
    assert.match(guard({ name, agent: plan }), /cluster_spawn/);
  }
  assert.equal(registrations.get('cluster_spawn').when({ agent: plan }), true);
  assert.equal(registrations.get('cluster_wait').when({ agent: plan }), true);
  assert.equal(masks.get(plan.id).includes('wait_agent'), true);
  assert.ok(guard({ name: 'wait_agent', agent: main }));
  assert.equal((await invoke(plan, 'cluster_inbox_pull', {})).messages.length, 1);

  await invoke(main, 'cluster_send_plan', { content: 'Use three bullet points' });
  await nextInstruction.promise;
  assert.equal(starts.length, 1);
  assert.equal(messages[0].target, plan.id);
  assert.ok(messages[0].options.signal instanceof AbortSignal);
  assert.equal((await invoke(plan, 'cluster_inbox_pull', {})).messages.length, 1);
  assert.match(roleSection.text({ agent: plan }), /cluster_wait/);

  const spawned = await invoke(plan, 'cluster_spawn', { role: 'worker', prompt: 'Draft the summary' });
  assert.equal(spawned.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(spawned)), spawned);
  assert.equal(starts[1].spec.parent, plan);
  assert.equal(starts[1].spec.delivery, 'parent');
  insert(plan, { id: 'settlement-worker', source: { kind: 'subagent-settled', senderSessionId: starts[1].child.id } });
  assert.deepEqual(removedInboxMessages, ['settlement-plan']);
  assert.match(starts[1].firstPrompt, /叶子执行子代理/);
  assert.ok(starts[1].blocked && starts[1].admitted);
  assert.equal(guard({ name: 'pwsh', agent: starts[1].child }), undefined);
  for (const name of ['read', 'glob', 'grep']) {
    assert.equal(masks.get(starts[1].child.id)?.includes(name), false);
    assert.equal(guard({ name, agent: starts[1].child }), undefined);
  }
  const running = await invoke(plan, 'cluster_status', { includeTree: true });
  assert.deepEqual(JSON.parse(JSON.stringify(running)), running);
  const waiting = invoke(plan, 'cluster_wait', { nodeIds: [spawned.nodeId] });
  assert.equal((await invoke(starts[1].child, 'cluster_report', { summary: 'Draft completed' })).status, 'done');
  const advanced = await waiting;
  assert.equal(advanced.outcome, 'worker_finished');
  assert.equal(advanced.workers[0].status, 'done');
  const inbox = await invoke(plan, 'cluster_inbox_pull', { ackIds: advanced.messageIds });
  assert.equal(inbox.messages[0].type, 'worker_result');
  assert.deepEqual(inbox.messages[0].result, {
    nodeId: spawned.nodeId, role: 'worker', attempt: 0, status: 'done', artifacts: [],
  });
  workerFinished.resolve({ stopReason: 'aborted', output: [] });
  await setImmediate();
  assert.deepEqual((await invoke(plan, 'cluster_inbox_pull', {})).messages, []);
  const snapshot = (await api({ op: 'snapshot', sessionId: main.id })).snapshot;
  assert.equal(snapshot.nodes.find(node => node.id === spawned.nodeId).status, 'done');

  const slow = await invoke(plan, 'cluster_spawn', { role: 'worker', prompt: 'Check the bibliography' });
  const timedOut = await invoke(plan, 'cluster_wait', { nodeIds: [slow.nodeId], timeoutMs: 10 });
  assert.equal(timedOut.outcome, 'timeout');
  assert.ok(timedOut.elapsedMs >= 10);
  assert.equal(timedOut.alreadyReported, false);
  assert.equal(timedOut.workers[0].status, 'running');
  assert.equal(timedOut.workers[0].hostStatus, 'running');
  assert.equal((await invoke(plan, 'cluster_status', {})).activeWorkerCount, 1);
  const repeated = await invoke(plan, 'cluster_wait', { nodeIds: [slow.nodeId], timeoutMs: 120000 });
  assert.equal(repeated.outcome, 'timeout');
  assert.ok(repeated.elapsedMs < timedOut.elapsedMs);
  assert.equal(repeated.alreadyReported, true);
  assert.equal(starts.length, 3);
  assert.equal((await invoke(starts[2].child, 'cluster_report', { summary: 'First check completed' })).status, 'done');
  const firstReport = await invoke(plan, 'cluster_inbox_pull', {});
  assert.equal(firstReport.messages[0].result.attempt, 0);
  const reused = await invoke(plan, 'cluster_reuse', { nodeId: slow.nodeId, prompt: 'Check additions' });
  assert.equal(reused.reused, true);
  const newTimeout = await invoke(plan, 'cluster_wait', { nodeIds: [slow.nodeId], timeoutMs: 10 });
  assert.equal(newTimeout.outcome, 'timeout');
  assert.equal(newTimeout.alreadyReported, false);
  agents.delete(plan.id);
  const closeWorker = () => {
    agents.delete(slow.sessionId);
    for (const handler of handlers.get('subagent/end') || []) {
      handler({ id: slow.sessionId, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Checked' }] });
    }
  };
  closeWorker();
  closeWorker();
  assert.equal(messages.length, 3);
  assert.equal(messages[2].target, plan.id);
  const late = await invoke(plan, 'cluster_inbox_pull', {});
  assert.equal(late.messages.length, 1);
  assert.equal(late.messages[0].result.nodeId, slow.nodeId);
  assert.equal(late.messages[0].result.attempt, 1);
  assert.equal(late.messages[0].content, 'Checked');
  assert.equal((await invoke(plan, 'cluster_status', {})).activeWorkerCount, 0);

  // DSH restores the same session ID before assembling a later request.
  const resumedPlan = addAgent(plan.id, plan.session.header, 'resume');
  assert.equal(roleSection.text({ agent: resumedPlan }), starts[0].firstPrompt);
  const blockedFinal = await invoke(resumedPlan, 'cluster_checkpoint', { summary: 'Unverified result', final: true });
  assert.equal(blockedFinal.blocked, true);
  assert.equal(messages.length, 3, 'a failed review gate must not announce completion');
  const review = await invoke(resumedPlan, 'cluster_spawn', { role: 'reviewer', prompt: 'Verify the results' });
  assert.equal(review.ok, true);
  const reviewer = starts.at(-1);
  assert.match(reviewer.firstPrompt, /当前角色：Reviewer/);
  assert.match(reviewer.firstPrompt, /reviewPassed/);
  assert.equal((await invoke(reviewer.child, 'cluster_report', { summary: 'Evidence checked', reviewPassed: true })).status, 'done');
  await invoke(resumedPlan, 'cluster_inbox_pull', {});
  assert.equal(messages.length, 3, 'ordinary Worker and Reviewer reports stay with Plan');
  const premature = await invoke(resumedPlan, 'cluster_checkpoint', { summary: 'Still closing', final: true });
  assert.deepEqual(premature.blockers.activeWorkerIds, [spawned.nodeId, review.nodeId]);
  starts[1].child.status = 'idle';
  reviewer.child.status = 'idle';

  const milestone = await invoke(resumedPlan, 'cluster_notify_main', { kind: 'milestone', text: 'Draft prepared' });
  const waitingNotice = await invoke(resumedPlan, 'cluster_notify_main', { kind: 'waiting', text: 'Validation still running' });
  assert.equal(milestone.notice.delivery, 'board');
  assert.equal(waitingNotice.notice.delivery, 'board');
  assert.equal(messages.length, 3, 'progress and waiting notices must not wake Main');
  const notice = await invoke(resumedPlan, 'cluster_notify_main', { kind: 'needs_input', text: 'Choose which report to publish' });
  assert.equal(notice.ok, true);
  assert.equal(notice.notice.delivery, 'accepted');
  assert.equal(notice.notice.messageId, 'message-4');
  assert.equal(messages[3].sender, resumedPlan);
  assert.equal(messages[3].target, main.id);
  assert.match(messages[3].blocks[0].text, /Choose which report to publish/);

  await invoke(resumedPlan, 'cluster_checkpoint', { summary: 'Internal progress' });
  assert.equal(messages.length, 4, 'ordinary checkpoints stay with Plan');
  jobs.push({ id: 'job-1', owner: reviewer.child.id, status: 'running' });
  const building = await invoke(resumedPlan, 'cluster_checkpoint', { summary: 'Job still writing', final: true });
  assert.deepEqual(building.blockers.activeJobs, [{ nodeId: review.nodeId, jobId: 'job-1', status: 'running' }]);
  jobs.length = 0;
  const lateGoal = await invoke(main, 'cluster_send_plan', { content: 'Ordinary follow-up' });
  const urgent = await invoke(main, 'cluster_send_plan', { content: 'Check the evidence first', type: 'note', priority: 'high' });
  const waitForInstructions = await invoke(resumedPlan, 'cluster_wait', {});
  assert.equal(waitForInstructions.outcome, 'new_instruction');
  assert.deepEqual(waitForInstructions.messageIds, [urgent.messageId, lateGoal.messageId]);
  const pending = await invoke(resumedPlan, 'cluster_checkpoint', { summary: 'Inbox still pending', final: true });
  assert.deepEqual(pending.blockers.pendingInboxIds, [urgent.messageId, lateGoal.messageId]);
  const pulled = await invoke(resumedPlan, 'cluster_inbox_pull', {});
  assert.deepEqual(pulled.messages.map(item => item.id), [urgent.messageId, lateGoal.messageId]);
  const unhandled = await invoke(resumedPlan, 'cluster_checkpoint', { summary: 'High priority still unhandled', final: true });
  assert.deepEqual(unhandled.blockers.unhandledHighPriorityIds, [urgent.messageId]);
  await invoke(resumedPlan, 'cluster_inbox_pull', { handledIds: [urgent.messageId] });
  await orchestrator._lastWake;
  const beforeFinal = messages.length;
  const final = await invoke(resumedPlan, 'cluster_checkpoint', {
    summary: 'Publication prepared and verified', completedTasks: ['Draft', 'Review'], final: true,
  });
  assert.equal(final.notice.delivery, 'accepted');
  assert.equal(messages[beforeFinal].target, main.id);
  assert.match(messages[beforeFinal].blocks[0].text, /Publication prepared and verified/);

  rejectMainDelivery = true;
  const stored = await invoke(resumedPlan, 'cluster_notify_main', { kind: 'blocked', text: 'Publication access denied' });
  assert.equal(stored.ok, true);
  assert.equal(stored.notice.delivery, 'stored');
  assert.equal(messages.length, beforeFinal + 1);
  const mainStatus = await invoke(main, 'cluster_status', {});
  assert.deepEqual(mainStatus.notices.map(item => item.text), [milestone, waitingNotice, notice, final, stored].map(value => value.notice.text));

  assert.equal((await api({ op: 'exit', sessionId: main.id, force: true })).ok, true);
  assert.equal(masks.has(main.id), false);
  assert.equal(guard({ name: 'pwsh', agent: main }), undefined);
  const exitMessages = [{ ...settlement }];
  const handoff = await preStep({ agent: main, step: 1, messages: exitMessages }, () => ({ kind: 'enter', messages: exitMessages }));
  assert.equal(handoff.messages.length, 1);
  assert.match(handoff.messages[0].content, /退出交接摘要/);
});

test('strict hierarchical encapsulation keeps grandchild reports out of Plan inbox and wait', { timeout: 5000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-cluster-hier-'));
  const effects = [];
  t.after(() => {
    for (const dispose of effects.reverse()) dispose?.();
    rmSync(home, { recursive: true, force: true });
  });

  const agents = new Map();
  const handlers = new Map();
  const registrations = new Map();
  const starts = [];
  const planActivated = Promise.withResolvers();
  const resumedTargets = [];

  function addAgent(id, header = {}) {
    const agent = {
      id,
      status: 'running',
      session: { id, header },
      ctx: { tools: { restrict: () => () => {} } },
    };
    agents.set(id, agent);
    for (const handler of handlers.get('agent/created') || []) handler({ agent, source: 'startup' });
    return agent;
  }

  const main = addAgent('main');
  const subagents = {
    async startActivation(spec) {
      const role = spec.label.slice('cluster:'.length);
      const child = addAgent(spec.childId, { parentSession: spec.parent.id, origin: 'subagent' });
      starts.push({ spec, child, role });
      if (role === 'plan') planActivated.resolve(child);
      return { childId: child.id, result: new Promise(() => {}) };
    },
    async sendMessage(_sender, target) {
      resumedTargets.push(target);
      return { messageId: 'm-1' };
    },
    interrupt() {},
  };
  const ctx = {
    get: name => name === 'subagents' ? subagents : undefined,
    on(name, listener) {
      if (!handlers.has(name)) handlers.set(name, new Set());
      handlers.get(name).add(listener);
      return () => handlers.get(name).delete(listener);
    },
    effect(factory) { effects.push(factory()); },
    agents: { list: () => [...agents.values()], get: id => agents.get(id) },
    systemPrompt: { section: () => () => {} },
    commands: { register() {} },
    webServer: { register() {} },
    tools: {
      guard: () => () => {},
      view: () => ({ restrictableNames: new Set(registrations.keys()) }),
      register(tool, { when }) { registrations.set(tool.name, { tool, when }); },
    },
  };

  const { orchestrator } = apply(ctx, { homeDir: home, dshHome: home });
  const invoke = (agent, name, args) => registrations.get(name).tool.execute(args, { agent, name });

  orchestrator.enableCluster({
    mainSessionId: main.id,
    templateId: 'async-strict-review',
    roleOverrides: { reviewer: { canSpawn: true, maxDepth: 3, allowedChildren: ['worker'] } },
  });
  await invoke(main, 'cluster_send_plan', { content: 'Run deep review' });
  const plan = await planActivated.promise;
  await invoke(plan, 'cluster_inbox_pull', {});

  const directWorker = await invoke(plan, 'cluster_spawn', { role: 'worker', prompt: 'Prepare artifact' });
  assert.equal(directWorker.ok, true);
  assert.equal((await invoke(starts.at(-1).child, 'cluster_report', { summary: 'Artifact ready' })).status, 'done');
  await invoke(plan, 'cluster_inbox_pull', {});

  const rev = await invoke(plan, 'cluster_spawn', { role: 'reviewer', prompt: 'Audit artifact' });
  assert.equal(rev.ok, true);
  const reviewerAgent = starts.at(-1).child;

  const grand = await invoke(reviewerAgent, 'cluster_spawn', { role: 'worker', prompt: 'Verify checksum' });
  assert.equal(grand.ok, true);
  assert.equal(grand.depth, 3);
  const grandAgent = starts.at(-1).child;
  assert.equal(starts.at(-1).spec.parent, reviewerAgent);

  // Plan cannot directly wait on a grandchild
  const badWait = await invoke(plan, 'cluster_wait', { nodeIds: [grand.nodeId] });
  assert.equal(badWait.ok, false);

  // Reviewer cannot control Plan's direct worker outside its own subtree
  const badControl = await invoke(reviewerAgent, 'cluster_node_control', { nodeId: directWorker.nodeId, action: 'cancel' });
  assert.equal(badControl.ok, false);

  // Plan waits without nodeIds: should only track direct children (reviewer), not grandchild
  let waitSettled = false;
  const waiting = invoke(plan, 'cluster_wait', { timeoutMs: 30000 }).then(res => {
    waitSettled = true;
    return res;
  });

  // Grandchild completes -> updates status/tree, does NOT leak into Plan inbox or wake Plan
  assert.equal((await invoke(grandAgent, 'cluster_report', { summary: 'Checksum verified' })).status, 'done');
  await setImmediate();
  assert.equal(waitSettled, false, 'grandchild completion must not wake Plan cluster_wait');
  assert.deepEqual((await invoke(plan, 'cluster_inbox_pull', {})).messages, []);

  // Plan cannot cross-level reuse a grandchild
  const badReuse = await invoke(plan, 'cluster_reuse', { nodeId: grand.nodeId, prompt: 'Reuse grandchild' });
  assert.equal(badReuse.ok, false);
  assert.equal(badReuse.blocked, true);

  // Reviewer completes -> Plan wakes with ONLY reviewer's structured result
  assert.equal((await invoke(reviewerAgent, 'cluster_report', { summary: 'Audit passed', reviewPassed: true })).status, 'done');
  const finished = await waiting;
  assert.equal(finished.outcome, 'worker_finished');
  assert.deepEqual(finished.workers.map(w => w.nodeId), [rev.nodeId]);
  const pulled = await invoke(plan, 'cluster_inbox_pull', { ackIds: finished.messageIds });
  assert.equal(pulled.messages.length, 1);
  assert.equal(pulled.messages[0].result.nodeId, rev.nodeId);
  assert.equal(pulled.messages[0].result.reviewPassed, true);

  const next = await invoke(plan, 'cluster_spawn', { role: 'worker', prompt: 'Check revised artifact' });
  const nextWorker = starts.at(-1).child;
  agents.delete(plan.id);
  agents.delete(nextWorker.id);
  for (const handler of handlers.get('subagent/end') || []) {
    handler({ id: nextWorker.id, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Revised artifact checked' }] });
  }
  assert.deepEqual(resumedTargets, [plan.id], 'a cold Plan resumes on a normal Worker result without notifying Main');
  const late = await invoke(plan, 'cluster_inbox_pull', {});
  assert.equal(late.messages[0].result.nodeId, next.nodeId);
});

test('system-prompt/assemble strips denied DSH builtin tool prompts per role while preserving third-party plugins', { timeout: 5000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-cluster-prompt-'));
  const effects = [];
  t.after(() => {
    for (const dispose of effects.reverse()) dispose?.();
    rmSync(home, { recursive: true, force: true });
  });

  const agents = new Map();
  const handlers = new Map();
  const registrations = new Map();
  const starts = [];
  let roleSection;
  let guard;
  const planActivated = Promise.withResolvers();

  const allTools = [
    'bash', 'pwsh', 'read', 'write', 'edit', 'glob', 'grep',
    'job_list', 'terminal_open', 'user_terminal_list', 'get_goal', 'session_search',
    'ralph', 'workflow', 'subagent', 'subagent_fork', 'list_subagent_models', 'list_agents',
    'ask_user_question',
    // Third-party plugin tools
    'browser_click', 'browser_nav', 'browser_read',
    'codex_link_send', 'codex_link_status',
    'learning_recall', 'learning_remember',
    'revive_session',
  ];

  function addAgent(id, header = {}) {
    const agent = {
      id,
      status: 'running',
      session: { id, header },
      ctx: { tools: { restrict: () => () => {} } },
    };
    agents.set(id, agent);
    for (const handler of handlers.get('agent/created') || []) handler({ agent, source: 'startup' });
    return agent;
  }

  const main = addAgent('main');
  const plain = addAgent('plain-session');
  const redteamMain = addAgent('rt-main', { agentPreset: 'redteam' });
  const unifiedMain = addAgent('unified-main');

  const subagents = {
    async startActivation(spec) {
      const role = spec.label.slice('cluster:'.length);
      const child = addAgent(spec.childId, { parentSession: spec.parent.id, origin: 'subagent' });
      starts.push({ spec, child, role });
      if (role === 'plan' && spec.parent === main) planActivated.resolve(child);
      return { childId: child.id, result: new Promise(() => {}) };
    },
    async sendMessage() { return { messageId: 'm-1' }; },
    interrupt() {},
  };

  const ctx = {
    get: name => name === 'subagents' ? subagents : undefined,
    on(name, listener) {
      if (!handlers.has(name)) handlers.set(name, new Set());
      handlers.get(name).add(listener);
      return () => handlers.get(name).delete(listener);
    },
    effect(factory) { effects.push(factory()); },
    agents: { list: () => [...agents.values()], get: id => agents.get(id) },
    systemPrompt: { section: section => { roleSection = section; return () => {}; } },
    commands: { register() {} },
    webServer: { register() {} },
    tools: {
      guard(handler) { guard = handler; return () => {}; },
      view: () => ({ restrictableNames: new Set([...allTools, ...registrations.keys()]) }),
      register(tool, { when }) { registrations.set(tool.name, { tool, when }); },
    },
  };

  const { orchestrator } = apply(ctx, { homeDir: home, dshHome: home });
  const invoke = (agent, name, args) => registrations.get(name).tool.execute(args, { agent, name });
  const assembleHook = [...(handlers.get('system-prompt/assemble') || [])][0];
  assert.equal(typeof assembleHook, 'function');

  function makeRawAssembly(personaText = 'You are a coding agent powered by the {{model}} model.') {
    return {
      sections: [
        { name: 'harness:identity', text: 'You are an AI agent powered by DeepSeek Harness.' },
        { name: 'prompt-scope', text: 'USER PROMPT SCOPE TEMPLATE' },
        { name: 'dsh-purge:post', text: 'USER PURGE INJECTION' },
        { name: 'deployment:persona-prefix', text: personaText },
        { name: 'tool:bash', text: 'Check exit code on bash.' },
        { name: 'tool:pwsh', text: 'Check exit code on pwsh.' },
        { name: 'tool:jobs', text: 'Track background jobs.' },
        { name: 'tool:pty', text: 'Use pty for interactive stdin.' },
        { name: 'tool:pty-panel', text: 'Read user terminal panel.' },
        { name: 'tool:goal', text: 'Track goals.' },
        { name: 'tool:session-query', text: 'Search prior sessions.' },
        { name: 'tool:ralph', text: 'Use ralph only when requested.' },
        { name: 'tool:workflow', text: 'Use workflow only when requested.' },
        { name: 'tool:subagent', text: 'Delegate with subagent.' },
        { name: 'team:policy', text: 'Team tasks policy.' },
        { name: 'context:file-reference', text: 'Read referenced files.' },
        { name: 'ui:deliverable-file-references', text: 'Link deliverable files.' },
      ],
      contexts: [
        { name: 'working-directory:current', text: 'CWD: /workspace' },
        { name: 'sandbox:policy', text: 'Sandbox enabled.' },
        { name: 'approval:policy', text: 'Ask before running commands.' },
        { name: 'tool:subagent', text: 'Subagent delegation depth info.' },
        { name: 'learning-bridge:nudge', text: 'THIRD PARTY CONTEXT UNTOUCHED' },
      ],
      variables: { model: 'deepseek-v4.1-flash' },
    };
  }

  async function runAssemble(agent, personaText) {
    const raw = makeRawAssembly(personaText);
    return assembleHook(raw, { agent }, async () => raw);
  }

  // Non-cluster session: untouched
  const plainOut = await runAssemble(plain);
  assert.equal(plainOut.sections.length, makeRawAssembly().sections.length);
  assert.equal(plainOut.contexts.length, makeRawAssembly().contexts.length);

  // Split Main + Plan + Worker
  orchestrator.enableCluster({ mainSessionId: main.id, templateId: 'async-standard' });
  await invoke(main, 'cluster_send_plan', { content: 'Inspect page with browser' });
  const plan = await planActivated.promise;
  await invoke(plan, 'cluster_inbox_pull', {});
  await invoke(plan, 'cluster_spawn', { role: 'worker', prompt: 'Open page and inspect' });
  const worker = starts.at(-1).child;

  // Split Main: all execution & spawn builtin prompts stripped, third-party untouched, persona refined
  const mainOut = await runAssemble(main);
  const mainNames = mainOut.sections.map(s => s.name);
  for (const forbidden of [
    'tool:bash', 'tool:pwsh', 'tool:jobs', 'tool:pty', 'tool:pty-panel',
    'tool:goal', 'tool:session-query', 'tool:ralph', 'tool:workflow',
    'tool:subagent', 'team:policy', 'context:file-reference',
  ]) {
    assert.equal(mainNames.includes(forbidden), false, `Main must not keep ${forbidden}`);
  }
  assert.equal(mainNames.includes('prompt-scope'), true);
  assert.equal(mainNames.includes('dsh-purge:post'), true);
  assert.equal(mainNames.includes('ui:deliverable-file-references'), false);
  assert.match(mainOut.sections.find(s => s.name === 'deployment:persona-prefix').text, /front-desk coordinator \(Main\)/);
  assert.deepEqual(mainOut.contexts.map(c => c.name), ['working-directory:current', 'learning-bridge:nudge']);

  // Split Plan: strips execution/spawn prompts AND ui:deliverable-file-references, lists worker extension prefixes
  const planOut = await runAssemble(plan);
  const planNames = planOut.sections.map(s => s.name);
  assert.equal(planNames.includes('tool:pwsh'), false);
  assert.equal(planNames.includes('tool:ralph'), false);
  assert.equal(planNames.includes('ui:deliverable-file-references'), false);
  assert.equal(planNames.includes('prompt-scope'), true);
  assert.equal(planNames.includes('dsh-purge:post'), true);
  assert.match(planOut.sections.find(s => s.name === 'deployment:persona-prefix').text, /background orchestration planner \(Plan\)/);
  assert.deepEqual(planOut.contexts.map(c => c.name), ['working-directory:current', 'learning-bridge:nudge']);

  const planPrompt = roleSection.text({ agent: plan });
  assert.match(planPrompt, /browser_\*/);
  assert.match(planPrompt, /codex_link_\*/);
  assert.match(planPrompt, /learning_\*/);
  assert.doesNotMatch(planPrompt, /revive_session/);
  assert.doesNotMatch(planPrompt, /list_subagent_models/);

  // Leaf Worker: keeps execution tool prompts & coding persona, strips native orchestration prompts & tools
  const workerOut = await runAssemble(worker);
  const workerNames = workerOut.sections.map(s => s.name);
  assert.equal(workerNames.includes('tool:bash'), true);
  assert.equal(workerNames.includes('tool:pwsh'), true);
  assert.equal(workerNames.includes('tool:jobs'), true);
  assert.equal(workerNames.includes('tool:ralph'), false);
  assert.equal(workerNames.includes('tool:workflow'), false);
  assert.equal(workerNames.includes('tool:subagent'), false);
  assert.equal(workerOut.sections.find(s => s.name === 'deployment:persona-prefix').text, 'You are a coding agent powered by the {{model}} model.');
  assert.equal(workerOut.contexts.map(c => c.name).includes('sandbox:policy'), true);
  assert.equal(workerOut.contexts.map(c => c.name).includes('tool:subagent'), false);
  assert.ok(guard({ name: 'list_subagent_models', agent: worker }));
  assert.ok(guard({ name: 'list_agents', agent: worker }));

  // Unified Main: keeps execution prompts & coding persona, strips native orchestration prompts
  orchestrator.enableCluster({ mainSessionId: unifiedMain.id, templateId: 'unified-direct' });
  const unifiedOut = await runAssemble(unifiedMain);
  const unifiedNames = unifiedOut.sections.map(s => s.name);
  assert.equal(unifiedNames.includes('tool:pwsh'), true);
  assert.equal(unifiedNames.includes('tool:ralph'), false);
  assert.equal(unifiedNames.includes('tool:workflow'), false);
  assert.equal(unifiedNames.includes('tool:subagent'), false);
  assert.equal(unifiedOut.sections.find(s => s.name === 'deployment:persona-prefix').text, 'You are a coding agent powered by the {{model}} model.');

  // Redteam preset & custom persona text: NEVER overwrite deployment:persona-prefix
  orchestrator.enableCluster({ mainSessionId: redteamMain.id, templateId: 'redteam-async' });
  const rtOut = await runAssemble(redteamMain, 'You are a coding agent powered by the {{model}} model.');
  assert.equal(rtOut.sections.find(s => s.name === 'deployment:persona-prefix').text, 'You are a coding agent powered by the {{model}} model.');
  const customMainOut = await runAssemble(main, 'Custom deployment persona.');
  assert.equal(customMainOut.sections.find(s => s.name === 'deployment:persona-prefix').text, 'Custom deployment persona.');
});

test('silent Plan completion nudges Plan once to submit cluster_checkpoint without disturbing quiet milestones', { timeout: 5000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-cluster-plan-nudge-'));
  const effects = [];
  t.after(() => {
    for (const dispose of effects.reverse()) dispose?.();
    rmSync(home, { recursive: true, force: true });
  });

  const agents = new Map();
  const handlers = new Map();
  const registrations = new Map();
  const starts = [];
  const sentMessages = [];
  const planActivated = Promise.withResolvers();

  function addAgent(id, header = {}) {
    const agent = {
      id,
      status: 'running',
      session: { id, header },
      ctx: { tools: { restrict: () => () => {} } },
    };
    agents.set(id, agent);
    for (const handler of handlers.get('agent/created') || []) handler({ agent, source: 'startup' });
    return agent;
  }

  const main = addAgent('main');
  const subagents = {
    async startActivation(spec) {
      const role = spec.label.slice('cluster:'.length);
      const child = addAgent(spec.childId, { parentSession: spec.parent.id, origin: 'subagent' });
      starts.push({ spec, child, role });
      if (role === 'plan') planActivated.resolve(child);
      return { childId: child.id, result: new Promise(() => {}) };
    },
    async sendMessage(sender, target, blocks) {
      sentMessages.push({ sender: sender?.id, target, text: blocks?.[0]?.text || '' });
      return { messageId: `msg-${sentMessages.length}` };
    },
    interrupt() {},
  };

  const ctx = {
    get: name => name === 'subagents' ? subagents : undefined,
    on(name, listener) {
      if (!handlers.has(name)) handlers.set(name, new Set());
      handlers.get(name).add(listener);
      return () => handlers.get(name).delete(listener);
    },
    effect(factory) { effects.push(factory()); },
    agents: { list: () => [...agents.values()], get: id => agents.get(id) },
    systemPrompt: { section: () => () => {} },
    commands: { register() {} },
    webServer: { register() {} },
    tools: {
      guard: () => () => {},
      view: () => ({ restrictableNames: new Set(registrations.keys()) }),
      register(tool, { when }) { registrations.set(tool.name, { tool, when }); },
    },
  };

  const { orchestrator } = apply(ctx, { homeDir: home, dshHome: home });
  const invoke = (agent, name, args) => registrations.get(name).tool.execute(args, { agent, name });
  const emitSubagentEnd = (id, stopReason, text) => {
    for (const handler of handlers.get('subagent/end') || []) {
      handler({ id, stopReason, lastAssistantMessage: text ? [{ type: 'text', text }] : [] });
    }
  };

  orchestrator.enableCluster({ mainSessionId: main.id, templateId: 'async-standard' });
  await invoke(main, 'cluster_send_plan', { content: 'Inspect files and tabs' });
  const plan = await planActivated.promise;
  await invoke(plan, 'cluster_inbox_pull', {});

  const w = await invoke(plan, 'cluster_spawn', { role: 'worker', prompt: 'Collect tabs' });
  const worker = starts.at(-1).child;

  // While worker is still running, Plan ending turn (e.g., waiting) must NOT be nudged
  emitSubagentEnd(plan.id, 'completed', 'Waiting for worker');
  await setImmediate();
  assert.equal(sentMessages.length, 0);

  // Worker completes and settles
  await invoke(worker, 'cluster_report', { summary: '23 tabs listed' });
  worker.status = 'idle';
  agents.delete(worker.id);

  // Plan forgets to call cluster_inbox_pull & cluster_checkpoint(final=true) and outputs plain text
  agents.delete(plan.id);
  emitSubagentEnd(plan.id, 'completed', '两项只读侦察均已完成：目录 55 条，浏览器 23 个标签页。');
  await setImmediate();
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].target, plan.id);
  assert.match(sentMessages[0].text, /cluster_inbox_pull/);
  assert.match(sentMessages[0].text, /cluster_checkpoint\(final=true\)/);

  // If Plan ignores the nudge and ends a 2nd time with plain text, fallback notice records it without looping
  emitSubagentEnd(plan.id, 'completed', '还是直接输出了纯文本总结。');
  await setImmediate();
  assert.equal(sentMessages.length, 1, 'must not loop-nudge Plan a second time for the same cycle');
  const statusAfterFallback = await invoke(main, 'cluster_status', {});
  assert.ok(statusAfterFallback.notices.some(n => n.kind === 'blocked' && /还是直接输出了纯文本总结/.test(n.text)));

  // New instruction where Plan intentionally records a quiet milestone: must NOT be nudged
  const resumedPlan = addAgent(plan.id, plan.session.header);
  await invoke(main, 'cluster_send_plan', { content: 'Phase 1 only, stay quiet' });
  const countBeforeQuiet = sentMessages.length;
  await invoke(resumedPlan, 'cluster_inbox_pull', {});
  await invoke(resumedPlan, 'cluster_checkpoint', { summary: 'Phase 1 done', final: false });
  agents.delete(plan.id);
  emitSubagentEnd(plan.id, 'completed', 'Phase 1 checkpoint saved.');
  await setImmediate();
  assert.equal(sentMessages.length, countBeforeQuiet, 'Plan with a recorded checkpoint after latest inbox must not be nudged');
});
