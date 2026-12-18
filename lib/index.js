import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ClusterStore } from './store.js';
import { ClusterOrchestrator } from './orchestrator.js';
import {
  buildExitHandoffMessage,
  buildRolePrompt,
  filterClusterPromptAssembly,
  summarizeExtensionToolGroups,
} from './prompts.js';
import { evaluateToolPermission } from './guard.js';
import { createAgyTools, createClusterTools } from './tools.js';
import { registerClusterApi } from './api.js';
import { discoverLocalModelCatalog } from './models.js';
import { DshMcpBridge } from './mcp-bridge.js';
import { DshSupervisorManager, buildDshSupervisorFeedbackPrompt } from './supervisor.js';
import {
  AgyChatManager,
  AgyHarnessRunner,
  AgyLoginManager,
  buildAgyDirectPrompt,
  buildAgyTranslationPrompt,
  buildDshFeedbackPrompt,
  computeDshSessionFingerprint,
  computeMessageSignature,
  extractDshDirective,
  findLastAssistantSignature,
  formatDshHistoryForAgy,
  formatDiscussMessageForDsh,
  formatTranslatedMessageForDsh,
  normalizeAgyMode,
  normalizeDirectiveForLoopCheck,
  parseAgyGateDecision,
  parseReviewVerdict,
  resolveCompactionSafeStartIndex,
} from './agy.js';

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

const SUPERVISOR_BLOCKED_DELEGATION = new Set([
  'subagent',
  'subagent_fork',
  'subagent_codex',
  'subagent_claude_code',
  'workflow',
  'ralph',
  'send_message',
  'interrupt_agent',
  'wait_agent',
  'revive_session',
]);

const SUPERVISOR_MUTATING_TOOLS = new Set([
  'write',
  'edit',
  'multi_edit',
  'delete',
  'remove',
  'apply_patch',
  'patch',
  'notebook_edit',
  'bash',
  'pwsh',
  'shell',
  'exec',
  'run_command',
  'run_code',
  'terminal',
  'cmd',
]);

function supervisorToolDenial(spec, toolName) {
  if (!spec) return undefined;
  const n = String(toolName || '').trim();
  if (!n) return undefined;
  if (n.startsWith('cluster_') || n.startsWith('agy_') || SUPERVISOR_BLOCKED_DELEGATION.has(n)) {
    return '内置监工独立会话不允许直接调用子代理或集群内部工具，请通过 dsh-directive 向主会话下发指令。';
  }
  if (spec.mode === 'plan') {
    if (SUPERVISOR_MUTATING_TOOLS.has(n) || n.startsWith('browser_')) {
      return '内置监工当前为「只读讨论/审查」模式，不允许修改文件或执行命令；请通过 dsh-directive 交给 DSH 主会话执行。';
    }
  }
  return undefined;
}

function installToolPolicy(ctx, store, isDiscussOnlyTurn = () => false, getSupervisorSpec = () => null) {
  ctx.effect(() => {
    const masks = new Map();
    const clear = agent => {
      masks.get(agent)?.dispose();
      masks.delete(agent);
    };
    const sync = agent => {
      const resolved = activeRole(store, agent);
      const supSpec = !resolved ? getSupervisorSpec(agent) : null;
      const names = ctx.tools.view?.(agent)?.restrictableNames;
      if ((!resolved && !supSpec) || !names || typeof agent.ctx?.tools?.restrict !== 'function') {
        clear(agent);
        return;
      }
      // DSH reserves the programmatic transport; guard the invocation and its underlying tools.
      const deny = [...names]
        .filter((name) =>
          name !== 'run_code' &&
          (resolved ? toolDenial(resolved, name) : supervisorToolDenial(supSpec, name))
        )
        .sort();
      const key = deny.join('\n');
      if (masks.get(agent)?.key === key) return;
      clear(agent);
      if (deny.length) masks.set(agent, { key, dispose: agent.ctx.tools.restrict({ deny }) });
    };
    const guard = ctx.tools.guard(({ agent, name }) => {
      if (isDiscussOnlyTurn(agent)) {
        return 'Antigravity 正在与用户讨论/反驳/确认方案（本轮所有执行与派发工具已锁定）。请直接将 Antigravity 的意见和问题原样转达给用户，不要调用任何工具。';
      }
      const resolved = activeRole(store, agent);
      if (resolved) return toolDenial(resolved, name);
      return supervisorToolDenial(getSupervisorSpec(agent), name);
    });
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

function isSubagentHeader(header) {
  if (!header || typeof header !== 'object') return false;
  if (header.origin === 'subagent' || Number(header.delegationDepth || 0) > 0) return true;
  return Boolean(header.parentSession && !header.isSeeded);
}

function normalizeCwdKey(cwd) {
  const raw = String(cwd || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!raw) return '';
  return process.platform === 'win32' ? raw.toLowerCase() : raw;
}

function readSessionHeader(ctx, agent, sid) {
  const liveAgent = agent || (sid ? ctx.agents?.get?.(String(sid)) : null);
  const sessions = softService(ctx, 'sessions');
  const session =
    liveAgent?.session ||
    (sid ? sessions?.get?.(String(sid)) : null) ||
    (sid ? sessions?.list?.()?.find?.((s) => String(s?.id) === String(sid)) : null);
  return session?.header || {};
}

function resolveAgentCwd(ctx, ...sessionIds) {
  const sessions = softService(ctx, 'sessions');
  for (const rawId of sessionIds) {
    const sid = String(rawId || '');
    if (!sid || sid.startsWith('agy:')) continue;
    const agent = ctx.agents?.get?.(sid);
    const session = agent?.session || sessions?.get?.(sid);
    const cwd = session?.header?.cwd || agent?.cwd || '';
    if (cwd) return String(cwd);
  }
  return process.cwd();
}

function extractMessageText(message) {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content.trim();
  if (Array.isArray(message.content)) {
    return message.content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
      .trim();
  }
  return '';
}

function replaceMessageText(message, nextText) {
  if (typeof message.content === 'string') {
    return { ...message, content: nextText };
  }
  if (Array.isArray(message.content)) {
    const nonText = message.content.filter((b) => !b || b.type !== 'text');
    return { ...message, content: [...nonText, { type: 'text', text: nextText }] };
  }
  return { ...message, content: [{ type: 'text', text: nextText }] };
}

function extractCommandContext(invocationOrArgs, legacyCmdCtx) {
  if (invocationOrArgs && typeof invocationOrArgs === 'object' && 'rawInput' in invocationOrArgs) {
    const agent = invocationOrArgs.agent || null;
    const sid = String(agent?.session?.id ?? agent?.id ?? '');
    return {
      isModern: true,
      rawInput: String(invocationOrArgs.rawInput || '').trim(),
      agent,
      sid,
      signal: invocationOrArgs.signal || null,
    };
  }
  const agent = legacyCmdCtx?.agent || null;
  const sid = String(legacyCmdCtx?.session?.id ?? agent?.session?.id ?? agent?.id ?? '');
  return {
    isModern: false,
    rawInput: String(invocationOrArgs || '').trim(),
    agent,
    sid,
    signal: null,
  };
}

function commandReply(isModern, ok, text) {
  return isModern ? { kind: ok ? 'success' : 'error', text } : text;
}

function readSessionMessages(ctx, agent, sid) {
  try {
    const liveAgent = agent || (sid ? ctx.agents?.get?.(String(sid)) : null);
    const session = liveAgent?.session || (sid ? softService(ctx, 'sessions')?.get?.(String(sid)) : null);
    if (session && typeof session.deriveMessages === 'function') {
      const msgs = session.deriveMessages();
      if (Array.isArray(msgs)) return msgs;
    }
  } catch {
    // ignore read failure
  }
  return [];
}

function buildAgyNodePrompt({ role, roleSpec, prompt, isReuse = false }) {
  const parts = [];
  if (!isReuse && roleSpec?.customPrompt) {
    parts.push(`[角色指令]\n${roleSpec.customPrompt}`);
  }
  parts.push(String(prompt || '').trim());
  if (role === 'reviewer') {
    parts.push(
      '[复核格式要求] 请先独立验证所有证据与改动，并在回复最后一行严格输出：REVIEW_PASSED: true 或 REVIEW_PASSED: false。'
    );
  }
  return parts.filter(Boolean).join('\n\n');
}

function isAgyDisabled(options) {
  // Fail-safe default: never invoke local agy.exe from inside DSH unless explicitly opted in.
  if (options?.disableAgy === true || options?.disableAgyTools === true) return true;
  if (options?.disableAgy === false || options?.disableAgyTools === false) return false;
  return true;
}

function buildDshRuntimeAdapter(ctx, store, options, agyRunner, onAgyNodeSettled) {
  let cachedCatalog = null;
  let catalogLoadedAt = 0;
  const agyDisabled = isAgyDisabled(options);

  return {
    isAgyDisabled() {
      return agyDisabled;
    },
    getHostStatus(sessionId) {
      const sid = String(sessionId || '');
      if (sid.startsWith('agy:')) {
        return agyRunner.isRunning(sid) ? 'running' : 'idle';
      }
      return ctx.agents.get(sid)?.status;
    },

    getActiveJobs(sessionId) {
      const sid = String(sessionId || '');
      if (sid.startsWith('agy:')) return [];
      return softService(ctx, 'jobs')?.list?.(sid).filter(job =>
        job.owner === sid && ['running', 'stopping'].includes(job.status)) || [];
    },

    getModelCatalog() {
      const now = Date.now();
      if (!cachedCatalog || now - catalogLoadedAt >= 15000) {
        cachedCatalog = discoverLocalModelCatalog({
          dshHome: options?.dshHome,
          profile: options?.profile || 'desktop',
        });
        catalogLoadedAt = now;
      }
      if (agyDisabled) return cachedCatalog;
      const agyProvider = agyRunner.getCachedProvider();
      if (!agyProvider) return cachedCatalog;
      return [...cachedCatalog.filter((p) => p.id !== 'agy'), agyProvider];
    },

    getAgyStatus() {
      if (agyDisabled) {
        return {
          available: false,
          disabled: true,
          version: '',
          modelsCount: 0,
          models: [],
          activeRuns: [],
          lastError: '已停用 DSH 侧 Antigravity 调用，请改用官方 Antigravity + dsh-mcp。',
        };
      }
      return agyRunner.getStatus();
    },

    async refreshAgyCatalog() {
      if (agyDisabled) return null;
      const provider = await agyRunner.refreshCatalog({ force: true });
      store.emitChange('agy:catalog-refreshed');
      return provider;
    },

    getSessionMeta(sessionId) {
      const sid = String(sessionId || '');
      const header = readSessionHeader(ctx, null, sid);
      const isSubagent = isSubagentHeader(header);
      let forkedFrom =
        header.forkedFrom ||
        header.sourceSession ||
        (header.isSeeded && !isSubagent ? header.parentSession : null) ||
        null;
      if (!forkedFrom && header.isSeeded && !isSubagent) {
        const targetCwdKey = normalizeCwdKey(header.cwd || '');
        const clusters = Object.values(store.state.clusters || {}).filter((c) => c && c.mainSessionId !== sid);
        clusters.sort((a, b) => {
          const aActive = a.status === 'active' ? 1 : 0;
          const bActive = b.status === 'active' ? 1 : 0;
          if (aActive !== bActive) return bActive - aActive;
          return Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0);
        });
        for (const c of clusters) {
          const candHeader = readSessionHeader(ctx, null, c.mainSessionId);
          const candCwd = candHeader.cwd || store.getSessionAgyConfig(c.mainSessionId).cwd || '';
          if (targetCwdKey && candCwd && normalizeCwdKey(candCwd) === targetCwdKey) {
            forkedFrom = c.mainSessionId;
            break;
          }
        }
      }
      return {
        id: sid,
        cwd: header.cwd || '',
        preset: header.agentPreset || 'standard',
        isSubagent,
        isSeeded: Boolean(header.isSeeded),
        parentSession: header.parentSession || null,
        forkedFrom,
        forkedAt: header.createdAt || null,
      };
    },

    async spawnSubagent({
      parentSessionId,
      mainSessionId,
      preset,
      role,
      roleSpec,
      harness = 'dsh',
      agyMode = 'accept-edits',
      nodeId,
      model,
      prompt,
      onReserve,
      onComplete,
    }) {
      if (harness === 'agy' || model?.provider === 'agy') {
        if (agyDisabled) {
          throw new Error('已停用 DSH 侧 Antigravity 子代理调用，请改用 DSH 原生角色或从官方 Antigravity 通过 dsh-mcp 操控 DSH。');
        }
        const syntheticSessionId = `agy:${randomUUID()}`;
        onReserve?.(syntheticSessionId);
        const cwd = resolveAgentCwd(ctx, parentSessionId, mainSessionId);
        const fullPrompt = buildAgyNodePrompt({ role, roleSpec, prompt, isReuse: false });
        void Promise.resolve()
          .then(() =>
            agyRunner.runTurn({
              runKey: syntheticSessionId,
              prompt: fullPrompt,
              cwd,
              mode: agyMode,
              model: model?.model || '',
              effort: model?.reasoningEffort || '',
            })
          )
          .then(
            (result) => onAgyNodeSettled({ mainSessionId, nodeId, result, error: null }),
            (error) => onAgyNodeSettled({ mainSessionId, nodeId, result: null, error })
          )
          .catch((error) => ctx.logger?.warn?.(`dsh-cluster agy node settlement error: ${error.message}`));
        return { sessionId: syntheticSessionId, harness: 'agy' };
      }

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
      const targetId = String(targetSessionId);
      if (targetId.startsWith('agy:')) {
        const resolved = store.resolveSession(targetId);
        if (!resolved?.node) {
          throw new Error(`找不到对应的 Antigravity 节点：${targetId}`);
        }
        if (agyRunner.isRunning(targetId)) {
          throw new Error('该 Antigravity 节点正在执行中，请等待本轮结束或先中止后再发新消息');
        }
        const { cluster, node, mainSessionId } = resolved;
        const parentNode = cluster.nodes?.[node.parentNodeId];
        const cwd = resolveAgentCwd(ctx, parentNode?.sessionId, mainSessionId);
        const roleSpec = cluster.roles?.[node.role];
        const fullPrompt = buildAgyNodePrompt({
          role: node.role,
          roleSpec,
          prompt: message,
          isReuse: Boolean(node.agyConversationId),
        });
        void Promise.resolve()
          .then(() =>
            agyRunner.runTurn({
              runKey: targetId,
              prompt: fullPrompt,
              cwd,
              conversationId: node.agyConversationId || '',
              mode: node.agyMode || roleSpec?.agyMode || 'accept-edits',
              model: node.model?.model || '',
              effort: node.model?.reasoningEffort || '',
            })
          )
          .then(
            (result) => onAgyNodeSettled({ mainSessionId, nodeId: node.id, result, error: null }),
            (error) => onAgyNodeSettled({ mainSessionId, nodeId: node.id, result: null, error })
          )
          .catch((error) => ctx.logger?.warn?.(`dsh-cluster agy reuse settlement error: ${error.message}`));
        return { ok: true, harness: 'agy', conversationId: node.agyConversationId || null };
      }

      const subagents = softService(ctx, 'subagents');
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
      const targetId = String(targetSessionId);
      if (targetId.startsWith('agy:')) {
        return { ok: agyRunner.cancel(targetId) };
      }
      const subagents = softService(ctx, 'subagents');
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
  const agyDisabled = isAgyDisabled(options);
  const store = new ClusterStore(options?.homeDir);
  const agyRunner =
    options?.agyRunner ||
    new AgyHarnessRunner({
      binaryPath: options?.agyBinaryPath,
      proxy: options?.agyProxy,
      disableAutoUpdate: options?.agyDisableAutoUpdate,
      promptDir: join(store.homeDir, 'agy-prompts'),
      defaultMode: options?.agyDefaultMode || 'accept-edits',
    });
  const pendingAgyFeedback = new Map(); // sessionId -> { target, autoLoopCount, baselineCount, lastNoticeId, dispatchedAt }
  const pendingSupFeedback = new Map(); // sessionId -> { target, autoLoopCount, baselineCount, lastNoticeId, dispatchedAt }
  const agyLogin = new AgyLoginManager(agyRunner);
  const lastAutoDirectives = new Map(); // sessionId -> normalized directive string (anti-loop guard)
  const lastSupAutoDirectives = new Map(); // sessionId -> normalized directive string for built-in DSH supervisor
  let handleAgyTurnComplete = async () => null;
  let handleSupTurnComplete = async () => null;
  const agyChat = new AgyChatManager({
    runner: agyRunner,
    store,
    idleTimeoutMs: options?.agyIdleTimeoutMs ?? 10 * 60 * 1000,
    onTurnComplete: (payload) => handleAgyTurnComplete(payload),
  });

  let settleAgyNode = () => {};
  let mcpBridge = null;
  const runtime = buildDshRuntimeAdapter(ctx, store, options, agyRunner, (payload) => settleAgyNode(payload));
  runtime.getMcpInfo = (sessionId) => {
    const sid = String(sessionId || '').trim();
    const header = sid ? readSessionHeader(ctx, null, sid) : {};
    const cwd = String(header?.cwd || (sid ? resolveAgentCwd(ctx, sid) : '')).trim();
    const wsBinding = cwd ? store.getMcpBinding(cwd) : null;
    const sessionBinding = sid ? store.getMcpBindingBySession(sid) : null;
    const activeBinding = wsBinding || sessionBinding || null;
    return {
      bridge: mcpBridge ? mcpBridge.getInfo() : { running: false, host: '127.0.0.1', port: 0, activeWatchers: 0 },
      cwd,
      isCurrentSessionBound: Boolean(sid && activeBinding && activeBinding.sessionId === sid),
      workspaceBinding: wsBinding,
      allBindingsCount: store.listMcpBindings().length,
    };
  };
  const orchestrator = new ClusterOrchestrator(store, runtime);
  const dshSupervisor = new DshSupervisorManager({
    store,
    startChild: async ({ parentSessionId, model, prompt, onReserve, onComplete }) => {
      const subagents = softService(ctx, 'subagents');
      if (!subagents) throw new Error('当前 DSH 未提供 subagents 服务，无法启动内置监工');
      const callerAgent = ctx.agents?.get?.(String(parentSessionId));
      const spec = {
        caller: callerAgent,
        delivery: 'caller',
        backgroundMode: 'continuable',
        prompt: [{ type: 'text', text: String(prompt || '') }],
      };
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
          void activation.result
            .then(
              (result) =>
                onComplete({
                  text: result?.output
                    ?.filter((block) => block.type === 'text')
                    .map((block) => block.text)
                    .join('\n'),
                  error: result?.stopReason === 'completed' ? '' : result?.diagnostic || result?.stopReason || '',
                }),
              (error) => onComplete({ error: error?.message || String(error) })
            )
            .catch(() => {});
        }
        return { sessionId: childSessionId };
      }
      if (typeof subagents.start === 'function') {
        const handle = await subagents.start({
          ...spec,
          parentSessionId: String(parentSessionId),
          backgroundMode: 'continuable',
        });
        const cid = String(handle?.sessionId || handle?.id || '');
        if (cid) onReserve?.(cid);
        return { sessionId: cid };
      }
      throw new Error('当前 DSH subagents 服务未暴露启动接口');
    },
    promptChild: async ({ parentSessionId, childSessionId, prompt }) => {
      const subagents = softService(ctx, 'subagents');
      const senderAgent = ctx.agents?.get?.(String(parentSessionId));
      if (subagents && typeof subagents.sendMessage === 'function' && senderAgent) {
        await subagents.sendMessage(senderAgent, String(childSessionId), [{ type: 'text', text: String(prompt || '') }]);
        return { ok: true };
      }
      if (subagents && typeof subagents.prompt === 'function') {
        await subagents.prompt({
          childSessionId: String(childSessionId),
          delivery: 'queue',
          prompt: [{ type: 'text', text: String(prompt || '') }],
        });
        return { ok: true };
      }
      const agent = ctx.agents?.get?.(String(childSessionId));
      if (agent && typeof agent.send === 'function') {
        await agent.send(String(prompt || ''));
        return { ok: true };
      }
      throw new Error(`内置监工子会话 ${childSessionId} 不可达`);
    },
    interruptChild: async (childSessionId, parentSessionId) => {
      const subagents = softService(ctx, 'subagents');
      const callerAgent = parentSessionId ? ctx.agents?.get?.(String(parentSessionId)) : null;
      if (subagents && typeof subagents.interrupt === 'function') {
        subagents.interrupt(String(childSessionId), callerAgent ? { kind: 'ancestor', agent: callerAgent } : { kind: 'user' });
        return true;
      }
      const agent = ctx.agents?.get?.(String(childSessionId));
      if (agent && typeof agent.abort === 'function') {
        await agent.abort();
        return true;
      }
      return false;
    },
    readChildMessages: (childSessionId) => readSessionMessages(ctx, null, childSessionId),
    getChildStatus: (childSessionId) => ctx.agents?.get?.(String(childSessionId))?.status || null,
    getModelCatalog: () => runtime.getModelCatalog(),
    onTurnComplete: (payload) => handleSupTurnComplete(payload),
  });
  if (!options?.disableMcpBridge) {
    mcpBridge = new DshMcpBridge({
      ctx,
      store,
      orchestrator,
      readSessionMessages: (agent, sid) => readSessionMessages(ctx, agent, sid),
      port: options?.mcpBridgePort || 0,
    });
    void mcpBridge.start().catch((err) => {
      ctx.logger?.warn?.(`dsh-cluster MCP bridge failed to start: ${err?.message || err}`);
    });
  }
  const quietPlanWakes = new WeakSet();
  const wakingPlans = new Set();
  const nudgedPlanCycles = new Set();
  const fallbackNotifiedCycles = new Set();
  const discussOnlyTurns = new Map(); // sessionId -> locked turn number (or true)

  ctx.effect(() =>
    ctx.on('agent/disposed', ({ agent }) => {
      const sid = String(agent?.session?.id ?? agent?.id ?? '');
      if (sid) {
        discussOnlyTurns.delete(sid);
        pendingAgyFeedback.delete(sid);
        pendingSupFeedback.delete(sid);
        lastAutoDirectives.delete(sid);
        lastSupAutoDirectives.delete(sid);
      }
    }, { global: true })
  );

  if (!agyDisabled && !options?.skipAgyProbe) {
    void agyRunner.refreshCatalog().catch(() => {});
  }
  ctx.effect(() => () => {
    mcpBridge?.close();
    dshSupervisor.disposeAll();
    agyChat.disposeAll();
    agyLogin.dispose();
    agyRunner.cancelAll();
  });

  settleAgyNode = ({ mainSessionId, nodeId, result, error }) => {
    const cluster = store.getCluster(mainSessionId);
    const node = cluster?.nodes?.[nodeId];
    if (!cluster || !node || !['running', 'waiting'].includes(node.status)) return;

    const reviewPassed =
      node.role === 'reviewer' && !error ? parseReviewVerdict(result?.response || '') : undefined;
    const completed = orchestrator.recordSubagentCompletion({
      mainSessionId,
      nodeId,
      rawText: result?.response || '',
      error,
      reviewPassed,
      agyConversationId: result?.conversationId || undefined,
    });

    const plan = cluster.nodes[cluster.planNodeId];
    if (node.parentNodeId === plan?.id) {
      if (plan?.timedOutWorkers?.[node.id] === (node.reuseCount || 0)) {
        const pendingTimeouts = { ...plan.timedOutWorkers };
        delete pendingTimeouts[node.id];
        store.updateNode(mainSessionId, plan.id, { timedOutWorkers: pendingTimeouts });
      }
      const pending = cluster.inbox.some(
        (item) => item.type === 'worker_result' && item.status === 'pending' && item.result?.nodeId === node.id
      );
      const planAgent = plan.sessionId ? ctx.agents.get(plan.sessionId) : null;
      const planNeedsWake = !planAgent || planAgent.status === 'idle';
      if (cluster.status === 'active' && pending && plan.sessionId && planNeedsWake && !wakingPlans.has(plan.sessionId)) {
        wakingPlans.add(plan.sessionId);
        void runtime
          .sendToSubagent(
            plan.sessionId,
            '[dsh-cluster] 外部 Antigravity 子代理已完成，请调用 cluster_inbox_pull 读取结果。'
          )
          .catch((err) =>
            ctx.logger?.warn?.(`dsh-cluster could not wake Plan for completed agy node: ${err.message}`)
          )
          .finally(() => wakingPlans.delete(plan.sessionId));
      }
      return;
    }

    // Strict hierarchical encapsulation: grandchild agy node reports only to its direct parent.
    const directParent = cluster.nodes[node.parentNodeId];
    if (
      cluster.status === 'active' &&
      directParent?.sessionId &&
      !['main', 'plan'].includes(directParent.role) &&
      !String(directParent.sessionId).startsWith('agy:')
    ) {
      const summary = completed?.report?.summary || '（无输出）';
      void runtime
        .sendToSubagent(
          directParent.sessionId,
          `[dsh-cluster] 下级 Antigravity 子代理 ${node.label}（${node.id}）已结束（${completed?.report?.status || 'done'}）：\n${summary}`
        )
        .catch((err) =>
          ctx.logger?.warn?.(`dsh-cluster could not deliver grandchild agy result to parent: ${err.message}`)
        );
    }
  };

  const isPlanSettlement = (agent, message) => {
    if (message?.source?.kind !== 'subagent-settled') return false;
    if (dshSupervisor.isSupervisorChild(message.source.senderSessionId)) return true;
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
              agyDisabled,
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
  installToolPolicy(
    ctx,
    store,
    (agent) => {
      const sid = String(agent?.session?.id ?? agent?.id ?? '');
      return Boolean(sid && discussOnlyTurns.has(sid));
    },
    (agent) => {
      const sid = String(agent?.session?.id ?? agent?.id ?? '');
      return sid ? dshSupervisor.getSupervisorChildSpec(sid) : null;
    }
  );

  // Native completion also covers resumed workers, workers that end without cluster_report,
  // and a Plan that finishes its turn with plain text instead of calling cluster_checkpoint(final=true).
  ctx.effect(() => ctx.on('subagent/end', ({ id, stopReason, lastAssistantMessage }) => {
    if (dshSupervisor.handleSubagentEnd({ id, stopReason, lastAssistantMessage })) return;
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

          // Optional AGY front-end sparring & auto-translator for root human user messages (step 1 only).
          if (sid && payload.step === 1) {
            discussOnlyTurns.delete(sid);
          }
          const header = agent?.session?.header || {};
          const isRootAgent =
            Boolean(sid) &&
            !isSubagentHeader(header) &&
            (!resolved || resolved.role === 'main');
          const agyCfg = !agyDisabled && isRootAgent ? store.getSessionAgyConfig(sid) : null;
          if (isRootAgent && agyCfg?.autoTranslate && payload.step === 1 && Array.isArray(messages) && messages.length > 0) {
            let targetIdx = -1;
            for (let i = messages.length - 1; i >= 0; i -= 1) {
              const m = messages[i];
              if (m?.role === 'user' && (!m.source || m.source.kind === 'user')) {
                targetIdx = i;
                break;
              }
            }
            if (targetIdx >= 0) {
              const rawText = extractMessageText(messages[targetIdx]);
              if (
                rawText &&
                !rawText.includes('【Antigravity 外援大脑把关并转译的精确执行规格') &&
                !rawText.includes('【Antigravity 外援大脑暂停执行')
              ) {
                try {
                  const cwd = resolveAgentCwd(ctx, sid);
                  const isClusterActive = Boolean(resolved && resolved.cluster.status === 'active');
                  const priorMessages = readSessionMessages(ctx, agent, sid);
                  const rawStartIdx = agyCfg.conversationId ? agyCfg.syncedMessageCount : 0;
                  const startIdx = resolveCompactionSafeStartIndex(priorMessages, rawStartIdx).startIndex;
                  const hist = formatDshHistoryForAgy(priorMessages, {
                    startIndex: startIdx,
                    includeTools: Boolean(agyCfg.syncIncludeTools),
                  });
                  const translated = await agyRunner.runTurn({
                    prompt: buildAgyTranslationPrompt(rawText, {
                      isClusterActive,
                      dshHistory: hist.text,
                    }),
                    cwd,
                    conversationId: agyCfg.conversationId || '',
                    mode: 'plan',
                    model: agyCfg.model || '',
                    effort: agyCfg.effort || '',
                    timeoutSec: 180,
                    signal: payload.signal || null,
                  });
                  if (translated.conversationId) {
                    store.setSessionAgyConfig(sid, {
                      conversationId: translated.conversationId,
                      syncedMessageCount: hist.totalCount,
                    });
                    store.recordAgySession({
                      sessionId: sid,
                      conversationId: translated.conversationId,
                      label: `translate:${sid.slice(-6)}`,
                      cwd,
                      mode: 'plan',
                      model: translated.model || agyCfg.model || '',
                      lastPrompt: rawText,
                      lastSummary: translated.response,
                      numTurns: translated.numTurns,
                    });
                  }
                  if (translated.response) {
                    const decision = parseAgyGateDecision(translated.response);
                    if (decision.action === 'discuss') {
                      discussOnlyTurns.set(sid, payload.turn ?? true);
                      messages[targetIdx] = replaceMessageText(
                        messages[targetIdx],
                        formatDiscussMessageForDsh(rawText, decision.body)
                      );
                    } else {
                      messages[targetIdx] = replaceMessageText(
                        messages[targetIdx],
                        formatTranslatedMessageForDsh(rawText, decision.body)
                      );
                    }
                  }
                } catch (translateErr) {
                  if (payload.signal?.aborted) throw translateErr;
                  ctx.logger?.warn?.(`dsh-cluster agy auto-translate failed open: ${translateErr?.message || translateErr}`);
                }
              }
            }
          }
        } catch (err) {
          if (payload?.signal?.aborted) throw err;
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

  // 5b. Register standalone agy_* tools (only when explicitly enabled via disableAgyTools: false)
  if (!agyDisabled) {
    const agyTools = createAgyTools(store, agyRunner, (exec) =>
      resolveAgentCwd(ctx, exec?.agent?.session?.id ?? exec?.session?.id ?? exec?.agent?.id)
    );
    for (const t of agyTools) {
      ctx.effect(() => ctx.tools.register(t, {
        when: ({ agent }) => {
          const resolved = activeRole(store, agent);
          if (!resolved) return true;
          return !toolDenial(resolved, t.name);
        },
      }));
    }
  }

  // 6. Register zero-token /cluster slash command (DSH 0.2.2-rc.5 command contract + legacy fallback)
  ctx.effect(() =>
    ctx.commands.register({
      definitionId: 'dsh-cluster:cluster',
      name: 'cluster',
      description: '集群模式控制：/cluster on [模板ID] | off | drain | status | reset-plan',
      input: {
        hint: '[on [模板ID]|off [--force]|drain|status|reset-plan]',
        attachments: false,
      },
      handler: async (invocationOrArgs, legacyCmdCtx) => {
        const { isModern, rawInput, sid } = extractCommandContext(invocationOrArgs, legacyCmdCtx);
        const parts = rawInput.split(/\s+/).filter(Boolean);
        const sub = (parts[0] || 'status').toLowerCase();
        if (!sid) return commandReply(isModern, false, '无法识别当前会话 ID。');

        if (sub === 'on') {
          const templateId = parts[1] || null;
          const res = orchestrator.enableCluster({ mainSessionId: sid, mode: 'resume', templateId });
          return commandReply(
            isModern,
            true,
            `已开启集群模式（mode=${res.mode}, template=${res.cluster.templateId}, topology=${res.cluster.policy.topology}, preset=${res.cluster.preset}）。`
          );
        }
        if (sub === 'off') {
          const force = parts.includes('--force');
          const res = await orchestrator.exitCluster({ mainSessionId: sid, strategy: 'cancel', force });
          if (res.needsConfirmation) {
            return commandReply(
              isModern,
              false,
              `${res.message}\n如确认立即中止并退出，请运行 \`/cluster off --force\` 或 \`/cluster drain\`。`
            );
          }
          return commandReply(
            isModern,
            true,
            `已退出集群模式（已中止 ${res.cancelledCount || 0} 个活跃节点），已恢复原 Preset 全部能力。`
          );
        }
        if (sub === 'drain') {
          const res = await orchestrator.exitCluster({ mainSessionId: sid, strategy: 'drain', force: true });
          return commandReply(isModern, true, res.message || '已进入收尾模式。');
        }
        if (sub === 'reset-plan') {
          const res = await orchestrator.resetPlan({ mainSessionId: sid, reason: 'slash_command' });
          return commandReply(
            isModern,
            true,
            `已重置后台 Plan（新节点：${res.newPlanNodeId}，检查点：${res.restoredCheckpointId || '全新'}）。`
          );
        }
        const snap = orchestrator.getClusterSnapshot(sid);
        return commandReply(
          isModern,
          true,
          [
            `[dsh-cluster] 状态：${snap.status} | 模板：${snap.templateId || snap.defaultTemplateId} | 角色：${snap.role || '普通模式'}`,
            snap.enabled
              ? `活跃子代理：${snap.activeWorkerCount}/${snap.policy?.maxConcurrent || 3} | 待处理 Inbox：${snap.inbox.filter((m) => m.status === 'pending').length} | 经验数：${snap.lessons.length}`
              : '输入 `/cluster on [async-standard|async-strict-review|unified-direct|redteam-async]` 或在「集群」标签页开启。',
          ].join('\n')
        );
      },
    })
  );

  // 6b. Register zero-DSH-token /agy slash command (only when explicitly enabled via disableAgyTools: false)
  if (!agyDisabled) {
    const AGY_HELP = [
      '[Antigravity 平等对话、把关与指挥命令 (/agy)]',
      '- `/agy <你的想法或原话>` — 直接与 Antigravity 多轮探讨（鼓励反驳、挑刺与提问，不经过 DeepSeek）',
      '- `/agy go`（或 `/agy dispatch` 不带参数）— 把刚才和 Antigravity 讨论敲定的方案整理成精确规格，立即派给 DSH / 集群执行',
      '- `/agy dispatch [--force] <需求>`（别名 `run` / `plan`）— 先由 Antigravity (plan 只读) 把关：若有漏洞/需提问会先反驳并暂停派发；确认无误（或加 `--force`）再自动下发给 DSH / 集群执行',
      '- `/agy translate on|off`（别名 `auto on|off`）— 开关「本会话自动把关转译」：开启后直接正常发言也会先经 AGY 把关（有质疑时锁死本轮工具先跟你交流，达成一致再放行执行）',
      '- `/agy model <模型ID|default>` — 设置或恢复本会话使用的 Antigravity 模型',
      '- `/agy mode <accept-edits|plan|auto>` — 切换直通对话的权限模式',
      '- `/agy reset` — 重置本会话绑定的 Antigravity 上下文（新开 conversationId）',
      '- `/agy status` — 查看当前绑定状态与可用模型',
    ].join('\n');

    ctx.effect(() =>
      ctx.commands.register({
        definitionId: 'dsh-cluster:agy',
        name: 'agy',
        description: '直通 Antigravity 探讨/反驳/把关并指挥 DSH：/agy <原话> | go | dispatch <需求> | translate on|off | model | mode | reset | status',
        input: {
          hint: '[<原话>|go|dispatch [--force] <需求>|translate on|off|model <id>|mode <mode>|reset|status|help]',
          attachments: false,
        },
        handler: async (invocationOrArgs, legacyCmdCtx) => {
          const { isModern, rawInput, agent, sid, signal } = extractCommandContext(invocationOrArgs, legacyCmdCtx);
          if (!sid) return commandReply(isModern, false, '无法识别当前会话 ID。');

          const cfg = store.getSessionAgyConfig(sid);
          const firstSpace = rawInput.search(/\s/);
          const firstToken = (firstSpace >= 0 ? rawInput.slice(0, firstSpace) : rawInput).toLowerCase();
          const rest = firstSpace >= 0 ? rawInput.slice(firstSpace).trim() : '';

          if (!rawInput || firstToken === 'status') {
            if (agyRunner.getStatus().modelsCount === 0) {
              await agyRunner.refreshCatalog().catch(() => {});
            }
            const st = agyRunner.getStatus();
            return commandReply(
              isModern,
              true,
              [
                `[Antigravity 会话状态] CLI: ${st.available ? `就绪 v${st.version || '?'} (${st.modelsCount} 模型)` : '不可用'}`,
                `自动转译（普通发言先经 AGY）：${cfg.autoTranslate ? '已开启' : '关闭'}`,
                `直通权限模式：${cfg.mode} | 指定模型：${cfg.model || '默认'} | 绑定会话：${cfg.conversationId || '尚未建立'}`,
                '常用：`/agy <原话>`、`/agy dispatch <需求>`、`/agy translate on`、`/agy help`',
              ].join('\n')
            );
          }

          if (firstToken === 'help') {
            return commandReply(isModern, true, AGY_HELP);
          }

          if (firstToken === 'reset') {
            store.setSessionAgyConfig(sid, { conversationId: '' });
            return commandReply(isModern, true, '已重置当前 DSH 会话绑定的 Antigravity 上下文，下次调用将开启全新会话。');
          }

          if (firstToken === 'translate' || firstToken === 'auto') {
            const val = rest.toLowerCase();
            const nextVal =
              val === 'on' || val === 'true' || val === '1'
                ? true
                : val === 'off' || val === 'false' || val === '0'
                ? false
                : !cfg.autoTranslate;
            store.setSessionAgyConfig(sid, { autoTranslate: nextVal });
            return commandReply(
              isModern,
              true,
              nextVal
                ? '已开启「AGY 自动转译」：本会话后续发给 DeepSeek 的普通消息，都会先自动经 Antigravity (plan 只读) 转译为清晰无歧义规格再执行。'
                : '已关闭「AGY 自动转译」，恢复普通直接对话。'
            );
          }

          if (firstToken === 'model') {
            if (!rest) {
              return commandReply(isModern, true, `当前指定模型：${cfg.model || '默认'}。用法：/agy model <模型ID|default>`);
            }
            const nextModel = ['default', 'clear', 'none', 'auto'].includes(rest.toLowerCase()) ? '' : rest;
            store.setSessionAgyConfig(sid, { model: nextModel });
            return commandReply(
              isModern,
              true,
              nextModel ? `已将本会话 Antigravity 模型设为：${nextModel}` : '已恢复使用 Antigravity 默认模型。'
            );
          }

          if (firstToken === 'mode') {
            if (!['accept-edits', 'plan', 'auto'].includes(rest.toLowerCase())) {
              return commandReply(isModern, false, '可选模式：accept-edits（默认可写）| plan（只读分析）| auto（自动执行）');
            }
            const nextMode = normalizeAgyMode(rest);
            store.setSessionAgyConfig(sid, { mode: nextMode });
            return commandReply(isModern, true, `已将本会话 Antigravity 直通权限模式设为：${nextMode}`);
          }

          const cwd = resolveAgentCwd(ctx, sid);

          // /agy go | dispatch|run|plan [--force] [<需求>] -> gatekeep/translate via AGY (plan read-only) then command DSH to execute
          if (['go', 'dispatch', 'run', 'plan'].includes(firstToken)) {
            const isGo = firstToken === 'go';
            let forceExecute = isGo;
            let taskText = rest;
            if (/^--force(?:\s+|$)/i.test(taskText)) {
              forceExecute = true;
              taskText = taskText.replace(/^--force\s*/i, '').trim();
            }
            if (!taskText && !cfg.conversationId) {
              return commandReply(
                isModern,
                false,
                '当前还没有与 Antigravity 的前置讨论上下文，请先用 `/agy <你的想法>` 讨论，或直接写明需求：`/agy dispatch <你的需求>`'
              );
            }
            try {
              const resolved = activeRole(store, agent || { id: sid });
              const isSplitCluster = Boolean(resolved && resolved.cluster.status === 'active' && resolved.cluster.policy?.topology !== 'unified');
              const dshMessages = readSessionMessages(ctx, agent, sid);
              const rawStartIdx = cfg.conversationId ? cfg.syncedMessageCount : 0;
              const startIdx = resolveCompactionSafeStartIndex(dshMessages, rawStartIdx).startIndex;
              const hist = formatDshHistoryForAgy(dshMessages, {
                startIndex: startIdx,
                includeTools: Boolean(cfg.syncIncludeTools),
              });
              const translated = await agyRunner.runTurn({
                prompt: buildAgyTranslationPrompt(taskText, {
                  isClusterActive: Boolean(resolved),
                  forceExecute,
                  dshHistory: hist.text,
                }),
                cwd,
                conversationId: cfg.conversationId || '',
                mode: 'plan',
                model: cfg.model || '',
                effort: cfg.effort || '',
                timeoutSec: 240,
                signal,
              });
              if (translated.conversationId) {
                store.setSessionAgyConfig(sid, {
                  conversationId: translated.conversationId,
                  syncedMessageCount: hist.totalCount,
                });
                store.recordAgySession({
                  sessionId: sid,
                  conversationId: translated.conversationId,
                  label: `dispatch:${sid.slice(-6)}`,
                  cwd,
                  mode: 'plan',
                  model: translated.model || cfg.model || '',
                  lastPrompt: taskText || '(延续讨论定案下发)',
                  lastSummary: translated.response,
                  numTurns: translated.numTurns,
                });
              }

              const decision = forceExecute
                ? { action: 'execute', body: parseAgyGateDecision(translated.response).body }
                : parseAgyGateDecision(translated.response);

              if (decision.action === 'discuss') {
                return commandReply(
                  isModern,
                  true,
                  [
                    '[Antigravity 提出质疑 / 需要确认 · 暂未派发给 DSH]',
                    '',
                    decision.body,
                    '',
                    '---',
                    '继续讨论请回复：`/agy <你的回应>`；若确认拍板开干请发：`/agy go`（或 `/agy dispatch --force <补充>`）。',
                  ].join('\n')
                );
              }

              const payloadText = formatTranslatedMessageForDsh(taskText, decision.body);
              let deliveryNote = '';
              if (isSplitCluster) {
                const queued = await orchestrator.sendToPlan({
                  mainSessionId: resolved.mainSessionId,
                  type: 'goal',
                  priority: 'high',
                  content: payloadText,
                });
                deliveryNote = `已自动下发至后台 Plan 收件箱（${queued.messageId}），集群已开始执行。`;
              } else {
                const liveAgent = agent || ctx.agents?.get?.(sid);
                if (liveAgent && typeof liveAgent.followup === 'function') {
                  await liveAgent.followup({
                    id: randomUUID(),
                    role: 'user',
                    content: [{ type: 'text', text: payloadText }],
                    source: { kind: 'dsh-cluster-agy-dispatch' },
                  });
                  deliveryNote = '已自动注入当前 DSH 会话开始执行。';
                } else if (liveAgent && typeof liveAgent.send === 'function') {
                  await liveAgent.send(payloadText);
                  deliveryNote = '已自动发送给当前 DSH 会话开始执行。';
                } else {
                  deliveryNote = '未找到可自动触发的活跃 Agent，你可直接复制上方规格发送给 DSH。';
                }
              }
              return commandReply(
                isModern,
                true,
                [
                  `[Antigravity 把关通过并派发 · ${deliveryNote}]`,
                  '',
                  decision.body,
                ].join('\n')
              );
            } catch (err) {
              return commandReply(isModern, false, `Antigravity 转译派发失败：${err?.message || err}`);
            }
          }

          // Default: /agy <原话> -> non-blocking handoff to warm streaming Antigravity chat tab
          // (never locks the DSH composer; auto-dispatches back to DSH when autoDispatch is ON)
          try {
            const started = agyBridge.sendChatMessage({
              sessionId: sid,
              text: rawInput,
              syncDshHistory: true,
            });
            started.promise.catch((err) => {
              ctx.logger?.warn?.(`dsh-cluster /agy stream turn error: ${err?.message || err}`);
            });
            const cfgNow = store.getSessionAgyConfig(sid);
            return commandReply(
              isModern,
              true,
              [
                `已发送到「Antigravity」实时流式对话页（${cfgNow.autoDispatch ? '自动指挥 DSH 已开启：AGY 决策后会自动下发指令给当前 DSH' : '手动派发模式'}）。`,
                '请切到顶部「Antigravity」标签页查看逐字流式回复与继续交流；本输入框已立即释放。',
              ].join('\n')
            );
          } catch (err) {
            return commandReply(isModern, false, `Antigravity 调用失败：${err?.message || err}`);
          }
        },
      })
    );
  }

  // 7. Register HTTP API (including native streaming Antigravity chat endpoints)
  const sessionFingerprintCache = new Map(); // sessionId -> fingerprint string
  const getSessionFingerprint = (sid, preloadedMessages = null) => {
    const key = String(sid || '').trim();
    if (!key) return '';
    if (Array.isArray(preloadedMessages) && preloadedMessages.length > 0) {
      const fp = computeDshSessionFingerprint(preloadedMessages);
      if (fp) sessionFingerprintCache.set(key, fp);
      return fp;
    }
    const cached = sessionFingerprintCache.get(key);
    if (cached) return cached;
    const savedKey = store.getSessionAgyConfig(key).dshFirstMsgKey;
    if (savedKey) {
      sessionFingerprintCache.set(key, savedKey);
      return savedKey;
    }
    const msgs = readSessionMessages(ctx, null, key);
    const fp = computeDshSessionFingerprint(msgs);
    if (fp) sessionFingerprintCache.set(key, fp);
    return fp;
  };

  const detectAgyForkInfo = (sessionId, preloadedMessages = null) => {
    const sid = String(sessionId || '').trim();
    if (!sid) return { forkContext: null, inheritCandidates: [] };
    const cfg = store.getSessionAgyConfig(sid);
    if (cfg.conversationId || (Array.isArray(cfg.chatMessages) && cfg.chatMessages.length > 0)) {
      return { forkContext: null, inheritCandidates: [] };
    }
    const header = readSessionHeader(ctx, null, sid);
    if (isSubagentHeader(header)) {
      return { forkContext: null, inheritCandidates: [] };
    }
    const cwd = header.cwd || resolveAgentCwd(ctx, sid);
    const allCandidates = store.listInheritableAgyConfigs({ excludeSessionId: sid, cwd, limit: 12 });
    if (allCandidates.length === 0) return { forkContext: null, inheritCandidates: [] };

    const explicitParent =
      header.forkedFrom ||
      header.sourceSession ||
      (header.isSeeded ? header.parentSession : '') ||
      '';

    const inheritCandidates = allCandidates
      .filter((c) => c.sameWorkspace || (explicitParent && c.sessionId === explicitParent))
      .slice(0, 8)
      .map((c) => ({
        sessionId: c.sessionId,
        conversationId: c.conversationId,
        sameWorkspace: c.sameWorkspace,
        messageCount: c.messageCount,
        syncedMessageCount: c.syncedMessageCount,
        lastContextTokens: c.lastContextTokens,
        compactCount: c.compactCount,
        model: c.model,
        mode: c.mode,
        lastSummary: c.lastSummary,
        updatedAt: c.updatedAt,
      }));

    if (cfg.forkOfferDismissed) {
      return { forkContext: null, inheritCandidates };
    }

    let matched = null;
    let matchReason = '';

    if (explicitParent) {
      const parentCand = allCandidates.find((c) => c.sessionId === explicitParent);
      if (parentCand) {
        matched = parentCand;
        matchReason = 'parent';
      }
    }

    if (!matched && header.isSeeded) {
      const curFp = getSessionFingerprint(sid, preloadedMessages);
      if (curFp) {
        for (const cand of allCandidates) {
          const candFp = cand.dshFirstMsgKey || getSessionFingerprint(cand.sessionId);
          if (candFp && candFp === curFp) {
            matched = cand;
            matchReason = 'fingerprint';
            break;
          }
        }
      }
      if (!matched) {
        const sameWs = allCandidates.find((c) => c.sameWorkspace);
        if (sameWs) {
          matched = sameWs;
          matchReason = 'workspace_seed';
        }
      }
    }

    const forkContext = matched
      ? {
          sourceSessionId: matched.sessionId,
          conversationId: matched.conversationId,
          matchReason,
          messageCount: matched.messageCount,
          syncedMessageCount: matched.syncedMessageCount,
          lastContextTokens: matched.lastContextTokens,
          compactCount: matched.compactCount,
          model: matched.model,
          mode: matched.mode,
          lastSummary: matched.lastSummary,
          updatedAt: matched.updatedAt,
        }
      : null;

    return { forkContext, inheritCandidates };
  };

  const agyBridge = {
    chat: agyChat,
    login: agyLogin,
    onLogin: () => runtime.refreshAgyCatalog().catch(() => {}),
    getChatState(sessionId, { includeDshMessageCount = true } = {}) {
      const dshMessages = includeDshMessageCount ? readSessionMessages(ctx, null, sessionId) : null;
      const { forkContext, inheritCandidates } = detectAgyForkInfo(sessionId, dshMessages);
      if (!includeDshMessageCount) {
        const state = agyChat.getState(sessionId, { forkContext, inheritCandidates });
        delete state.totalDshMessages;
        return state;
      }
      return agyChat.getState(sessionId, {
        totalDshMessages: dshMessages.length,
        forkContext,
        inheritCandidates,
      });
    },
    inheritChat({ sessionId, fromSessionId, mode = 'adopt' }) {
      const sid = String(sessionId || '').trim();
      const fromSid = String(fromSessionId || '').trim();
      const m = String(mode || 'adopt').trim().toLowerCase();
      if (!sid || !fromSid) throw new Error('缺少源会话或目标会话 ID');
      const dshMessages = readSessionMessages(ctx, null, sid);
      const cwd = resolveAgentCwd(ctx, sid);
      const dshFirstMsgKey = getSessionFingerprint(sid, dshMessages);
      if (m === 'adopt') {
        pendingAgyFeedback.delete(fromSid);
        lastAutoDirectives.delete(fromSid);
        return agyChat.adoptFromSession({
          fromSessionId: fromSid,
          toSessionId: sid,
          currentDshMessageCount: dshMessages.length,
          cwd,
          dshFirstMsgKey,
        });
      }
      if (m === 'branch') {
        return agyChat.branchFromSession({
          fromSessionId: fromSid,
          toSessionId: sid,
          currentDshMessageCount: dshMessages.length,
          cwd,
          dshFirstMsgKey,
          dshMessages,
        });
      }
      throw new Error(`不支持的继承方式：${mode}`);
    },
    dismissForkOffer(sessionId) {
      const sid = String(sessionId || '').trim();
      if (!sid) throw new Error('缺少 sessionId');
      store.setSessionAgyConfig(sid, { forkOfferDismissed: true });
      return { ok: true };
    },
    rewindChat({ sessionId, turns = 1, toMessageId = '' }) {
      const sid = String(sessionId || '').trim();
      if (!sid) throw new Error('缺少 sessionId');
      pendingAgyFeedback.delete(sid);
      lastAutoDirectives.delete(sid);
      const dshMessages = readSessionMessages(ctx, null, sid);
      return agyChat.rewind(sid, { turns, toMessageId, dshMessages });
    },
    sendChatMessage({ sessionId, text, mode, model, syncDshHistory = true, includeTools }) {
      const sid = String(sessionId || '').trim();
      if (sid) lastAutoDirectives.delete(sid);
      const dshMessages = readSessionMessages(ctx, null, sessionId);
      const cwd = resolveAgentCwd(ctx, sessionId);
      return agyChat.sendMessage({
        sessionId,
        text,
        cwd,
        mode,
        model,
        syncDshHistory,
        includeTools,
        dshMessages,
      });
    },
    compactChat({ sessionId, reason = 'manual' }) {
      const sid = String(sessionId || '').trim();
      const cwd = resolveAgentCwd(ctx, sid);
      return agyChat.compact(sid, { cwd, reason });
    },
    async dispatchToDsh({ sessionId, text, userPrompt = '', auto = false, autoLoopCount = 0 }) {
      const sid = String(sessionId || '').trim();
      const body = String(text || '').trim();
      if (!sid) throw new Error('缺少 sessionId');
      if (!body) throw new Error('派发给 DSH 的内容不能为空');

      const liveAgent = ctx.agents?.get?.(sid);
      const resolved = activeRole(store, liveAgent || { id: sid });
      const isSplitCluster = Boolean(
        resolved && resolved.cluster.status === 'active' && resolved.cluster.policy?.topology !== 'unified'
      );
      const payloadText = formatTranslatedMessageForDsh(userPrompt, body);
      const dshMessagesBefore = readSessionMessages(ctx, liveAgent, sid);
      const cfg = store.getSessionAgyConfig(sid);

      if (isSplitCluster) {
        const notices = resolved.cluster.pendingMainNotices || [];
        const lastNoticeId = notices.length > 0 ? notices[notices.length - 1].id : '';
        const queued = await orchestrator.sendToPlan({
          mainSessionId: resolved.mainSessionId,
          type: 'goal',
          priority: 'high',
          content: payloadText,
        });
        if (cfg.autoFeedback) {
          pendingAgyFeedback.set(sid, {
            target: 'cluster_plan',
            autoLoopCount: Number(autoLoopCount || 0),
            baselineCount: dshMessagesBefore.length,
            lastNoticeId,
            dispatchedAt: Date.now(),
          });
        }
        return {
          ok: true,
          auto: Boolean(auto),
          target: 'cluster_plan',
          messageId: queued.messageId,
          note: `${auto ? '已自动' : '已'}下发至集群 Plan 收件箱（${queued.messageId}），后台已开始执行。`,
        };
      }

      if (liveAgent && typeof liveAgent.followup === 'function') {
        const dispatchId = randomUUID();
        if (cfg.autoFeedback) {
          pendingAgyFeedback.set(sid, {
            target: 'dsh_session',
            autoLoopCount: Number(autoLoopCount || 0),
            baselineCount: dshMessagesBefore.length,
            anchorKey: dshMessagesBefore.length > 0 ? computeMessageSignature(dshMessagesBefore.at(-1)) : '',
            dispatchId,
            lastAssistantKey: findLastAssistantSignature(dshMessagesBefore).signature,
            lastNoticeId: '',
            dispatchedAt: Date.now(),
          });
        }
        await liveAgent.followup({
          id: dispatchId,
          role: 'user',
          content: [{ type: 'text', text: payloadText }],
          source: { kind: 'dsh-cluster-agy-dispatch' },
        });
        return {
          ok: true,
          auto: Boolean(auto),
          target: 'dsh_session',
          note: `${auto ? '已自动' : '已'}注入当前 DSH「对话」页，DeepSeek 已开始执行。`,
        };
      }
      if (liveAgent && typeof liveAgent.send === 'function') {
        if (cfg.autoFeedback) {
          pendingAgyFeedback.set(sid, {
            target: 'dsh_session',
            autoLoopCount: Number(autoLoopCount || 0),
            baselineCount: dshMessagesBefore.length,
            anchorKey: dshMessagesBefore.length > 0 ? computeMessageSignature(dshMessagesBefore.at(-1)) : '',
            dispatchId: '',
            lastAssistantKey: findLastAssistantSignature(dshMessagesBefore).signature,
            lastNoticeId: '',
            dispatchedAt: Date.now(),
          });
        }
        await liveAgent.send(payloadText);
        return {
          ok: true,
          auto: Boolean(auto),
          target: 'dsh_session',
          note: `${auto ? '已自动' : '已'}发送至当前 DSH「对话」页开始执行。`,
        };
      }
      throw new Error('当前 DSH 主会话未处于打开状态，无法自动注入执行');
    },

    async triggerAutoFeedback({ sessionId, sourceLabel, extraSummary = '', autoLoopCount = 1 }) {
      const sid = String(sessionId || '').trim();
      let cfg = store.getSessionAgyConfig(sid);
      if (!sid || !cfg.autoFeedback) return null;
      const curState = agyChat.getState(sid);
      if (curState.status === 'streaming') return null;

      const cwd = resolveAgentCwd(ctx, sid);

      // Compact the current AGY conversation when it reaches the configured token threshold.
      if (
        cfg.autoCompactTokens > 0 &&
        cfg.conversationId &&
        cfg.lastContextTokens >= cfg.autoCompactTokens
      ) {
        try {
          const compactRun = agyChat.compact(sid, { cwd, reason: 'auto' });
          const compactResult = await compactRun.promise;
          if (compactResult.aborted) return null;
          cfg = store.getSessionAgyConfig(sid);
        } catch (compactErr) {
          ctx.logger?.warn?.(`dsh-cluster agy auto-compact skipped: ${compactErr?.message || compactErr}`);
        }
      }

      const dshMessages = readSessionMessages(ctx, null, sid);
      const hasPrior = Boolean(cfg.conversationId || cfg.pendingHandover || cfg.compactCount > 0);
      const rawStartIdx = hasPrior ? cfg.syncedMessageCount : 0;
      const startIdx = resolveCompactionSafeStartIndex(dshMessages, rawStartIdx).startIndex;
      const includeTools = Boolean(cfg.syncIncludeTools);
      const hist = formatDshHistoryForAgy(dshMessages, { startIndex: startIdx, includeTools });
      if (!hist.text && !extraSummary) return null;

      const maxAutoRounds = cfg.maxAutoRounds === 0 ? 0 : cfg.maxAutoRounds || 10;
      const allowAutoDispatch = cfg.autoDispatch && (maxAutoRounds === 0 || autoLoopCount < maxAutoRounds);
      const prompt = buildDshFeedbackPrompt({
        sourceLabel,
        dshHistory: hist.text,
        extraSummary,
        allowAutoDispatch,
        autoLoopCount,
        maxAutoRounds,
      });
      const charHint = hist.chars > 0 ? `，${hist.chars >= 1000 ? `${(hist.chars / 1000).toFixed(1)}K` : hist.chars} 字` : '';
      const started = agyChat.sendMessage({
        sessionId: sid,
        text: sourceLabel,
        displayText: `[自动回传验收] ${sourceLabel}${hist.includedCount > 0 ? `（新增 ${hist.includedCount} 段${charHint}）` : ''}`,
        cwd,
        syncDshHistory: true,
        includeTools,
        dshMessages,
        isAutoFeedback: true,
        autoLoopCount,
        preformattedPrompt: prompt,
      });
      started.promise.catch((err) => {
        ctx.logger?.warn?.(`dsh-cluster agy auto-feedback error: ${err?.message || err}`);
      });
      return started;
    },
  };

  // Automatic AGY -> DSH dispatch when Antigravity emits a ```dsh-directive``` block
  handleAgyTurnComplete = async ({ sessionId, assistantMsg, rawUserText, isAutoFeedback, autoLoopCount }) => {
    const cfg = store.getSessionAgyConfig(sessionId);
    const maxAutoRounds = cfg.maxAutoRounds === 0 ? 0 : cfg.maxAutoRounds || 10;
    if (!cfg.autoDispatch || (maxAutoRounds > 0 && autoLoopCount >= maxAutoRounds)) return null;
    const { directive } = extractDshDirective(assistantMsg?.text || '');
    if (!directive) {
      lastAutoDirectives.delete(sessionId);
      return null;
    }
    const normalized = normalizeDirectiveForLoopCheck(directive);
    const prevNormalized = lastAutoDirectives.get(sessionId) || '';
    if (isAutoFeedback && normalized && prevNormalized && normalized === prevNormalized) {
      lastAutoDirectives.delete(sessionId);
      return {
        target: 'guard',
        note: '检测到连续两轮下发了重复指令，已自动暂停联动并交由你确认。',
        auto: true,
        at: new Date().toISOString(),
      };
    }
    if (normalized) lastAutoDirectives.set(sessionId, normalized);
    try {
      const res = await agyBridge.dispatchToDsh({
        sessionId,
        text: directive,
        userPrompt: rawUserText,
        auto: true,
        autoLoopCount: Number(autoLoopCount || 0) + 1,
      });
      return {
        target: res.target,
        note: res.note,
        auto: true,
        at: new Date().toISOString(),
      };
    } catch (err) {
      return {
        target: 'error',
        note: `自动派发失败：${err?.message || err}`,
        auto: true,
        at: new Date().toISOString(),
      };
    }
  };

  // Built-in DSH-model supervisor + 2-in-1 MCP hub bridge (always enabled, zero agy.exe calls)
  const getLegacyAgySummary = (sessionId) => {
    const sid = String(sessionId || '').trim();
    const header = sid ? readSessionHeader(ctx, null, sid) : {};
    const cwd = String(header?.cwd || (sid ? resolveAgentCwd(ctx, sid) : '')).trim();
    const directCfg = sid ? store.getSessionAgyConfig(sid) : null;
    let sourceSid = directCfg && (directCfg.chatMessages?.length > 0 || directCfg.pendingHandover) ? sid : '';
    if (!sourceSid && cwd) {
      const cwdKey = normalizeCwdKey(cwd);
      const candidates = Object.entries(store.state.sessionAgyConfigs || {})
        .map(([k]) => ({ k, c: store.getSessionAgyConfig(k) }))
        .filter(({ c }) => c.chatMessages?.length > 0 || Boolean(c.pendingHandover))
        .filter(({ c }) => normalizeCwdKey(c.cwd) === cwdKey)
        .sort((a, b) => Date.parse(b.c.updatedAt || 0) - Date.parse(a.c.updatedAt || 0));
      if (candidates.length > 0) sourceSid = candidates[0].k;
    }
    if (!sourceSid) return null;
    const cfg = store.getSessionAgyConfig(sourceSid);
    return {
      sourceSessionId: sourceSid,
      conversationId: cfg.conversationId || '',
      messageCount: (cfg.chatMessages || []).length,
      syncedMessageCount: cfg.syncedMessageCount || 0,
      updatedAt: cfg.updatedAt || null,
    };
  };

  const supervisorBridge = {
    chat: dshSupervisor,
    getState(sessionId, { includeDshMessageCount = true } = {}) {
      const sid = String(sessionId || '').trim();
      const mcpInfo = runtime.getMcpInfo(sid);
      const legacyAgyInfo = getLegacyAgySummary(sid);
      if (!includeDshMessageCount) {
        const st = dshSupervisor.getState(sid, { mcpInfo, legacyAgyInfo });
        delete st.totalDshMessages;
        return st;
      }
      const dshMessages = readSessionMessages(ctx, null, sid);
      return dshSupervisor.getState(sid, {
        totalDshMessages: dshMessages.length,
        mcpInfo,
        legacyAgyInfo,
      });
    },
    getLegacyAgyHistory(sessionId) {
      const sid = String(sessionId || '').trim();
      const summary = getLegacyAgySummary(sid);
      if (!summary) return { ok: true, found: false, messages: [] };
      const cfg = store.getSessionAgyConfig(summary.sourceSessionId);
      return {
        ok: true,
        found: true,
        ...summary,
        messages: (cfg.chatMessages || []).map((m) => ({
          id: m.id,
          role: m.role,
          kind: m.kind || '',
          text: m.text || '',
          createdAt: m.createdAt || null,
        })),
      };
    },
    sendMessage({ sessionId, text, provider, model, reasoningEffort, mode, syncDshHistory = true, includeTools }) {
      const sid = String(sessionId || '').trim();
      if (sid) lastSupAutoDirectives.delete(sid);
      const dshMessages = readSessionMessages(ctx, null, sid);
      return dshSupervisor.sendMessage({
        sessionId: sid,
        text,
        provider,
        model,
        reasoningEffort,
        mode,
        syncDshHistory,
        includeTools,
        dshMessages,
      });
    },
    compact({ sessionId }) {
      const sid = String(sessionId || '').trim();
      const dshMessages = readSessionMessages(ctx, null, sid);
      return dshSupervisor.compact(sid, { dshMessages });
    },
    rewind({ sessionId, turns = 1, toMessageId = '' }) {
      const sid = String(sessionId || '').trim();
      pendingSupFeedback.delete(sid);
      lastSupAutoDirectives.delete(sid);
      const dshMessages = readSessionMessages(ctx, null, sid);
      return dshSupervisor.rewind(sid, { turns, toMessageId, dshMessages });
    },
    async dispatchToDsh({ sessionId, text, userPrompt = '', auto = false, autoLoopCount = 0 }) {
      const sid = String(sessionId || '').trim();
      const body = String(text || '').trim();
      if (!sid) throw new Error('缺少 sessionId');
      if (!body) throw new Error('派发给 DSH 的内容不能为空');

      const liveAgent = ctx.agents?.get?.(sid);
      const resolved = activeRole(store, liveAgent || { id: sid });
      const isSplitCluster = Boolean(
        resolved && resolved.cluster.status === 'active' && resolved.cluster.policy?.topology !== 'unified'
      );
      const payloadText = `【内置监工转译的执行规格】\n${body}`;
      const dshMessagesBefore = readSessionMessages(ctx, liveAgent, sid);
      const cfg = store.getSessionSupervisorConfig(sid);

      if (isSplitCluster) {
        const notices = resolved.cluster.pendingMainNotices || [];
        const lastNoticeId = notices.length > 0 ? notices[notices.length - 1].id : '';
        const queued = await orchestrator.sendToPlan({
          mainSessionId: resolved.mainSessionId,
          type: 'goal',
          priority: 'high',
          content: payloadText,
        });
        if (cfg.autoFeedback) {
          pendingSupFeedback.set(sid, {
            target: 'cluster_plan',
            autoLoopCount: Number(autoLoopCount || 0),
            baselineCount: dshMessagesBefore.length,
            lastNoticeId,
            dispatchedAt: Date.now(),
          });
        }
        return {
          ok: true,
          auto: Boolean(auto),
          target: 'cluster_plan',
          messageId: queued.messageId,
          note: `${auto ? '已自动' : '已'}下发至集群 Plan 收件箱（${queued.messageId}），后台已开始执行。`,
        };
      }

      if (liveAgent && typeof liveAgent.followup === 'function') {
        const dispatchId = randomUUID();
        if (cfg.autoFeedback) {
          pendingSupFeedback.set(sid, {
            target: 'dsh_session',
            autoLoopCount: Number(autoLoopCount || 0),
            baselineCount: dshMessagesBefore.length,
            anchorKey: dshMessagesBefore.length > 0 ? computeMessageSignature(dshMessagesBefore.at(-1)) : '',
            dispatchId,
            lastAssistantKey: findLastAssistantSignature(dshMessagesBefore).signature,
            lastNoticeId: '',
            dispatchedAt: Date.now(),
          });
        }
        await liveAgent.followup({
          id: dispatchId,
          role: 'user',
          content: [{ type: 'text', text: payloadText }],
          source: { kind: 'dsh-cluster-mcp-dispatch' },
        });
        return {
          ok: true,
          auto: Boolean(auto),
          target: 'dsh_session',
          note: `${auto ? '已自动' : '已'}注入当前 DSH「对话」页开始执行。`,
        };
      }
      if (liveAgent && typeof liveAgent.send === 'function') {
        if (cfg.autoFeedback) {
          pendingSupFeedback.set(sid, {
            target: 'dsh_session',
            autoLoopCount: Number(autoLoopCount || 0),
            baselineCount: dshMessagesBefore.length,
            anchorKey: dshMessagesBefore.length > 0 ? computeMessageSignature(dshMessagesBefore.at(-1)) : '',
            dispatchId: '',
            lastAssistantKey: findLastAssistantSignature(dshMessagesBefore).signature,
            lastNoticeId: '',
            dispatchedAt: Date.now(),
          });
        }
        await liveAgent.send(payloadText);
        return {
          ok: true,
          auto: Boolean(auto),
          target: 'dsh_session',
          note: `${auto ? '已自动' : '已'}发送至当前 DSH「对话」页开始执行。`,
        };
      }
      throw new Error('当前 DSH 主会话未处于打开状态，无法自动注入执行');
    },
    triggerAutoFeedback({ sessionId, sourceLabel, extraSummary = '', autoLoopCount = 1 }) {
      const sid = String(sessionId || '').trim();
      const cfg = store.getSessionSupervisorConfig(sid);
      if (!sid || !cfg.autoFeedback) return null;
      const curState = dshSupervisor.getState(sid);
      if (curState.status === 'streaming') return null;

      const dshMessages = readSessionMessages(ctx, null, sid);
      const hasPrior = Boolean(cfg.childSessionId || cfg.pendingHandover || cfg.compactCount > 0);
      const rawStartIdx = hasPrior ? cfg.syncedMessageCount : 0;
      const startIdx = resolveCompactionSafeStartIndex(dshMessages, rawStartIdx).startIndex;
      const includeTools = Boolean(cfg.syncIncludeTools);
      const hist = formatDshHistoryForAgy(dshMessages, { startIndex: startIdx, includeTools });
      if (!hist.text && !extraSummary) return null;

      const maxAutoRounds = cfg.maxAutoRounds === 0 ? 0 : cfg.maxAutoRounds || 10;
      const allowAutoDispatch = cfg.autoDispatch && (maxAutoRounds === 0 || autoLoopCount < maxAutoRounds);
      const prompt = buildDshSupervisorFeedbackPrompt({
        sourceLabel,
        dshHistory: hist.text,
        extraSummary,
        allowAutoDispatch,
        autoLoopCount,
        maxAutoRounds,
      });
      const charHint = hist.chars > 0 ? `，${hist.chars >= 1000 ? `${(hist.chars / 1000).toFixed(1)}K` : hist.chars} 字` : '';
      const started = dshSupervisor.sendMessage({
        sessionId: sid,
        text: sourceLabel,
        displayText: `[自动回传验收] ${sourceLabel}${hist.includedCount > 0 ? `（新增 ${hist.includedCount} 段${charHint}）` : ''}`,
        syncDshHistory: true,
        includeTools,
        dshMessages,
        isAutoFeedback: true,
        autoLoopCount,
        preformattedPrompt: prompt,
      });
      started.promise.catch((err) => {
        ctx.logger?.warn?.(`dsh-cluster supervisor auto-feedback error: ${err?.message || err}`);
      });
      return started;
    },
  };

  handleSupTurnComplete = async ({ sessionId, assistantMsg, rawUserText, isAutoFeedback, autoLoopCount }) => {
    const cfg = store.getSessionSupervisorConfig(sessionId);
    const maxAutoRounds = cfg.maxAutoRounds === 0 ? 0 : cfg.maxAutoRounds || 10;
    if (!cfg.autoDispatch || (maxAutoRounds > 0 && autoLoopCount >= maxAutoRounds)) return null;
    const { directive } = extractDshDirective(assistantMsg?.text || '');
    if (!directive) {
      lastSupAutoDirectives.delete(sessionId);
      return null;
    }
    const normalized = normalizeDirectiveForLoopCheck(directive);
    const prevNormalized = lastSupAutoDirectives.get(sessionId) || '';
    if (isAutoFeedback && normalized && prevNormalized && normalized === prevNormalized) {
      lastSupAutoDirectives.delete(sessionId);
      return {
        target: 'guard',
        note: '检测到连续两轮下发了重复指令，已自动暂停联动并交由你确认。',
        auto: true,
        at: new Date().toISOString(),
      };
    }
    if (normalized) lastSupAutoDirectives.set(sessionId, normalized);
    try {
      const res = await supervisorBridge.dispatchToDsh({
        sessionId,
        text: directive,
        userPrompt: rawUserText,
        auto: true,
        autoLoopCount: Number(autoLoopCount || 0) + 1,
      });
      return {
        target: res.target,
        note: res.note,
        auto: true,
        at: new Date().toISOString(),
      };
    } catch (err) {
      return {
        target: 'error',
        note: `自动派发失败：${err?.message || err}`,
        auto: true,
        at: new Date().toISOString(),
      };
    }
  };

  // Automatic DSH -> AGY / Built-in DSH Supervisor feedback when a root DSH session finishes executing a directive
  ctx.effect(() =>
    ctx.on(
      'agent/status',
      ({ agent, status }) => {
        if (status !== 'idle') return;
        const sid = String(agent?.session?.id ?? agent?.id ?? '');
        const hasPendingReply = (dshMessages, pending) => {
          const resolved = resolveCompactionSafeStartIndex(dshMessages, pending.baselineCount, {
            anchorKey: pending.anchorKey || '',
            dispatchMessageId: pending.dispatchId || '',
            fallbackTail: 12,
          });
          const delta = dshMessages.slice(resolved.startIndex);
          const hasAssistant = delta.some((m) => String(m?.role || '').toLowerCase() === 'assistant');
          if (!resolved.compacted || resolved.relocated) return hasAssistant;
          const curLastKey = findLastAssistantSignature(dshMessages).signature;
          return hasAssistant && (dshMessages.length < pending.baselineCount || (curLastKey && curLastKey !== pending.lastAssistantKey));
        };
        const pendingSup = pendingSupFeedback.get(sid);
        if (pendingSup && pendingSup.target === 'dsh_session') {
          const dshMessages = readSessionMessages(ctx, agent, sid);
          if (hasPendingReply(dshMessages, pendingSup)) {
            pendingSupFeedback.delete(sid);
            supervisorBridge.triggerAutoFeedback({
              sessionId: sid,
              sourceLabel: 'DSH 主会话已完成本轮执行',
              autoLoopCount: pendingSup.autoLoopCount || 1,
            });
          }
        }
        const pending = pendingAgyFeedback.get(sid);
        if (!pending || pending.target !== 'dsh_session') return;
        const dshMessages = readSessionMessages(ctx, agent, sid);
        if (!hasPendingReply(dshMessages, pending)) return;
        pendingAgyFeedback.delete(sid);
        agyBridge.triggerAutoFeedback({
          sessionId: sid,
          sourceLabel: 'DeepSeek 已完成本轮执行',
          autoLoopCount: pending.autoLoopCount || 1,
        });
      },
      { global: true }
    )
  );

  // Automatic Cluster Plan -> AGY / Built-in DSH Supervisor feedback when Plan delivers final / blocked notice
  ctx.effect(() =>
    store.onChange((reason) => {
      if (reason !== 'notice:recorded' && reason !== 'notice:delivery') return;
      for (const [sid, pending] of [...pendingSupFeedback.entries()]) {
        if (pending.target !== 'cluster_plan') continue;
        const cluster = store.getCluster(sid);
        const notices = cluster?.pendingMainNotices || [];
        const latest = notices[notices.length - 1];
        if (!latest || latest.id === pending.lastNoticeId) continue;
        if (!['final', 'blocked', 'needs_input'].includes(latest.kind)) continue;
        pendingSupFeedback.delete(sid);
        if (latest.kind === 'needs_input') continue;
        supervisorBridge.triggerAutoFeedback({
          sessionId: sid,
          sourceLabel: `集群 Plan 回报（${latest.kind}）`,
          extraSummary: latest.text,
          autoLoopCount: pending.autoLoopCount || 1,
        });
      }
      for (const [sid, pending] of [...pendingAgyFeedback.entries()]) {
        if (pending.target !== 'cluster_plan') continue;
        const cluster = store.getCluster(sid);
        const notices = cluster?.pendingMainNotices || [];
        const latest = notices[notices.length - 1];
        if (!latest || latest.id === pending.lastNoticeId) continue;
        if (!['final', 'blocked', 'needs_input'].includes(latest.kind)) continue;
        pendingAgyFeedback.delete(sid);
        if (latest.kind === 'needs_input') continue;
        agyBridge.triggerAutoFeedback({
          sessionId: sid,
          sourceLabel: `集群 Plan 回报（${latest.kind}）`,
          extraSummary: latest.text,
          autoLoopCount: pending.autoLoopCount || 1,
        });
      }
    })
  );

  registerClusterApi(ctx, store, orchestrator, agyDisabled ? null : agyBridge, mcpBridge, supervisorBridge);
  return { store, orchestrator, agyRunner, agyChat, mcpBridge, dshSupervisor };
}
