/**
 * Persistent state store for dsh-cluster v0.2.
 * Stored independently at $DSH_HOME/cluster/state.json (atomic write),
 * never mutating native DSH session logs.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { cloneDefaultRoles, mergeRoleConfig } from './roles.js';
import { cloneBuiltinTemplates, normalizeTemplate } from './templates.js';

export function resolveClusterHome(customHome) {
  if (customHome) return customHome;
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh');
  return join(dshHome, 'cluster');
}

function nowIso() {
  return new Date().toISOString();
}

function createInboxItem({ type = 'goal', content, priority = 'normal', targetNodeId = null, result }) {
  return {
    id: `msg-${randomUUID().slice(0, 8)}`,
    type,
    content: String(content || ''),
    priority,
    targetNodeId: targetNodeId ? String(targetNodeId) : null,
    status: 'pending',
    createdAt: nowIso(),
    ...(priority === 'high' && type !== 'worker_result' ? { requiresHandling: true } : {}),
    ...(result ? { result } : {}),
  };
}

function createEmptyState() {
  return {
    version: 2,
    defaultTemplateId: 'async-standard',
    armedNextSession: null, // { templateId, once: true, armedAt }
    templates: cloneBuiltinTemplates(),
    defaultRoles: cloneDefaultRoles(),
    globalLessons: [], // promoted cross-session lessons
    clusters: {}, // keyed by mainSessionId
    sessionIndex: {}, // any sessionId -> { mainSessionId, nodeId, role }
  };
}

export class ClusterStore {
  constructor(homeDir) {
    this.homeDir = resolveClusterHome(homeDir);
    this.statePath = join(this.homeDir, 'state.json');
    this.state = createEmptyState();
    this.startingSessions = new Map();
    this.listeners = new Set();
    this.load();
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emitChange(reason = 'update') {
    for (const fn of this.listeners) {
      try {
        fn(reason, this.state);
      } catch {
        // listener errors must not break store mutations
      }
    }
  }

  load() {
    try {
      if (!existsSync(this.statePath)) {
        this.state = createEmptyState();
        return;
      }
      const raw = JSON.parse(readFileSync(this.statePath, 'utf8'));
      if (raw && typeof raw === 'object') {
        const templates = cloneBuiltinTemplates();
        if (raw.templates && typeof raw.templates === 'object') {
          for (const [id, tpl] of Object.entries(raw.templates)) {
            if (!templates[id]) templates[id] = normalizeTemplate(tpl, id);
          }
        }
        this.state = {
          version: 2,
          defaultTemplateId:
            raw.defaultTemplateId && templates[raw.defaultTemplateId]
              ? raw.defaultTemplateId
              : 'async-standard',
          armedNextSession: raw.armedNextSession && typeof raw.armedNextSession === 'object' ? raw.armedNextSession : null,
          templates,
          defaultRoles: mergeRoleConfig(raw.defaultRoles),
          globalLessons: Array.isArray(raw.globalLessons) ? raw.globalLessons : [],
          clusters: raw.clusters && typeof raw.clusters === 'object' ? raw.clusters : {},
          sessionIndex: raw.sessionIndex && typeof raw.sessionIndex === 'object' ? raw.sessionIndex : {},
        };
        for (const cluster of Object.values(this.state.clusters)) {
          for (const node of Object.values(cluster?.nodes || {})) {
            if (node?.role !== 'main' && !node?.sessionId && ['running', 'waiting'].includes(node?.status)) {
              node.status = 'failed';
              node.errorReason ||= 'DSH 未绑定子代理会话，启动未完成';
            }
          }
        }
      }
    } catch {
      this.state = createEmptyState();
    }
  }

  save(reason = 'update') {
    mkdirSync(dirname(this.statePath), { recursive: true });
    const tmp = `${this.statePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    renameSync(tmp, this.statePath);
    this.emitChange(reason);
  }

  getTemplate(templateId) {
    const id = String(templateId || this.state.defaultTemplateId || 'async-standard');
    return this.state.templates[id] || this.state.templates['async-standard'];
  }

  upsertTemplate(templateInput) {
    const tpl = normalizeTemplate(templateInput);
    tpl.builtin = Boolean(this.state.templates[tpl.id]?.builtin);
    this.state.templates[tpl.id] = tpl;
    this.save('template:upserted');
    return tpl;
  }

  setDefaultTemplate(templateId) {
    if (!this.state.templates[templateId]) throw new Error(`未知模板：${templateId}`);
    this.state.defaultTemplateId = templateId;
    this.save('template:default-updated');
    return this.state.templates[templateId];
  }

  armNextSession({ enabled = true, templateId = null, once = true } = {}) {
    if (!enabled) {
      this.state.armedNextSession = null;
      this.save('arm:cleared');
      return null;
    }
    const tpl = this.getTemplate(templateId);
    this.state.armedNextSession = {
      templateId: tpl.id,
      once: Boolean(once),
      armedAt: nowIso(),
    };
    this.save('arm:set');
    return this.state.armedNextSession;
  }

  consumeArmedNextSession() {
    const cur = this.state.armedNextSession;
    if (!cur) return null;
    if (cur.once) {
      this.state.armedNextSession = null;
      this.save('arm:consumed');
    }
    return cur;
  }

  upsertDefaultRole(roleId, patch) {
    const id = String(roleId || '').trim().toLowerCase();
    if (!id) throw new Error('角色 ID 不能为空');
    this.state.defaultRoles = mergeRoleConfig(this.state.defaultRoles, { [id]: patch });
    // Ensure plan can spawn newly added custom child roles if requested
    if (patch?.allowPlanSpawn && this.state.defaultRoles.plan) {
      if (!this.state.defaultRoles.plan.allowedChildren.includes(id)) {
        this.state.defaultRoles.plan.allowedChildren.push(id);
      }
    }
    this.save('default-role:upserted');
    return this.state.defaultRoles[id];
  }

  deleteDefaultRole(roleId) {
    const id = String(roleId || '').trim().toLowerCase();
    const cur = this.state.defaultRoles[id];
    if (!cur) return false;
    if (cur.builtin) throw new Error(`内置角色 ${id} 不允许删除`);
    delete this.state.defaultRoles[id];
    this.save('default-role:deleted');
    return true;
  }

  getCluster(mainSessionId) {
    if (!mainSessionId) return null;
    return this.state.clusters[String(mainSessionId)] || null;
  }

  resolveSession(sessionId) {
    if (!sessionId) return null;
    const key = String(sessionId);
    const indexed = this.state.sessionIndex[key] || this.startingSessions.get(key);
    if (indexed) {
      const cluster = this.getCluster(indexed.mainSessionId);
      if (cluster) {
        const node = cluster.nodes[indexed.nodeId] || null;
        return { cluster, node, role: indexed.role, mainSessionId: indexed.mainSessionId };
      }
    }
    const direct = this.getCluster(key);
    if (direct) {
      return {
        cluster: direct,
        node: direct.nodes[direct.mainNodeId] || null,
        role: 'main',
        mainSessionId: key,
      };
    }
    return null;
  }

  reserveNodeSession(mainSessionId, node, sessionId) {
    const index = { mainSessionId, nodeId: node.id, role: node.role };
    this.startingSessions.set(sessionId, index);
    return () => {
      if (this.startingSessions.get(sessionId) === index) this.startingSessions.delete(sessionId);
    };
  }

  isSessionClusterEnabled(sessionId) {
    const resolved = this.resolveSession(sessionId);
    if (!resolved) return false;
    return resolved.cluster.status === 'active' || resolved.cluster.status === 'draining';
  }

  createOrEnableCluster({
    mainSessionId,
    preset = 'standard',
    templateId = null,
    policyOverrides = {},
    roleOverrides = {},
    forkedFrom = null,
    initialCheckpoints = [],
    initialTasks = [],
  }) {
    const id = String(mainSessionId);
    const existing = this.state.clusters[id];
    const ts = nowIso();
    const defaultTplId =
      templateId ||
      (preset === 'redteam' ? 'redteam-async' : this.state.defaultTemplateId || 'async-standard');
    const tpl = this.getTemplate(defaultTplId);
    const policy = normalizeTemplate({ ...tpl, ...policyOverrides }, tpl.id);

    if (existing) {
      existing.status = 'active';
      existing.preset = preset || existing.preset || 'standard';
      if (templateId || Object.keys(policyOverrides).length > 0) {
        existing.templateId = tpl.id;
        existing.policy = policy;
        existing.globalMaxDepth = policy.globalMaxDepth;
      }
      existing.roles = mergeRoleConfig(existing.roles || this.state.defaultRoles, roleOverrides);
      existing.updatedAt = ts;
      this.state.sessionIndex[id] = { mainSessionId: id, nodeId: existing.mainNodeId, role: 'main' };
      this.save('cluster:enabled');
      return existing;
    }

    const mainNodeId = `node-main-${randomUUID().slice(0, 8)}`;
    const cluster = {
      id,
      mainSessionId: id,
      mainNodeId,
      planNodeId: null,
      preset: preset || 'standard',
      templateId: tpl.id,
      policy,
      status: 'active', // active | draining | exited
      createdAt: ts,
      updatedAt: ts,
      forkedFrom: forkedFrom ? String(forkedFrom) : null,
      globalMaxDepth: policy.globalMaxDepth,
      roles: mergeRoleConfig(this.state.defaultRoles, roleOverrides),
      nodes: {
        [mainNodeId]: {
          id: mainNodeId,
          sessionId: id,
          parentNodeId: null,
          role: 'main',
          depth: 0,
          status: 'running',
          model: null,
          label: policy.topology === 'unified' ? 'Main+Plan' : 'Main',
          domainTags: [],
          reuseCount: 0,
          compactedCount: 0,
          contextUsageRatio: 0,
          createdAt: ts,
          updatedAt: ts,
          summary: '',
        },
      },
      inbox: [],
      tasks: Array.isArray(initialTasks) ? initialTasks.map((t) => ({ ...t })) : [],
      checkpoints: Array.isArray(initialCheckpoints)
        ? initialCheckpoints.map((c) => ({ ...c }))
        : [],
      lessons: [],
      pendingMainHandoff: null,
      pendingMainNotices: [],
    };

    this.state.clusters[id] = cluster;
    this.state.sessionIndex[id] = { mainSessionId: id, nodeId: mainNodeId, role: 'main' };
    this.save('cluster:created');
    return cluster;
  }

  updateClusterPolicy(mainSessionId, templateId, policyOverrides = {}) {
    const cluster = this.getCluster(mainSessionId);
    if (!cluster) throw new Error(`未找到集群：${mainSessionId}`);
    const base = templateId ? this.getTemplate(templateId) : cluster.policy || this.getTemplate();
    cluster.templateId = base.id;
    cluster.policy = normalizeTemplate({ ...base, ...policyOverrides }, base.id);
    cluster.globalMaxDepth = cluster.policy.globalMaxDepth;
    if (cluster.nodes[cluster.mainNodeId]) {
      cluster.nodes[cluster.mainNodeId].label =
        cluster.policy.topology === 'unified' ? 'Main+Plan' : 'Main';
    }
    cluster.updatedAt = nowIso();
    this.save('cluster:policy-updated');
    return cluster.policy;
  }

  registerNode(
    mainSessionId,
    {
      nodeId,
      sessionId = null,
      parentNodeId,
      role,
      depth,
      model = null,
      label = '',
      redteamRole = '',
      domainTags = [],
      promptPreview = '',
    }
  ) {
    const cluster = this.getCluster(mainSessionId);
    if (!cluster) throw new Error(`未找到集群：${mainSessionId}`);
    const id = nodeId || `node-${role}-${randomUUID().slice(0, 8)}`;
    const ts = nowIso();
    const node = {
      id,
      sessionId: sessionId ? String(sessionId) : null,
      parentNodeId: parentNodeId || cluster.mainNodeId,
      role,
      depth,
      status: 'running', // running | idle | waiting | done | cancelled | discarded | blocked_by_model | failed
      model: model || cluster.roles[role]?.model || null,
      label: label || `${role}#${id.slice(-4)}`,
      redteamRole: redteamRole || '',
      domainTags: Array.isArray(domainTags) ? domainTags.map((t) => String(t).trim()).filter(Boolean) : [],
      reuseCount: 0,
      compactedCount: 0,
      contextUsageRatio: 0,
      reviewPassed: false,
      promptPreview: String(promptPreview || '').slice(0, 240),
      createdAt: ts,
      updatedAt: ts,
      summary: '',
      artifacts: [],
      errorReason: '',
    };
    cluster.nodes[id] = node;
    if (role === 'plan') {
      cluster.planNodeId = id;
    }
    if (node.sessionId) {
      this.state.sessionIndex[node.sessionId] = {
        mainSessionId: cluster.mainSessionId,
        nodeId: id,
        role,
      };
    }
    cluster.updatedAt = ts;
    this.save('node:registered');
    return node;
  }

  bindNodeSession(mainSessionId, nodeId, sessionId) {
    const cluster = this.getCluster(mainSessionId);
    if (!cluster || !cluster.nodes[nodeId]) return null;
    const node = cluster.nodes[nodeId];
    node.sessionId = String(sessionId);
    node.updatedAt = nowIso();
    this.state.sessionIndex[String(sessionId)] = {
      mainSessionId: cluster.mainSessionId,
      nodeId,
      role: node.role,
    };
    this.save('node:bound');
    return node;
  }

  updateNode(mainSessionId, nodeId, patch, inboxEntry) {
    const cluster = this.getCluster(mainSessionId);
    if (!cluster || !cluster.nodes[nodeId]) return null;
    const node = cluster.nodes[nodeId];
    Object.assign(node, patch, { updatedAt: nowIso() });
    if (inboxEntry) cluster.inbox.push(createInboxItem(inboxEntry));
    cluster.updatedAt = node.updatedAt;
    this.save('node:updated');
    return node;
  }

  enqueueInbox(mainSessionId, message) {
    const cluster = this.getCluster(mainSessionId);
    if (!cluster) throw new Error(`未找到集群：${mainSessionId}`);
    const item = createInboxItem(message);
    cluster.inbox.push(item);
    cluster.updatedAt = item.createdAt;
    this.save('inbox:enqueued');
    return item;
  }

  retractInbox(mainSessionId, messageId) {
    const cluster = this.getCluster(mainSessionId);
    if (!cluster) return false;
    const item = cluster.inbox.find((m) => m.id === messageId);
    if (!item || item.status !== 'pending') return false;
    item.status = 'retracted';
    item.retractedAt = nowIso();
    cluster.updatedAt = item.retractedAt;
    this.save('inbox:retracted');
    return true;
  }

  ackInbox(mainSessionId, ids = []) {
    const cluster = this.getCluster(mainSessionId);
    if (!cluster) return [];
    const idSet = new Set(ids);
    const acked = [];
    const ts = nowIso();
    for (const item of cluster.inbox) {
      if (item.status === 'pending' && (idSet.size === 0 || idSet.has(item.id))) {
        item.status = 'acked';
        item.ackedAt = ts;
        acked.push(item);
      }
    }
    if (acked.length > 0) {
      cluster.updatedAt = ts;
      this.save('inbox:acked');
    }
    return acked.sort((a, b) => Number(b.priority === 'high') - Number(a.priority === 'high'));
  }

  markInboxHandled(mainSessionId, ids) {
    const cluster = this.getCluster(mainSessionId);
    if (!cluster || !ids.length) return;
    const requested = new Set(ids);
    const items = cluster.inbox.filter(item => requested.has(item.id) &&
      item.status === 'acked' && item.requiresHandling && !item.handledAt);
    if (!items.length) return;
    const now = nowIso();
    for (const item of items) item.handledAt = now;
    cluster.updatedAt = now;
    this.save('inbox:handled');
  }

  addCheckpoint(mainSessionId, { summary, completedTasks = [], pendingTasks = [], clean = true, final = false }) {
    const cluster = this.getCluster(mainSessionId);
    if (!cluster) throw new Error(`未找到集群：${mainSessionId}`);
    const cp = {
      id: `cp-${randomUUID().slice(0, 8)}`,
      createdAt: nowIso(),
      clean: Boolean(clean),
      final: Boolean(final),
      summary: String(summary || ''),
      completedTasks: [...completedTasks],
      pendingTasks: [...pendingTasks],
    };
    cluster.checkpoints.push(cp);
    if (cluster.checkpoints.length > 50) {
      cluster.checkpoints = cluster.checkpoints.slice(-50);
    }
    cluster.updatedAt = cp.createdAt;
    this.save('checkpoint:added');
    return cp;
  }

  getLatestCleanCheckpoint(mainSessionId, beforeIso = null) {
    const cluster = this.getCluster(mainSessionId);
    if (!cluster) return null;
    const cutoff = beforeIso ? Date.parse(beforeIso) : Number.POSITIVE_INFINITY;
    for (let i = cluster.checkpoints.length - 1; i >= 0; i -= 1) {
      const cp = cluster.checkpoints[i];
      if (!cp || !cp.clean) continue;
      if (Date.parse(cp.createdAt) <= cutoff) return cp;
    }
    return null;
  }

  /**
   * Scoped lessons (default visibility: 'plan_only' to avoid polluting unrelated or blind-review subagents).
   */
  addLesson(
    mainSessionId,
    {
      text,
      tags = [],
      visibility = 'plan_only', // plan_only | roles | global
      roles = [],
      source = 'subagent', // subagent | user
      sourceNodeId = null,
    }
  ) {
    const cluster = this.getCluster(mainSessionId);
    if (!cluster) throw new Error(`未找到集群：${mainSessionId}`);
    const cleanText = String(text || '').trim().slice(0, 260);
    if (!cleanText) return null;
    if (!Array.isArray(cluster.lessons)) cluster.lessons = [];

    // Deduplicate identical text within cluster
    const dup = cluster.lessons.find((l) => l.text === cleanText);
    if (dup) return dup;

    const lesson = {
      id: `L-${randomUUID().slice(0, 6)}`,
      text: cleanText,
      tags: Array.isArray(tags) ? tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean) : [],
      visibility: ['plan_only', 'roles', 'global'].includes(visibility) ? visibility : 'plan_only',
      roles: Array.isArray(roles) ? roles.map((r) => String(r).trim().toLowerCase()).filter(Boolean) : [],
      source: source === 'user' ? 'user' : 'subagent',
      sourceNodeId: sourceNodeId || null,
      promoted: false,
      createdAt: nowIso(),
    };
    cluster.lessons.push(lesson);
    if (cluster.lessons.length > 60) {
      cluster.lessons = cluster.lessons.slice(-60);
    }
    cluster.updatedAt = lesson.createdAt;
    this.save('lesson:added');
    return lesson;
  }

  promoteLessonToGlobal(mainSessionId, lessonId) {
    const cluster = this.getCluster(mainSessionId);
    if (!cluster) return null;
    const lesson = (cluster.lessons || []).find((l) => l.id === lessonId);
    if (!lesson) return null;
    lesson.promoted = true;
    const exists = this.state.globalLessons.find((g) => g.text === lesson.text);
    if (!exists) {
      this.state.globalLessons.push({
        ...lesson,
        promotedFrom: mainSessionId,
        promotedAt: nowIso(),
      });
    }
    this.save('lesson:promoted');
    return lesson;
  }

  /**
   * Scope-aware lesson query. Respects blindReview isolation on reviewers.
   */
  queryLessons({
    mainSessionId,
    callerRole = 'plan',
    roleSpec = null,
    tags = [],
    query = '',
    ids = [],
    includeGlobal = true,
  }) {
    const cluster = this.getCluster(mainSessionId);
    const topology = cluster?.policy?.topology || 'split';
    const isPlanner = callerRole === 'plan' || (topology === 'unified' && callerRole === 'main');
    const isBlindReviewer = Boolean(roleSpec?.blindReview);
    const idSet = new Set(Array.isArray(ids) ? ids : []);
    const tagSet = new Set(
      (Array.isArray(tags) ? tags : []).map((t) => String(t).trim().toLowerCase()).filter(Boolean)
    );
    const needle = String(query || '').trim().toLowerCase();

    const pool = [
      ...(cluster?.lessons || []),
      ...(includeGlobal ? this.state.globalLessons || [] : []),
    ];

    return pool.filter((l) => {
      // Explicit ID lookup still respects blindReview for subagent-sourced lessons unless planner
      if (isBlindReviewer && !isPlanner && l.source !== 'user') {
        if (!(l.visibility === 'roles' && (l.roles || []).includes(callerRole))) {
          return false;
        }
      }

      // Visibility check
      if (!isPlanner) {
        if (l.visibility === 'plan_only' && !idSet.has(l.id)) return false;
        if (l.visibility === 'roles' && !(l.roles || []).includes(callerRole) && !idSet.has(l.id)) {
          return false;
        }
      }

      if (idSet.size > 0) return idSet.has(l.id);
      if (tagSet.size > 0 && !(l.tags || []).some((t) => tagSet.has(t))) return false;
      if (needle && !l.text.toLowerCase().includes(needle) && !(l.tags || []).some((t) => t.includes(needle))) {
        return false;
      }
      return true;
    });
  }

  updateRoleModel(mainSessionId, roleId, modelPatch) {
    const cluster = this.getCluster(mainSessionId);
    if (!cluster) throw new Error(`未找到集群：${mainSessionId}`);
    const patch =
      modelPatch && (modelPatch.modelPolicy || modelPatch.effortPolicy || modelPatch.canSpawn !== undefined)
        ? modelPatch
        : { model: modelPatch };
    cluster.roles = mergeRoleConfig(cluster.roles, { [roleId]: patch });
    cluster.updatedAt = nowIso();
    this.save('role:updated');
    return cluster.roles[roleId];
  }

  adoptCluster({ fromMainSessionId, toMainSessionId, preset }) {
    const source = this.getCluster(fromMainSessionId);
    if (!source) throw new Error(`源会话 ${fromMainSessionId} 没有集群记录`);
    const planNode = source.planNodeId ? source.nodes[source.planNodeId] : null;
    if (!planNode || !['running', 'idle', 'waiting'].includes(planNode.status)) {
      throw new Error('源会话没有处于健康活跃状态的 Plan，无法过继接管');
    }

    const oldMainId = String(fromMainSessionId);
    const newMainId = String(toMainSessionId);
    if (oldMainId === newMainId) return source;

    const ts = nowIso();
    const newMainNodeId = `node-main-${randomUUID().slice(0, 8)}`;

    const adoptedNodes = {
      [newMainNodeId]: {
        id: newMainNodeId,
        sessionId: newMainId,
        parentNodeId: null,
        role: 'main',
        depth: 0,
        status: 'running',
        model: source.nodes[source.mainNodeId]?.model || null,
        label: source.policy?.topology === 'unified' ? 'Main+Plan' : 'Main',
        domainTags: [],
        reuseCount: 0,
        compactedCount: 0,
        contextUsageRatio: 0,
        createdAt: ts,
        updatedAt: ts,
        summary: `已从会话 ${oldMainId} 接管健康 Plan`,
      },
    };

    for (const [nid, node] of Object.entries(source.nodes)) {
      if (nid === source.mainNodeId) continue;
      const cloned = { ...node };
      if (cloned.parentNodeId === source.mainNodeId) {
        cloned.parentNodeId = newMainNodeId;
      }
      adoptedNodes[nid] = cloned;
      if (cloned.sessionId) {
        this.state.sessionIndex[cloned.sessionId] = {
          mainSessionId: newMainId,
          nodeId: nid,
          role: cloned.role,
        };
      }
    }

    const adoptedCluster = {
      ...source,
      id: newMainId,
      mainSessionId: newMainId,
      mainNodeId: newMainNodeId,
      preset: preset || source.preset,
      status: 'active',
      forkedFrom: oldMainId,
      adoptedFrom: oldMainId,
      updatedAt: ts,
      nodes: adoptedNodes,
      inbox: source.inbox.map((m) => ({ ...m })),
      tasks: source.tasks.map((t) => ({ ...t })),
      checkpoints: source.checkpoints.map((c) => ({ ...c })),
      lessons: (source.lessons || []).map((l) => ({ ...l })),
      pendingMainHandoff: null,
      pendingMainNotices: [
        ...(source.pendingMainNotices || []),
        {
          id: `notice-${randomUUID().slice(0, 8)}`,
          createdAt: ts,
          text: `已无损接管原会话（${oldMainId}）的活跃 Plan（${planNode.label}）及其子代理树。`,
        },
      ],
    };

    source.status = 'exited';
    source.planNodeId = null;
    source.adoptedBy = newMainId;
    source.updatedAt = ts;
    for (const [nid, node] of Object.entries(source.nodes)) {
      if (nid !== source.mainNodeId) {
        node.status = 'transferred';
        node.updatedAt = ts;
      }
    }

    this.state.clusters[newMainId] = adoptedCluster;
    this.state.sessionIndex[newMainId] = {
      mainSessionId: newMainId,
      nodeId: newMainNodeId,
      role: 'main',
    };
    this.save('cluster:adopted');
    return adoptedCluster;
  }

  getActiveSubNodes(mainSessionId) {
    const cluster = this.getCluster(mainSessionId);
    if (!cluster) return [];
    return Object.values(cluster.nodes).filter(
      (n) => n.role !== 'main' && ['running', 'waiting'].includes(n.status)
    );
  }

  getActiveWorkerNodes(mainSessionId) {
    const cluster = this.getCluster(mainSessionId);
    if (!cluster) return [];
    return Object.values(cluster.nodes).filter(
      (n) => n.role !== 'main' && n.role !== 'plan' && ['running', 'waiting'].includes(n.status)
    );
  }

  getTotalSpawnedSubNodes(mainSessionId) {
    const cluster = this.getCluster(mainSessionId);
    if (!cluster) return 0;
    return Object.values(cluster.nodes).filter(
      (n) => n.role !== 'main' && n.role !== 'plan' && (n.sessionId || n.status !== 'failed')
    ).length;
  }

  getDescendantNodeIds(mainSessionId, rootNodeId) {
    const cluster = this.getCluster(mainSessionId);
    if (!cluster) return [];
    const out = [];
    const queue = [rootNodeId];
    const visited = new Set([rootNodeId]);
    while (queue.length > 0) {
      const cur = queue.shift();
      for (const node of Object.values(cluster.nodes)) {
        if (node.parentNodeId === cur && !visited.has(node.id)) {
          visited.add(node.id);
          out.push(node.id);
          queue.push(node.id);
        }
      }
    }
    return out;
  }
}
