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

function normalizeCwdKey(cwd) {
  const raw = String(cwd || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!raw) return '';
  return process.platform === 'win32' ? raw.toLowerCase() : raw;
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
    version: 3,
    defaultTemplateId: 'async-standard',
    armedNextSession: null, // { templateId, once: true, armedAt }
    templates: cloneBuiltinTemplates(),
    defaultRoles: cloneDefaultRoles(),
    globalLessons: [], // promoted cross-session lessons
    agySessions: [], // recent standalone agy_ask conversations for resume
    sessionAgyConfigs: {}, // keyed by DSH sessionId -> { conversationId, autoTranslate, mode, model, effort, updatedAt }
    sessionSupervisorConfigs: {}, // keyed by DSH sessionId -> built-in DSH-model supervisor state + activeTabMode
    mcpBindings: {}, // keyed by normalized cwd -> { sessionId, cwd, label, updatedAt }
    mcpActivityLogs: {}, // keyed by DSH sessionId -> recent external MCP activity items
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
        const hadAgyRole = Boolean(raw.defaultRoles && raw.defaultRoles.agy);
        const defaultRoles = mergeRoleConfig(raw.defaultRoles);
        if (!hadAgyRole && defaultRoles.plan && !defaultRoles.plan.allowedChildren.includes('agy')) {
          defaultRoles.plan.allowedChildren.push('agy');
        }
        this.state = {
          version: 3,
          defaultTemplateId:
            raw.defaultTemplateId && templates[raw.defaultTemplateId]
              ? raw.defaultTemplateId
              : 'async-standard',
          armedNextSession: raw.armedNextSession && typeof raw.armedNextSession === 'object' ? raw.armedNextSession : null,
          templates,
          defaultRoles,
          globalLessons: Array.isArray(raw.globalLessons) ? raw.globalLessons : [],
          agySessions: Array.isArray(raw.agySessions) ? raw.agySessions : [],
          sessionAgyConfigs:
            raw.sessionAgyConfigs && typeof raw.sessionAgyConfigs === 'object' ? raw.sessionAgyConfigs : {},
          sessionSupervisorConfigs:
            raw.sessionSupervisorConfigs && typeof raw.sessionSupervisorConfigs === 'object'
              ? raw.sessionSupervisorConfigs
              : {},
          mcpBindings: raw.mcpBindings && typeof raw.mcpBindings === 'object' ? raw.mcpBindings : {},
          mcpActivityLogs:
            raw.mcpActivityLogs && typeof raw.mcpActivityLogs === 'object' ? raw.mcpActivityLogs : {},
          clusters: raw.clusters && typeof raw.clusters === 'object' ? raw.clusters : {},
          sessionIndex: raw.sessionIndex && typeof raw.sessionIndex === 'object' ? raw.sessionIndex : {},
        };
        for (const cluster of Object.values(this.state.clusters)) {
          const clusterHadAgy = Boolean(cluster?.roles && cluster.roles.agy);
          cluster.roles = mergeRoleConfig(cluster?.roles || defaultRoles);
          if (!clusterHadAgy && cluster.roles.plan && !cluster.roles.plan.allowedChildren.includes('agy')) {
            cluster.roles.plan.allowedChildren.push('agy');
          }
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
      harness = '',
      agyMode = '',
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
    const roleSpec = cluster.roles?.[role];
    const effectiveHarness = harness || roleSpec?.harness || 'dsh';
    const effectiveAgyMode = agyMode || roleSpec?.agyMode || 'accept-edits';
    const node = {
      id,
      sessionId: sessionId ? String(sessionId) : null,
      parentNodeId: parentNodeId || cluster.mainNodeId,
      role,
      depth,
      status: 'running', // running | idle | waiting | done | cancelled | discarded | blocked_by_model | failed
      harness: effectiveHarness,
      agyMode: effectiveAgyMode,
      agyConversationId: null,
      model: model || roleSpec?.model || null,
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

  recordAgySession({
    sessionId,
    conversationId,
    label = '',
    cwd = '',
    mode = 'accept-edits',
    model = '',
    lastPrompt = '',
    lastSummary = '',
    numTurns = null,
  }) {
    const sid = String(sessionId || '').trim();
    const cid = String(conversationId || '').trim();
    if (!sid || !cid) return null;
    if (!Array.isArray(this.state.agySessions)) this.state.agySessions = [];
    const ts = nowIso();
    const existingIdx = this.state.agySessions.findIndex((s) => s.sessionId === sid && s.conversationId === cid);
    const prev = existingIdx >= 0 ? this.state.agySessions[existingIdx] : null;
    const entry = {
      sessionId: sid,
      conversationId: cid,
      label: String(label || prev?.label || '').trim().slice(0, 80),
      cwd: String(cwd || prev?.cwd || ''),
      mode: String(mode || prev?.mode || 'accept-edits'),
      model: String(model || prev?.model || ''),
      lastPrompt: String(lastPrompt || prev?.lastPrompt || '').slice(0, 200),
      lastSummary: String(lastSummary || prev?.lastSummary || '').slice(0, 300),
      numTurns: typeof numTurns === 'number' ? numTurns : Number(prev?.numTurns || 0) + 1,
      createdAt: prev?.createdAt || ts,
      updatedAt: ts,
    };
    if (existingIdx >= 0) {
      this.state.agySessions.splice(existingIdx, 1);
    }
    this.state.agySessions.unshift(entry);
    if (this.state.agySessions.length > 40) {
      this.state.agySessions = this.state.agySessions.slice(0, 40);
    }
    this.save('agy-session:recorded');
    return entry;
  }

  listAgySessions(sessionId, limit = 20) {
    const sid = String(sessionId || '').trim();
    if (!sid) return [];
    const list = Array.isArray(this.state.agySessions) ? this.state.agySessions : [];
    return list.filter(session => session.sessionId === sid).slice(0, Math.max(1, limit));
  }

  canResumeAgySession(sessionId, conversationId) {
    const sid = String(sessionId || '').trim();
    if (!sid || !conversationId) return false;
    return this.getSessionAgyConfig(sid).conversationId === conversationId ||
      this.listAgySessions(sid, 40).some(session => session.conversationId === conversationId);
  }

  getSessionAgyConfig(sessionId) {
    const sid = String(sessionId || '').trim();
    const cur = sid && this.state.sessionAgyConfigs?.[sid];
    const rawMaxRounds = cur?.maxAutoRounds;
    const maxAutoRounds =
      rawMaxRounds === 0
        ? 0
        : Number.isFinite(rawMaxRounds)
        ? Math.max(1, Math.min(100, Math.floor(rawMaxRounds)))
        : 10;
    const rawCompactTokens = cur?.autoCompactTokens;
    const autoCompactTokens =
      rawCompactTokens === 0
        ? 0
        : Number.isFinite(rawCompactTokens)
        ? Math.max(20000, Math.min(1000000, Math.floor(rawCompactTokens)))
        : 180000;
    return {
      conversationId: cur?.conversationId ? String(cur.conversationId) : '',
      cwd: cur?.cwd ? String(cur.cwd) : '',
      dshFirstMsgKey: cur?.dshFirstMsgKey ? String(cur.dshFirstMsgKey) : '',
      inheritedFrom: cur?.inheritedFrom ? String(cur.inheritedFrom) : '',
      transferredTo: cur?.transferredTo ? String(cur.transferredTo) : '',
      forkOfferDismissed: Boolean(cur?.forkOfferDismissed),
      syncedMessageCount: Number.isFinite(cur?.syncedMessageCount) ? Math.max(0, cur.syncedMessageCount) : 0,
      totalSyncedChars: Number.isFinite(cur?.totalSyncedChars) ? Math.max(0, cur.totalSyncedChars) : 0,
      syncIncludeTools: Boolean(cur?.syncIncludeTools),
      protocolInjectedKey: cur?.protocolInjectedKey ? String(cur.protocolInjectedKey) : '',
      lastContextTokens: Number.isFinite(cur?.lastContextTokens) ? Math.max(0, cur.lastContextTokens) : 0,
      lastNumTurns: Number.isFinite(cur?.lastNumTurns) ? Math.max(0, cur.lastNumTurns) : 0,
      compactCount: Number.isFinite(cur?.compactCount) ? Math.max(0, cur.compactCount) : 0,
      autoCompactTokens,
      pendingHandover: cur?.pendingHandover ? String(cur.pendingHandover) : '',
      autoTranslate: Boolean(cur?.autoTranslate),
      autoDispatch: cur?.autoDispatch !== undefined ? Boolean(cur.autoDispatch) : true,
      autoFeedback: cur?.autoFeedback !== undefined ? Boolean(cur.autoFeedback) : true,
      maxAutoRounds,
      mode: cur?.mode ? String(cur.mode) : 'accept-edits',
      model: cur?.model ? String(cur.model) : '',
      effort: cur?.effort ? String(cur.effort) : '',
      chatMessages: Array.isArray(cur?.chatMessages) ? cur.chatMessages : [],
      updatedAt: cur?.updatedAt || null,
    };
  }

  setSessionAgyConfig(sessionId, patch = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid) throw new Error('会话 ID 不能为空');
    if (!this.state.sessionAgyConfigs || typeof this.state.sessionAgyConfigs !== 'object') {
      this.state.sessionAgyConfigs = {};
    }
    const prev = this.getSessionAgyConfig(sid);
    const nextConvId =
      patch.conversationId !== undefined ? String(patch.conversationId || '').trim() : prev.conversationId;
    const resetSync =
      patch.conversationId !== undefined && nextConvId !== prev.conversationId && !nextConvId && !patch.preserveSync;
    const nextMaxRounds =
      patch.maxAutoRounds !== undefined && Number.isFinite(Number(patch.maxAutoRounds))
        ? Number(patch.maxAutoRounds) <= 0
          ? 0
          : Math.max(1, Math.min(100, Math.floor(Number(patch.maxAutoRounds))))
        : prev.maxAutoRounds;
    const nextAutoCompactTokens =
      patch.autoCompactTokens !== undefined && Number.isFinite(Number(patch.autoCompactTokens))
        ? Number(patch.autoCompactTokens) <= 0
          ? 0
          : Math.max(20000, Math.min(1000000, Math.floor(Number(patch.autoCompactTokens))))
        : prev.autoCompactTokens;
    const next = {
      conversationId: nextConvId,
      cwd: patch.cwd !== undefined ? String(patch.cwd || '').trim() : prev.cwd,
      dshFirstMsgKey:
        patch.dshFirstMsgKey !== undefined ? String(patch.dshFirstMsgKey || '').trim() : prev.dshFirstMsgKey,
      inheritedFrom:
        patch.inheritedFrom !== undefined ? String(patch.inheritedFrom || '').trim() : prev.inheritedFrom,
      transferredTo:
        patch.transferredTo !== undefined
          ? String(patch.transferredTo || '').trim()
          : nextConvId && nextConvId !== prev.conversationId
          ? ''
          : prev.transferredTo,
      forkOfferDismissed:
        patch.forkOfferDismissed !== undefined ? Boolean(patch.forkOfferDismissed) : prev.forkOfferDismissed,
      syncedMessageCount: resetSync
        ? 0
        : patch.syncedMessageCount !== undefined && Number.isFinite(patch.syncedMessageCount)
        ? Math.max(0, Math.floor(patch.syncedMessageCount))
        : prev.syncedMessageCount,
      totalSyncedChars: resetSync
        ? 0
        : patch.totalSyncedChars !== undefined && Number.isFinite(patch.totalSyncedChars)
        ? Math.max(0, Math.floor(patch.totalSyncedChars))
        : prev.totalSyncedChars,
      syncIncludeTools:
        patch.syncIncludeTools !== undefined ? Boolean(patch.syncIncludeTools) : prev.syncIncludeTools,
      protocolInjectedKey: resetSync
        ? ''
        : patch.protocolInjectedKey !== undefined
        ? String(patch.protocolInjectedKey || '')
        : prev.protocolInjectedKey,
      lastContextTokens: resetSync
        ? 0
        : patch.lastContextTokens !== undefined && Number.isFinite(patch.lastContextTokens)
        ? Math.max(0, Math.floor(patch.lastContextTokens))
        : prev.lastContextTokens,
      lastNumTurns: resetSync
        ? 0
        : patch.lastNumTurns !== undefined && Number.isFinite(patch.lastNumTurns)
        ? Math.max(0, Math.floor(patch.lastNumTurns))
        : prev.lastNumTurns,
      compactCount: resetSync
        ? 0
        : patch.compactCount !== undefined && Number.isFinite(patch.compactCount)
        ? Math.max(0, Math.floor(patch.compactCount))
        : prev.compactCount,
      autoCompactTokens: nextAutoCompactTokens,
      pendingHandover: resetSync
        ? ''
        : patch.pendingHandover !== undefined
        ? String(patch.pendingHandover || '')
        : prev.pendingHandover,
      autoTranslate:
        patch.autoTranslate !== undefined ? Boolean(patch.autoTranslate) : prev.autoTranslate,
      autoDispatch:
        patch.autoDispatch !== undefined ? Boolean(patch.autoDispatch) : prev.autoDispatch,
      autoFeedback:
        patch.autoFeedback !== undefined ? Boolean(patch.autoFeedback) : prev.autoFeedback,
      maxAutoRounds: nextMaxRounds,
      mode: patch.mode !== undefined && patch.mode ? String(patch.mode).trim() : prev.mode,
      model: patch.model !== undefined ? String(patch.model || '').trim() : prev.model,
      effort: patch.effort !== undefined ? String(patch.effort || '').trim() : prev.effort,
      chatMessages: Array.isArray(patch.chatMessages) ? patch.chatMessages : prev.chatMessages,
      updatedAt: nowIso(),
    };
    this.state.sessionAgyConfigs[sid] = next;
    // Cap stored per-session AGY bindings to 200 most recent sessions
    const entries = Object.entries(this.state.sessionAgyConfigs);
    if (entries.length > 200) {
      entries.sort((a, b) => Date.parse(b[1]?.updatedAt || 0) - Date.parse(a[1]?.updatedAt || 0));
      this.state.sessionAgyConfigs = Object.fromEntries(entries.slice(0, 200));
    }
    this.save('session-agy:updated');
    return next;
  }

  listInheritableAgyConfigs({ excludeSessionId = '', cwd = '', limit = 12 } = {}) {
    const excludeSid = String(excludeSessionId || '').trim();
    const targetCwdKey = normalizeCwdKey(cwd);
    const configs = this.state.sessionAgyConfigs || {};
    const agySessions = Array.isArray(this.state.agySessions) ? this.state.agySessions : [];

    // Build fallback metadata from agySessions so pre-existing bindings without stored cwd still match
    const metaBySid = new Map();
    const metaByCid = new Map();
    for (const s of agySessions) {
      if (s?.sessionId && !metaBySid.has(s.sessionId)) metaBySid.set(s.sessionId, s);
      if (s?.conversationId && !metaByCid.has(s.conversationId)) metaByCid.set(s.conversationId, s);
    }

    const results = [];
    for (const [sid, raw] of Object.entries(configs)) {
      if (!sid || sid === excludeSid) continue;
      const cfg = this.getSessionAgyConfig(sid);
      if (!cfg.conversationId) continue;
      const fallbackMeta = metaByCid.get(cfg.conversationId) || metaBySid.get(sid) || null;
      const resolvedCwd = cfg.cwd || fallbackMeta?.cwd || '';
      const sameWorkspace = Boolean(targetCwdKey && resolvedCwd && normalizeCwdKey(resolvedCwd) === targetCwdKey);
      const lastAssistant = [...(cfg.chatMessages || [])]
        .reverse()
        .find((m) => m?.role === 'assistant' && m.kind !== 'compact' && m.kind !== 'inherit' && m.text?.trim());
      const lastSummary = String(lastAssistant?.text || fallbackMeta?.lastSummary || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 140);
      results.push({
        sessionId: sid,
        conversationId: cfg.conversationId,
        cwd: resolvedCwd,
        dshFirstMsgKey: cfg.dshFirstMsgKey || '',
        sameWorkspace,
        messageCount: Array.isArray(cfg.chatMessages) ? cfg.chatMessages.length : 0,
        syncedMessageCount: cfg.syncedMessageCount || 0,
        lastContextTokens: cfg.lastContextTokens || 0,
        compactCount: cfg.compactCount || 0,
        model: cfg.model || fallbackMeta?.model || '',
        mode: cfg.mode || 'accept-edits',
        lastSummary,
        updatedAt: cfg.updatedAt || fallbackMeta?.updatedAt || null,
      });
    }

    results.sort((a, b) => {
      if (a.sameWorkspace !== b.sameWorkspace) return a.sameWorkspace ? -1 : 1;
      return Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0);
    });
    return results.slice(0, Math.max(1, limit));
  }

  adoptSessionAgyConfig({
    fromSessionId,
    toSessionId,
    currentDshMessageCount = null,
    cwd = '',
    dshFirstMsgKey = '',
  }) {
    const fromSid = String(fromSessionId || '').trim();
    const toSid = String(toSessionId || '').trim();
    if (!fromSid || !toSid) throw new Error('缺少源会话或目标会话 ID');
    if (fromSid === toSid) throw new Error('不能从当前会话自身继承');

    const source = this.getSessionAgyConfig(fromSid);
    if (!source.conversationId) {
      throw new Error(`源会话（${fromSid.slice(-6)}）当前没有可接管的 Antigravity 对话`);
    }

    const alignedSync = Number.isFinite(currentDshMessageCount)
      ? Math.min(source.syncedMessageCount || 0, Math.max(0, Math.floor(currentDshMessageCount)))
      : source.syncedMessageCount || 0;
    const ts = nowIso();
    const noticeMsg = {
      id: `agy-i-${randomUUID().slice(0, 8)}`,
      role: 'assistant',
      kind: 'inherit',
      inheritMode: 'adopt',
      sourceSessionId: fromSid,
      text: `已从原会话（${fromSid.slice(-6)}）接管 Antigravity 监工上下文（会话 ID: ${source.conversationId.slice(0, 8)}），DSH 同步游标已对齐至第 ${alignedSync} 条消息。原会话已自动解绑以防串台。`,
      status: 'done',
      error: '',
      mode: source.mode,
      model: source.model,
      syncedDshCount: 0,
      syncedDshChars: 0,
      dispatchedToDsh: null,
      durationSeconds: null,
      createdAt: ts,
      updatedAt: ts,
    };
    const clonedMessages = [...(source.chatMessages || []).map((m) => ({ ...m })), noticeMsg].slice(-40);
    const resolvedCwd = String(cwd || source.cwd || '').trim();
    const resolvedKey = String(dshFirstMsgKey || source.dshFirstMsgKey || '').trim();

    if (!this.state.sessionAgyConfigs || typeof this.state.sessionAgyConfigs !== 'object') {
      this.state.sessionAgyConfigs = {};
    }
    this.state.sessionAgyConfigs[toSid] = {
      ...source,
      cwd: resolvedCwd,
      dshFirstMsgKey: resolvedKey,
      inheritedFrom: fromSid,
      transferredTo: '',
      forkOfferDismissed: false,
      syncedMessageCount: alignedSync,
      chatMessages: clonedMessages,
      updatedAt: ts,
    };
    this.state.sessionAgyConfigs[fromSid] = {
      ...source,
      conversationId: '',
      transferredTo: toSid,
      updatedAt: ts,
    };
    this.recordAgySession({
      sessionId: toSid,
      conversationId: source.conversationId,
      label: `inherit:${toSid.slice(-6)}`,
      cwd: resolvedCwd,
      mode: source.mode,
      model: source.model,
      lastPrompt: `[接管自 ${fromSid.slice(-6)}]`,
      lastSummary: noticeMsg.text,
      numTurns: source.lastNumTurns || 1,
    });
    this.save('session-agy:adopted');
    return {
      from: this.getSessionAgyConfig(fromSid),
      to: this.getSessionAgyConfig(toSid),
    };
  }

  branchSessionAgyConfig({
    fromSessionId,
    toSessionId,
    handoverSummary = '',
    currentDshMessageCount = null,
    cwd = '',
    dshFirstMsgKey = '',
  }) {
    const fromSid = String(fromSessionId || '').trim();
    const toSid = String(toSessionId || '').trim();
    if (!fromSid || !toSid) throw new Error('缺少源会话或目标会话 ID');
    if (fromSid === toSid) throw new Error('不能从当前会话自身分叉');

    const source = this.getSessionAgyConfig(fromSid);
    if (!source.conversationId && (!source.chatMessages || source.chatMessages.length === 0)) {
      throw new Error(`源会话（${fromSid.slice(-6)}）没有可供继承的 Antigravity 上下文`);
    }

    const summary = String(handoverSummary || '').trim();
    const alignedSync = Number.isFinite(currentDshMessageCount)
      ? Math.min(source.syncedMessageCount || 0, Math.max(0, Math.floor(currentDshMessageCount)))
      : source.syncedMessageCount || 0;
    const ts = nowIso();
    const inheritMsg = {
      id: `agy-i-${randomUUID().slice(0, 8)}`,
      role: 'assistant',
      kind: 'inherit',
      inheritMode: 'branch',
      sourceSessionId: fromSid,
      text:
        summary ||
        `已携带原会话（${fromSid.slice(-6)}）的监工摘要开启独立分支，发送下一条消息时将自动注入背景并建立全新 Antigravity 对话（原会话不受影响）。`,
      status: 'done',
      error: '',
      mode: source.mode,
      model: source.model,
      syncedDshCount: 0,
      syncedDshChars: 0,
      dispatchedToDsh: null,
      durationSeconds: null,
      createdAt: ts,
      updatedAt: ts,
    };
    const resolvedCwd = String(cwd || source.cwd || '').trim();
    const resolvedKey = String(dshFirstMsgKey || source.dshFirstMsgKey || '').trim();

    if (!this.state.sessionAgyConfigs || typeof this.state.sessionAgyConfigs !== 'object') {
      this.state.sessionAgyConfigs = {};
    }
    this.state.sessionAgyConfigs[toSid] = {
      conversationId: '',
      cwd: resolvedCwd,
      dshFirstMsgKey: resolvedKey,
      inheritedFrom: fromSid,
      transferredTo: '',
      forkOfferDismissed: false,
      syncedMessageCount: alignedSync,
      totalSyncedChars: 0,
      syncIncludeTools: source.syncIncludeTools,
      protocolInjectedKey: '',
      lastContextTokens: 0,
      lastNumTurns: 0,
      compactCount: 0,
      autoCompactTokens: source.autoCompactTokens,
      pendingHandover: summary,
      autoTranslate: source.autoTranslate,
      autoDispatch: source.autoDispatch,
      autoFeedback: source.autoFeedback,
      maxAutoRounds: source.maxAutoRounds,
      mode: source.mode,
      model: source.model,
      effort: source.effort,
      chatMessages: [inheritMsg],
      updatedAt: ts,
    };
    this.save('session-agy:branched');
    return {
      to: this.getSessionAgyConfig(toSid),
    };
  }

  getMcpBinding(cwd) {
    const key = normalizeCwdKey(cwd);
    if (!key) return null;
    const entry = this.state.mcpBindings?.[key];
    return entry && entry.sessionId ? { ...entry } : null;
  }

  getMcpBindingBySession(sessionId) {
    const sid = String(sessionId || '').trim();
    if (!sid) return null;
    const map = this.state.mcpBindings || {};
    for (const entry of Object.values(map)) {
      if (entry?.sessionId === sid) return { ...entry };
    }
    return null;
  }

  listMcpBindings() {
    const map = this.state.mcpBindings || {};
    return Object.values(map)
      .filter((e) => e && e.sessionId)
      .map((e) => ({ ...e }))
      .sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));
  }

  setMcpBinding({ cwd, sessionId, label = '' }) {
    const sid = String(sessionId || '').trim();
    const rawCwd = String(cwd || '').trim();
    const key = normalizeCwdKey(rawCwd);
    if (!sid) throw new Error('绑定 MCP 目标缺少 sessionId');
    if (!key) throw new Error('绑定 MCP 目标缺少工作区路径 cwd');
    if (!this.state.mcpBindings || typeof this.state.mcpBindings !== 'object') {
      this.state.mcpBindings = {};
    }
    const entry = {
      sessionId: sid,
      cwd: rawCwd,
      label: String(label || '').trim().slice(0, 120),
      updatedAt: nowIso(),
    };
    this.state.mcpBindings[key] = entry;
    this.save('mcp-binding:set');
    return { ...entry };
  }

  clearMcpBinding({ cwd = '', sessionId = '' } = {}) {
    const map = this.state.mcpBindings;
    if (!map || typeof map !== 'object') return false;
    let removed = false;
    const key = normalizeCwdKey(cwd);
    const sid = String(sessionId || '').trim();
    if (key && map[key]) {
      if (!sid || map[key].sessionId === sid) {
        delete map[key];
        removed = true;
      }
    } else if (sid) {
      for (const [k, entry] of Object.entries(map)) {
        if (entry?.sessionId === sid) {
          delete map[k];
          removed = true;
        }
      }
    }
    if (removed) this.save('mcp-binding:cleared');
    return removed;
  }

  recordMcpActivity(sessionId, { kind = 'event', title = '', detail = '', status = 'ok' } = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid) return null;
    if (!this.state.mcpActivityLogs || typeof this.state.mcpActivityLogs !== 'object') {
      this.state.mcpActivityLogs = {};
    }
    const list = Array.isArray(this.state.mcpActivityLogs[sid]) ? this.state.mcpActivityLogs[sid] : [];
    const entry = {
      id: `mcp-${randomUUID().slice(0, 8)}`,
      kind: String(kind || 'event'),
      title: String(title || '').slice(0, 120),
      detail: String(detail || '').slice(0, 600),
      status: String(status || 'ok'),
      at: nowIso(),
    };
    list.push(entry);
    this.state.mcpActivityLogs[sid] = list.slice(-30);
    // Cap stored session logs to 60 most recent sessions
    const keys = Object.keys(this.state.mcpActivityLogs);
    if (keys.length > 60) {
      delete this.state.mcpActivityLogs[keys[0]];
    }
    this.save('mcp-activity:recorded');
    return entry;
  }

  getMcpActivityLog(sessionId, limit = 20) {
    const sid = String(sessionId || '').trim();
    if (!sid) return [];
    const list = this.state.mcpActivityLogs?.[sid];
    if (!Array.isArray(list)) return [];
    return list.slice(-Math.max(1, limit)).map((x) => ({ ...x }));
  }

  getSessionSupervisorConfig(sessionId) {
    const sid = String(sessionId || '').trim();
    const cur = sid && this.state.sessionSupervisorConfigs?.[sid];
    const rawMaxRounds = cur?.maxAutoRounds;
    const maxAutoRounds =
      rawMaxRounds === 0
        ? 0
        : Number.isFinite(rawMaxRounds)
        ? Math.max(1, Math.min(100, Math.floor(rawMaxRounds)))
        : 10;
    return {
      activeTabMode: cur?.activeTabMode === 'dsh' ? 'dsh' : 'mcp',
      childSessionId: cur?.childSessionId ? String(cur.childSessionId) : '',
      provider: cur?.provider ? String(cur.provider) : '',
      model: cur?.model ? String(cur.model) : '',
      reasoningEffort: cur?.reasoningEffort ? String(cur.reasoningEffort) : '',
      mode: cur?.mode === 'accept-edits' ? 'accept-edits' : 'plan',
      autoDispatch: cur?.autoDispatch !== undefined ? Boolean(cur.autoDispatch) : true,
      autoFeedback: cur?.autoFeedback !== undefined ? Boolean(cur.autoFeedback) : true,
      maxAutoRounds,
      syncIncludeTools: Boolean(cur?.syncIncludeTools),
      syncedMessageCount: Number.isFinite(cur?.syncedMessageCount) ? Math.max(0, cur.syncedMessageCount) : 0,
      totalSyncedChars: Number.isFinite(cur?.totalSyncedChars) ? Math.max(0, cur.totalSyncedChars) : 0,
      protocolInjectedKey: cur?.protocolInjectedKey ? String(cur.protocolInjectedKey) : '',
      pendingHandover: cur?.pendingHandover ? String(cur.pendingHandover) : '',
      compactCount: Number.isFinite(cur?.compactCount) ? Math.max(0, cur.compactCount) : 0,
      chatMessages: Array.isArray(cur?.chatMessages) ? cur.chatMessages : [],
      updatedAt: cur?.updatedAt || null,
    };
  }

  setSessionSupervisorConfig(sessionId, patch = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid) throw new Error('会话 ID 不能为空');
    if (!this.state.sessionSupervisorConfigs || typeof this.state.sessionSupervisorConfigs !== 'object') {
      this.state.sessionSupervisorConfigs = {};
    }
    const prev = this.getSessionSupervisorConfig(sid);
    const nextChildId =
      patch.childSessionId !== undefined ? String(patch.childSessionId || '').trim() : prev.childSessionId;
    const resetSync =
      patch.childSessionId !== undefined && nextChildId !== prev.childSessionId && !nextChildId && !patch.preserveSync;
    const nextMaxRounds =
      patch.maxAutoRounds !== undefined && Number.isFinite(Number(patch.maxAutoRounds))
        ? Number(patch.maxAutoRounds) <= 0
          ? 0
          : Math.max(1, Math.min(100, Math.floor(Number(patch.maxAutoRounds))))
        : prev.maxAutoRounds;
    const next = {
      activeTabMode:
        patch.activeTabMode === 'dsh' || patch.activeTabMode === 'mcp' ? patch.activeTabMode : prev.activeTabMode,
      childSessionId: nextChildId,
      provider: patch.provider !== undefined ? String(patch.provider || '').trim() : prev.provider,
      model: patch.model !== undefined ? String(patch.model || '').trim() : prev.model,
      reasoningEffort:
        patch.reasoningEffort !== undefined ? String(patch.reasoningEffort || '').trim() : prev.reasoningEffort,
      mode:
        patch.mode === 'accept-edits' || patch.mode === 'plan' ? patch.mode : prev.mode,
      autoDispatch: patch.autoDispatch !== undefined ? Boolean(patch.autoDispatch) : prev.autoDispatch,
      autoFeedback: patch.autoFeedback !== undefined ? Boolean(patch.autoFeedback) : prev.autoFeedback,
      maxAutoRounds: nextMaxRounds,
      syncIncludeTools:
        patch.syncIncludeTools !== undefined ? Boolean(patch.syncIncludeTools) : prev.syncIncludeTools,
      syncedMessageCount: resetSync
        ? 0
        : patch.syncedMessageCount !== undefined && Number.isFinite(patch.syncedMessageCount)
        ? Math.max(0, Math.floor(patch.syncedMessageCount))
        : prev.syncedMessageCount,
      totalSyncedChars: resetSync
        ? 0
        : patch.totalSyncedChars !== undefined && Number.isFinite(patch.totalSyncedChars)
        ? Math.max(0, Math.floor(patch.totalSyncedChars))
        : prev.totalSyncedChars,
      protocolInjectedKey: resetSync
        ? ''
        : patch.protocolInjectedKey !== undefined
        ? String(patch.protocolInjectedKey || '')
        : prev.protocolInjectedKey,
      pendingHandover: resetSync
        ? ''
        : patch.pendingHandover !== undefined
        ? String(patch.pendingHandover || '')
        : prev.pendingHandover,
      compactCount: resetSync
        ? 0
        : patch.compactCount !== undefined && Number.isFinite(patch.compactCount)
        ? Math.max(0, Math.floor(patch.compactCount))
        : prev.compactCount,
      chatMessages: Array.isArray(patch.chatMessages) ? patch.chatMessages : prev.chatMessages,
      updatedAt: nowIso(),
    };
    this.state.sessionSupervisorConfigs[sid] = next;
    const entries = Object.entries(this.state.sessionSupervisorConfigs);
    if (entries.length > 200) {
      entries.sort((a, b) => Date.parse(b[1]?.updatedAt || 0) - Date.parse(a[1]?.updatedAt || 0));
      this.state.sessionSupervisorConfigs = Object.fromEntries(entries.slice(0, 200));
    }
    this.save('session-supervisor:updated');
    return next;
  }

  findSupervisorOwnerByChild(childSessionId) {
    const cid = String(childSessionId || '').trim();
    if (!cid) return null;
    const map = this.state.sessionSupervisorConfigs || {};
    for (const [ownerSessionId, cfg] of Object.entries(map)) {
      if (cfg?.childSessionId === cid) {
        return { ownerSessionId, config: this.getSessionSupervisorConfig(ownerSessionId) };
      }
    }
    return null;
  }

  updateRoleModel(mainSessionId, roleId, modelPatch) {
    const cluster = this.getCluster(mainSessionId);
    if (!cluster) throw new Error(`未找到集群：${mainSessionId}`);
    const patch =
      modelPatch &&
      (modelPatch.modelPolicy ||
        modelPatch.effortPolicy ||
        modelPatch.canSpawn !== undefined ||
        modelPatch.harness !== undefined ||
        modelPatch.agyMode !== undefined)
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
