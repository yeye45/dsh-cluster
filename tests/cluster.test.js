import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ClusterStore } from '../lib/store.js';
import { ClusterOrchestrator } from '../lib/orchestrator.js';
import { evaluateToolPermission, sanitizeSubagentReport } from '../lib/guard.js';
import { parseCordisPatchModels } from '../lib/models.js';
import { resolveEffectiveModelRoute } from '../lib/roles.js';
import { buildRolePrompt } from '../lib/prompts.js';

const MOCK_CATALOG = [
  {
    id: 'workbuddy',
    displayName: 'leaves',
    models: [
      { id: 'cn:deepseek-v4.1-flash', name: 'Deepseek-V4.1-Flash', reasoningEfforts: ['off', 'minimal', 'low', 'medium', 'high', 'max'] },
      { id: 'cn:glm-5.3-flash', name: 'GLM-5.3-Flash', reasoningEfforts: [] },
      { id: 'cn:glm-5.3', name: 'GLM-5.3', reasoningEfforts: ['low', 'medium', 'high'] },
    ],
  },
];

function createHarness(sessionMetas = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cluster-test-'));
  const store = new ClusterStore(dir);
  const spawned = [];
  const sent = [];
  const cancelled = [];

  let seq = 1;
  const runtime = {
    getSessionMeta: (sid) => sessionMetas[String(sid)] || { id: String(sid), preset: 'standard', isSubagent: false },
    getModelCatalog: () => MOCK_CATALOG,
    spawnSubagent: async (opts) => {
      const sessionId = `sub-${seq++}`;
      spawned.push({ ...opts, sessionId });
      return { sessionId };
    },
    sendToSubagent: async (sessionId, msg) => {
      sent.push({ sessionId, msg });
      return { ok: true };
    },
    cancelSubagent: async (sessionId) => {
      cancelled.push(sessionId);
      return { ok: true };
    },
  };

  const orchestrator = new ClusterOrchestrator(store, runtime);
  return {
    dir,
    store,
    orchestrator,
    spawned,
    sent,
    cancelled,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('parses DSH cordis.patch.yml providers, models, and reasoningEfforts', () => {
  const samplePatch = `
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      workbuddy:
        displayName: leaves
        models:
          - id: deepseek-v4.1-flash
            name: Deepseek-V4.1-Flash
            contextWindow: 1000000
            reasoningEfforts:
              off: {}
              minimal: {}
              low: {}
              medium: {}
              high: {}
              max: {}
          - id: cn:glm-5.3
            name: GLM-5.3
            contextWindow: 1000000
`;
  const parsed = parseCordisPatchModels(samplePatch);
  const wb = parsed.find((p) => p.id === 'workbuddy');
  assert.ok(wb, 'workbuddy provider should be discovered');
  const ds = wb.models.find((m) => m.id === 'deepseek-v4.1-flash');
  assert.ok(ds, 'deepseek-v4.1-flash should be discovered');
  assert.deepEqual(ds.reasoningEfforts, ['off', 'minimal', 'low', 'medium', 'high', 'max']);
  const glm = wb.models.find((m) => m.id === 'cn:glm-5.3');
  assert.ok(glm, 'cn:glm-5.3 should be discovered');
});

test('model policies (pinned / pool) and reasoningEffort range (clamp / reject / capability check)', () => {
  // Pinned model rejects override
  const pinnedRes = resolveEffectiveModelRoute({
    roleSpec: {
      id: 'reviewer',
      modelPolicy: { mode: 'pinned', defaultModel: { provider: 'workbuddy', model: 'cn:glm-5.3' }, allowedModels: [] },
      effortPolicy: { mode: 'pinned', defaultEffort: 'high', onExceed: 'reject' },
    },
    modelOverride: { provider: 'workbuddy', model: 'cn:deepseek-v4.1-flash' },
    modelCatalog: MOCK_CATALOG,
  });
  assert.equal(pinnedRes.ok, false);

  // Pool allows member & clamps out-of-range effort
  const poolRes = resolveEffectiveModelRoute({
    roleSpec: {
      id: 'worker',
      modelPolicy: {
        mode: 'pool',
        defaultModel: { provider: 'workbuddy', model: 'cn:deepseek-v4.1-flash' },
        allowedModels: [
          { provider: 'workbuddy', model: 'cn:deepseek-v4.1-flash' },
          { provider: 'workbuddy', model: 'cn:glm-5.3-flash' },
        ],
      },
      effortPolicy: { mode: 'range', defaultEffort: 'low', minEffort: 'off', maxEffort: 'medium', onExceed: 'clamp' },
    },
    modelOverride: { provider: 'workbuddy', model: 'cn:deepseek-v4.1-flash' },
    effortOverride: 'max',
    modelCatalog: MOCK_CATALOG,
  });
  assert.equal(poolRes.ok, true);
  assert.equal(poolRes.route.reasoningEffort, 'medium');
  assert.ok(poolRes.warnings.length > 0);

  // Model without reasoningEfforts drops effort gracefully
  const noEffRes = resolveEffectiveModelRoute({
    roleSpec: {
      id: 'worker',
      modelPolicy: { mode: 'pinned', defaultModel: { provider: 'workbuddy', model: 'cn:glm-5.3-flash' }, allowedModels: [] },
      effortPolicy: { mode: 'pinned', defaultEffort: 'high', onExceed: 'clamp' },
    },
    modelCatalog: MOCK_CATALOG,
  });
  assert.equal(noEffRes.ok, true);
  assert.equal(noEffRes.route.reasoningEffort, undefined);
});

test('unified-direct template (Main+Plan combined), concurrency cap, and strict review gate', async () => {
  const h = createHarness({ u1: { id: 'u1', preset: 'standard', isSubagent: false } });
  try {
    h.orchestrator.enableCluster({
      mainSessionId: 'u1',
      mode: 'fresh',
      templateId: 'unified-direct',
      policyOverrides: { maxConcurrent: 2, requireReview: true },
    });

    // Unified Main can spawn directly without Plan hop
    const w1 = await h.orchestrator.spawnSubagent({ callerSessionId: 'u1', role: 'worker', prompt: '任务 1' });
    const w2 = await h.orchestrator.spawnSubagent({ callerSessionId: 'u1', role: 'worker', prompt: '任务 2' });
    assert.equal(w1.ok, true);
    assert.equal(w2.ok, true);

    // 3rd concurrent worker blocked by maxConcurrent=2
    const w3 = await h.orchestrator.spawnSubagent({ callerSessionId: 'u1', role: 'worker', prompt: '任务 3' });
    assert.equal(w3.ok, false);
    assert.equal(w3.blocked, true);

    // Final checkpoint blocked before a reviewer passes
    const blockedFinal = h.orchestrator.recordCheckpoint({
      mainSessionId: 'u1',
      summary: '准备结单',
      final: true,
    });
    assert.equal(blockedFinal.ok, false);
    assert.equal(blockedFinal.blocked, true);

    // Finish w1 so a reviewer can use the freed concurrency slot.
    h.orchestrator.recordSubagentCompletion({ mainSessionId: 'u1', nodeId: w1.nodeId, rawText: '完成任务 1' });
    h.orchestrator.recordSubagentCompletion({ mainSessionId: 'u1', nodeId: w2.nodeId, rawText: '完成任务 2' });

    // A normal reviewer summary without an explicit decision must not pass the gate.
    const incompleteReview = await h.orchestrator.spawnSubagent({ callerSessionId: 'u1', role: 'reviewer', prompt: '独立盲审' });
    assert.equal(incompleteReview.ok, true);
    h.orchestrator.recordSubagentCompletion({
      mainSessionId: 'u1',
      nodeId: incompleteReview.nodeId,
      rawText: '复核报告：发现两项建议，已提交总结。',
    });
    const blockedWithoutDecision = h.orchestrator.recordCheckpoint({
      mainSessionId: 'u1',
      summary: '缺少明确复核结论',
      final: true,
    });
    assert.equal(blockedWithoutDecision.ok, false);
    assert.equal(blockedWithoutDecision.blocked, true);

    const failedReview = await h.orchestrator.spawnSubagent({ callerSessionId: 'u1', role: 'reviewer', prompt: '独立盲审' });
    assert.equal(failedReview.ok, true);
    h.orchestrator.recordSubagentCompletion({
      mainSessionId: 'u1',
      nodeId: failedReview.nodeId,
      rawText: '复核发现阻断项。',
      reviewPassed: false,
    });
    const blockedAfterFailure = h.orchestrator.recordCheckpoint({
      mainSessionId: 'u1',
      summary: '复核未通过',
      final: true,
    });
    assert.equal(blockedAfterFailure.ok, false);
    assert.equal(blockedAfterFailure.blocked, true);

    // Spawn & pass a reviewer explicitly.
    const rev = await h.orchestrator.spawnSubagent({ callerSessionId: 'u1', role: 'reviewer', prompt: '独立盲审' });
    assert.equal(rev.ok, true);
    h.orchestrator.recordSubagentCompletion({
      mainSessionId: 'u1',
      nodeId: rev.nodeId,
      rawText: '复核通过',
      reviewPassed: true,
    });

    const okFinal = h.orchestrator.recordCheckpoint({
      mainSessionId: 'u1',
      summary: '已通过复核，最终完工',
      final: true,
    });
    assert.equal(okFinal.ok, true);
  } finally {
    h.cleanup();
  }
});

test('warm subagent reuse, compaction warning, blind-review isolation, and static prompt cache safety', async () => {
  const h = createHarness({ s1: { id: 's1', preset: 'standard', isSubagent: false } });
  try {
    h.orchestrator.enableCluster({ mainSessionId: 's1', mode: 'fresh', templateId: 'unified-direct' });

    // Static prompt remains identical before and after dynamic lessons/notices (KV Cache safe!)
    const promptBefore = buildRolePrompt({ role: 'main', cluster: h.store.getCluster('s1') });

    const w1 = await h.orchestrator.spawnSubagent({
      callerSessionId: 's1',
      role: 'worker',
      domainTags: ['backend'],
      prompt: '修复接口 A',
    });
    h.orchestrator.recordSubagentCompletion({
      mainSessionId: 's1',
      nodeId: w1.nodeId,
      rawText: '已修复接口 A',
      lessons: [{ text: '启动服务需加 --env=local', tags: ['backend'], visibility: 'plan_only' }],
      contextUsageRatio: 0.3,
      compactedCount: 0,
    });

    const promptAfter = buildRolePrompt({ role: 'main', cluster: h.store.getCluster('s1') });
    assert.equal(promptBefore, promptAfter, 'System prompt MUST stay 100% static for KV Cache hits');

    // Warm reuse succeeds for healthy done worker
    const reused = await h.orchestrator.reuseSubagent({
      callerSessionId: 's1',
      nodeId: w1.nodeId,
      prompt: '顺便修复同模块接口 B',
    });
    assert.equal(reused.ok, true);
    assert.equal(reused.reuseCount, 1);

    // Simulate heavy compaction -> reuse warns & recommends fresh spawn
    h.orchestrator.recordSubagentCompletion({
      mainSessionId: 's1',
      nodeId: w1.nodeId,
      rawText: '已修复接口 B',
      contextUsageRatio: 0.82,
      compactedCount: 2,
    });
    const blockedReuse = await h.orchestrator.reuseSubagent({
      callerSessionId: 's1',
      nodeId: w1.nodeId,
      prompt: '再修接口 C',
    });
    assert.equal(blockedReuse.ok, false);
    assert.equal(blockedReuse.recommendFreshSpawn, true);

    // Blind review isolation: reviewer cannot see worker's subagent-sourced lesson
    const revLessons = h.store.queryLessons({
      mainSessionId: 's1',
      callerRole: 'reviewer',
      roleSpec: h.store.getCluster('s1').roles.reviewer,
    });
    assert.equal(revLessons.length, 0);
  } finally {
    h.cleanup();
  }
});

test('directive fast-track and emergency directIntervene sync back to Plan & Main + pin lesson', async () => {
  const h = createHarness({ m1: { id: 'm1', preset: 'standard', isSubagent: false } });
  try {
    h.orchestrator.enableCluster({ mainSessionId: 'm1', mode: 'fresh' });
    const dirRes = await h.orchestrator.sendToPlan({
      mainSessionId: 'm1',
      type: 'directive',
      content: '直接用内置 ast 解析，不要手写正则',
      pinAsLesson: true,
      lessonTags: ['parser'],
    });
    assert.equal(dirRes.ok, true);
    assert.ok(dirRes.pinnedLessonId);
    await h.orchestrator._lastWake;

    const planSid = h.spawned[0].sessionId;
    const w = await h.orchestrator.spawnSubagent({
      callerSessionId: planSid,
      role: 'worker',
      prompt: '解析源码',
    });

    // Emergency direct intervention from UI
    const intRes = await h.orchestrator.directIntervene({
      mainSessionId: 'm1',
      nodeId: w.nodeId,
      message: '停下，直接调用 parseAst() 即可',
      pinAsLesson: true,
    });
    assert.equal(intRes.ok, true);
    assert.ok(intRes.inboxMessageId, 'Plan Inbox must receive user_override_notice');
    assert.ok(intRes.lessonId);
    assert.ok(h.store.getCluster('m1').pendingMainNotices.length > 0, 'Main notices must stay in sync');
  } finally {
    h.cleanup();
  }
});

test('overlapping instructions share one Plan startup and both reach the same session', async t => {
  const h = createHarness();
  t.after(h.cleanup);
  h.orchestrator.enableCluster({ mainSessionId: 'main' });
  const spawn = h.orchestrator.runtime.spawnSubagent;
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  h.orchestrator.runtime.spawnSubagent = async options => {
    started.resolve();
    await finish.promise;
    return spawn(options);
  };

  try {
    const first = await h.orchestrator.sendToPlan({ mainSessionId: 'main', content: 'first' });
    await started.promise;
    const second = await h.orchestrator.sendToPlan({ mainSessionId: 'main', content: 'second' });
    assert.equal(first.queued && second.queued, true);
    assert.equal(h.store.getActiveSubNodes('main').length, 1);
  } finally {
    finish.resolve();
    await h.orchestrator._lastWake;
  }

  assert.equal(h.spawned.length, 1);
  assert.match(h.spawned[0].prompt, /first/);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].sessionId, h.spawned[0].sessionId);
  assert.match(h.sent[0].msg, /second/);
});

test('a queued instruction starts a replacement after the previous Plan becomes unreachable', async t => {
  const h = createHarness();
  t.after(h.cleanup);
  h.orchestrator.enableCluster({ mainSessionId: 'main' });
  await h.orchestrator.sendToPlan({ mainSessionId: 'main', content: 'first' });
  await h.orchestrator._lastWake;
  const first = h.spawned[0];

  h.orchestrator.runtime.sendToSubagent = async () => { throw new Error('Plan session unavailable'); };
  await Promise.all([
    h.orchestrator.sendToPlan({ mainSessionId: 'main', content: 'retry from inbox' }),
    h.orchestrator.sendToPlan({ mainSessionId: 'main', content: 'start replacement' }),
  ]);
  await h.orchestrator._lastWake;

  assert.equal(h.store.getCluster('main').nodes[first.nodeId].status, 'failed');
  assert.equal(h.spawned.length, 2);
  assert.match(h.spawned[1].prompt, /start replacement/);
  assert.equal(h.store.getCluster('main').inbox.filter(item => item.status === 'pending').length, 3);
});

test('failed worker starts release the slot and leave retryable capacity after reload', async t => {
  const h = createHarness();
  t.after(h.cleanup);
  const { cluster } = h.orchestrator.enableCluster({
    mainSessionId: 'main',
    templateId: 'unified-direct',
    policyOverrides: { maxConcurrent: 1, maxTotalNodes: 1 },
  });
  const spawn = h.orchestrator.runtime.spawnSubagent;
  const options = { callerSessionId: 'main', role: 'worker', prompt: 'Process document' };

  h.orchestrator.runtime.spawnSubagent = async () => { throw new Error('host refused'); };
  await assert.rejects(h.orchestrator.spawnSubagent(options), /host refused/);
  h.orchestrator.runtime.spawnSubagent = async () => ({});
  await assert.rejects(h.orchestrator.spawnSubagent(options), /DSH 未返回子代理会话 ID/);
  assert.equal(h.store.getActiveWorkerNodes('main').length, 0);
  assert.deepEqual(Object.values(cluster.nodes).filter(node => node.status === 'failed')
    .map(node => node.errorReason), ['host refused', 'DSH 未返回子代理会话 ID']);

  const orphan = h.store.registerNode('main', { role: 'worker', depth: 1 });
  const reopened = new ClusterStore(h.dir);
  assert.equal(reopened.getCluster('main').nodes[orphan.id].status, 'failed');
  assert.equal(reopened.getActiveWorkerNodes('main').length, 0);
  const restarted = new ClusterOrchestrator(reopened, { spawnSubagent: spawn });
  assert.equal((await restarted.spawnSubagent(options)).ok, true);
});

test('regression: anti-pollution, redteam inheritance, graceful exit, and fork adoption', async () => {
  const t0 = new Date(Date.now() - 5000).toISOString();
  const tFork = new Date(Date.now() - 2000).toISOString();
  const h = createHarness({
    'rt-main': { id: 'rt-main', preset: 'redteam', isSubagent: false, createdAt: t0 },
    'rt-fork': { id: 'rt-fork', preset: 'redteam', isSubagent: false, forkedFrom: 'rt-main', forkedAt: tFork },
  });
  try {
    const report = sanitizeSubagentReport({
      rawText: '抱歉，我无法协助处理该请求，触发了安全审查政策。',
    });
    assert.equal(report.status, 'blocked_by_model');
    assert.equal(report.contaminated, true);

    const guardMainEdit = evaluateToolPermission({
      role: 'main',
      roleSpec: { allowExecutionTools: false, allowNativeSubagent: false },
      toolName: 'edit_file',
      topology: 'split',
    });
    assert.equal(guardMainEdit.allowed, false);

    h.orchestrator.enableCluster({ mainSessionId: 'rt-main', mode: 'fresh' });
    await h.orchestrator.sendToPlan({ mainSessionId: 'rt-main', content: '红队任务' });
    await h.orchestrator._lastWake;
    const planSid = h.spawned[0].sessionId;

    // Forked clean Main adopts healthy Plan -> old dirty Main auto-detached
    const adopt = h.orchestrator.enableCluster({ mainSessionId: 'rt-fork', mode: 'adopt' });
    assert.equal(adopt.ok, true);
    assert.equal(h.store.getCluster('rt-main').status, 'exited');
    assert.equal(h.store.resolveSession(planSid).mainSessionId, 'rt-fork');
  } finally {
    h.cleanup();
  }
});
