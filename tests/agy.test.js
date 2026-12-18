import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import {
  AgyHarnessRunner,
  extractDshDirective,
  formatDshHistoryForAgy,
  mapEffortToAgy,
  parseAgyGateDecision,
  parseAgyJsonOutput,
  parseAgyModelsOutput,
  parseReviewVerdict,
} from '../lib/agy.js';
import { apply } from '../lib/index.js';

function createMockSpawn(handler) {
  const calls = [];
  const spawnFn = (bin, args, opts) => {
    const child = Object.assign(new EventEmitter(), {
      pid: 90000 + calls.length,
      killed: false,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill() {
        this.killed = true;
        queueMicrotask(() => this.emit('close', null, 'SIGTERM'));
      },
    });
    const record = { bin, args, opts, child };
    calls.push(record);
    queueMicrotask(() => handler(record));
    return child;
  };
  spawnFn.calls = calls;
  return spawnFn;
}

test('agy parser helpers handle models, JSON output, effort mapping, and review verdicts', () => {
  const models = parseAgyModelsOutput(
    'Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n'
  );
  assert.equal(models.length, 2);
  assert.equal(models[0].id, 'gemini-4-neon-high');
  assert.equal(models[1].name, 'Claude Opus 5.5 (High)');

  const parsed = parseAgyJsonOutput(
    'noise line\n{"conversation_id":"conv-1","status":"SUCCESS","response":"Done","num_turns":1}\n'
  );
  assert.equal(parsed.conversation_id, 'conv-1');
  assert.equal(parsed.response, 'Done');

  assert.equal(mapEffortToAgy('off'), 'none');
  assert.equal(mapEffortToAgy('minimal'), 'low');
  assert.equal(mapEffortToAgy('high'), 'high');

  assert.equal(parseReviewVerdict('Looks good.\n**REVIEW_PASSED**: true'), true);
  assert.equal(parseReviewVerdict('Missing tests.\nREVIEW_PASSED: false'), false);
  assert.equal(parseReviewVerdict('No verdict line here'), undefined);

  assert.deepEqual(parseAgyGateDecision('ACTION: DISCUSS\n这个方案有隐患，建议先确认两点'), {
    action: 'discuss',
    body: '这个方案有隐患，建议先确认两点',
  });
  assert.deepEqual(parseAgyGateDecision('**ACTION**: EXECUTE\n步骤1：修改 foo.js'), {
    action: 'execute',
    body: '步骤1：修改 foo.js',
  });
  assert.deepEqual(parseAgyGateDecision('纯文本默认放行'), {
    action: 'execute',
    body: '纯文本默认放行',
  });

  const dir = extractDshDirective('先说明判断。\n```dsh-directive\n修改 foo.js 并运行测试\n```');
  assert.equal(dir.directive, '修改 foo.js 并运行测试');
  assert.equal(extractDshDirective('这里只是讨论，不派发。').directive, '');
});

test('AgyHarnessRunner executes turns, resumes conversationId, and surfaces auth errors', async () => {
  let step = 0;
  const mockSpawn = createMockSpawn(({ args, child }) => {
    step += 1;
    if (step === 1) {
      assert.ok(args.includes('--mode'));
      assert.equal(args[args.indexOf('--mode') + 1], 'accept-edits');
      assert.equal(args[args.indexOf('--model') + 1], 'gemini-4-neon-high');
      assert.equal(args[args.indexOf('--effort') + 1], 'high');
      child.stdout.emit(
        'data',
        Buffer.from(
          JSON.stringify({
            conversation_id: 'conv-abc',
            status: 'SUCCESS',
            response: 'First turn answer',
            duration_seconds: 1.5,
            num_turns: 1,
          })
        )
      );
      child.emit('close', 0, null);
      return;
    }
    if (step === 2) {
      assert.equal(args[args.indexOf('--resume') + 1], 'conv-abc');
      child.stdout.emit(
        'data',
        Buffer.from(
          JSON.stringify({
            conversation_id: 'conv-abc',
            status: 'SUCCESS',
            response: 'Second turn answer',
            num_turns: 2,
          })
        )
      );
      child.emit('close', 0, null);
      return;
    }
    if (step === 3) {
      child.stdout.emit(
        'data',
        Buffer.from(
          JSON.stringify({
            conversation_id: 'conv-empty',
            status: 'SUCCESS',
            response: '',
          })
        )
      );
      child.emit('close', 0, null);
      return;
    }
    child.stderr.emit('data', Buffer.from('Error: authentication required'));
    child.emit('close', 1, null);
  });

  const runner = new AgyHarnessRunner({
    binaryPath: 'mock-agy',
    spawnFn: mockSpawn,
    defaultMode: 'accept-edits',
  });

  const r1 = await runner.runTurn({
    prompt: 'Analyze repo',
    model: 'gemini-4-neon-high',
    effort: 'high',
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.conversationId, 'conv-abc');
  assert.equal(r1.response, 'First turn answer');

  const r2 = await runner.runTurn({
    prompt: 'Follow up',
    conversationId: r1.conversationId,
  });
  assert.equal(r2.numTurns, 2);
  assert.equal(r2.response, 'Second turn answer');

  await assert.rejects(() => runner.runTurn({ prompt: 'Empty reply' }), /未返回文本/);
  await assert.rejects(() => runner.runTurn({ prompt: 'Unauth call' }), /登录认证/);
});

test('dsh-cluster integrates agy_ask standalone tools and harness=agy cluster roles end-to-end', { timeout: 5000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-cluster-agy-'));
  const effects = [];
  t.after(() => {
    for (const dispose of effects.reverse()) {
      if (typeof dispose === 'function') dispose();
    }
    rmSync(home, { recursive: true, force: true });
  });

  const agents = new Map();
  const handlers = new Map();
  const registrations = new Map();
  const routes = new Map();
  const messages = [];
  let roleSection = null;
  let planAgent = null;

  function addAgent(id, header = {}) {
    const agent = {
      id,
      status: 'idle',
      session: { id, header },
      inbox: { remove: () => true },
      ctx: { tools: { restrict: () => () => {} } },
    };
    agents.set(id, agent);
    for (const h of handlers.get('agent/created') || []) h({ agent });
    return agent;
  }

  const normalAgent = addAgent('normal-chat', { cwd: home });
  const main = addAgent('main-session', { cwd: home });

  const subagents = {
    async startActivation(spec) {
      const child = addAgent(spec.childId, { parentSession: spec.parent.id, origin: 'subagent', cwd: home });
      if (spec.label === 'cluster:plan') {
        planAgent = child;
        planAgent.status = 'running';
      }
      return { childId: child.id, result: new Promise(() => {}) };
    },
    async sendMessage(sender, target, blocks) {
      messages.push({ sender: sender.id, target, text: blocks.map((b) => b.text).join('\n') });
      return { messageId: `m-${messages.length}` };
    },
    interrupt() {},
  };

  const agyTurnLog = [];
  const pendingTurns = new Map();
  const agyRunner = new AgyHarnessRunner({
    binaryPath: 'mock-agy',
    defaultMode: 'accept-edits',
    execFileFn: (_bin, args, _opts, cb) => {
      if (args[0] === '--version') cb(null, '1.5.27\n', '');
      else cb(null, 'gemini-4-neon-high\tGemini 4 Neon (High)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n', '');
    },
  });
  agyRunner.runTurn = async (params) => {
    agyTurnLog.push(params);
    if (params.prompt.includes('HOLD_UNTIL_RELEASE')) {
      const deferred = Promise.withResolvers();
      agyRunner.activeRuns.set(params.runKey, {
        runKey: params.runKey,
        cancelled: false,
        child: { killed: false, kill() { deferred.reject(new Error('Antigravity 任务已中止')); } },
      });
      pendingTurns.set(params.runKey, deferred);
      try {
        return await deferred.promise;
      } finally {
        agyRunner.activeRuns.delete(params.runKey);
      }
    }
    if (params.prompt.includes('REVIEW_PASSED')) {
      return {
        ok: true,
        conversationId: params.conversationId || 'agy-rev-conv-1',
        status: 'SUCCESS',
        response: 'Verified all files and tests.\nREVIEW_PASSED: true',
        durationSeconds: 1.2,
        numTurns: params.conversationId ? 2 : 1,
        mode: params.mode || 'accept-edits',
        model: params.model || 'claude-opus-5-5-high',
      };
    }
    return {
      ok: true,
      conversationId: params.conversationId || `agy-conv-${agyTurnLog.length}`,
      status: 'SUCCESS',
      response: params.conversationId ? `Resumed reply (${params.conversationId})` : 'Initial agy reply',
      durationSeconds: 0.9,
      numTurns: params.conversationId ? 2 : 1,
      mode: params.mode || 'accept-edits',
      model: params.model || null,
    };
  };

  const ctx = {
    get: (name) => (name === 'subagents' ? subagents : name === 'jobs' ? { list: () => [] } : undefined),
    on(name, listener) {
      if (!handlers.has(name)) handlers.set(name, new Set());
      handlers.get(name).add(listener);
      return () => handlers.get(name).delete(listener);
    },
    effect(factory) { effects.push(factory()); },
    agents: { list: () => [...agents.values()], get: (id) => agents.get(id) },
    systemPrompt: { section: (s) => { roleSection = s; } },
    commands: { register() {} },
    webServer: { register: (route) => routes.set(route.path, route) },
    tools: {
      guard: () => () => {},
      view: () => ({ restrictableNames: new Set([...registrations.keys(), 'pwsh', 'read']) }),
      register(tool, { when }) { registrations.set(tool.name, { tool, when }); },
    },
  };

  const { store, orchestrator, agyChat } = apply(ctx, { homeDir: home, dshHome: home, agyRunner, disableAgyTools: false });

  const invoke = (agent, name, args) => registrations.get(name).tool.execute(args, { agent, name });
  const api = (body) => {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), {
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1' },
    });
    return new Promise((resolve) =>
      routes.get('/api/dsh-cluster').handler(req, {
        writeHead(status) { assert.equal(status, 200); },
        end(raw) { resolve(JSON.parse(raw)); },
      })
    );
  };

  // 1. Standalone agy_ask / agy_status are visible in normal non-cluster DSH sessions
  assert.equal(registrations.get('agy_ask').when({ agent: normalAgent }), true);
  const st = await invoke(normalAgent, 'agy_status', { refreshModels: true });
  assert.equal(st.ok, true);
  assert.equal(st.modelsCount, 2);

  const askRes = await invoke(normalAgent, 'agy_ask', {
    prompt: 'Design architecture',
    label: 'arch',
  });
  assert.equal(askRes.ok, true);
  assert.equal(askRes.mode, 'accept-edits');
  assert.equal(askRes.conversationId, 'agy-conv-1');
  const ownStatus = await invoke(normalAgent, 'agy_status', {});
  assert.equal(ownStatus.recentSessions[0].label, 'arch');
  const otherStatus = await invoke(main, 'agy_status', {});
  assert.deepEqual(otherStatus.recentSessions, []);
  const otherSnapshot = await api({ op: 'snapshot', sessionId: main.id });
  assert.deepEqual(otherSnapshot.snapshot.agySessions, []);
  const foreignResume = await invoke(main, 'agy_ask', {
    prompt: 'Continue a conversation owned by a different DSH session',
    conversationId: askRes.conversationId,
  });
  assert.equal(foreignResume.ok, false);
  assert.equal(agyTurnLog.length, 1);
  const ownResume = await invoke(normalAgent, 'agy_ask', {
    prompt: 'Continue the architecture discussion', conversationId: askRes.conversationId,
  });
  assert.equal(ownResume.ok, true);
  assert.equal(agyTurnLog.at(-1).conversationId, askRes.conversationId);

  // 2. Enable strict-review cluster, switch reviewer harness to agy via API
  await api({ op: 'enable', sessionId: main.id, templateId: 'async-strict-review' });
  await api({
    op: 'setRolePolicy',
    scope: 'session',
    sessionId: main.id,
    roleId: 'reviewer',
    patch: {
      harness: 'agy',
      agyMode: 'plan',
      modelPolicy: {
        mode: 'pinned',
        defaultModel: { provider: 'agy', model: 'claude-opus-5-5-high' },
        allowedModels: [{ provider: 'agy', model: 'claude-opus-5-5-high' }],
      },
    },
  });

  // Main and Plan in split topology should NOT see agy_ask (Plan uses cluster_spawn instead)
  assert.equal(registrations.get('agy_ask').when({ agent: main }), false);

  await invoke(main, 'cluster_send_plan', { content: 'Build and review feature' });
  await orchestrator._lastWake;
  assert.ok(planAgent);
  assert.equal(registrations.get('agy_ask').when({ agent: planAgent }), false);
  assert.match(roleSection.text({ agent: planAgent }), /Antigravity \(agy CLI\)/);

  // Pull initial instruction
  await invoke(planAgent, 'cluster_inbox_pull', {});

  // 3. Plan spawns built-in `agy` role (async) -> wait -> reuse (verifies --resume conversationId!)
  const spawnAgy = await invoke(planAgent, 'cluster_spawn', {
    role: 'agy',
    prompt: 'HOLD_UNTIL_RELEASE implement feature',
    label: 'agy-coder',
  });
  assert.equal(spawnAgy.ok, true);
  assert.equal(spawnAgy.harness, 'agy');
  assert.ok(spawnAgy.sessionId.startsWith('agy:'));

  // Wait until agyRunner registers active run
  await setImmediate();
  assert.equal(orchestrator.runtime.getHostStatus(spawnAgy.sessionId), 'running');

  const waitPromise = invoke(planAgent, 'cluster_wait', { nodeIds: [spawnAgy.nodeId], timeoutMs: 2000 });
  pendingTurns.get(spawnAgy.sessionId).resolve({
    ok: true,
    conversationId: 'agy-coder-conv-77',
    status: 'SUCCESS',
    response: 'Implemented feature cleanly',
    mode: 'accept-edits',
  });

  const waited = await waitPromise;
  assert.equal(waited.outcome, 'worker_finished');
  const pulled1 = await invoke(planAgent, 'cluster_inbox_pull', {});
  assert.ok(pulled1.messages.some((m) => m.type === 'worker_result' && m.result.nodeId === spawnAgy.nodeId));
  assert.equal(store.getCluster(main.id).nodes[spawnAgy.nodeId].agyConversationId, 'agy-coder-conv-77');

  // Warm reuse of the same agy node passes conversationId='agy-coder-conv-77' and wakes idle Plan
  planAgent.status = 'idle';
  const reused = await invoke(planAgent, 'cluster_reuse', {
    nodeId: spawnAgy.nodeId,
    prompt: 'Add edge-case guard',
  });
  assert.equal(reused.ok, true);
  await setImmediate();
  await setImmediate();
  const lastAgyCall = agyTurnLog[agyTurnLog.length - 1];
  assert.equal(lastAgyCall.conversationId, 'agy-coder-conv-77');
  assert.ok(messages.some((m) => m.target === planAgent.id && m.text.includes('外部 Antigravity 子代理已完成')));
  await invoke(planAgent, 'cluster_inbox_pull', {});

  // 4. Reviewer switched to harness=agy passes strict requireReview gate via REVIEW_PASSED: true
  planAgent.status = 'running';
  const spawnRev = await invoke(planAgent, 'cluster_spawn', {
    role: 'reviewer',
    prompt: 'Audit the feature changes',
  });
  assert.equal(spawnRev.ok, true);
  assert.equal(spawnRev.harness, 'agy');
  await setImmediate();
  await setImmediate();
  await invoke(planAgent, 'cluster_inbox_pull', {});

  const revNode = store.getCluster(main.id).nodes[spawnRev.nodeId];
  assert.equal(revNode.status, 'done');
  assert.equal(revNode.reviewPassed, true);

  const finalCp = await invoke(planAgent, 'cluster_checkpoint', {
    summary: 'Feature implemented and reviewed by Antigravity.',
    final: true,
  });
  assert.equal(finalCp.ok, true);
  assert.equal(finalCp.checkpoint.final, true);

  const feedbackRounds = [];
  agyChat.sendMessage = (options) => {
    feedbackRounds.push(options);
    return { promise: Promise.resolve() };
  };
  await api({ op: 'agyChatDispatch', sessionId: main.id, text: 'Wait for the user to choose A or B' });
  await orchestrator._lastWake;
  const notice = await invoke(planAgent, 'cluster_notify_main', { kind: 'needs_input', text: 'Should we use A or B?' });
  assert.equal(notice.notice.delivery, 'accepted');
  await setImmediate();
  assert.deepEqual(feedbackRounds, []);
});

test('/agy slash command supports direct chat, dispatch to DSH/cluster, and pre-step auto-translation', { timeout: 5000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-cluster-agy-cmd-'));
  const effects = [];
  t.after(() => {
    for (const dispose of effects.reverse()) {
      if (typeof dispose === 'function') dispose();
    }
    rmSync(home, { recursive: true, force: true });
  });

  const agents = new Map();
  const handlers = new Map();
  const commands = new Map();
  const routes = new Map();
  const followups = [];

  const rootDerivedHistory = [
    { role: 'user', content: [{ type: 'text', text: '之前让 DeepSeek 写的脚本一直报错' }] },
    { role: 'assistant', content: [{ type: 'text', text: '我修改了 scraper.py 第 42 行' }] },
  ];

  function addAgent(id, header = {}, derived = []) {
    const agent = {
      id,
      status: 'idle',
      session: { id, header, deriveMessages: () => [...derived] },
      inbox: { remove: () => true },
      async followup(msg) {
        followups.push({ agentId: id, msg });
      },
      ctx: { tools: { restrict: () => () => {} } },
    };
    agents.set(id, agent);
    return agent;
  }

  const rootAgent = addAgent('root-chat', { cwd: home }, rootDerivedHistory);
  const subAgent = addAgent('child-chat', { cwd: home, parentSession: 'root-chat', origin: 'subagent' });

  const calls = [];
  let shouldFailTranslate = false;
  let nextGateAction = 'EXECUTE';
  let toolGuard = null;
  const agyRunner = new AgyHarnessRunner({ binaryPath: 'mock-agy', defaultMode: 'accept-edits' });
  agyRunner.refreshCatalog = async () => null;
  agyRunner.runTurn = async (params) => {
    calls.push(params);
    if (shouldFailTranslate) throw new Error('temporary agy failure');
    const isTranslate = params.prompt.includes('外援架构师、思辨伙伴与意图把关人');
    const userPart = params.prompt.includes('【用户原始发言】\n')
      ? params.prompt.split('【用户原始发言】\n')[1]
      : '(延续讨论定案)';
    const response = isTranslate
      ? nextGateAction === 'DISCUSS'
        ? `ACTION: DISCUSS\n我反对直接这么改（${userPart}），请问你是否要保留旧数据？`
        : `ACTION: EXECUTE\nEXACT_SPEC_FOR: ${userPart}`
      : `DIRECT_AGY: ${params.prompt}`;
    return {
      ok: true,
      conversationId: params.conversationId || 'agy-bound-001',
      status: 'SUCCESS',
      response,
      mode: params.mode || 'accept-edits',
      model: params.model || 'gemini-4-neon-high',
      numTurns: params.conversationId ? 2 : 1,
    };
  };

  const subagents = {
    async startActivation(spec) {
      addAgent(spec.childId, { parentSession: spec.parent.id, origin: 'subagent', cwd: home });
      return { childId: spec.childId, result: new Promise(() => {}) };
    },
    async sendMessage() {
      return { messageId: 'msg-plan' };
    },
    interrupt() {},
  };

  const ctx = {
    get: (name) => (name === 'subagents' ? subagents : name === 'jobs' ? { list: () => [] } : undefined),
    on(name, listener) {
      if (!handlers.has(name)) handlers.set(name, new Set());
      handlers.get(name).add(listener);
      return () => handlers.get(name).delete(listener);
    },
    effect(factory) { effects.push(factory()); },
    agents: { list: () => [...agents.values()], get: (id) => agents.get(id) },
    systemPrompt: { section: () => () => {} },
    commands: { register: (def) => { commands.set(def.name, def); } },
    webServer: { register: (route) => routes.set(route.path, route) },
    tools: { guard: (fn) => { toolGuard = fn; return () => {}; }, view: () => ({ restrictableNames: new Set() }), register: () => () => {} },
  };

  const { store } = apply(ctx, { homeDir: home, dshHome: home, agyRunner, skipAgyProbe: true, disableAgyTools: false });
  const runCmd = (name, rawInput, agent = rootAgent) =>
    commands.get(name).handler({ commandId: 'cmd-1', agent, rawInput, attachments: [], signal: new AbortController().signal });
  const runPreStep = async (agent, messages, step = 1) => {
    const [listener] = [...(handlers.get('agent/pre-step') || [])];
    return listener({ agent, messages, step, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages }));
  };

  // 1. /agy <原话> is non-blocking (hands off to warm streaming chat immediately, never locks composer)
  const sentStreamCalls = [];
  const origSendMsg = agyRunner.spawnFn;
  agyRunner.spawnFn = (_bin, _args) => {
    const child = Object.assign(new EventEmitter(), {
      pid: 88001,
      killed: false,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      stdin: {
        write(raw) {
          const parsed = JSON.parse(String(raw).trim());
          sentStreamCalls.push(parsed.message.content);
          queueMicrotask(() => {
            child.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'init', conversation_id: 'agy-bound-001' })}\n`));
            child.stdout.emit(
              'data',
              Buffer.from(
                `${JSON.stringify({
                  event: 'result',
                  result: { conversation_id: 'agy-bound-001', status: 'SUCCESS', response: '先讨论，暂不下发', num_turns: sentStreamCalls.length },
                })}\n`
              )
            );
          });
        },
        end() {},
      },
      kill() {
        this.killed = true;
        queueMicrotask(() => this.emit('close', null, 'SIGTERM'));
      },
    });
    return child;
  };

  const direct1 = await runCmd('agy', '帮我看一下之前的会话有什么问题');
  assert.equal(direct1.kind, 'success');
  assert.match(direct1.text, /本输入框已立即释放/);
  await setImmediate();
  await setImmediate();
  assert.match(sentStreamCalls[0], /鼓励独立判断，不要盲从/);
  assert.match(sentStreamCalls[0], /不要去查 Antigravity 自己的 ConversationService/);
  assert.match(sentStreamCalls[0], /scraper\.py 第 42 行/);
  assert.equal(store.getSessionAgyConfig(rootAgent.id).conversationId, 'agy-bound-001');
  assert.equal(store.getSessionAgyConfig(rootAgent.id).syncedMessageCount, 2);

  // Turn 2 with no new DSH messages does NOT re-send the old 2 messages
  const direct2 = await runCmd('agy', '继续分析第二个模块');
  assert.equal(direct2.kind, 'success');
  await setImmediate();
  await setImmediate();
  assert.doesNotMatch(sentStreamCalls[1], /scraper\.py 第 42 行/);
  assert.match(sentStreamCalls[1], /继续分析第二个模块/);

  // Turn 3 after a new DSH message sends ONLY the new delta
  rootDerivedHistory.push({ role: 'assistant', content: [{ type: 'text', text: '刚跑测试还是超时了' }] });
  const direct3 = await runCmd('agy', '怎么看这个新超时？');
  assert.equal(direct3.kind, 'success');
  await setImmediate();
  await setImmediate();
  assert.match(sentStreamCalls[2], /刚跑测试还是超时了/);
  assert.doesNotMatch(sentStreamCalls[2], /scraper\.py 第 42 行/);
  assert.equal(store.getSessionAgyConfig(rootAgent.id).syncedMessageCount, 3);
  agyRunner.spawnFn = origSendMsg;

  // 2a. /agy dispatch pauses when AGY responds with ACTION: DISCUSS (pushback/questions)
  nextGateAction = 'DISCUSS';
  const pushbackRes = await runCmd('agy', 'dispatch 直接把数据库全删重写');
  assert.equal(pushbackRes.kind, 'success');
  assert.match(pushbackRes.text, /暂未派发给 DSH/);
  assert.match(pushbackRes.text, /我反对直接这么改/);
  assert.equal(followups.length, 0);

  // 2b. /agy go forces execution of the agreed plan after discussion
  nextGateAction = 'EXECUTE';
  const goRes = await runCmd('agy', 'go');
  assert.equal(goRes.kind, 'success');
  assert.equal(followups.length, 1);
  assert.equal(followups[0].msg.source.kind, 'dsh-cluster-agy-dispatch');
  assert.match(followups[0].msg.content[0].text, /EXACT_SPEC_FOR: \(延续讨论定案\)/);

  // 2c. /agy dispatch in normal DSH session executes when AGY approves (ACTION: EXECUTE)
  const dispNormal = await runCmd('agy', 'dispatch 把登录重试逻辑修好');
  assert.equal(dispNormal.kind, 'success');
  assert.equal(calls[calls.length - 1].mode, 'plan');
  assert.equal(followups.length, 2);
  assert.match(followups[1].msg.content[0].text, /EXACT_SPEC_FOR: 把登录重试逻辑修好/);

  // 3a. /agy translate on -> ACTION: DISCUSS locks ALL tools for this turn and relays pushback
  const toggleOn = await runCmd('agy', 'translate on');
  assert.equal(toggleOn.kind, 'success');
  assert.equal(store.getSessionAgyConfig(rootAgent.id).autoTranslate, true);

  nextGateAction = 'DISCUSS';
  const discussMsgs = [{ role: 'user', source: { kind: 'user' }, content: '直接删掉 state.json' }];
  await runPreStep(rootAgent, discussMsgs, 1);
  assert.match(discussMsgs[0].content, /Antigravity 外援大脑暂停执行/);
  assert.match(discussMsgs[0].content, /我反对直接这么改/);
  assert.ok(toolGuard({ agent: rootAgent, name: 'pwsh' }), 'all tools must be hard-blocked during DISCUSS turn');
  assert.ok(toolGuard({ agent: rootAgent, name: 'write' }), 'write tool must be hard-blocked during DISCUSS turn');

  // 3b. Next turn with ACTION: EXECUTE clears the lock, translates root human message & preserves attachments
  nextGateAction = 'EXECUTE';
  const msgs = [
    {
      role: 'user',
      source: { kind: 'user' },
      content: [
        { type: 'image', url: 'img://1' },
        { type: 'text', text: '把那个慢查询优化一下' },
      ],
    },
  ];
  const stepDecision = await runPreStep(rootAgent, msgs, 1);
  assert.equal(stepDecision.kind, 'enter');
  assert.equal(toolGuard({ agent: rootAgent, name: 'pwsh' }), undefined);
  assert.equal(msgs[0].content[0].type, 'image');
  assert.match(msgs[0].content[1].text, /Antigravity 外援大脑把关并转译的精确执行规格/);
  assert.match(msgs[0].content[1].text, /EXACT_SPEC_FOR: 把那个慢查询优化一下/);

  // Child subagent messages must NOT be auto-translated
  const prevCallCount = calls.length;
  const childMsgs = [{ role: 'user', source: { kind: 'user' }, content: 'subtask' }];
  await runPreStep(subAgent, childMsgs, 1);
  assert.equal(calls.length, prevCallCount);
  assert.equal(childMsgs[0].content, 'subtask');

  // Auto-translate fails open cleanly if agy throws
  shouldFailTranslate = true;
  const fallbackMsgs = [{ role: 'user', source: { kind: 'user' }, content: '保持原样' }];
  await runPreStep(rootAgent, fallbackMsgs, 1);
  assert.equal(fallbackMsgs[0].content, '保持原样');
  shouldFailTranslate = false;

  // 4. /agy dispatch in active split cluster sends straight to Plan inbox
  const onRes = await runCmd('cluster', 'on async-standard');
  assert.equal(onRes.kind, 'success');
  const dispCluster = await runCmd('agy', 'dispatch 重构缓存层');
  assert.equal(dispCluster.kind, 'success');
  assert.match(dispCluster.text, /Plan 收件箱/);
  assert.ok(store.getCluster(rootAgent.id).inbox.some((m) => m.content.includes('EXACT_SPEC_FOR: 重构缓存层')));

  // 5. /agy model, mode, reset & HTTP setSessionAgyConfig
  assert.equal((await runCmd('agy', 'model claude-opus-5-5-high')).kind, 'success');
  assert.equal(store.getSessionAgyConfig(rootAgent.id).model, 'claude-opus-5-5-high');
  assert.equal((await runCmd('agy', 'mode plan')).kind, 'success');
  assert.equal(store.getSessionAgyConfig(rootAgent.id).mode, 'plan');
  assert.equal((await runCmd('agy', 'reset')).kind, 'success');
  assert.equal(store.getSessionAgyConfig(rootAgent.id).conversationId, '');
});

test('AgyChatManager reuses warm stream-json process, streams text deltas over HTTP, aborts cleanly, and dispatches to DSH', { timeout: 5000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-cluster-agy-stream-'));
  const effects = [];
  t.after(() => {
    for (const dispose of effects.reverse()) {
      if (typeof dispose === 'function') dispose();
    }
    rmSync(home, { recursive: true, force: true });
  });

  const agents = new Map();
  const handlers = new Map();
  const routes = new Map();
  const followups = [];
  const dshHistory = [
    { role: 'user', content: [{ type: 'text', text: '之前脚本运行超时了' }] },
    { role: 'assistant', content: [{ type: 'text', text: '我改了 timeout=30' }] },
  ];
  let dshDeriveCalls = 0;

  const mainAgent = {
    id: 'stream-session-1',
    status: 'idle',
    session: { id: 'stream-session-1', header: { cwd: home }, deriveMessages: () => { dshDeriveCalls += 1; return [...dshHistory]; } },
    inbox: { remove: () => true },
    async followup(msg) {
      followups.push(msg);
    },
    ctx: { tools: { restrict: () => () => {} } },
  };
  agents.set(mainAgent.id, mainAgent);


  let spawnCount = 0;
  const stdinLines = [];
  const mockSpawn = (bin, args) => {
    spawnCount += 1;
    assert.ok(args.includes('--input-format'));
    assert.equal(args[args.indexOf('--input-format') + 1], 'stream-json');
    assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json');
    assert.equal(args.includes('--disable-slash-commands'), false);

    const child = Object.assign(new EventEmitter(), {
      pid: 77000 + spawnCount,
      killed: false,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      stdin: {
        write(raw) {
          const parsed = JSON.parse(String(raw).trim());
          stdinLines.push(parsed);
          const content = parsed.message.content;
          queueMicrotask(() => {
            child.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'init', conversation_id: 'warm-conv-42' })}\n`));
            const replyText = content.includes('指导它吧')
              ? '我先给它明确指令。\n```dsh-directive\n把重试上限改成 3 次并补单测\n```'
              : content.includes('DSH 执行结果自动回传验收')
              ? '验收通过，DeepSeek 这次改得很干净。'
              : '第一段，第二段';
            child.stdout.emit(
              'data',
              Buffer.from(
                `${JSON.stringify({
                  event: 'step_update',
                  step_update: { conversation_id: 'warm-conv-42', step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: replyText.slice(0, 3) },
                })}\n`
              )
            );
            if (content.includes('HOLD_ABORT')) return;
            child.stdout.emit(
              'data',
              Buffer.from(
                `${JSON.stringify({
                  event: 'step_update',
                  step_update: { conversation_id: 'warm-conv-42', step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: replyText.slice(3) },
                })}\n`
              )
            );
            child.stdout.emit(
              'data',
              Buffer.from(
                `${JSON.stringify({
                  event: 'result',
                  result: {
                    conversation_id: 'warm-conv-42',
                    status: 'SUCCESS',
                    response: replyText,
                    duration_seconds: 1.1,
                    num_turns: stdinLines.length,
                  },
                })}\n`
              )
            );
          });
        },
        end() {},
      },
      kill() {
        this.killed = true;
        queueMicrotask(() => this.emit('close', null, 'SIGTERM'));
      },
    });
    return child;
  };

  const agyRunner = new AgyHarnessRunner({ binaryPath: 'mock-agy', spawnFn: mockSpawn, defaultMode: 'accept-edits' });
  const ctx = {
    get: () => undefined,
    on(name, listener) {
      if (!handlers.has(name)) handlers.set(name, new Set());
      handlers.get(name).add(listener);
      return () => handlers.get(name).delete(listener);
    },
    effect(factory) { effects.push(factory()); },
    agents: { list: () => [...agents.values()], get: (id) => agents.get(id) },
    systemPrompt: { section: () => () => {} },
    commands: { register: () => () => {} },
    webServer: { register: (route) => routes.set(route.path, route) },
    tools: { guard: () => () => {}, view: () => ({ restrictableNames: new Set() }), register: () => () => {} },
  };

  apply(ctx, { homeDir: home, dshHome: home, agyRunner, skipAgyProbe: true, disableAgyTools: false });

  const callJsonApi = (body) => {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), {
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1' },
    });
    return new Promise((resolve) =>
      routes.get('/api/dsh-cluster').handler(req, {
        writeHead(status) { assert.equal(status, 200); },
        end(raw) { resolve(JSON.parse(raw)); },
      })
    );
  };

  const fastState = await callJsonApi({
    op: 'agyChatState', sessionId: mainAgent.id, includeDshMessageCount: false,
  });
  assert.equal(fastState.ok, true);
  assert.equal(Object.hasOwn(fastState.chat, 'totalDshMessages'), false);
  assert.equal(dshDeriveCalls, 0, 'fast chat state must not derive the full DSH history');
  const exactState = await callJsonApi({ op: 'agyChatState', sessionId: mainAgent.id });
  assert.equal(exactState.chat.totalDshMessages, dshHistory.length);
  assert.equal(dshDeriveCalls, 1, 'default chat state keeps exact count compatibility');

  const callStreamApi = (body) => {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), {
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1' },
    });
    const events = [];
    return new Promise((resolve) => {
      routes.get('/api/dsh-cluster/agy-chat').handler(req, {
        headersSent: false,
        writeHead(status) {
          this.headersSent = true;
          assert.equal(status, 200);
        },
        write(chunk) {
          for (const line of String(chunk).split('\n')) {
            if (line.trim()) events.push(JSON.parse(line));
          }
        },
        end() {
          resolve(events);
        },
      });
    });
  };

  // Turn 1: spawns warm process, syncs 2 DSH messages, streams deltas live
  const ev1 = await callStreamApi({ op: 'send', sessionId: mainAgent.id, text: '帮我分析一下超时原因' });
  assert.equal(spawnCount, 1);
  assert.equal(ev1.filter((e) => e.type === 'delta').map((e) => e.delta).join(''), '第一段，第二段');
  assert.equal(ev1[ev1.length - 1].type, 'done');
  assert.match(stdinLines[0].message.content, /之前脚本运行超时了/);
  assert.match(stdinLines[0].message.content, /\[自动指挥 DSH 协议（已开启）\]/);
  assert.match(stdinLines[0].message.content, /无法弹出审批框/);
  assert.match(stdinLines[0].message.content, /当前工作区目录之外的文件/);
  assert.ok(ev1[ev1.length - 1].totalSyncedChars > 0);

  // Turn 2: reuses the SAME warm child process (spawnCount stays 1!) with zero duplicate DSH history or protocol bloat
  const ev2 = await callStreamApi({ op: 'send', sessionId: mainAgent.id, text: '那怎么改最好？顺便解释 /compact。' });
  assert.equal(spawnCount, 1);
  assert.equal(ev2[ev2.length - 1].type, 'done');
  assert.match(stdinLines[1].message.content, /顺便解释 \/compact。/);
  assert.doesNotMatch(stdinLines[1].message.content, /之前脚本运行超时了/);
  assert.doesNotMatch(stdinLines[1].message.content, /\[自动指挥 DSH 协议/);
  assert.doesNotMatch(stdinLines[1].message.content, /无法弹出审批框/);

  // Turn 2b: Automatic bidirectional loop (AGY emits ```dsh-directive``` -> auto-dispatches to DSH -> DSH finishes -> auto-feedback to AGY!)
  const evAuto = await callStreamApi({ op: 'send', sessionId: mainAgent.id, text: '指导它吧' });
  const autoDone = evAuto.find((e) => e.type === 'done');
  assert.ok(autoDone.dispatchedToDsh?.auto);
  assert.equal(followups.length, 1);
  assert.match(followups[0].content[0].text, /把重试上限改成 3 次并补单测/);

  // Simulate DeepSeek finishing execution in DSH and transitioning to idle -> auto-feedback triggers AGY review!
  dshHistory.push({ role: 'assistant', content: [{ type: 'text', text: '我已按要求把重试上限改成 3 次，单测全过。' }] });
  for (const h of handlers.get('agent/status') || []) h({ agent: mainAgent, status: 'idle' });
  await setImmediate();
  await setImmediate();
  const afterFeedback = await callJsonApi({ op: 'agyChatState', sessionId: mainAgent.id });
  const lastFeedbackMsg = afterFeedback.chat.messages[afterFeedback.chat.messages.length - 1];
  assert.match(lastFeedbackMsg.text, /验收通过，DeepSeek 这次改得很干净/);
  assert.equal(followups.length, 1, 'review without dsh-directive stops loop cleanly');

  // Manual dispatch also works
  const disp = await callJsonApi({ op: 'agyChatDispatch', sessionId: mainAgent.id, text: '把重试上限改为 3 次并加退避' });
  assert.equal(disp.ok, true);
  assert.equal(disp.target, 'dsh_session');
  assert.equal(followups.length, 2);
  assert.match(followups[1].content[0].text, /把重试上限改为 3 次并加退避/);

  // Turn 3: mid-stream abort preserves already-streamed partial text
  const abortStreamPromise = callStreamApi({ op: 'send', sessionId: mainAgent.id, text: 'HOLD_ABORT long task' });
  await setImmediate();
  await setImmediate();
  const ab = await callJsonApi({ op: 'agyChatAbort', sessionId: mainAgent.id });
  assert.equal(ab.ok, true);
  assert.equal(ab.aborted, true);
  const ev3 = await abortStreamPromise;
  assert.ok(ev3.some((e) => e.type === 'aborted'));
  const st = await callJsonApi({ op: 'agyChatState', sessionId: mainAgent.id });
  const lastMsg = st.chat.messages[st.chat.messages.length - 1];
  assert.equal(lastMsg.status, 'aborted');
  assert.equal(lastMsg.text, '第一段');

  // Reset clears messages, conversation binding, and synced char counters
  const rst = await callJsonApi({ op: 'agyChatReset', sessionId: mainAgent.id });
  assert.equal(rst.ok, true);
  assert.equal(rst.chat.messages.length, 0);
  assert.equal(rst.chat.conversationId, '');
  assert.equal(rst.chat.totalSyncedChars, 0);
});

test('formatDshHistoryForAgy deduplicates AGY echo, compacts tool chatter while preserving tool errors, and honors mode budgets', () => {
  const sampleMessages = [
    {
      role: 'user',
      source: { kind: 'dsh-cluster-agy-dispatch' },
      content: [
        {
          type: 'text',
          text: '【Antigravity 外援大脑把关并转译的精确执行规格（请严格以此为准，禁止偏离或自行脑补）】\n超长重复指令正文'.repeat(20),
        },
      ],
    },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: '我先检查脚本并跑测试。' },
        { type: 'tool_use', name: 'read_file', input: { path: 'a.py' } },
        { type: 'tool_use', name: 'read_file', input: { path: 'b.py' } },
        { type: 'tool_use', name: 'run_command', input: { cmd: 'pytest' } },
      ],
    },
    {
      role: 'tool',
      toolName: 'read_file',
      content: 'line1\nline2\nnormal file contents '.repeat(20),
    },
    {
      role: 'tool',
      toolName: 'read_file',
      content: 'more normal file contents '.repeat(20),
    },
    {
      role: 'tool',
      toolName: 'run_command',
      isError: true,
      content: 'Traceback (most recent call last):\n  File "a.py", line 12\nValueError: bad dimension',
    },
    {
      role: 'assistant',
      content: [{ type: 'text', text: '已定位到 a.py 第 12 行 ValueError，修复完成。' }],
    },
  ];

  // Compact mode (default): folds AGY echo, aggregates tool calls, drops normal tool stdout, keeps error snippet
  const compact = formatDshHistoryForAgy(sampleMessages);
  assert.equal(compact.mode, 'compact');
  assert.equal(compact.echoSkippedCount, 1);
  assert.match(compact.text, /已略去刚才由 Antigravity 下发给 DSH 的指令/);
  assert.doesNotMatch(compact.text, /超长重复指令正文/);
  assert.match(compact.text, /read_file×2, run_command（1 次报错）/);
  assert.match(compact.text, /\[工具报错摘录\] run_command: Traceback/);
  assert.doesNotMatch(compact.text, /normal file contents/);
  assert.match(compact.text, /已定位到 a\.py 第 12 行 ValueError/);
  assert.equal(compact.chars, compact.text.length);

  // Detailed mode: still folds AGY echo, but includes tool details
  const detailed = formatDshHistoryForAgy(sampleMessages, { includeTools: true });
  assert.equal(detailed.mode, 'detailed');
  assert.equal(detailed.echoSkippedCount, 1);
  assert.doesNotMatch(detailed.text, /超长重复指令正文/);
  assert.match(detailed.text, /normal file contents/);
  assert.ok(detailed.chars > compact.chars);

  // Default budgets: compact caps around 6K, detailed allows up to 14K
  const manyMsgs = Array.from({ length: 12 }, (_, idx) => ({
    role: idx % 2 === 0 ? 'user' : 'assistant',
    content: `第${idx}条消息：${'测'.repeat(1200)}`,
  }));
  const compactBudgeted = formatDshHistoryForAgy(manyMsgs);
  const detailedBudgeted = formatDshHistoryForAgy(manyMsgs, { includeTools: true });
  assert.ok(compactBudgeted.chars <= 6200, `compact chars ${compactBudgeted.chars} should stay near 6K budget`);
  assert.ok(detailedBudgeted.chars > 8000 && detailedBudgeted.chars <= 14200);
  assert.ok(compactBudgeted.omittedCount > detailedBudgeted.omittedCount);
});

test('supervisor mode compacts in place and preserves the workflow across manual and automatic checkpoints', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-cluster-agy-supervisor-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const routes = new Map();
  const handlers = new Map();
  const followups = [];
  const dshHistory = [
    { role: 'user', content: [{ type: 'text', text: '帮我持续监工训练 v7 LoRA，红线：不要改原图' }] },
  ];
  const mainAgent = {
    id: 'main-sup-1',
    status: 'idle',
    session: {
      id: 'main-sup-1',
      header: { cwd: home, agentPreset: 'standard' },
      deriveMessages: () => dshHistory,
    },
    followup: async (msg) => {
      followups.push(msg);
      dshHistory.push(msg);
      return { ok: true };
    },
  };

  let spawnCount = 0;
  const stdinPrompts = [];
  let nextReplyScript = () => ({ text: 'ok', tokens: 12000 });
  let compactHasCheckpoint = true;
  let holdCompact = false;

  const agyRunner = new AgyHarnessRunner({
    binaryPath: 'mock-agy',
    promptDir: join(home, 'agy-prompts'),
    spawnFn: () => {
      spawnCount += 1;
      const convId = `agy-sup-conv-${spawnCount}`;
      const child = Object.assign(new EventEmitter(), {
        pid: 93000 + spawnCount,
        killed: false,
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        stdin: {
          write(raw) {
            const parsed = JSON.parse(String(raw).trim());
            const content = parsed.message.content;
            stdinPrompts.push({ spawnCount, convId, content });
            const compactCommand = content === '/compact';
            if (compactCommand && holdCompact) return;
            const reply = compactCommand ? { text: '', tokens: 32000 } : nextReplyScript(content, stdinPrompts.length);
            queueMicrotask(() => {
              child.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'init', conversation_id: convId })}\n`));
              child.stdout.emit(
                'data',
                Buffer.from(
                  `${JSON.stringify({
                    event: 'step_update',
                    step_update: {
                      conversation_id: convId,
                      step_index: 1,
                      state: 'DONE',
                      step_type: compactCommand && compactHasCheckpoint ? 'checkpoint' : 'agent_response',
                      text_delta: reply.text,
                      usage: {
                        input_tokens: Math.min(4000, reply.tokens),
                        cache_read_tokens: Math.max(0, reply.tokens - 4000),
                        output_tokens: 300,
                      },
                    },
                  })}\n`
                )
              );
              child.stdout.emit(
                'data',
                Buffer.from(
                  `${JSON.stringify({
                    event: 'result',
                    result: {
                      conversation_id: convId,
                      status: 'SUCCESS',
                      response: reply.text,
                      num_turns: stdinPrompts.length,
                      usage: {
                        input_tokens: Math.min(4000, reply.tokens),
                        cache_read_tokens: Math.max(0, reply.tokens - 4000),
                        output_tokens: 300,
                      },
                    },
                  })}\n`
                )
              );
            });
          },
          end() {},
        },
        kill() {
          this.killed = true;
          queueMicrotask(() => this.emit('close', null, 'SIGTERM'));
        },
      });
      return child;
    },
  });
  agyRunner.catalog = {
    available: true,
    checkedAt: new Date().toISOString(),
    version: '1.5.27',
    binaryPath: 'mock-agy',
    models: [{ id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)', reasoningEfforts: ['high'] }],
    error: null,
  };

  const ctx = {
    logger: { info() {}, warn() {} },
    effect: (fn) => fn(),
    on: (ev, fn) => {
      if (!handlers.has(ev)) handlers.set(ev, new Set());
      handlers.get(ev).add(fn);
      return () => handlers.get(ev).delete(fn);
    },
    get: () => null,
    agents: { list: () => [mainAgent], get: (id) => (id === mainAgent.id ? mainAgent : null) },
    systemPrompt: { section: () => () => {} },
    commands: { register: () => () => {} },
    webServer: { register: (route) => routes.set(route.path, route) },
    tools: { guard: () => () => {}, view: () => ({ restrictableNames: new Set() }), register: () => () => {} },
  };

  apply(ctx, { homeDir: home, dshHome: home, agyRunner, skipAgyProbe: true, disableAgyTools: false });

  const callJsonApi = async (body) => {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), {
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1' },
    });
    let payload = '';
    await routes.get('/api/dsh-cluster').handler(req, {
      writeHead() {},
      end(chunk) {
        payload = String(chunk || '');
      },
    });
    return JSON.parse(payload);
  };

  const callStreamApi = (body) => {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), {
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1' },
    });
    const events = [];
    return new Promise((resolve) => {
      routes.get('/api/dsh-cluster/agy-chat').handler(req, {
        headersSent: false,
        writeHead() {
          this.headersSent = true;
        },
        write(chunk) {
          for (const line of String(chunk).split('\n')) {
            if (line.trim()) events.push(JSON.parse(line));
          }
        },
        end() {
          resolve(events);
        },
      });
    });
  };

  // Configure unlimited auto rounds (0) and auto-compact threshold 150K
  const cfgRes = await callJsonApi({
    op: 'setSessionAgyConfig',
    sessionId: mainAgent.id,
    patch: { maxAutoRounds: 0, autoCompactTokens: 150000 },
  });
  assert.equal(cfgRes.sessionAgyConfig.maxAutoRounds, 0);
  assert.equal(cfgRes.sessionAgyConfig.autoCompactTokens, 150000);

  // Round 1: AGY tracks usage = 165K tokens (> 150K threshold!) and dispatches step 1 to DSH
  nextReplyScript = () => ({
    text: '先让 DSH 跑第一步清洗。\n```dsh-directive\n执行第一步：清洗 train7 标签\n```',
    tokens: 165000,
  });
  const ev1 = await callStreamApi({ op: 'send', sessionId: mainAgent.id, text: '开始全程监工' });
  const done1 = ev1.find((e) => e.type === 'done');
  assert.equal(done1.lastContextTokens, 165000);
  assert.equal(followups.length, 1);

  // The threshold triggers a native checkpoint before feedback on the same conversation.
  nextReplyScript = () => ({
    text: '第一步验收通过，继续第二步。\n```dsh-directive\n执行第二步：验证样本对齐\n```',
    tokens: 18000,
  });
  dshHistory.push({ role: 'assistant', content: [{ type: 'text', text: '第一步清洗完毕，共 180 张，未改原图。' }] });
  for (const h of handlers.get('agent/status') || []) h({ agent: mainAgent, status: 'idle' });
  await setImmediate();
  await setImmediate();
  await setImmediate();
  await setImmediate();

  assert.equal(spawnCount, 1);
  assert.equal(stdinPrompts[1].content, '/compact');
  const stAfterAutoCompact = await callJsonApi({ op: 'agyChatState', sessionId: mainAgent.id });
  assert.equal(stAfterAutoCompact.chat.conversationId, done1.conversationId);
  assert.equal(stAfterAutoCompact.chat.compactCount, 1);
  assert.equal(stAfterAutoCompact.chat.lastContextTokens, 18000);
  assert.equal(stAfterAutoCompact.chat.hasPendingHandover, false);
  assert.ok(stAfterAutoCompact.chat.messages.some((m) => m.kind === 'compact' && m.beforeTokens === 165000));
  assert.doesNotMatch(stdinPrompts[2].content, /\[监工上下文交接单/);
  assert.doesNotMatch(stdinPrompts[2].content, /帮我持续监工训练 v7 LoRA/, 'old synced DSH messages must NOT be re-sent after compaction');
  assert.equal(followups.length, 2);

  // Duplicate directive guard: if next feedback emits the EXACT same directive twice in a row, guard stops auto-dispatch!
  nextReplyScript = () => ({
    text: '再跑一次吧。\n```dsh-directive\n执行第二步：验证样本对齐\n```',
    tokens: 21000,
  });
  dshHistory.push({ role: 'assistant', content: [{ type: 'text', text: '第二步结果没变化。' }] });
  for (const h of handlers.get('agent/status') || []) h({ agent: mainAgent, status: 'idle' });
  await setImmediate();
  await setImmediate();
  await setImmediate();

  assert.equal(followups.length, 2, 'duplicate directive guard must stop loop without dispatching again');
  const stGuard = await callJsonApi({ op: 'agyChatState', sessionId: mainAgent.id });
  const guardMsg = stGuard.chat.messages[stGuard.chat.messages.length - 1];
  assert.equal(guardMsg.dispatchedToDsh?.target, 'guard');

  // A manually entered /compact uses the same native command and keeps the visible history.
  const compactEvents = await callStreamApi({ op: 'send', sessionId: mainAgent.id, text: ' /compact ' });
  const compactDone = compactEvents.find((e) => e.type === 'done');
  assert.equal(compactDone.compacted, true);
  assert.equal(compactDone.compactCount, 2);
  assert.equal(compactDone.conversationId, done1.conversationId);
  assert.equal(compactDone.lastContextTokens, 0);
  const stManualCompact = await callJsonApi({ op: 'agyChatState', sessionId: mainAgent.id });
  assert.ok(stManualCompact.chat.messages.length >= 6, 'manual compaction must preserve visible chat history');
  assert.equal(stManualCompact.chat.conversationId, done1.conversationId);
  assert.equal(stManualCompact.chat.hasPendingHandover, false);
  assert.equal(stManualCompact.chat.warmProcessAlive, true);

  compactHasCheckpoint = false;
  const missingCheckpoint = await callStreamApi({ op: 'compact', sessionId: mainAgent.id });
  assert.match(missingCheckpoint.at(-1).error, /未|没有收到/);
  const afterFailure = await callJsonApi({ op: 'agyChatState', sessionId: mainAgent.id });
  assert.equal(afterFailure.chat.conversationId, done1.conversationId);
  assert.equal(afterFailure.chat.compactCount, 2);

  holdCompact = true;
  const stoppingCompact = callStreamApi({ op: 'compact', sessionId: mainAgent.id });
  await setImmediate();
  const stopped = await callJsonApi({ op: 'agyChatAbort', sessionId: mainAgent.id });
  assert.equal(stopped.aborted, true);
  const stoppedEvents = await stoppingCompact;
  assert.equal(stoppedEvents.at(-1).type, 'aborted');
  assert.equal(stoppedEvents.at(-1).message.kind, 'compact');
  const afterStop = await callJsonApi({ op: 'agyChatState', sessionId: mainAgent.id });
  assert.equal(afterStop.chat.conversationId, done1.conversationId);
  assert.equal(afterStop.chat.compactCount, 2);
});

test('forked DSH sessions detect source AGY (parentSession and isSeeded fingerprint), support adopt/branch/dismiss, and align sync cursor', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-agy-fork-'));
  const effects = [];
  t.after(() => {
    for (const d of effects.reverse()) d?.();
    rmSync(home, { recursive: true, force: true });
  });

  const routes = new Map();
  const agents = new Map();
  const sharedCwd = process.cwd();
  const baseMsgs = [
    { role: 'user', content: [{ type: 'text', text: '训练触手识别 YOLO 模型并筛查坏图' }] },
    { role: 'assistant', content: [{ type: 'text', text: '收到，已开始筛查 train7。' }] },
    { role: 'user', content: [{ type: 'text', text: '注意不要改动原图目录' }] },
  ];
  const srcMsgs = [
    ...baseMsgs,
    { role: 'assistant', content: [{ type: 'text', text: '已完成第 4 条：清洗 180 张样本。' }] },
    { role: 'user', content: [{ type: 'text', text: '继续跑验证集' }] },
  ];
  const forkAdoptMsgs = [...baseMsgs]; // forked earlier at msg #3 (before src's #4 and #5!)
  const forkBranchMsgs = [...baseMsgs];
  const siblingFreshMsgs = [{ role: 'user', content: [{ type: 'text', text: '全新不相关任务' }] }];

  const makeAgent = (id, header, messages) => {
    const ag = {
      id,
      status: 'idle',
      session: { id, header, deriveMessages: () => messages },
    };
    agents.set(id, ag);
    return ag;
  };

  makeAgent('session-src-111111', { cwd: sharedCwd, isSeeded: false, delegationDepth: 0 }, srcMsgs);
  // DSH 0.2.2-rc.5 fork: isSeeded=true, NO parentSession!
  makeAgent('session-fork-adopt-222222', { cwd: sharedCwd, isSeeded: true, delegationDepth: 0 }, forkAdoptMsgs);
  // Explicit parentSession fork (older DSH style)
  makeAgent(
    'session-fork-branch-333333',
    { cwd: sharedCwd, isSeeded: true, parentSession: 'session-src-111111', delegationDepth: 0 },
    forkBranchMsgs
  );
  // Non-forked fresh session in the same workspace (should see manual inheritCandidates, NOT auto forkContext)
  makeAgent('session-fresh-444444', { cwd: sharedCwd, isSeeded: false, delegationDepth: 0 }, siblingFreshMsgs);

  const stdinPrompts = [];
  let spawnCount = 0;
  const fakeSpawn = () => {
    spawnCount += 1;
    const convId = `agy-fork-conv-${spawnCount}`;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => {
      if (!child.killed) {
        child.killed = true;
        process.nextTick(() => child.emit('close', 0));
      }
    };
    child.stdin = {
      end() {},
      write(raw) {
        const parsed = JSON.parse(String(raw).trim());
        stdinPrompts.push({ convId, content: parsed?.message?.content || '' });
        process.nextTick(() => {
          child.stdout.emit('data', `${JSON.stringify({ event: 'init', conversation_id: convId })}\n`);
          const text = `AGY(${convId}) 收到，已继续监工。`;
          child.stdout.emit(
            'data',
            `${JSON.stringify({
              event: 'step_update',
              step_update: { conversation_id: convId, step_type: 'planner_response', text_delta: text, usage: { input_tokens: 12000, cache_read_tokens: 3000 } },
            })}\n`
          );
          child.stdout.emit(
            'data',
            `${JSON.stringify({
              event: 'result',
              result: {
                conversation_id: convId,
                response: text,
                status: 'SUCCESS',
                num_turns: 1,
                usage: { input_tokens: 12000, cache_read_tokens: 3000 },
              },
            })}\n`
          );
        });
      },
    };
    return child;
  };

  const runner = new AgyHarnessRunner({ binaryPath: 'fake-agy', spawnFn: fakeSpawn });
  runner.catalog = {
    available: true,
    checkedAt: new Date().toISOString(),
    version: '1.5.27',
    binaryPath: 'fake-agy',
    models: [{ id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)', reasoningEfforts: ['high'] }],
    error: null,
  };

  const ctx = {
    effect: (fn) => {
      const cleanup = fn();
      if (typeof cleanup === 'function') effects.push(cleanup);
      return cleanup;
    },
    on: () => () => {},
    get: (name) => (name === 'sessions' ? { get: (id) => agents.get(id)?.session } : null),
    agents: { get: (id) => agents.get(id), list: () => [...agents.values()] },
    tools: { register: () => () => {}, guard: () => () => {}, view: () => ({ restrictableNames: [] }) },
    commands: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    subagents: {},
    webServer: {
      register: (route) => {
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    },
  };

  apply(ctx, { homeDir: home, agyRunner: runner, skipAgyProbe: true, disableAgyTools: false });

  const callJsonApi = async (body) => {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), {
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1' },
    });
    let payload = '';
    await routes.get('/api/dsh-cluster').handler(req, {
      writeHead() {},
      end(chunk) {
        payload = String(chunk || '');
      },
    });
    return JSON.parse(payload);
  };

  const callStreamApi = (body) => {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), {
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1' },
    });
    const events = [];
    return new Promise((resolve) => {
      routes.get('/api/dsh-cluster/agy-chat').handler(req, {
        headersSent: false,
        writeHead() {
          this.headersSent = true;
        },
        write(chunk) {
          for (const line of String(chunk).split('\n')) {
            if (line.trim()) events.push(JSON.parse(line));
          }
        },
        end() {
          resolve(events);
        },
      });
    });
  };

  // 1. Establish AGY conversation on source session (syncs all 5 srcMsgs)
  const evSrc = await callStreamApi({ op: 'send', sessionId: 'session-src-111111', text: '盯紧 train7 筛图标准' });
  const srcDone = evSrc.find((e) => e.type === 'done');
  assert.equal(srcDone.conversationId, 'agy-fork-conv-1');
  assert.equal(srcDone.syncedMessageCount, 5);

  // 2. DSH 0.2.2-rc.5 fork (isSeeded=true, NO parentSession) detects source via fingerprint!
  const stForkAdopt = await callJsonApi({ op: 'agyChatState', sessionId: 'session-fork-adopt-222222' });
  assert.equal(stForkAdopt.chat.forkContext?.sourceSessionId, 'session-src-111111');
  assert.equal(stForkAdopt.chat.forkContext?.matchReason, 'fingerprint');
  assert.equal(stForkAdopt.chat.inheritCandidates.length, 1);

  // 3. Explicit parentSession fork detects source via 'parent'
  const stForkBranch = await callJsonApi({ op: 'agyChatState', sessionId: 'session-fork-branch-333333' });
  assert.equal(stForkBranch.chat.forkContext?.sourceSessionId, 'session-src-111111');
  assert.equal(stForkBranch.chat.forkContext?.matchReason, 'parent');

  // 4. Fresh non-fork session in same workspace does NOT trigger auto forkContext, but sees manual inheritCandidates
  const stFresh = await callJsonApi({ op: 'agyChatState', sessionId: 'session-fresh-444444' });
  assert.equal(stFresh.chat.forkContext, null);
  assert.equal(stFresh.chat.inheritCandidates.length, 1);
  assert.equal(stFresh.chat.inheritCandidates[0].sessionId, 'session-src-111111');

  // 5. Branch mode keeps source untouched and seeds independent handover on fork-branch
  const branchRes = await callJsonApi({
    op: 'agyChatInherit',
    sessionId: 'session-fork-branch-333333',
    fromSessionId: 'session-src-111111',
    mode: 'branch',
  });
  assert.equal(branchRes.ok, true);
  assert.equal(branchRes.mode, 'branch');
  assert.equal(branchRes.chat.conversationId, '');
  assert.equal(branchRes.chat.inheritedFrom, 'session-src-111111');
  assert.equal(branchRes.chat.hasPendingHandover, true);
  assert.equal(branchRes.chat.syncedMessageCount, 3, 'syncedMessageCount must clamp to fork length (3 < 5)');
  assert.equal(branchRes.chat.messages.length, 1);
  assert.equal(branchRes.chat.messages[0].kind, 'inherit');
  assert.equal(branchRes.chat.messages[0].inheritMode, 'branch');

  // Source must STILL have its original conversationId untouched after branch!
  const stSrcAfterBranch = await callJsonApi({ op: 'agyChatState', sessionId: 'session-src-111111' });
  assert.equal(stSrcAfterBranch.chat.conversationId, 'agy-fork-conv-1');
  assert.equal(stSrcAfterBranch.chat.transferredTo, '');

  // First turn on branched fork injects handover and spawns a brand new conversationId
  forkBranchMsgs.push({ role: 'user', content: [{ type: 'text', text: '新分支第4条消息' }] });
  const evBranch = await callStreamApi({
    op: 'send',
    sessionId: 'session-fork-branch-333333',
    text: '按新分支方案跑一下',
  });
  const branchDone = evBranch.find((e) => e.type === 'done');
  assert.equal(branchDone.conversationId, 'agy-fork-conv-2');
  assert.match(stdinPrompts.at(-1).content, /监工上下文交接单/);
  assert.match(stdinPrompts.at(-1).content, /新分支第4条消息/);
  assert.doesNotMatch(stdinPrompts.at(-1).content, /注意不要改动原图目录/, 'already-synced prefix before fork must not be re-dumped');

  // 6. Adopt mode takes over source conversationId, clamps sync cursor to 3, and unbinds source to prevent cross-talk
  const adoptRes = await callJsonApi({
    op: 'agyChatInherit',
    sessionId: 'session-fork-adopt-222222',
    fromSessionId: 'session-src-111111',
    mode: 'adopt',
  });
  assert.equal(adoptRes.ok, true);
  assert.equal(adoptRes.mode, 'adopt');
  assert.equal(adoptRes.chat.conversationId, 'agy-fork-conv-1');
  assert.equal(adoptRes.chat.inheritedFrom, 'session-src-111111');
  assert.equal(adoptRes.chat.syncedMessageCount, 3, 'adopt must clamp syncedMessageCount to fork message count (3)');
  assert.ok(adoptRes.chat.messages.some((m) => m.kind === 'inherit' && m.inheritMode === 'adopt'));

  const stSrcAfterAdopt = await callJsonApi({ op: 'agyChatState', sessionId: 'session-src-111111' });
  assert.equal(stSrcAfterAdopt.chat.conversationId, '');
  assert.equal(stSrcAfterAdopt.chat.transferredTo, 'session-fork-adopt-222222');
  assert.ok(stSrcAfterAdopt.chat.messages.length >= 2, 'source keeps readable chat history after transfer');

  // 7. Dismissing fork banner suppresses auto forkContext while preserving manual candidates
  makeAgent('session-fork-dismiss-555555', { cwd: sharedCwd, isSeeded: true, delegationDepth: 0 }, [...baseMsgs]);
  const beforeDismiss = await callJsonApi({ op: 'agyChatState', sessionId: 'session-fork-dismiss-555555' });
  assert.ok(beforeDismiss.chat.forkContext, 'dismiss candidate should detect forkContext initially');
  const dismissed = await callJsonApi({ op: 'agyChatDismissFork', sessionId: 'session-fork-dismiss-555555' });
  assert.equal(dismissed.chat.forkOfferDismissed, true);
  assert.equal(dismissed.chat.forkContext, null);
  assert.ok(dismissed.chat.inheritCandidates.length >= 1, 'manual picker remains available after dismissing banner');
});

test('Antigravity traceless rewind removes turns, restores draft, rolls back DSH sync cursor, and rebuilds a clean conversation', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-agy-rewind-'));
  const effects = [];
  t.after(() => {
    for (const d of effects.reverse()) d?.();
    rmSync(home, { recursive: true, force: true });
  });

  const routes = new Map();
  const dshHistory = [
    { role: 'user', content: [{ type: 'text', text: 'DSH 初始需求：清理数据集' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'DSH 已扫描 100 张图片。' }] },
  ];
  const mainAgent = {
    id: 'session-rewind-1',
    status: 'idle',
    session: {
      id: 'session-rewind-1',
      header: { cwd: process.cwd(), isSeeded: false, delegationDepth: 0 },
      deriveMessages: () => dshHistory,
    },
  };

  const stdinPrompts = [];
  let spawnCount = 0;
  let killedCount = 0;
  const fakeSpawn = () => {
    spawnCount += 1;
    const convId = `agy-rewind-conv-${spawnCount}`;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => {
      if (!child.killed) {
        child.killed = true;
        killedCount += 1;
        process.nextTick(() => child.emit('close', 0));
      }
    };
    child.stdin = {
      end() {},
      write(raw) {
        const parsed = JSON.parse(String(raw).trim());
        const content = parsed?.message?.content || '';
        stdinPrompts.push({ convId, content });
        process.nextTick(() => {
          child.stdout.emit('data', `${JSON.stringify({ event: 'init', conversation_id: convId })}\n`);
          const reply = content.includes('错误路线')
            ? '糟糕建议_SHOULD_BE_ERASED'
            : `回复(${convId}#${stdinPrompts.length})`;
          child.stdout.emit(
            'data',
            `${JSON.stringify({
              event: 'step_update',
              step_update: {
                conversation_id: convId,
                step_type: 'planner_response',
                text_delta: reply,
                usage: { input_tokens: 9000, cache_read_tokens: 1000 },
              },
            })}\n`
          );
          child.stdout.emit(
            'data',
            `${JSON.stringify({
              event: 'result',
              result: {
                conversation_id: convId,
                response: reply,
                status: 'SUCCESS',
                num_turns: stdinPrompts.length,
                usage: { input_tokens: 9000, cache_read_tokens: 1000 },
              },
            })}\n`
          );
        });
      },
    };
    return child;
  };

  const runner = new AgyHarnessRunner({ binaryPath: 'fake-agy', spawnFn: fakeSpawn });
  runner.catalog = {
    available: true,
    checkedAt: new Date().toISOString(),
    version: '1.5.27',
    binaryPath: 'fake-agy',
    models: [],
    error: null,
  };

  const ctx = {
    effect: (fn) => {
      const cleanup = fn();
      if (typeof cleanup === 'function') effects.push(cleanup);
      return cleanup;
    },
    on: () => () => {},
    get: (name) => (name === 'sessions' ? { get: (id) => (id === mainAgent.id ? mainAgent.session : null) } : null),
    agents: { get: (id) => (id === mainAgent.id ? mainAgent : null), list: () => [mainAgent] },
    tools: { register: () => () => {}, guard: () => () => {}, view: () => ({ restrictableNames: [] }) },
    commands: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    subagents: {},
    webServer: {
      register: (route) => {
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    },
  };

  apply(ctx, { homeDir: home, agyRunner: runner, skipAgyProbe: true, disableAgyTools: false });

  const callJsonApi = async (body) => {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), {
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1' },
    });
    let payload = '';
    await routes.get('/api/dsh-cluster').handler(req, {
      writeHead() {},
      end(chunk) {
        payload = String(chunk || '');
      },
    });
    return JSON.parse(payload);
  };

  const callStreamApi = (body) => {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), {
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1' },
    });
    const events = [];
    return new Promise((resolve) => {
      routes.get('/api/dsh-cluster/agy-chat').handler(req, {
        headersSent: false,
        writeHead() {
          this.headersSent = true;
        },
        write(chunk) {
          for (const line of String(chunk).split('\n')) {
            if (line.trim()) events.push(JSON.parse(line));
          }
        },
        end() {
          resolve(events);
        },
      });
    });
  };

  // Turn 1 (syncs 2 DSH messages)
  const ev1 = await callStreamApi({ op: 'send', sessionId: mainAgent.id, text: '第一轮：确定保留原图规则' });
  const done1 = ev1.find((e) => e.type === 'done');
  assert.equal(done1.conversationId, 'agy-rewind-conv-1');
  assert.equal(done1.syncedMessageCount, 2);

  // Turn 2 (DSH adds 1 msg -> syncs 3)
  dshHistory.push({ role: 'assistant', content: [{ type: 'text', text: 'DSH 第3条：备份目录已创建。' }] });
  const ev2 = await callStreamApi({ op: 'send', sessionId: mainAgent.id, text: '第二轮：确认备份无误' });
  assert.equal(ev2.find((e) => e.type === 'done').syncedMessageCount, 3);

  // Turn 3 (bad turn; DSH adds 2 msgs -> syncs 5)
  dshHistory.push(
    { role: 'user', content: [{ type: 'text', text: 'DSH 第4条：测试参数 A' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'DSH 第5条：参数 A 跑完了' }] }
  );
  const ev3 = await callStreamApi({ op: 'send', sessionId: mainAgent.id, text: '第三轮：试试错误路线' });
  assert.equal(ev3.find((e) => e.type === 'done').syncedMessageCount, 5);
  assert.equal(spawnCount, 1);

  // Rewind 1 turn: erases Turn 3, kills warm child, resets conversationId, rolls syncedMessageCount back to 3
  const rw1 = await callJsonApi({ op: 'agyChatRewind', sessionId: mainAgent.id, turns: 1 });
  assert.equal(rw1.ok, true);
  assert.equal(rw1.removedCount, 2);
  assert.equal(rw1.restoredDraft, '第三轮：试试错误路线');
  assert.equal(rw1.wasAutoFeedback, false);
  assert.equal(rw1.syncedMessageCount, 3);
  assert.equal(rw1.chat.conversationId, '');
  assert.equal(rw1.chat.hasPendingHandover, true);
  assert.equal(rw1.chat.messages.length, 4, 'only Turn 1 + Turn 2 remain');
  assert.equal(killedCount, 1, 'old warm agy process must be terminated');

  // Next message starts a clean new conversation with pre-rewind handover + re-synced DSH msgs #4-#5 and ZERO trace of Turn 3
  const ev3Retry = await callStreamApi({ op: 'send', sessionId: mainAgent.id, text: '第三轮重来：走稳妥方案' });
  const done3Retry = ev3Retry.find((e) => e.type === 'done');
  assert.equal(spawnCount, 2, 'must spawn a brand-new clean agy process');
  assert.equal(done3Retry.conversationId, 'agy-rewind-conv-2');
  const retryPrompt = stdinPrompts.at(-1).content;
  assert.match(retryPrompt, /无痕回退后的上下文交接单/);
  assert.match(retryPrompt, /第一轮：确定保留原图规则/);
  assert.match(retryPrompt, /第二轮：确认备份无误/);
  assert.match(retryPrompt, /DSH 第4条：测试参数 A/, 'DSH messages after rolled-back cursor must be synced cleanly');
  assert.doesNotMatch(retryPrompt, /错误路线/, 'rewound user message must not leak into clean session');
  assert.doesNotMatch(retryPrompt, /糟糕建议_SHOULD_BE_ERASED/, 'rewound assistant reply must not leak into clean session');

  // Rewind all the way back to Turn 1 by toMessageId -> clean slate with 0 messages and no pending handover
  const firstUserMsgId = rw1.chat.messages[0].id;
  const rwAll = await callJsonApi({ op: 'agyChatRewind', sessionId: mainAgent.id, toMessageId: firstUserMsgId });
  assert.equal(rwAll.ok, true);
  assert.equal(rwAll.restoredDraft, '第一轮：确定保留原图规则');
  assert.equal(rwAll.syncedMessageCount, 0);
  assert.equal(rwAll.chat.messages.length, 0);
  assert.equal(rwAll.chat.conversationId, '');
  assert.equal(rwAll.chat.hasPendingHandover, false);

  // Rewinding again when empty returns an error cleanly
  const rwEmpty = await callJsonApi({ op: 'agyChatRewind', sessionId: mainAgent.id, turns: 1 });
  assert.equal(rwEmpty.ok, false);
  assert.match(rwEmpty.error, /没有可回退/);
});
