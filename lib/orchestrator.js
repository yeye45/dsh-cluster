/**
 * Asynchronous Main <-> Plan cluster orchestrator (v0.2).
 *
 * New in v0.2:
 * - Architecture templates (split vs unified Main+Plan, requireReview gate, maxConcurrent/maxTotalNodes)
 * - Per-role model & reasoningEffort policies (pinned lock vs allowlist pool vs min~max effort range)
 * - Cache-friendly warm subagent reuse (`reuseSubagent`) with context-compaction health warnings
 * - Scope-aware lessons attached explicitly in user message (never mutating static system prompt)
 * - Directive fast-track & emergency direct user intervention synced back to Plan & Main
 */
import { randomUUID } from 'node:crypto';
import {
  normalizeRedteamRole,
  resolveEffectiveModelRoute,
  validateSpawnPermission,
} from './roles.js';
import { sanitizeSubagentReport } from './guard.js';

function nowIso() {
  return new Date().toISOString();
}

export function buildHandoffSummary(cluster) {
  if (!cluster) return '';
  const nodes = Object.values(cluster.nodes || {}).filter((n) => n.role !== 'main');
  const done = nodes.filter((n) => n.status === 'done');
  const active = nodes.filter((n) => ['running', 'waiting', 'cancelled'].includes(n.status));
  const latestCp = [...(cluster.checkpoints || [])].reverse().find((c) => c.clean);

  if (nodes.length === 0 && (cluster.inbox || []).length === 0 && !latestCp) {
    return '';
  }

  const lines = [];
  if (latestCp) {
    lines.push(`- 最近干净检查点（${latestCp.createdAt}）：${latestCp.summary}`);
    if (latestCp.completedTasks.length > 0) {
      lines.push(`- 已完成任务：${latestCp.completedTasks.join('；')}`);
    }
    if (latestCp.pendingTasks.length > 0) {
      lines.push(`- 待处理任务：${latestCp.pendingTasks.join('；')}`);
    }
  }
  if (done.length > 0) {
    lines.push(
      `- 已完成子代理（${done.length}）：` +
        done
          .slice(-6)
          .map((n) => `[${n.role}:${n.label}] ${n.summary || '已完成'}`)
          .join(' | ')
    );
  }
  if (active.length > 0) {
    lines.push(
      `- 退出时未完成/已中止节点（${active.length}）：` +
        active.map((n) => `${n.role}:${n.label}(${n.status})`).join(', ')
    );
  }
  return lines.join('\n');
}

export class ClusterOrchestrator {
  constructor(store, runtime = {}) {
    this.store = store;
    this.planOperations = new Map();
    this.runtime = {
      getSessionMeta: runtime.getSessionMeta || (() => null),
      getModelCatalog: runtime.getModelCatalog || (() => []),
      getAgyStatus: runtime.getAgyStatus || (() => null),
      refreshAgyCatalog: runtime.refreshAgyCatalog || (async () => null),
      getHostStatus: runtime.getHostStatus || (() => null),
      getActiveJobs: runtime.getActiveJobs || (() => []),
      spawnSubagent: runtime.spawnSubagent || (async () => ({ sessionId: `sim-${randomUUID().slice(0, 8)}` })),
      sendToSubagent: runtime.sendToSubagent || (async () => ({ ok: true })),
      cancelSubagent: runtime.cancelSubagent || (async () => ({ ok: true })),
      onClusterStateChanged: runtime.onClusterStateChanged || (() => {}),
    };
  }

  detectForkContext(sessionId) {
    const meta = this.runtime.getSessionMeta(sessionId);
    const parentId = meta?.forkedFrom || meta?.parentSession || null;
    if (!parentId) return null;
    const parentCluster = this.store.getCluster(parentId);
    if (!parentCluster) return null;
    const planNode = parentCluster.planNodeId ? parentCluster.nodes[parentCluster.planNodeId] : null;
    const planHealthy = Boolean(
      parentCluster.status === 'active' &&
        planNode &&
        ['running', 'idle', 'waiting'].includes(planNode.status)
    );
    const forkTime = meta?.forkedAt || meta?.createdAt || null;
    const cleanCp = this.store.getLatestCleanCheckpoint(parentId, forkTime);
    return {
      sourceMainSessionId: String(parentId),
      sourceStatus: parentCluster.status,
      canAdopt: planHealthy,
      activePlanLabel: planNode?.label || null,
      cleanCheckpointBeforeFork: cleanCp,
    };
  }

  enableCluster({
    mainSessionId,
    mode = 'fresh', // fresh | resume | checkpoint | adopt
    templateId = null,
    policyOverrides = {},
    sourceMainSessionId = null,
    beforeIso = null,
    roleOverrides = {},
  }) {
    const id = String(mainSessionId);
    const meta = this.runtime.getSessionMeta(id);
    if (meta?.isSubagent) {
      throw new Error('不能在后台子会话内开启集群模式，请切回 Main 主会话操作');
    }
    const preset = meta?.preset || 'standard';

    if (mode === 'adopt') {
      const src = sourceMainSessionId || this.detectForkContext(id)?.sourceMainSessionId;
      if (!src) throw new Error('未检测到可过继接管的源集群会话');
      const adopted = this.store.adoptCluster({
        fromMainSessionId: src,
        toMainSessionId: id,
        preset,
      });
      this.runtime.onClusterStateChanged(id, 'adopted');
      this.runtime.onClusterStateChanged(src, 'detached');
      return { ok: true, mode: 'adopt', cluster: adopted };
    }

    if (mode === 'checkpoint') {
      const src = sourceMainSessionId || this.detectForkContext(id)?.sourceMainSessionId;
      if (!src) throw new Error('未检测到源集群会话，无法按检查点开启');
      const cp = this.store.getLatestCleanCheckpoint(src, beforeIso || meta?.forkedAt || null);
      const cluster = this.store.createOrEnableCluster({
        mainSessionId: id,
        preset,
        templateId,
        policyOverrides,
        roleOverrides,
        forkedFrom: src,
        initialCheckpoints: cp ? [cp] : [],
      });
      if (cp) {
        this.store.enqueueInbox(id, {
          type: 'goal',
          priority: 'high',
          content: `[从检查点 ${cp.id} 恢复]\n背景摘要：${cp.summary}\n已完成：${cp.completedTasks.join('；') || '无'}\n待继续：${cp.pendingTasks.join('；') || '等待 Main 新指令'}`,
        });
      }
      this.runtime.onClusterStateChanged(id, 'enabled:checkpoint');
      return { ok: true, mode: 'checkpoint', cluster, restoredCheckpoint: cp };
    }

    if (mode === 'resume') {
      const existing = this.store.getCluster(id);
      if (!existing) {
        const created = this.store.createOrEnableCluster({
          mainSessionId: id,
          preset,
          templateId,
          policyOverrides,
          roleOverrides,
        });
        this.runtime.onClusterStateChanged(id, 'enabled:fresh');
        return { ok: true, mode: 'fresh', cluster: created };
      }
      const resumed = this.store.createOrEnableCluster({
        mainSessionId: id,
        preset,
        templateId,
        policyOverrides,
        roleOverrides,
      });
      resumed.pendingMainHandoff = null;
      this.store.save('cluster:resumed');
      this.runtime.onClusterStateChanged(id, 'enabled:resume');
      return { ok: true, mode: 'resume', cluster: resumed };
    }

    const existing = this.store.getCluster(id);
    if (existing && existing.status === 'exited') {
      existing.planNodeId = null;
      existing.inbox = [];
      existing.pendingMainHandoff = null;
    }
    const cluster = this.store.createOrEnableCluster({
      mainSessionId: id,
      preset,
      templateId,
      policyOverrides,
      roleOverrides,
      forkedFrom: sourceMainSessionId || meta?.forkedFrom || null,
    });
    this.runtime.onClusterStateChanged(id, 'enabled:fresh');
    return { ok: true, mode: 'fresh', cluster };
  }

  async exitCluster({ mainSessionId, strategy = 'cancel', force = false }) {
    const id = String(mainSessionId);
    const cluster = this.store.getCluster(id);
    if (!cluster || cluster.status === 'exited') {
      return { ok: true, alreadyExited: true, handoffSummary: '' };
    }

    const activeNodes = this.store.getActiveSubNodes(id);

    if (activeNodes.length > 0 && !force) {
      return {
        ok: false,
        needsConfirmation: true,
        activeCount: activeNodes.length,
        activeNodes: activeNodes.map((n) => ({ id: n.id, role: n.role, label: n.label, status: n.status })),
        message: `后台仍有 ${activeNodes.length} 个活跃代理，请确认：级联中止并退出（cancel）或等待收尾后退出（drain）。`,
      };
    }

    if (strategy === 'drain' && activeNodes.length > 0) {
      cluster.status = 'draining';
      cluster.updatedAt = nowIso();
      this.store.save('cluster:draining');
      this.runtime.onClusterStateChanged(id, 'draining');
      return {
        ok: true,
        status: 'draining',
        activeCount: activeNodes.length,
        message: '已进入收尾模式：不再派发新子代理，待当前活跃代理完成后自动退出集群。',
      };
    }

    for (const node of activeNodes) {
      if (node.sessionId) {
        try {
          await this.runtime.cancelSubagent(node.sessionId);
        } catch {
          // ignore
        }
      }
      this.store.updateNode(id, node.id, { status: 'cancelled' });
    }

    const handoff = buildHandoffSummary(cluster);
    cluster.status = 'exited';
    if (cluster.nodes[cluster.mainNodeId]) {
      cluster.nodes[cluster.mainNodeId].status = 'exited';
    }
    cluster.pendingMainHandoff = handoff || null;
    cluster.updatedAt = nowIso();
    this.store.save('cluster:exited');
    this.runtime.onClusterStateChanged(id, 'exited');
    return {
      ok: true,
      status: 'exited',
      cancelledCount: activeNodes.length,
      handoffSummary: handoff,
    };
  }

  async sendToPlan({
    mainSessionId,
    type = 'goal', // goal | amend | note | directive
    content,
    priority = 'normal',
    contextBrief = '',
    targetNodeId = null,
    pinAsLesson = false,
    lessonTags = [],
  }) {
    const id = String(mainSessionId);
    const cluster = this.store.getCluster(id);
    if (!cluster || cluster.status !== 'active') {
      throw new Error('当前会话未处于活跃集群模式，请先开启集群');
    }
    if (cluster.policy?.topology === 'unified') {
      throw new Error('当前为合体直连模式（Main+Plan 不分离），请直接调用 cluster_spawn / cluster_reuse');
    }
    const text = String(content || '').trim();
    if (!text) throw new Error('投递给 Plan 的指令内容不能为空');

    const effectivePriority = type === 'directive' ? 'high' : priority;
    const fullContent = contextBrief ? `[前情背景]\n${contextBrief}\n\n[指令]\n${text}` : text;
    const item = this.store.enqueueInbox(id, {
      type,
      content: fullContent,
      priority: effectivePriority,
      targetNodeId,
    });

    let pinnedLesson = null;
    if (pinAsLesson) {
      pinnedLesson = this.store.addLesson(id, {
        text,
        tags: lessonTags,
        visibility: 'global',
        source: 'user',
        sourceNodeId: cluster.mainNodeId,
      });
    }

    this._lastWake = this._queuePlanOperation(id, () => this._wakePlan(id, item)).catch(() => {
      // The inbox item stays pending. The affected node records the failure.
    });

    return {
      ok: true,
      queued: true,
      messageId: item.id,
      type,
      pinnedLessonId: pinnedLesson?.id || null,
      planNodeId: cluster.planNodeId,
      pendingInboxCount: cluster.inbox.filter((m) => m.status === 'pending').length,
      note:
        type === 'directive'
          ? '高优纠偏指令已进入 Plan 收件箱，后台异步唤醒。'
          : '指令已进入 Plan 收件箱，后台异步唤醒。',
    };
  }

  /**
   * Emergency direct user intervention on a misbehaving subagent (from right-sidebar UI).
   * Immediately sends corrective guidance to the subagent AND syncs back to Plan Inbox + Main notices
   * so the upper layers never lose track of the override.
   */
  async directIntervene({
    mainSessionId,
    nodeId,
    message,
    pinAsLesson = true,
    tags = [],
  }) {
    const id = String(mainSessionId);
    const cluster = this.store.getCluster(id);
    if (!cluster) throw new Error(`未找到集群：${id}`);
    const node = cluster.nodes[nodeId];
    if (!node) throw new Error(`未找到目标子代理：${nodeId}`);
    const text = String(message || '').trim();
    if (!text) throw new Error('纠偏指令不能为空');

    if (node.sessionId) {
      await this.runtime.sendToSubagent(
        node.sessionId,
        `[用户紧急纠偏指令（已同步 Plan/Main）]\n${text}\n请立即按此更简方法调整执行。`
      );
      this.store.updateNode(id, nodeId, { status: 'running' });
    }

    // Sync notice to Plan Inbox (if split topology)
    let inboxMsg = null;
    if (cluster.policy?.topology !== 'unified') {
      inboxMsg = this.store.enqueueInbox(id, {
        type: 'user_override_notice',
        priority: 'high',
        targetNodeId: nodeId,
        content: `用户已直接对子代理 ${node.label}（${nodeId}）下达纠偏指令：${text}`,
      });
    }

    // Sync notice to Main
    const notice = {
      id: `notice-${randomUUID().slice(0, 8)}`,
      createdAt: nowIso(),
      text: `已对 ${node.label} 直接下达纠偏并同步给 Plan：${text.slice(0, 140)}`,
    };
    cluster.pendingMainNotices = [...(cluster.pendingMainNotices || []).slice(-19), notice];

    let lesson = null;
    if (pinAsLesson) {
      lesson = this.store.addLesson(id, {
        text,
        tags: tags.length > 0 ? tags : node.domainTags || [],
        visibility: 'global',
        source: 'user',
        sourceNodeId: nodeId,
      });
    }

    this.store.save('node:direct-intervene');
    return {
      ok: true,
      nodeId,
      inboxMessageId: inboxMsg?.id || null,
      lessonId: lesson?.id || null,
    };
  }

  _queuePlanOperation(mainSessionId, operation) {
    const previous = this.planOperations.get(mainSessionId);
    const next = (previous?.catch(() => {}) ?? Promise.resolve()).then(operation).finally(() => {
      if (this.planOperations.get(mainSessionId) === next) this.planOperations.delete(mainSessionId);
    });
    this.planOperations.set(mainSessionId, next);
    return next;
  }

  async _activateNode(mainSessionId, node, options) {
    let releaseReservation;
    try {
      const spawned = await this.runtime.spawnSubagent({
        ...options,
        onReserve: sessionId => {
          releaseReservation = this.store.reserveNodeSession(mainSessionId, node, sessionId);
        },
      });
      if (!spawned?.sessionId) throw new Error('DSH 未返回子代理会话 ID');
      const cluster = this.store.getCluster(mainSessionId);
      if (cluster?.nodes[node.id] !== node || cluster.status === 'exited' ||
          ['cancelled', 'discarded'].includes(node.status)) {
        await this.runtime.cancelSubagent(spawned.sessionId);
        throw new Error('子代理启动期间已取消');
      }
      this.store.bindNodeSession(mainSessionId, node.id, spawned.sessionId);
      return spawned;
    } catch (error) {
      const cluster = this.store.getCluster(mainSessionId);
      if (cluster?.nodes[node.id] === node && ['running', 'waiting'].includes(node.status)) {
        this.store.updateNode(mainSessionId, node.id, {
          status: 'failed',
          errorReason: String(error?.message || error),
        });
        this._finishDrain(mainSessionId, cluster);
      }
      throw error;
    } finally {
      releaseReservation?.();
    }
  }

  _finishDrain(mainSessionId, cluster) {
    if (cluster.status !== 'draining' || this.store.getActiveSubNodes(mainSessionId).length) return;
    cluster.pendingMainHandoff = buildHandoffSummary(cluster) || null;
    cluster.status = 'exited';
    if (cluster.nodes[cluster.mainNodeId]) cluster.nodes[cluster.mainNodeId].status = 'exited';
    cluster.updatedAt = nowIso();
    this.store.save('cluster:drained-exit');
    this.runtime.onClusterStateChanged(mainSessionId, 'exited');
  }

  async _wakePlan(mainSessionId, triggerItem) {
    const cluster = this.store.getCluster(mainSessionId);
    if (!cluster || cluster.status !== 'active') return null;

    const existingPlan = cluster.planNodeId ? cluster.nodes[cluster.planNodeId] : null;
    const planAlive =
      existingPlan &&
      existingPlan.sessionId &&
      ['running', 'idle', 'waiting'].includes(existingPlan.status);

    const wakePrompt = [
      `[dsh-cluster:inbox] 收到来自 Main 的新指令（${triggerItem.id}, type=${triggerItem.type}, priority=${triggerItem.priority}）：`,
      triggerItem.targetNodeId ? `目标节点：${triggerItem.targetNodeId}` : '',
      triggerItem.content,
      '',
      '先调用 `cluster_inbox_pull` 认领指令。派发完成后用 `cluster_wait` 等待 Worker 回报、超时或下一条指令。超时只检查状态，不自动重派。',
    ]
      .filter(Boolean)
      .join('\n');

    if (planAlive) {
      this.store.updateNode(mainSessionId, existingPlan.id, { status: 'running', errorReason: '' });
      try {
        await this.runtime.sendToSubagent(existingPlan.sessionId, wakePrompt);
      } catch (error) {
        if (cluster.planNodeId === existingPlan.id && existingPlan.status === 'running') {
          this.store.updateNode(mainSessionId, existingPlan.id, {
            status: 'failed',
            errorReason: String(error?.message || error),
          });
          this._finishDrain(mainSessionId, cluster);
        }
        throw error;
      }
      return existingPlan;
    }

    const catalog = this.runtime.getModelCatalog();
    const resolvedRoute = resolveEffectiveModelRoute({
      roleSpec: cluster.roles?.plan,
      modelCatalog: catalog,
    });
    const planModel = resolvedRoute.ok ? resolvedRoute.route : null;

    const planNode = this.store.registerNode(mainSessionId, {
      parentNodeId: cluster.mainNodeId,
      role: 'plan',
      depth: 1,
      model: planModel,
      label: `Plan (${cluster.preset})`,
      promptPreview: triggerItem.content,
    });

    await this._activateNode(mainSessionId, planNode, {
      parentSessionId: mainSessionId,
      preset: cluster.preset,
      role: 'plan',
      nodeId: planNode.id,
      model: planModel,
      backgroundMode: 'continuable',
      prompt: wakePrompt,
    });

    return planNode;
  }

  _formatAttachedLessons(mainSessionId, childRole, childRoleSpec, attachLessonIds = []) {
    if (!Array.isArray(attachLessonIds) || attachLessonIds.length === 0) return '';
    const allowed = this.store.queryLessons({
      mainSessionId,
      callerRole: childRole,
      roleSpec: childRoleSpec,
      ids: attachLessonIds,
    });
    if (allowed.length === 0) return '';
    return [
      '[参考经验（按需挂载）]',
      ...allowed.map((l) => `- (${l.id}${l.source === 'user' ? ', 用户钦定' : ''}) ${l.text}`),
    ].join('\n');
  }

  async spawnSubagent({
    callerSessionId,
    role,
    prompt,
    label = '',
    modelOverride = null,
    effortOverride = '',
    redteamRole = '',
    domainTags = [],
    attachLessonIds = [],
  }) {
    const resolved = this.store.resolveSession(callerSessionId);
    if (!resolved || resolved.cluster.status !== 'active') {
      throw new Error('当前会话不在活跃集群模式中（或处于收尾模式，禁止新派子代理）');
    }
    const { cluster, node: parentNode, mainSessionId } = resolved;
    const topology = cluster.policy?.topology || 'split';

    // 1. Permission tree validation
    const perm = validateSpawnPermission({
      roles: cluster.roles,
      parentRole: parentNode.role,
      parentDepth: parentNode.depth,
      childRole: role,
      globalMaxDepth: cluster.globalMaxDepth,
      topology,
    });
    if (!perm.allowed) {
      return { ok: false, blocked: true, reason: perm.reason };
    }

    // 2. Concurrency & total budget limits
    const maxConcurrent = cluster.policy?.maxConcurrent || 3;
    const activeWorkers = this.store.getActiveWorkerNodes(mainSessionId);
    if (activeWorkers.length >= maxConcurrent) {
      return {
        ok: false,
        blocked: true,
        reason: `已达到并发子代理上限（${activeWorkers.length}/${maxConcurrent}），请等待现有子代理完成或中止后再派发`,
      };
    }

    const maxTotal = cluster.policy?.maxTotalNodes || 24;
    const totalSpawned = this.store.getTotalSpawnedSubNodes(mainSessionId);
    if (totalSpawned >= maxTotal) {
      return {
        ok: false,
        blocked: true,
        reason: `已达到本集群总派生子代理上限（${totalSpawned}/${maxTotal}），请优先使用 cluster_reuse 复用已完成子代理或调高模板上限`,
      };
    }

    // 3. Model & reasoningEffort policy enforcement
    const childSpec = cluster.roles[role];
    const catalog = this.runtime.getModelCatalog();
    const routeCheck = resolveEffectiveModelRoute({
      roleSpec: childSpec,
      modelOverride,
      effortOverride,
      modelCatalog: catalog,
    });
    if (!routeCheck.ok) {
      return { ok: false, blocked: true, reason: routeCheck.reason };
    }

    const effectiveModel = routeCheck.route;
    const effectiveHarness = childSpec?.harness === 'agy' || effectiveModel?.provider === 'agy' ? 'agy' : 'dsh';
    const effectiveAgyMode = childSpec?.agyMode || 'accept-edits';
    const normalizedRtRole = cluster.preset === 'redteam' ? normalizeRedteamRole(redteamRole) : '';
    const lessonPrefix = this._formatAttachedLessons(mainSessionId, role, childSpec, attachLessonIds);

    const bodyParts = [lessonPrefix, String(prompt || '').trim()].filter(Boolean);
    const bodyText = bodyParts.join('\n\n');
    const finalPrompt = normalizedRtRole ? `redteamRole: ${normalizedRtRole}\n${bodyText}` : bodyText;

    const childNode = this.store.registerNode(mainSessionId, {
      parentNodeId: parentNode.id,
      role,
      depth: perm.nextDepth,
      model: effectiveModel,
      harness: effectiveHarness,
      agyMode: effectiveAgyMode,
      label: label || (normalizedRtRole ? `${role}:${normalizedRtRole}` : role),
      redteamRole: normalizedRtRole,
      domainTags,
      promptPreview: prompt,
    });

    const spawned = await this._activateNode(mainSessionId, childNode, {
      parentSessionId: parentNode.sessionId || mainSessionId,
      mainSessionId,
      preset: cluster.preset,
      role,
      roleSpec: childSpec,
      harness: effectiveHarness,
      agyMode: effectiveAgyMode,
      nodeId: childNode.id,
      model: effectiveModel,
      backgroundMode: 'continuable',
      prompt: finalPrompt,
      onComplete: (result) => {
        if (childNode.reuseCount || !['running', 'waiting'].includes(childNode.status)) return;
        this.recordSubagentCompletion({
          mainSessionId,
          nodeId: childNode.id,
          rawText: result?.text || '',
          error: result?.error || null,
          artifacts: result?.artifacts || [],
          lessons: result?.lessons || [],
          reviewPassed: result?.reviewPassed,
          agyConversationId: result?.agyConversationId,
          contextUsageRatio: result?.contextUsageRatio,
          compactedCount: result?.compactedCount,
        });
      },
    });

    return {
      ok: true,
      nodeId: childNode.id,
      sessionId: spawned?.sessionId || null,
      role,
      harness: effectiveHarness,
      ...(effectiveHarness === 'agy' ? { agyMode: effectiveAgyMode } : {}),
      depth: perm.nextDepth,
      model: effectiveModel,
      warnings: routeCheck.warnings,
      ...(normalizedRtRole ? { redteamRole: normalizedRtRole } : {}),
    };
  }

  /**
   * Cache-friendly reuse of an already completed / idle warm subagent session.
   * Preserves KV Cache and domain context while guarding against blind-review violation
   * and over-compacted / high-usage sessions.
   */
  async reuseSubagent({
    callerSessionId,
    nodeId,
    prompt,
    attachLessonIds = [],
    forceDespiteCompaction = false,
  }) {
    const resolved = this.store.resolveSession(callerSessionId);
    if (!resolved || resolved.cluster.status !== 'active') {
      throw new Error('当前会话不在活跃集群模式中');
    }
    const { cluster, node: callerNode, mainSessionId } = resolved;
    const target = cluster.nodes[nodeId];
    if (!target) return { ok: false, blocked: true, reason: `未找到目标子代理：${nodeId}` };
    if (target.role === 'main' || target.role === 'plan') {
      return { ok: false, blocked: true, reason: '不能通过 cluster_reuse 复用顶层 Main/Plan 节点' };
    }
    if (!target.sessionId) {
      return { ok: false, blocked: true, reason: '目标子代理尚未绑定可复用会话' };
    }
    if (!['done', 'idle'].includes(target.status)) {
      return {
        ok: false,
        blocked: true,
        reason: `目标节点当前状态为 ${target.status}（仅 done/idle 健康节点可复用，已报错/风控/作废节点禁止复用）`,
      };
    }

    if (callerNode.role === 'plan') {
      const targetParent = cluster.nodes[target.parentNodeId];
      if (target.parentNodeId !== callerNode.id && targetParent?.role !== 'plan') {
        return {
          ok: false,
          blocked: true,
          reason: '严格逐级封装：Plan 不能跨级复用下级子代理的内部子节点',
        };
      }
    } else if (target.parentNodeId !== callerNode.id) {
      return {
        ok: false,
        blocked: true,
        reason: `严格逐级封装：角色 ${callerNode.role} 只能复用自己直接派发的子节点`,
      };
    }

    // Blind review isolation: never allow a reviewer to reuse a worker's session
    if (callerNode.role === 'reviewer' && target.role === 'worker' && cluster.roles?.reviewer?.blindReview) {
      return {
        ok: false,
        blocked: true,
        reason: '盲审隔离：Reviewer 禁止复用原 Worker 的热会话，请用 cluster_spawn 新建干净子代理',
      };
    }

    // Check concurrency limit before waking up an idle node
    const maxConcurrent = cluster.policy?.maxConcurrent || 3;
    const activeWorkers = this.store.getActiveWorkerNodes(mainSessionId);
    if (activeWorkers.length >= maxConcurrent) {
      return {
        ok: false,
        blocked: true,
        reason: `已达到并发子代理上限（${activeWorkers.length}/${maxConcurrent}），暂时无法唤醒复用`,
      };
    }

    // Context compaction / pressure warning
    const heavyContext =
      Number(target.compactedCount || 0) >= 2 || Number(target.contextUsageRatio || 0) >= 0.75;
    if (heavyContext && !forceDespiteCompaction) {
      return {
        ok: false,
        blocked: true,
        recommendFreshSpawn: true,
        reason: `节点 ${target.label} 上下文已压缩 ${target.compactedCount} 次（占用 ${(
          Number(target.contextUsageRatio || 0) * 100
        ).toFixed(0)}%），继续复用会损失精度与缓存收益。建议用 cluster_spawn 新建干净子代理（或传 forceDespiteCompaction=true 强制复用）。`,
      };
    }

    const childSpec = cluster.roles[target.role];
    const lessonPrefix = this._formatAttachedLessons(mainSessionId, target.role, childSpec, attachLessonIds);
    const fullMsg = [lessonPrefix, String(prompt || '').trim()].filter(Boolean).join('\n\n');

    await this.runtime.sendToSubagent(target.sessionId, fullMsg);
    const nextReuse = Number(target.reuseCount || 0) + 1;
    const reusePatch = {
      status: 'running',
      reuseCount: nextReuse,
      promptPreview: String(prompt || '').slice(0, 240),
    };
    if (callerNode.role === 'plan' && target.parentNodeId !== callerNode.id) {
      reusePatch.parentNodeId = callerNode.id;
    }
    this.store.updateNode(mainSessionId, target.id, reusePatch);

    return {
      ok: true,
      reused: true,
      nodeId: target.id,
      sessionId: target.sessionId,
      reuseCount: nextReuse,
      note: '已唤醒热子代理继续执行（命中原上下文与 Prompt Cache）。',
    };
  }

  recordSubagentCompletion({
    mainSessionId,
    nodeId,
    rawText = '',
    error = null,
    artifacts = [],
    lessons = [],
    reviewPassed = undefined,
    agyConversationId = undefined,
    contextUsageRatio = undefined,
    compactedCount = undefined,
  }) {
    const cluster = this.store.getCluster(mainSessionId);
    if (!cluster || !cluster.nodes[nodeId]) return null;
    const targetNode = cluster.nodes[nodeId];
    const sanitized = sanitizeSubagentReport({ rawText, error, artifacts, lessons });

    const patch = {
      status: sanitized.status,
      summary: sanitized.summary,
      artifacts: sanitized.artifacts,
      errorReason: sanitized.errorReason,
    };
    if (agyConversationId) patch.agyConversationId = String(agyConversationId);
    if (typeof contextUsageRatio === 'number') patch.contextUsageRatio = contextUsageRatio;
    if (typeof compactedCount === 'number') patch.compactedCount = compactedCount;
    if (targetNode.role === 'reviewer' && sanitized.status === 'done') {
      patch.reviewPassed = reviewPassed === true;
    }

    const sendResult = cluster.policy?.topology !== 'unified' &&
      ['active', 'draining'].includes(cluster.status) &&
      !['main', 'plan'].includes(targetNode.role) &&
      targetNode.parentNodeId === cluster.planNodeId &&
      ['running', 'waiting'].includes(targetNode.status);
    const inboxEntry = sendResult ? {
      type: 'worker_result',
      content: sanitized.summary,
      result: {
        nodeId,
        role: targetNode.role,
        attempt: targetNode.reuseCount || 0,
        status: sanitized.status,
        artifacts: sanitized.artifacts,
        ...(typeof patch.reviewPassed === 'boolean' ? { reviewPassed: patch.reviewPassed } : {}),
      },
    } : undefined;
    const updated = this.store.updateNode(mainSessionId, nodeId, patch, inboxEntry);

    // Record clean lessons with scoped visibility (default plan_only)
    const savedLessons = [];
    for (const l of sanitized.lessons || []) {
      const saved = this.store.addLesson(mainSessionId, {
        text: l.text,
        tags: l.tags?.length ? l.tags : targetNode.domainTags || [],
        visibility: l.visibility || 'plan_only',
        roles: l.roles || [],
        source: 'subagent',
        sourceNodeId: nodeId,
      });
      if (saved) savedLessons.push(saved);
    }

    this._finishDrain(mainSessionId, cluster);

    return { node: updated, report: sanitized, savedLessons };
  }

  recordCheckpoint({ mainSessionId, summary, completedTasks = [], pendingTasks = [], final = false }) {
    const cluster = this.store.getCluster(mainSessionId);
    if (!cluster) throw new Error(`未找到集群：${mainSessionId}`);

    if (final) {
      if (!String(summary || '').trim()) return { ok: false, blocked: true, reason: '最终检查点需要结果摘要' };
      const workers = Object.values(cluster.nodes).filter(node => !['main', 'plan'].includes(node.role));
      const activeWorkerIds = workers.filter(node => ['running', 'waiting'].includes(node.status) ||
        (node.sessionId && this.runtime.getHostStatus(node.sessionId) === 'running')).map(node => node.id);
      const activeJobs = workers.filter(node => node.sessionId).flatMap(node => this.runtime.getActiveJobs(node.sessionId)
        .map(job => ({ nodeId: node.id, jobId: String(job.id), status: job.status })));
      const pendingInboxIds = cluster.inbox.filter(item => item.status === 'pending')
        .sort((a, b) => Number(b.priority === 'high') - Number(a.priority === 'high')).map(item => item.id);
      const unhandledHighPriorityIds = cluster.inbox.filter(item => item.status === 'acked' &&
        item.requiresHandling && !item.handledAt).map(item => item.id);
      const blockers = { activeWorkerIds, activeJobs, pendingInboxIds, unhandledHighPriorityIds, pendingTasks };
      if (Object.values(blockers).some(items => items.length > 0)) {
        return { ok: false, blocked: true, reason: '集群尚未收尾，请处理列出的完工阻塞项', blockers };
      }
    }

    // Enforce mandatory review gate if enabled in cluster policy
    if (final && cluster.policy?.requireReview) {
      const hasPassedReview = Object.values(cluster.nodes || {}).some(
        (n) => n.role === 'reviewer' && n.status === 'done' && n.reviewPassed
      );
      if (!hasPassedReview) {
        return {
          ok: false,
          blocked: true,
          reason: '当前模板开启了「强制复核门禁（requireReview）」：必须先派发 reviewer 节点完成独立盲审通过，才允许标记最终完工。',
        };
      }
    }

    const cp = this.store.addCheckpoint(mainSessionId, {
      summary,
      completedTasks,
      pendingTasks,
      clean: true,
      final,
    });
    return { ok: true, checkpoint: cp };
  }

  async notifyMain({ mainSessionId, planSessionId, kind, text, checkpointId, signal }) {
    const cluster = this.store.getCluster(mainSessionId);
    const content = String(text || '').trim().slice(0, 1200);
    if (!content) return { ok: false, error: '给 Main 的回报不能为空' };
    const push = ['blocked', 'needs_input', 'final'].includes(kind);

    const notice = {
      id: `notice-${randomUUID().slice(0, 8)}`,
      createdAt: nowIso(),
      kind,
      text: content,
      delivery: push ? 'pending' : 'board',
      ...(checkpointId ? { checkpointId } : {}),
    };
    cluster.pendingMainNotices = [...(cluster.pendingMainNotices || []).slice(-19), notice];
    this.store.save('notice:recorded');
    if (!push) return { ok: true, notice };

    const labels = { milestone: '重要进展', blocked: '受阻', needs_input: '需用户决定', waiting: '等待超时', final: '已完成' };
    try {
      const receipt = await this.runtime.sendToSubagent(
        mainSessionId,
        `[dsh-cluster] Plan 回报（${labels[kind]}，${notice.id}）：\n${content}`,
        planSessionId,
        signal,
      );
      notice.delivery = 'accepted';
      if (receipt?.messageId) notice.messageId = receipt.messageId;
    } catch (error) {
      notice.delivery = 'stored';
      notice.deliveryError = String(error?.message || error).slice(0, 240);
    }
    this.store.save('notice:delivery');
    return { ok: true, notice };
  }

  async controlNode({
    mainSessionId,
    nodeId,
    action,
    message = '',
    modelOverride = null,
    effortOverride = '',
  }) {
    const cluster = this.store.getCluster(mainSessionId);
    if (!cluster) throw new Error(`未找到集群：${mainSessionId}`);
    const node = cluster.nodes[nodeId];
    if (!node) throw new Error(`未找到节点：${nodeId}`);

    if (action === 'message') {
      if (!node.sessionId) throw new Error('该节点尚未绑定子会话');
      await this.runtime.sendToSubagent(node.sessionId, String(message || ''));
      this.store.updateNode(mainSessionId, nodeId, { status: 'running' });
      return { ok: true, action, nodeId };
    }

    if (action === 'cancel' || action === 'discard') {
      const descendants = this.store.getDescendantNodeIds(mainSessionId, nodeId);
      const targets = [nodeId, ...descendants];
      for (const tid of targets) {
        const tNode = cluster.nodes[tid];
        if (!tNode) continue;
        if (tNode.sessionId && ['running', 'waiting'].includes(tNode.status)) {
          try {
            await this.runtime.cancelSubagent(tNode.sessionId);
          } catch {
            // ignore
          }
        }
        this.store.updateNode(mainSessionId, tid, {
          status: action === 'discard' ? 'discarded' : 'cancelled',
        });
      }
      return { ok: true, action, affectedNodeIds: targets };
    }

    if (action === 'retry') {
      await this.controlNode({ mainSessionId, nodeId, action: 'discard' });
      const parent = cluster.nodes[node.parentNodeId];
      if (!parent) throw new Error('无法找到父节点进行重派');
      return this.spawnSubagent({
        callerSessionId: parent.sessionId || mainSessionId,
        role: node.role,
        prompt: message || node.promptPreview,
        label: `${node.label}-retry`,
        modelOverride: modelOverride || node.model,
        effortOverride: effortOverride || node.model?.reasoningEffort || '',
        redteamRole: node.redteamRole,
        domainTags: node.domainTags || [],
      });
    }

    throw new Error(`不支持的节点操作：${action}`);
  }

  resetPlan(options) {
    const id = String(options.mainSessionId);
    return this._queuePlanOperation(id, () => this._resetPlan(id, options));
  }

  async _resetPlan(id, { checkpointId = null, modelOverride = null, reason = '' }) {
    const cluster = this.store.getCluster(id);
    if (!cluster || cluster.status !== 'active') {
      throw new Error('当前会话未处于活跃集群模式');
    }

    if (cluster.planNodeId && cluster.nodes[cluster.planNodeId]) {
      const oldPlan = cluster.nodes[cluster.planNodeId];
      if (oldPlan.sessionId && ['running', 'waiting'].includes(oldPlan.status)) {
        try {
          await this.runtime.cancelSubagent(oldPlan.sessionId);
        } catch {
          // ignore
        }
      }
      this.store.updateNode(id, oldPlan.id, {
        status: 'discarded',
        errorReason: reason || 'plan_reset_by_user',
      });
      cluster.planNodeId = null;
    }

    if (modelOverride) {
      this.store.updateRoleModel(id, 'plan', modelOverride);
    }

    const cp = checkpointId
      ? (cluster.checkpoints || []).find((c) => c.id === checkpointId)
      : this.store.getLatestCleanCheckpoint(id);

    const bootstrapMsg = cp
      ? `[Plan 已重置，从干净检查点 ${cp.id} 恢复]\n原因：${reason || '手动重置'}\n摘要：${cp.summary}\n已完成：${cp.completedTasks.join('；') || '无'}\n待处理：${cp.pendingTasks.join('；') || '等待指令'}`
      : `[Plan 已全新重置]\n原因：${reason || '手动重置'}\n请读取收件箱并重新规划。`;

    const item = this.store.enqueueInbox(id, {
      type: 'goal',
      priority: 'high',
      content: bootstrapMsg,
    });
    const newPlan = await this._wakePlan(id, item);

    return {
      ok: true,
      newPlanNodeId: newPlan?.id || null,
      restoredCheckpointId: cp?.id || null,
      model: cluster.roles?.plan?.model || null,
    };
  }

  getClusterSnapshot(sessionId) {
    const catalog = this.runtime.getModelCatalog();
    const resolved = this.store.resolveSession(sessionId);
    if (!resolved) {
      const forkContext = sessionId ? this.detectForkContext(sessionId) : null;
      return {
        enabled: false,
        status: 'off',
        sessionId: String(sessionId || ''),
        role: null,
        isChildSession: false,
        forkContext,
        armedNextSession: this.store.state.armedNextSession || null,
        defaultTemplateId: this.store.state.defaultTemplateId,
        templates: Object.values(this.store.state.templates || {}),
        defaultRoles: this.store.state.defaultRoles,
        globalLessons: this.store.state.globalLessons || [],
        modelCatalog: catalog,
        agyDisabled: Boolean(this.runtime.isAgyDisabled?.()),
        agyStatus: this.runtime.getAgyStatus(),
        agySessions: this.store.listAgySessions(sessionId, 15),
        sessionAgyConfig: this.store.getSessionAgyConfig(sessionId),
        mcpInfo: this.runtime.getMcpInfo?.(sessionId) || null,
      };
    }

    const { cluster, role, mainSessionId } = resolved;
    const isChildSession = role !== 'main';
    return {
      enabled: cluster.status === 'active' || cluster.status === 'draining',
      status: cluster.status,
      sessionId: String(sessionId),
      mainSessionId,
      role,
      isChildSession,
      preset: cluster.preset,
      templateId: cluster.templateId || 'async-standard',
      policy: cluster.policy,
      templates: Object.values(this.store.state.templates || {}),
      planNodeId: cluster.planNodeId,
      roles: cluster.roles,
      nodes: Object.values(cluster.nodes),
      inbox: cluster.inbox,
      checkpoints: cluster.checkpoints,
      lessons: cluster.lessons || [],
      globalLessons: this.store.state.globalLessons || [],
      pendingMainNotices: cluster.pendingMainNotices || [],
      activeCount: this.store.getActiveSubNodes(mainSessionId).length,
      activeWorkerCount: this.store.getActiveWorkerNodes(mainSessionId).length,
      forkedFrom: cluster.forkedFrom || null,
      adoptedFrom: cluster.adoptedFrom || null,
      modelCatalog: catalog,
      agyDisabled: Boolean(this.runtime.isAgyDisabled?.()),
      agyStatus: this.runtime.getAgyStatus(),
      agySessions: this.store.listAgySessions(sessionId, 15),
      sessionAgyConfig: this.store.getSessionAgyConfig(sessionId),
      mcpInfo: this.runtime.getMcpInfo?.(sessionId) || null,
    };
  }
}
