/**
 * dsh-cluster v0.2 — Host-plane Cordis plugin entry.
 */
import { ClusterStore } from './store.js';
import { ClusterOrchestrator } from './orchestrator.js';
import { buildExitHandoffMessage, buildRolePrompt } from './prompts.js';
import { evaluateToolPermission } from './guard.js';
import { createClusterTools } from './tools.js';
import { registerClusterApi } from './api.js';
import { discoverLocalModelCatalog } from './models.js';

export const name = 'dsh-cluster';
export const inject = ['systemPrompt', 'tools', 'commands', 'agents', 'webServer'];

const SECTION_NAME = 'dsh-cluster-role';
const SECTION_ORDER = -450;

function softService(ctx, serviceName) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(serviceName) : null;
  } catch {
    return null;
  }
}

function buildDshRuntimeAdapter(ctx, options, reapplyPrompts) {
  let cachedCatalog = null;
  let catalogLoadedAt = 0;

  return {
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

    async spawnSubagent({ parentSessionId, role, model, backgroundMode = 'continuable', prompt, onComplete }) {
      const subagents = softService(ctx, 'subagents');
      if (!subagents) throw new Error('DSH subagents 服务当前不可用');
      const parentAgent = ctx.agents?.get?.(String(parentSessionId));
      const startOpts = {
        provider: 'spawn',
        parentSessionId: String(parentSessionId),
        parentAgent,
        prompt,
        backgroundMode,
        label: `cluster:${role}`,
      };
      if (model && (model.provider || model.model || model.reasoningEffort)) {
        startOpts.agentOptions = {
          ...(model.provider ? { provider: model.provider } : {}),
          ...(model.model ? { model: model.model } : {}),
          ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
        };
      }

      if (typeof subagents.start === 'function') {
        const handle = await subagents.start(startOpts);
        const childSessionId = String(handle?.sessionId || handle?.id || '');
        if (handle?.done && typeof handle.done.then === 'function' && typeof onComplete === 'function') {
          handle.done
            .then((res) => onComplete({ text: res?.text || res?.output || '', artifacts: res?.artifacts || [] }))
            .catch((error) => onComplete({ error }));
        }
        return { sessionId: childSessionId };
      }
      throw new Error('当前 DSH subagents 服务未暴露 start() 接口');
    },

    async sendToSubagent(sessionId, message) {
      const subagents = softService(ctx, 'subagents');
      if (subagents && typeof subagents.send === 'function') {
        return subagents.send(String(sessionId), message);
      }
      const agent = ctx.agents?.get?.(String(sessionId));
      if (agent && typeof agent.send === 'function') {
        return agent.send(message);
      }
      throw new Error(`无法向后台代理 ${sessionId} 发送消息`);
    },

    async cancelSubagent(sessionId) {
      const subagents = softService(ctx, 'subagents');
      if (subagents && typeof subagents.cancel === 'function') {
        return subagents.cancel(String(sessionId));
      }
      const agent = ctx.agents?.get?.(String(sessionId));
      if (agent && typeof agent.abort === 'function') {
        return agent.abort();
      }
      return { ok: false };
    },

    onClusterStateChanged(sessionId) {
      reapplyPrompts(sessionId);
    },
  };
}

export function apply(ctx, options = {}) {
  const store = new ClusterStore(options?.homeDir);
  const sectionDisposers = new Map();

  // Static cache-friendly system prompt registration only
  const applyPromptForAgent = (agent) => {
    const sid = String(agent?.session?.id ?? agent?.id ?? '');
    if (!sid) return;
    const prev = sectionDisposers.get(sid);
    if (typeof prev === 'function') {
      try {
        prev();
      } catch {
        // ignore
      }
      sectionDisposers.delete(sid);
    }

    const resolved = store.resolveSession(sid);
    if (!resolved || !['active', 'draining'].includes(resolved.cluster.status)) return;

    const promptText = buildRolePrompt({
      role: resolved.role,
      cluster: resolved.cluster,
    });
    if (!promptText) return;

    const targetCtx = agent?.ctx || ctx;
    const sp = targetCtx?.systemPrompt || ctx.systemPrompt;
    if (sp && typeof sp.register === 'function') {
      const dispose = sp.register({
        name: SECTION_NAME,
        order: SECTION_ORDER,
        render: () => promptText,
      });
      if (typeof dispose === 'function') sectionDisposers.set(sid, dispose);
    }
  };

  const reapplyPrompts = (targetSessionId) => {
    const sid = String(targetSessionId || '');
    const agent = ctx.agents?.get?.(sid);
    if (agent) applyPromptForAgent(agent);
    const cluster = store.getCluster(sid);
    if (cluster) {
      for (const node of Object.values(cluster.nodes || {})) {
        if (!node.sessionId) continue;
        const child = ctx.agents?.get?.(node.sessionId);
        if (child) applyPromptForAgent(child);
      }
    }
  };

  const runtime = buildDshRuntimeAdapter(ctx, options, reapplyPrompts);
  const orchestrator = new ClusterOrchestrator(store, runtime);

  ctx.effect(() => {
    const offCreated = ctx.on('agent/created', ({ agent }) => {
      try {
        const sid = String(agent?.session?.id ?? agent?.id ?? '');
        const header = agent?.session?.header || {};
        const isRootSession =
          sid &&
          header.origin !== 'subagent' &&
          !(Number(header.delegationDepth || 0) > 0) &&
          !header.parentSession;
        if (isRootSession && !store.resolveSession(sid) && store.state.armedNextSession) {
          const armed = store.consumeArmedNextSession();
          if (armed) {
            orchestrator.enableCluster({
              mainSessionId: sid,
              mode: 'fresh',
              templateId: armed.templateId,
            });
          }
        }
        applyPromptForAgent(agent);
      } catch {
        // never crash session creation
      }
    });
    return () => {
      try {
        if (typeof offCreated === 'function') offCreated();
      } catch {
        // ignore
      }
      for (const dispose of sectionDisposers.values()) {
        try {
          dispose();
        } catch {
          // ignore
        }
      }
      sectionDisposers.clear();
    };
  });

  // Pre-step guardrail: filters disallowed tools and delivers one-shot exit handoff via message tail (cache-safe)
  ctx.effect(() => {
    const offPreStep = ctx.on(
      'agent/pre-step',
      async (payload, next) => {
        try {
          const agent = payload?.agent;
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

          if (resolved && ['active', 'draining'].includes(resolved.cluster.status)) {
            if (Array.isArray(payload?.tools)) {
              const roleSpec = resolved.cluster.roles?.[resolved.role];
              const topology = resolved.cluster.policy?.topology || 'split';
              payload.tools = payload.tools.filter((t) => {
                const tName = typeof t === 'string' ? t : t?.name;
                return evaluateToolPermission({
                  role: resolved.role,
                  roleSpec,
                  toolName: tName,
                  topology,
                }).allowed;
              });
            }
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

  const tools = createClusterTools(store, orchestrator);
  for (const t of tools) {
    ctx.effect(() => ctx.tools.register(t));
  }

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
            : '输入 `/cluster on [async-standard|async-strict-review|unified-direct|redteam-async]` 或点击顶部胶囊开启。',
        ].join('\n');
      },
    })
  );

  registerClusterApi(ctx, store, orchestrator);
  return { store, orchestrator };
}
