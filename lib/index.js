import { randomUUID } from 'node:crypto';
import { ClusterStore } from './store.js';
import { ClusterOrchestrator } from './orchestrator.js';
import {
  buildExitHandoffMessage,
  buildRolePrompt,
  filterClusterPromptAssembly,
  summarizeExtensionToolGroups,
} from './prompts.js';
import { evaluateToolPermission } from './guard.js';
import { createClusterTools } from './tools.js';
import { registerClusterApi } from './api.js';
import { discoverLocalModelCatalog } from './models.js';

export const name = 'dsh-cluster';
export const inject = ['systemPrompt', 'tools', 'commands', 'agents', 'subagents', 'webServer'];

const SECTION_NAME = 'dsh-cluster-role';
// Place right after deployment:persona-prefix (0) and before policy/tool sections (500+).
const SECTION_ORDER = 100;

function softService(ctx, serviceName) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(serviceName) : null;
  } catch {
    return null;
  }
}

function activeRole(store, agent) {
  const resolved = store.resolveSession(agent?.session?.id ?? agent?.id);
  return resolved && ['active', 'draining'].includes(resolved.cluster.status) ? resolved : null;
}

function toolDenial(resolved, name) {
  if (!resolved) return undefined;
  const permission = evaluateToolPermission({
    role: resolved.role,
    roleSpec: resolved.cluster.roles?.[resolved.role],
    toolName: name,
    topology: resolved.cluster.policy?.topology,
  });
  return permission.allowed ? undefined : permission.reason;
}

function installToolPolicy(ctx, store) {
  ctx.effect(() => {
    const masks = new Map();
    const clear = agent => {
      masks.get(agent)?.dispose();
      masks.delete(agent);
    };
    const sync = agent => {
      const resolved = activeRole(store, agent);
      const names = ctx.tools.view?.(agent)?.restrictableNames;
      if (!resolved || !names || typeof agent.ctx?.tools?.restrict !== 'function') {
        clear(agent);
        return;
      }
      // DSH reserves the programmatic transport; guard the invocation and its underlying tools.
      const deny = [...names].filter(name => name !== 'run_code' && toolDenial(resolved, name)).sort();
      const key = deny.join('\n');
      if (masks.get(agent)?.key === key) return;
      clear(agent);
      if (deny.length) masks.set(agent, { key, dispose: agent.ctx.tools.restrict({ deny }) });
    };
    const guard = ctx.tools.guard(({ agent, name }) => toolDenial(activeRole(store, agent), name));
    const created = ctx.on('agent/created', ({ agent }) => sync(agent), { global: true });
    const disposed = ctx.on('agent/disposed', ({ agent }) => clear(agent), { global: true });
    const syncLive = () => {
      for (const agent of ctx.agents.list?.() || []) sync(agent);
    };
    const stop = store.onChange(syncLive);
    syncLive();
    return () => {
      stop();
      created();
      disposed();
      guard();
      for (const agent of masks.keys()) clear(agent);
    };
  });
}

function buildDshRuntimeAdapter(ctx, store, options) {
  let cachedCatalog = null;
  let catalogLoadedAt = 0;

  return {
    getHostStatus(sessionId) {
      return ctx.agents.get(sessionId)?.status;
    },

    getActiveJobs(sessionId) {
      return softService(ctx, 'jobs')?.list?.(sessionId).filter(job =>
        job.owner === sessionId && ['running', 'stopping'].includes(job.status)) || [];
    },

    getModelCatalog() {
      const now = Date.now();
      if (cachedCatalog && now - catalogLoadedAt < 15000) return cachedCatalog;
      cachedCatalog = discoverLocalModelCatalog({
        dshHome: options?.dshHome,
        profile: options?.profile || 'desktop',
      });
      catalogLoadedAt = now;
      return cachedCatalog;
    },

    getSessionMeta(sessionId) {
      const sid = String(sessionId || '');
      const agent = ctx.agents?.get?.(sid);
      const sessions = softService(ctx, 'sessions');
      const session =
        agent?.session ||
        sessions?.get?.(sid) ||
        sessions?.list?.()?.find?.((s) => String(s?.id) === sid);
      const header = session?.header || {};
      return {
        id: sid,
        preset: header.agentPreset || 'standard',
        isSubagent: header.origin === 'subagent' || Number(header.delegationDepth || 0) > 0,
        parentSession: header.parentSession || null,
        forkedFrom: header.forkedFrom || header.sourceSession || header.parentSession || null,
        forkedAt: header.createdAt || null,
      };
    },

    async spawnSubagent({ parentSessionId, preset, role, nodeId, model, prompt, onReserve, onComplete }) {
      const subagents = softService(ctx, 'subagents');
      if (!subagents) throw new Error('DSH subagents 服务当前不可用');

      const parentAgent = ctx.agents?.get?.(String(parentSessionId));
      if (!parentAgent) {
        throw new Error(`找不到活跃的父 Agent（${parentSessionId}），请先确保父会话处于打开状态`);
      }

      const spec = {
        provider: 'spawn',
        label: `cluster:${role}`,
        name: `${role}-${String(nodeId || '').slice(-4)}`,
        parent: parentAgent,
        prompt: [{ type: 'text', text: String(prompt || '') }],
        signal: new AbortController().signal,
        delivery: role === 'plan' ? 'caller' : 'parent',
      };
      if (preset && preset !== 'standard') {
        spec.agentPreset = preset;
      }
      if (model && (model.provider || model.model || model.reasoningEffort)) {
        spec.agentOptions = {
          ...(model.provider ? { provider: model.provider } : {}),
          ...(model.model ? { model: model.model } : {}),
          ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
        };
      }

      if (typeof subagents.startActivation === 'function') {
        spec.childId = randomUUID();
        onReserve?.(spec.childId);
        const activation = await subagents.startActivation(spec);
        const childSessionId = String(
          activation?.childSessionId || activation?.sessionId || activation?.childId || activation?.id || ''
        );
        if (onComplete && activation?.result) {
          void activation.result.then(
            result => onComplete({
              text: result.output?.filter(block => block.type === 'text').map(block => block.text).join('\n'),
              error: result.stopReason === 'completed' ? null : (result.diagnostic || result.stopReason),
            }),
            error => onComplete({ error: error?.message || String(error) })
          ).catch(error => ctx.logger?.warn?.(`dsh-cluster could not record activation result: ${error.message}`));
        }
        return { sessionId: childSessionId, name: activation?.name };
      }

      // Fallback for older/custom DSH builds
      if (typeof subagents.start === 'function') {
        const handle = await subagents.start({ ...spec, parentSessionId: String(parentSessionId), backgroundMode: 'continuable' });
        return { sessionId: String(handle?.sessionId || handle?.id || '') };
      }

      throw new Error('当前 DSH subagents 服务未暴露 startActivation() 接口');
    },

    async sendToSubagent(targetSessionId, message, senderSessionId = null, signal = new AbortController().signal) {
      const subagents = softService(ctx, 'subagents');
      const targetId = String(targetSessionId);
      const resolved = store.resolveSession(targetId);
      const senderId = senderSessionId || resolved?.mainSessionId || '';
      const senderAgent = senderId ? ctx.agents?.get?.(String(senderId)) : null;

      if (subagents && typeof subagents.sendMessage === 'function' && senderAgent) {
        const receipt = await subagents.sendMessage(senderAgent, targetId, [{ type: 'text', text: String(message || '') }], { signal });
        return { ok: true, ...receipt };
      }
      if (senderSessionId) {
        throw new Error('DSH 无法从当前 Plan 向 Main 投递代理消息');
      }
      if (subagents && typeof subagents.prompt === 'function') {
        await subagents.prompt({ childSessionId: targetId, delivery: 'queue', prompt: [{ type: 'text', text: String(message || '') }] });
        return { ok: true };
      }
      const agent = ctx.agents?.get?.(targetId);
      if (agent && typeof agent.send === 'function') {
        await agent.send(String(message || ''));
        return { ok: true };
      }
      throw new Error(`无法向后台代理 ${targetId} 发送消息`);
    },

    async cancelSubagent(targetSessionId) {
      const subagents = softService(ctx, 'subagents');
      const targetId = String(targetSessionId);
      const resolved = store.resolveSession(targetId);
      const callerAgent = resolved?.mainSessionId ? ctx.agents?.get?.(resolved.mainSessionId) : null;

      if (subagents && typeof subagents.interrupt === 'function') {
        subagents.interrupt(
          targetId,
          callerAgent ? { kind: 'ancestor', agent: callerAgent } : { kind: 'user' }
        );
        return { ok: true };
      }
      const agent = ctx.agents?.get?.(targetId);
      if (agent && typeof agent.abort === 'function') {
        await agent.abort();
        return { ok: true };
      }
      return { ok: false };
    },

    onClusterStateChanged() {
      // Static systemPrompt.section() resolves dynamically per agent on each step; nothing to dispose/re-register.
    },
  };
}

export function apply(ctx, options = {}) {
  const store = new ClusterStore(options?.homeDir);
  const runtime = buildDshRuntimeAdapter(ctx, store, options);
  const orchestrator = new ClusterOrchestrator(store, runtime);
  const quietPlanWakes = new WeakSet();
  const wakingPlans = new Set();
  const nudgedPlanCycles = new Set();
  const fallbackNotifiedCycles = new Set();

  const isPlanSettlement = (agent, message) => {
    if (message?.source?.kind !== 'subagent-settled') return false;
    const recipient = store.resolveSession(agent?.session?.id ?? agent?.id);
    const sender = store.resolveSession(message.source.senderSessionId);
    return recipient?.role === 'main' && sender?.role === 'plan' && sender.cluster === recipient.cluster;
  };

  // DSH restores cold children with parent delivery even if they were started with caller delivery.
  ctx.effect(() => ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (!isPlanSettlement(agent, message)) return;
    const idle = agent.status === 'idle';
    if (agent.inbox?.remove?.(message.id) && idle) quietPlanWakes.add(agent);
  }, { global: true }));

  // 1. Register cache-friendly static system prompt section using REAL DSH 0.2.2-rc.5 API: ctx.systemPrompt.section()
  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.effect(() =>
      ctx.systemPrompt.section({
        name: SECTION_NAME,
        order: SECTION_ORDER,
        text: (context) => {
          try {
            const agent = context?.agent;
            const sid = String(agent?.session?.id ?? agent?.id ?? '');
            if (!sid) return '';
            const resolved = store.resolveSession(sid);
            if (!resolved || !['active', 'draining'].includes(resolved.cluster.status)) return '';
            const workerExtensionTools =
              resolved.role === 'plan'
                ? summarizeExtensionToolGroups(
                    [...(ctx.tools.view?.(agent)?.restrictableNames || [])].filter((toolName) =>
                      evaluateToolPermission({
                        role: 'worker',
                        roleSpec: resolved.cluster.roles?.worker,
                        toolName,
                        topology: resolved.cluster.policy?.topology,
                      }).allowed
                    )
                  )
                : [];
            return buildRolePrompt({
              role: resolved.role,
              cluster: resolved.cluster,
              workerExtensionTools,
            });
          } catch {
            return '';
          }
        },
      })
    );
  }

  // 1b. Strip DSH core built-in tool prompt sections/contexts whose tools are denied for the active cluster role.
  // Third-party plugin sections and custom presets are intentionally left untouched.
  ctx.effect(() =>
    ctx.on(
      'system-prompt/assemble',
      async (assembly, context, next) => {
        const assembled = typeof next === 'function' ? await next() : assembly;
        try {
          const resolved = activeRole(store, context?.agent);
          if (!resolved) return assembled;
          return filterClusterPromptAssembly(assembled, resolved);
        } catch {
          return assembled;
        }
      },
      { global: true }
    )
  );

  // The host claims user input before resolving tools and assembling the first prompt.
  // A composer draft may have been created before the user armed the toggle.
  ctx.effect(() => {
    return ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
      const armed = store.state.armedNextSession;
      if (!armed || turn !== 1 || message?.role !== 'user' || message.source?.kind !== 'user') return;
      const sid = agent?.session?.id ?? agent?.id;
      const header = agent?.session?.header || {};
      if (!sid || header.origin === 'subagent' || Number(header.delegationDepth || 0) > 0 ||
          header.parentSession || store.resolveSession(sid)) return;

      orchestrator.enableCluster({ mainSessionId: sid, mode: 'fresh', templateId: armed.templateId });
      store.consumeArmedNextSession();
    }, { global: true });
  });

  // 3. Track compaction events on cluster nodes so cluster_reuse has real compaction counts
  ctx.effect(() => {
    const offCompact = ctx.on(
      'compaction/after',
      (payload) => {
        try {
          const sid = String(payload?.agent?.session?.id ?? payload?.session?.id ?? '');
          const resolved = store.resolveSession(sid);
          if (resolved && resolved.node) {
            store.updateNode(resolved.mainSessionId, resolved.node.id, {
              compactedCount: Number(resolved.node.compactedCount || 0) + 1,
            });
          }
        } catch {
          // ignore
        }
      },
      { global: true }
    );
    return () => {
      try {
        if (typeof offCompact === 'function') offCompact();
      } catch {
        // ignore
      }
    };
  });

  // Tool selection already ran before agent/pre-step. Install policy at the registry.
  installToolPolicy(ctx, store);

  // Native completion also covers resumed workers, workers that end without cluster_report,
  // and a Plan that finishes its turn with plain text instead of calling cluster_checkpoint(final=true).
  ctx.effect(() => ctx.on('subagent/end', ({ id, stopReason, lastAssistantMessage }) => {
    const resolved = activeRole(store, { id });
    if (!resolved?.node || resolved.role === 'main') return;
    const { cluster, mainSessionId, node } = resolved;

    if (resolved.role === 'plan') {
      if (stopReason !== 'completed' || node.id !== cluster.planNodeId || !node.sessionId) return;
      if (!Array.isArray(cluster.inbox) || cluster.inbox.length === 0) return;

      const hasActiveWorkers = Object.values(cluster.nodes).some(
        n => !['main', 'plan'].includes(n.role) &&
          (['running', 'waiting'].includes(n.status) || Boolean(n.sessionId && runtime.getHostStatus(n.sessionId) === 'running'))
      );
      if (hasActiveWorkers) return;

      const parseTs = v => (typeof v === 'number' ? v : (v ? Date.parse(v) || 0 : 0));
      const latestInboxTs = Math.max(0, ...cluster.inbox.map(item => parseTs(item.createdAt)));
      const latestReportTs = Math.max(
        0,
        ...(cluster.checkpoints || []).map(cp => parseTs(cp.createdAt)),
        ...(cluster.pendingMainNotices || []).map(notice => parseTs(notice.createdAt))
      );
      if (latestReportTs >= latestInboxTs) return;

      const lastInboxId = cluster.inbox[cluster.inbox.length - 1]?.id || '';
      const cycleKey = `${mainSessionId}:${node.id}:${lastInboxId}:${cluster.inbox.length}`;
      const rawText = (lastAssistantMessage || [])
        .filter(block => block?.type === 'text' && block.text)
        .map(block => block.text)
        .join('\n')
        .trim();

      const notifyFallback = () => {
        if (!rawText || fallbackNotifiedCycles.has(cycleKey)) return;
        fallbackNotifiedCycles.add(cycleKey);
        void orchestrator.notifyMain({
          mainSessionId,
          planSessionId: node.sessionId,
          kind: 'blocked',
          text: `后台 Plan 已结束本轮但未通过检查点回传，以下是其最后输出摘要（请确认是否满足验收）：\n${rawText.slice(0, 1800)}`,
        }).catch(error => ctx.logger?.warn?.(`dsh-cluster fallback notice failed: ${error.message}`));
      };

      if (nudgedPlanCycles.has(cycleKey)) {
        notifyFallback();
        return;
      }
      if (wakingPlans.has(node.sessionId)) return;

      nudgedPlanCycles.add(cycleKey);
      wakingPlans.add(node.sessionId);
      const pendingCount = cluster.inbox.filter(item => item.status === 'pending').length;
      const pullHint = pendingCount > 0 ? '先调用 cluster_inbox_pull 清空待处理回报，再' : '';
      void runtime.sendToSubagent(
        node.sessionId,
        `[dsh-cluster] 你已结束本轮且无运行中的 Worker，但尚未调用 cluster_checkpoint(final=true) 或 cluster_notify_main；直接输出的纯文本不会发给 Main。请立刻${pullHint}调用 cluster_checkpoint(final=true) 提交完整结果回传 Main（若需复核/等待/用户决定，请相应派发或调用 cluster_notify_main）。`
      )
        .catch(error => {
          ctx.logger?.warn?.(`dsh-cluster could not nudge silent Plan: ${error.message}`);
          notifyFallback();
        })
        .finally(() => wakingPlans.delete(node.sessionId));
      return;
    }

    if (['running', 'waiting'].includes(node.status)) {
      const rawText = lastAssistantMessage?.filter(block => block.type === 'text').map(block => block.text).join('\n');
      const error = stopReason === 'completed' ? null :
        stopReason === 'refusal' ? 'safety policy refusal' : (stopReason || 'subagent ended without a result');
      orchestrator.recordSubagentCompletion({ mainSessionId, nodeId: node.id, rawText, error });
    } else {
      store.emitChange('worker:host-settled');
    }

    const plan = cluster.nodes[cluster.planNodeId];
    if (node.parentNodeId !== plan?.id) return;
    if (plan?.timedOutWorkers?.[node.id] === (node.reuseCount || 0)) {
      const pendingTimeouts = { ...plan.timedOutWorkers };
      delete pendingTimeouts[node.id];
      store.updateNode(mainSessionId, plan.id, { timedOutWorkers: pendingTimeouts });
    }
    const pending = cluster.inbox.some(item => item.type === 'worker_result' &&
      item.status === 'pending' && item.result?.nodeId === node.id);
    if (cluster.status === 'active' && pending && plan.sessionId &&
        !ctx.agents.get(plan.sessionId) && !wakingPlans.has(plan.sessionId)) {
      wakingPlans.add(plan.sessionId);
      // Native closing messages only reach resident parents. Resume Plan to read its durable inbox.
      void runtime.sendToSubagent(plan.sessionId, '[dsh-cluster] 已有延迟到达的 Worker 回报，请调用 cluster_inbox_pull 读取结果。')
        .catch(error => ctx.logger?.warn?.(`dsh-cluster could not wake Plan for a completed Worker: ${error.message}`))
        .finally(() => wakingPlans.delete(plan.sessionId));
    }
  }, { global: true }));

  // Deliver the one-shot exit handoff and preserve the host's step decision.
  ctx.effect(() => {
    const offPreStep = ctx.on(
      'agent/pre-step',
      async (payload, next) => {
        try {
          const agent = payload?.agent;
          const quietWake = agent ? quietPlanWakes.delete(agent) : false;
          const messages = payload?.messages;
          let removed = false;
          if (Array.isArray(messages)) {
            const visible = messages.filter(message => !isPlanSettlement(agent, message));
            removed = visible.length !== messages.length;
            if (removed) messages.splice(0, messages.length, ...visible);
          }
          const sid = String(agent?.session?.id ?? agent?.id ?? '');
          const resolved = store.resolveSession(sid);

          if (
            resolved &&
            resolved.role === 'main' &&
            resolved.cluster.status === 'exited' &&
            resolved.cluster.pendingMainHandoff
          ) {
            const msgText = buildExitHandoffMessage(resolved.cluster.pendingMainHandoff);
            resolved.cluster.pendingMainHandoff = null;
            store.save('handoff:consumed');
            if (Array.isArray(payload?.messages) && msgText) {
              payload.messages.push({ role: 'user', content: msgText });
            }
          }
          if ((quietWake || removed) && payload.step === 1 && messages?.length === 0) {
            return { kind: 'enter', messages: [] };
          }
        } catch {
          // guardrail errors must not break normal DSH execution
        }
        return typeof next === 'function' ? next() : { kind: 'enter', messages: payload?.messages || [] };
      },
      { global: true, prepend: true }
    );
    return () => {
      try {
        if (typeof offPreStep === 'function') offPreStep();
      } catch {
        // ignore
      }
    };
  });

  // 5. Register cluster_* tools
  const tools = createClusterTools(store, orchestrator, runtime.getHostStatus);
  for (const t of tools) {
    ctx.effect(() => ctx.tools.register(t, {
      when: ({ agent }) => {
        const resolved = activeRole(store, agent);
        return Boolean(resolved && !toolDenial(resolved, t.name));
      },
    }));
  }

  // 6. Register zero-token /cluster slash command
  ctx.effect(() =>
    ctx.commands.register({
      name: 'cluster',
      description: '集群模式控制：/cluster on [模板ID] | off | drain | status | reset-plan',
      handler: async (args, cmdCtx) => {
        const sid = String(cmdCtx?.session?.id ?? cmdCtx?.agent?.session?.id ?? '');
        const parts = String(args || '').trim().split(/\s+/).filter(Boolean);
        const sub = (parts[0] || 'status').toLowerCase();
        if (!sid) return '无法识别当前会话 ID。';

        if (sub === 'on') {
          const templateId = parts[1] || null;
          const res = orchestrator.enableCluster({ mainSessionId: sid, mode: 'resume', templateId });
          return `已开启集群模式（mode=${res.mode}, template=${res.cluster.templateId}, topology=${res.cluster.policy.topology}, preset=${res.cluster.preset}）。`;
        }
        if (sub === 'off') {
          const force = parts.includes('--force');
          const res = await orchestrator.exitCluster({ mainSessionId: sid, strategy: 'cancel', force });
          if (res.needsConfirmation) {
            return `${res.message}\n如确认立即中止并退出，请运行 \`/cluster off --force\` 或 \`/cluster drain\`。`;
          }
          return `已退出集群模式（已中止 ${res.cancelledCount || 0} 个活跃节点），已恢复原 Preset 全部能力。`;
        }
        if (sub === 'drain') {
          const res = await orchestrator.exitCluster({ mainSessionId: sid, strategy: 'drain', force: true });
          return res.message || '已进入收尾模式。';
        }
        if (sub === 'reset-plan') {
          const res = await orchestrator.resetPlan({ mainSessionId: sid, reason: 'slash_command' });
          return `已重置后台 Plan（新节点：${res.newPlanNodeId}，检查点：${res.restoredCheckpointId || '全新'}）。`;
        }
        const snap = orchestrator.getClusterSnapshot(sid);
        return [
          `[dsh-cluster] 状态：${snap.status} | 模板：${snap.templateId || snap.defaultTemplateId} | 角色：${snap.role || '普通模式'}`,
          snap.enabled
            ? `活跃子代理：${snap.activeWorkerCount}/${snap.policy?.maxConcurrent || 3} | 待处理 Inbox：${snap.inbox.filter((m) => m.status === 'pending').length} | 经验数：${snap.lessons.length}`
            : '输入 `/cluster on [async-standard|async-strict-review|unified-direct|redteam-async]` 或在「集群」标签页开启。',
        ].join('\n');
      },
    })
  );

  // 7. Register HTTP API
  registerClusterApi(ctx, store, orchestrator);
  return { store, orchestrator };
}
