/**
 * dsh-cluster — Host-plane Cordis plugin entry (verified against DSH 0.2.2-rc.5 APIs).
 *
 * Key real DSH APIs used:
 * - ctx.systemPrompt.section({ name, order, text: (context) => string })
 * - ctx.subagents.startActivation({ provider: 'spawn', parent, prompt: [{ type: 'text', text }], delivery: 'parent', ... })
 * - ctx.subagents.sendMessage(senderAgent, targetSessionId, message)
 * - ctx.subagents.interrupt(targetSessionId, { kind: 'ancestor', agent })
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

function buildDshRuntimeAdapter(ctx, store, options) {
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

    async spawnSubagent({ parentSessionId, preset, role, nodeId, model, prompt }) {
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
        delivery: 'parent',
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
        const activation = await subagents.startActivation(spec);
        const childSessionId = String(
          activation?.childSessionId || activation?.sessionId || activation?.childId || activation?.id || ''
        );
        return { sessionId: childSessionId, name: activation?.name };
      }

      // Fallback for older/custom DSH builds
      if (typeof subagents.start === 'function') {
        const handle = await subagents.start({ ...spec, parentSessionId: String(parentSessionId), backgroundMode: 'continuable' });
        return { sessionId: String(handle?.sessionId || handle?.id || '') };
      }

      throw new Error('当前 DSH subagents 服务未暴露 startActivation() 接口');
    },

    async sendToSubagent(targetSessionId, message, senderSessionId = null) {
      const subagents = softService(ctx, 'subagents');
      const targetId = String(targetSessionId);
      const resolved = store.resolveSession(targetId);
      const senderId = senderSessionId || resolved?.mainSessionId || '';
      const senderAgent = senderId ? ctx.agents?.get?.(String(senderId)) : null;

      if (subagents && typeof subagents.sendMessage === 'function' && senderAgent) {
        await subagents.sendMessage(senderAgent, targetId, [{ type: 'text', text: String(message || '') }]);
        return { ok: true };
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
            return buildRolePrompt({
              role: resolved.role,
              cluster: resolved.cluster,
            });
          } catch {
            return '';
          }
        },
      })
    );
  }

  // 2. Auto-enable newly created root session ONLY when user explicitly armed it on the New Session Hero page (one-shot)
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
    };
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

  // 4. Pre-step guardrail: delivers one-shot exit handoff via message tail (cache-safe) & filters disallowed tools if exposed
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

  // 5. Register cluster_* tools
  const tools = createClusterTools(store, orchestrator);
  for (const t of tools) {
    ctx.effect(() => ctx.tools.register(t));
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
