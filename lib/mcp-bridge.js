/**
 * Private loopback-only bridge server inside the DSH Host process for external MCP clients
 * (Antigravity, Claude Code, Codex, etc.) and the reactive `dsh-watch.js` wakeup watcher.
 *
 * Security & lifecycle:
 * - Binds strictly to 127.0.0.1 on an ephemeral port (0).
 * - Requires a per-launch random 256-bit Bearer token stored in $DSH_HOME/cluster/bridge.json.
 * - Does NOT spawn or call `agy` CLI. Completely passive until an authorized local client connects.
 */
import { createServer } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  computeMessageSignature,
  findLastAssistantSignature,
  formatDshHistoryForAgy,
  resolveCompactionSafeStartIndex,
} from './agy.js';

function normalizeCwdKey(cwd) {
  const raw = String(cwd || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!raw) return '';
  return process.platform === 'win32' ? raw.toLowerCase() : raw;
}

function isLoopbackAddress(addr) {
  const s = String(addr || '');
  return s === '127.0.0.1' || s === '::1' || s === '::ffff:127.0.0.1';
}

function safeTokenEquals(actual, expected) {
  const a = Buffer.from(String(actual || ''), 'utf8');
  const b = Buffer.from(String(expected || ''), 'utf8');
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function isSubagentHeader(header) {
  if (!header || typeof header !== 'object') return false;
  if (header.origin === 'subagent' || Number(header.delegationDepth || 0) > 0) return true;
  return Boolean(header.parentSession && !header.isSeeded);
}

function sendJson(res, status, data) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req, maxBytes = 262144) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.length;
      if (bytes > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      try {
        resolve(bytes ? JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function softService(ctx, name) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(name) : null;
  } catch {
    return null;
  }
}

export class DshMcpBridge {
  constructor({ ctx, store, orchestrator, readSessionMessages, port = 0 }) {
    this.ctx = ctx;
    this.store = store;
    this.orchestrator = orchestrator;
    this.readSessionMessages = readSessionMessages;
    this.requestedPort = Number.isFinite(port) ? Math.max(0, Math.floor(port)) : 0;
    this.bridgeFilePath = join(store.homeDir, 'bridge.json');
    this.token = randomBytes(32).toString('hex');
    this.startedAt = new Date().toISOString();
    this.server = null;
    this.port = 0;
    this.closed = false;
    this.activeWatchers = new Set();
    this.lastDispatches = new Map(); // sessionId -> { baselineCount, anchorKey, dispatchId, sentAt }
  }

  getInfo() {
    return {
      running: Boolean(this.server && this.port > 0 && !this.closed),
      host: '127.0.0.1',
      port: this.port,
      bridgeFilePath: this.bridgeFilePath,
      activeWatchers: this.activeWatchers.size,
      startedAt: this.startedAt,
    };
  }

  start() {
    if (this.server || this.closed) return Promise.resolve(this.getInfo());
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => {
        void this._handleRequest(req, res);
      });
      server.on('error', (err) => {
        if (!this.port) reject(err);
      });
      server.listen(this.requestedPort, '127.0.0.1', () => {
        server.unref?.();
        const addr = server.address();
        this.server = server;
        this.port = typeof addr === 'object' && addr ? addr.port : 0;
        this._writeBridgeFile();
        resolve(this.getInfo());
      });
    });
  }

  close() {
    this.closed = true;
    for (const cancel of [...this.activeWatchers]) {
      try {
        cancel('bridge_closed');
      } catch {
        // ignore
      }
    }
    this.activeWatchers.clear();
    if (this.server) {
      const srv = this.server;
      this.server = null;
      this.port = 0;
      try {
        srv.close();
        srv.closeAllConnections?.();
      } catch {
        // ignore
      }
    }
    this._removeBridgeFile();
  }

  _writeBridgeFile() {
    try {
      mkdirSync(dirname(this.bridgeFilePath), { recursive: true });
      const payload = {
        version: 1,
        host: '127.0.0.1',
        port: this.port,
        token: this.token,
        pid: process.pid,
        startedAt: this.startedAt,
      };
      const tmp = `${this.bridgeFilePath}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, this.bridgeFilePath);
    } catch {
      // non-fatal
    }
  }

  _removeBridgeFile() {
    try {
      if (!existsSync(this.bridgeFilePath)) return;
      const cur = JSON.parse(readFileSync(this.bridgeFilePath, 'utf8'));
      if (cur && cur.token === this.token) {
        unlinkSync(this.bridgeFilePath);
      }
    } catch {
      // ignore
    }
  }

  _getSessionRecord(sessionId) {
    const sid = String(sessionId || '').trim();
    if (!sid) return null;
    const liveAgent = this.ctx.agents?.get?.(sid) || null;
    const sessions = softService(this.ctx, 'sessions');
    const session =
      liveAgent?.session ||
      sessions?.get?.(sid) ||
      sessions?.list?.()?.find?.((s) => String(s?.id) === sid) ||
      null;
    if (!liveAgent && !session) return null;
    const header = session?.header || {};
    const title = String(session?.title || header?.title || '').trim();
    const cwd = String(header?.cwd || liveAgent?.cwd || '').trim();
    const status = liveAgent ? String(liveAgent.status || 'idle') : 'closed';
    const resolved = this.store.resolveSession(sid);
    const cluster = resolved?.cluster || null;
    const binding = cwd ? this.store.getMcpBinding(cwd) : this.store.getMcpBindingBySession(sid);
    const isBoundDefault = Boolean(binding && binding.sessionId === sid);
    return {
      sessionId: sid,
      liveAgent,
      session,
      header,
      title,
      cwd,
      status,
      isSubagent: isSubagentHeader(header),
      clusterEnabled: Boolean(cluster && ['active', 'draining'].includes(cluster.status)),
      clusterStatus: cluster ? cluster.status : 'off',
      clusterTopology: cluster?.policy?.topology || null,
      isBoundDefault,
      createdAt: header?.createdAt || null,
      updatedAt: session?.updatedAt || header?.updatedAt || header?.createdAt || null,
    };
  }

  _listSessions({ cwd = '', includeSubagents = false, limit = 20 } = {}) {
    const map = new Map();
    const addId = (sid) => {
      const id = String(sid || '').trim();
      if (!id || id.startsWith('agy:') || map.has(id)) return;
      const rec = this._getSessionRecord(id);
      if (rec) map.set(id, rec);
    };

    for (const ag of this.ctx.agents?.list?.() || []) {
      addId(ag?.session?.id ?? ag?.id);
    }
    const sessions = softService(this.ctx, 'sessions');
    for (const s of sessions?.list?.() || []) {
      addId(s?.id);
    }
    // Ensure bound sessions appear even if not currently in live agent map
    for (const b of this.store.listMcpBindings()) {
      if (!map.has(b.sessionId)) {
        const rec = this._getSessionRecord(b.sessionId);
        if (rec) {
          map.set(b.sessionId, rec);
        } else {
          map.set(b.sessionId, {
            sessionId: b.sessionId,
            liveAgent: null,
            session: null,
            header: {},
            title: b.label || '',
            cwd: b.cwd || '',
            status: 'closed',
            isSubagent: false,
            clusterEnabled: false,
            clusterStatus: 'off',
            clusterTopology: null,
            isBoundDefault: true,
            createdAt: null,
            updatedAt: b.updatedAt || null,
          });
        }
      }
    }

    const filterCwdKey = normalizeCwdKey(cwd);
    let items = [...map.values()];
    if (!includeSubagents) {
      items = items.filter((it) => !it.isSubagent);
    }
    if (filterCwdKey) {
      const exact = items.filter((it) => normalizeCwdKey(it.cwd) === filterCwdKey);
      if (exact.length > 0) items = exact;
    }

    const rank = (it) => {
      let score = 0;
      if (it.isBoundDefault) score += 1000;
      if (it.status === 'running') score += 200;
      else if (it.status === 'idle') score += 100;
      return score;
    };
    items.sort((a, b) => {
      const diff = rank(b) - rank(a);
      if (diff !== 0) return diff;
      const ta = typeof a.updatedAt === 'number' ? a.updatedAt : Date.parse(a.updatedAt || 0) || 0;
      const tb = typeof b.updatedAt === 'number' ? b.updatedAt : Date.parse(b.updatedAt || 0) || 0;
      return tb - ta;
    });

    const maxItems = Math.max(1, Math.min(50, Number(limit) || 20));
    return items.slice(0, maxItems).map((it) => {
      let messageCount = null;
      if (it.liveAgent || it.session) {
        try {
          messageCount = this.readSessionMessages(it.liveAgent, it.sessionId).length;
        } catch {
          messageCount = null;
        }
      }
      return {
        sessionId: it.sessionId,
        title: it.title || it.sessionId.slice(-8),
        cwd: it.cwd,
        status: it.status,
        isSubagent: it.isSubagent,
        messageCount,
        clusterEnabled: it.clusterEnabled,
        clusterStatus: it.clusterStatus,
        clusterTopology: it.clusterTopology,
        isBoundDefault: it.isBoundDefault,
        updatedAt: it.updatedAt,
      };
    });
  }

  _resolveTarget({ sessionId = '', cwd = '' } = {}) {
    const explicitSid = String(sessionId || '').trim();
    if (explicitSid) {
      return { sessionId: explicitSid, via: 'explicit', binding: this.store.getMcpBindingBySession(explicitSid) };
    }
    const rawCwd = String(cwd || '').trim();
    if (rawCwd) {
      const binding = this.store.getMcpBinding(rawCwd);
      if (binding?.sessionId) {
        return { sessionId: binding.sessionId, via: 'workspace_binding', binding };
      }
      throw new Error(
        `当前工作区（${rawCwd}）尚未绑定 DSH 会话。请先调用 dsh_list_sessions 查看会话并用 dsh_bind 绑定，或在 DSH「集群」页点击「设为 MCP 绑定目标」。`
      );
    }
    const all = this.store.listMcpBindings();
    if (all.length === 1) {
      return { sessionId: all[0].sessionId, via: 'single_binding', binding: all[0] };
    }
    if (all.length === 0) {
      throw new Error(
        '尚未绑定任何 DSH 会话。请先调用 dsh_list_sessions 查看会话并用 dsh_bind 绑定，或在 DSH「集群」页点击「设为 MCP 绑定目标」。'
      );
    }
    throw new Error(
      `当前存在 ${all.length} 个工作区的 MCP 绑定，请显式传入 sessionId 或 cwd（已绑定：${all
        .map((b) => `${b.sessionId.slice(-8)}@${b.cwd}`)
        .join('；')}）。`
    );
  }

  _readSession(params = {}) {
    const target = this._resolveTarget(params);
    const sid = target.sessionId;
    const rec = this._getSessionRecord(sid);
    const msgs = this.readSessionMessages(rec?.liveAgent || null, sid);
    const totalCount = msgs.length;
    const hasAfter = params.afterIndex !== undefined && params.afterIndex !== null && params.afterIndex !== '';
    const tail = Number.isFinite(Number(params.tail)) && Number(params.tail) > 0 ? Math.floor(Number(params.tail)) : 12;
    let startIndex = 0;
    let compacted = false;
    let relocated = false;
    let requestedAfterIndex = null;
    if (hasAfter) {
      requestedAfterIndex = Math.max(0, Math.floor(Number(params.afterIndex) || 0));
      const lastDispatch = this.lastDispatches.get(sid);
      const matchDispatch =
        lastDispatch &&
        lastDispatch.baselineCount === requestedAfterIndex &&
        Date.now() - lastDispatch.sentAt < 2 * 3600 * 1000
          ? lastDispatch
          : null;
      const resolved = resolveCompactionSafeStartIndex(msgs, requestedAfterIndex, {
        anchorKey: matchDispatch?.anchorKey || '',
        dispatchMessageId: matchDispatch?.dispatchId || '',
        fallbackTail: tail,
      });
      startIndex = resolved.startIndex;
      compacted = resolved.compacted;
      relocated = resolved.relocated;
    } else {
      startIndex = Math.max(0, totalCount - tail);
    }
    const includeTools = Boolean(params.includeTools);
    const maxChars = Number.isFinite(Number(params.maxChars)) && Number(params.maxChars) > 0
      ? Math.min(40000, Math.floor(Number(params.maxChars)))
      : undefined;

    const hist = formatDshHistoryForAgy(msgs, { startIndex, includeTools, maxChars });
    const cluster = this.store.getCluster(sid);
    const clusterSummary =
      cluster && ['active', 'draining'].includes(cluster.status)
        ? {
            status: cluster.status,
            templateId: cluster.templateId,
            topology: cluster.policy?.topology || 'split',
            activeWorkerCount: this.store.getActiveWorkerNodes(sid).length,
            pendingInboxCount: (cluster.inbox || []).filter((i) => i.status === 'pending').length,
            latestNotice: (cluster.pendingMainNotices || []).at(-1) || null,
            latestCheckpoint: (cluster.checkpoints || []).at(-1) || null,
          }
        : null;

    return {
      ok: true,
      sessionId: sid,
      resolvedVia: target.via,
      title: rec?.title || sid.slice(-8),
      cwd: rec?.cwd || target.binding?.cwd || '',
      status: rec?.status || 'closed',
      totalCount,
      startIndex,
      nextIndex: totalCount,
      compacted,
      relocated,
      requestedAfterIndex,
      includedCount: hist.includedCount,
      omittedCount: hist.omittedCount,
      echoSkippedCount: hist.echoSkippedCount,
      chars: hist.chars,
      mode: hist.mode,
      text: hist.text,
      cluster: clusterSummary,
    };
  }

  async _sendMessage(params = {}) {
    const target = this._resolveTarget(params);
    const sid = target.sessionId;
    const body = String(params.text || '').trim();
    if (!body) throw new Error('发送给 DSH 的指令内容不能为空');

    const rec = this._getSessionRecord(sid);
    const liveAgent = rec?.liveAgent || this.ctx.agents?.get?.(sid) || null;
    const resolved = this.store.resolveSession(sid);
    const isSplitCluster = Boolean(
      resolved &&
        resolved.role === 'main' &&
        resolved.cluster.status === 'active' &&
        resolved.cluster.policy?.topology !== 'unified'
    );
    const beforeMsgs = this.readSessionMessages(liveAgent, sid);
    const baselineCount = beforeMsgs.length;
    const anchorKey = baselineCount > 0 ? computeMessageSignature(beforeMsgs[baselineCount - 1]) : '';

    if (isSplitCluster && params.mode !== 'direct') {
      const notices = resolved.cluster.pendingMainNotices || [];
      const lastNoticeId = notices.length > 0 ? notices[notices.length - 1].id : '';
      const queued = await this.orchestrator.sendToPlan({
        mainSessionId: resolved.mainSessionId,
        type: ['goal', 'amend', 'note', 'directive'].includes(params.type) ? params.type : 'goal',
        priority: params.priority === 'normal' ? 'normal' : 'high',
        content: body,
        pinAsLesson: Boolean(params.pinAsLesson),
      });
      this.lastDispatches.set(sid, { baselineCount, anchorKey, dispatchId: '', sentAt: Date.now() });
      this.store.recordMcpActivity(sid, {
        kind: 'send',
        title: `MCP 指令已投递至集群 Plan (${queued.messageId})`,
        detail: body,
      });
      return {
        ok: true,
        sessionId: sid,
        target: 'cluster_plan',
        baselineCount,
        lastNoticeId,
        messageId: queued.messageId,
        note: `已下发至集群 Plan 收件箱（${queued.messageId}），后台已开始执行。`,
      };
    }

    if (liveAgent && typeof liveAgent.followup === 'function') {
      const dispatchId = randomUUID();
      this.lastDispatches.set(sid, { baselineCount, anchorKey, dispatchId, sentAt: Date.now() });
      await liveAgent.followup({
        id: dispatchId,
        role: 'user',
        content: [{ type: 'text', text: body }],
        source: { kind: 'dsh-cluster-mcp-dispatch' },
      });
      this.store.recordMcpActivity(sid, {
        kind: 'send',
        title: 'MCP 指令已注入当前 DSH 会话',
        detail: body,
      });
      return {
        ok: true,
        sessionId: sid,
        target: 'dsh_session',
        baselineCount,
        lastNoticeId: '',
        note: '已注入当前 DSH 会话，DeepSeek 已开始执行。',
      };
    }

    if (liveAgent && typeof liveAgent.send === 'function') {
      this.lastDispatches.set(sid, { baselineCount, anchorKey, dispatchId: '', sentAt: Date.now() });
      await liveAgent.send(body);
      this.store.recordMcpActivity(sid, {
        kind: 'send',
        title: 'MCP 指令已发送至当前 DSH 会话',
        detail: body,
      });
      return {
        ok: true,
        sessionId: sid,
        target: 'dsh_session',
        baselineCount,
        lastNoticeId: '',
        note: '已发送至当前 DSH 会话开始执行。',
      };
    }

    throw new Error(`DSH 会话 ${sid} 当前未处于打开/运行状态，无法注入消息；请在 DSH 中打开该会话后重试。`);
  }

  _waitTurn(params = {}, req = null) {
    const target = this._resolveTarget(params);
    const sid = target.sessionId;
    const rec = this._getSessionRecord(sid);
    const initialMsgs = this.readSessionMessages(rec?.liveAgent || null, sid);
    const hasAfter = params.afterIndex !== undefined && params.afterIndex !== null && params.afterIndex !== '';
    const requestedAfter = hasAfter
      ? Math.max(0, Math.floor(Number(params.afterIndex) || 0))
      : initialMsgs.length;
    const initialCompacted = hasAfter && requestedAfter > initialMsgs.length;
    const lastDispatch = this.lastDispatches.get(sid);
    const matchDispatch =
      hasAfter &&
      lastDispatch &&
      lastDispatch.baselineCount === requestedAfter &&
      Date.now() - lastDispatch.sentAt < 2 * 3600 * 1000
        ? lastDispatch
        : null;
    const dispatchMessageId = matchDispatch?.dispatchId || '';
    const anchorKey =
      matchDispatch?.anchorKey ||
      (!initialCompacted && requestedAfter > 0 && requestedAfter <= initialMsgs.length
        ? computeMessageSignature(initialMsgs[requestedAfter - 1])
        : '');
    const initialLastAssistantKey = findLastAssistantSignature(initialMsgs).signature;
    let sawRunning = rec?.status === 'running';
    const waitForNewActivity = Boolean(params.waitForNewActivity);
    const includeTools = Boolean(params.includeTools);
    const maxChars = Number.isFinite(Number(params.maxChars)) && Number(params.maxChars) > 0
      ? Math.min(40000, Math.floor(Number(params.maxChars)))
      : undefined;
    const timeoutSec = Number.isFinite(Number(params.timeoutSec)) && Number(params.timeoutSec) > 0
      ? Math.min(7200, Math.max(1, Number(params.timeoutSec)))
      : 180;

    const clusterAtStart = this.store.getCluster(sid);
    const initialNotices = clusterAtStart?.pendingMainNotices || [];
    const baselineNoticeId =
      typeof params.lastNoticeId === 'string' && params.lastNoticeId
        ? params.lastNoticeId
        : initialNotices.length > 0
        ? initialNotices[initialNotices.length - 1].id
        : '';

    const startedAt = Date.now();

    const checkCompletion = () => {
      const curRec = this._getSessionRecord(sid);
      const status = curRec?.status || 'closed';
      if (status === 'running') sawRunning = true;
      const msgs = this.readSessionMessages(curRec?.liveAgent || null, sid);
      const resolved = resolveCompactionSafeStartIndex(msgs, requestedAfter, {
        anchorKey,
        dispatchMessageId,
        fallbackTail: 12,
      });
      const effectiveStartIndex = resolved.startIndex;
      const compacted = resolved.compacted || initialCompacted;
      const relocated = resolved.relocated;
      const delta = msgs.slice(effectiveStartIndex);
      const hasAssistantReply = delta.some((m) => String(m?.role || '').toLowerCase() === 'assistant');
      const curLastAssistantKey = findLastAssistantSignature(msgs).signature;

      const cluster = this.store.getCluster(sid);
      const notices = cluster?.pendingMainNotices || [];
      const latestNotice = notices.length > 0 ? notices[notices.length - 1] : null;
      const hasNewPlanNotice = Boolean(
        latestNotice &&
          latestNotice.id !== baselineNoticeId &&
          ['final', 'blocked', 'needs_input'].includes(latestNotice.kind)
      );

      if (hasNewPlanNotice) {
        return {
          done: true,
          reason: `cluster_plan_${latestNotice.kind}`,
          status,
          msgs,
          notice: latestNotice,
          effectiveStartIndex,
          compacted,
          relocated,
        };
      }
      const completedNormally = (!compacted || relocated) && status === 'idle' && hasAssistantReply;
      const completedAfterCompaction =
        compacted &&
        !relocated &&
        status === 'idle' &&
        (hasAssistantReply || sawRunning) &&
        (initialCompacted ||
          sawRunning ||
          (Boolean(curLastAssistantKey) && curLastAssistantKey !== initialLastAssistantKey));
      if (completedNormally || completedAfterCompaction) {
        return {
          done: true,
          reason: compacted ? 'dsh_turn_completed_after_compaction' : 'dsh_turn_completed',
          status,
          msgs,
          notice: null,
          effectiveStartIndex,
          compacted,
          relocated,
        };
      }
      return { done: false, reason: '', status, msgs, notice: null, effectiveStartIndex, compacted, relocated };
    };

    const buildResult = ({ timedOut, reason, status, msgs, notice, effectiveStartIndex, compacted, relocated }) => {
      const startIndex = Number.isFinite(effectiveStartIndex) ? effectiveStartIndex : Math.min(requestedAfter, msgs.length);
      const hist = formatDshHistoryForAgy(msgs, {
        startIndex,
        includeTools,
        maxChars,
      });
      return {
        ok: true,
        sessionId: sid,
        title: rec?.title || sid.slice(-8),
        cwd: rec?.cwd || target.binding?.cwd || '',
        timedOut: Boolean(timedOut),
        stillRunning: status === 'running',
        reason: reason || (timedOut ? 'timeout' : 'completed'),
        status,
        elapsedMs: Date.now() - startedAt,
        baselineIndex: startIndex,
        requestedAfterIndex: hasAfter ? requestedAfter : null,
        compacted: Boolean(compacted),
        relocated: Boolean(relocated),
        nextIndex: msgs.length,
        includedCount: hist.includedCount,
        omittedCount: hist.omittedCount,
        chars: hist.chars,
        mode: hist.mode,
        text: hist.text,
        notice: notice ? { id: notice.id, kind: notice.kind, text: notice.text, createdAt: notice.createdAt } : null,
      };
    };

    // Fast path: already completed since baselineIndex (unless explicitly waiting for brand-new activity)
    if (!waitForNewActivity) {
      const immediate = checkCompletion();
      if (immediate.done) {
        return Promise.resolve(buildResult({ timedOut: false, ...immediate }));
      }
    }

    return new Promise((resolve) => {
      let settled = false;
      let offStatus = () => {};
      let offStore = () => {};
      let timer = null;
      let poll = null;

      const finish = (payload) => {
        if (settled) return;
        settled = true;
        this.activeWatchers.delete(cancel);
        if (timer) clearTimeout(timer);
        if (poll) clearInterval(poll);
        try {
          offStatus();
        } catch {
          // ignore
        }
        try {
          offStore();
        } catch {
          // ignore
        }
        resolve(payload);
      };

      const cancel = (reason = 'client_disconnected') => {
        const cur = checkCompletion();
        finish(buildResult({ timedOut: true, reason, ...cur }));
      };

      this.activeWatchers.add(cancel);
      if (req) {
        req.on('close', () => {
          if (!settled) cancel('client_disconnected');
        });
      }

      const tryComplete = () => {
        const cur = checkCompletion();
        if (cur.done) {
          this.store.recordMcpActivity(sid, {
            kind: 'wakeup',
            title: `DSH 完工并已回传给外部 MCP（${cur.reason}）`,
            detail: cur.compacted
              ? `消息游标 ${requestedAfter} → ${cur.msgs.length}（已自动适配内部上下文压缩）`
              : `消息游标 ${requestedAfter} → ${cur.msgs.length}`,
          });
          finish(buildResult({ timedOut: false, ...cur }));
        }
      };

      if (typeof this.ctx.on === 'function') {
        offStatus = this.ctx.on(
          'agent/status',
          ({ agent, status }) => {
            const aid = String(agent?.session?.id ?? agent?.id ?? '');
            if (aid === sid) {
              if (status === 'running') {
                sawRunning = true;
              } else if (status === 'idle') {
                tryComplete();
              }
            }
          },
          { global: true }
        );
      }

      offStore = this.store.onChange((reason) => {
        if (reason === 'notice:recorded' || reason === 'notice:delivery') {
          tryComplete();
        }
      });

      // Low-frequency fallback in case messages arrive without an agent/status event
      poll = setInterval(tryComplete, 1500);
      poll.unref?.();

      timer = setTimeout(() => {
        const cur = checkCompletion();
        finish(buildResult({ timedOut: true, reason: 'timeout', ...cur }));
      }, timeoutSec * 1000);
      timer.unref?.();
    });
  }

  _readAgyHistory(params = {}) {
    const requestedSid = String(params.sessionId || '').trim();
    const rawCwd = String(params.cwd || '').trim();
    const maxMessages = Math.max(1, Math.min(40, Math.floor(Number(params.limit) || 40)));
    const maxChars = Math.max(1000, Math.min(40000, Math.floor(Number(params.maxChars) || 18000)));

    let targetSid = requestedSid;
    if (!targetSid) {
      const bound = rawCwd ? this.store.getMcpBinding(rawCwd) : null;
      if (bound?.sessionId) {
        const boundCfg = this.store.getSessionAgyConfig(bound.sessionId);
        if ((boundCfg.chatMessages || []).length > 0 || boundCfg.pendingHandover) {
          targetSid = bound.sessionId;
        }
      }
    }
    if (!targetSid) {
      const targetCwdKey = normalizeCwdKey(rawCwd);
      const entries = Object.entries(this.store.state.sessionAgyConfigs || {})
        .map(([sid]) => ({ sid, cfg: this.store.getSessionAgyConfig(sid) }))
        .filter(({ cfg }) => (cfg.chatMessages || []).length > 0 || Boolean(cfg.pendingHandover));
      const sameWs = targetCwdKey
        ? entries.filter(({ cfg }) => normalizeCwdKey(cfg.cwd) === targetCwdKey)
        : [];
      const pool = sameWs.length > 0 ? sameWs : entries;
      pool.sort((a, b) => Date.parse(b.cfg.updatedAt || 0) - Date.parse(a.cfg.updatedAt || 0));
      if (pool.length > 0) targetSid = pool[0].sid;
    }

    if (!targetSid) {
      return {
        ok: true,
        found: false,
        sessionId: '',
        messageCount: 0,
        text: '',
      };
    }

    const cfg = this.store.getSessionAgyConfig(targetSid);
    const msgs = (cfg.chatMessages || []).slice(-maxMessages);
    const blocks = [];
    if (cfg.pendingHandover) {
      blocks.push(`[待续接交接单]\n${String(cfg.pendingHandover).trim()}`);
    }
    for (const m of msgs) {
      if (!m || !String(m.text || '').trim()) continue;
      const roleLabel =
        m.role === 'user'
          ? m.isAutoFeedback
            ? 'DSH自动回传'
            : '用户'
          : m.kind === 'compact'
          ? '上下文压缩'
          : m.kind === 'inherit'
          ? '分叉继承记录'
          : '原Antigravity';
      const ts = m.createdAt ? ` (${m.createdAt})` : '';
      blocks.push(`### ${roleLabel}${ts}\n${String(m.text).trim()}`);
    }

    // Keep the most recent blocks within maxChars
    const kept = [];
    let used = 0;
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      const b = blocks[i];
      if (used + b.length > maxChars && kept.length > 0) break;
      kept.unshift(b);
      used += b.length + 2;
    }

    return {
      ok: true,
      found: kept.length > 0,
      sessionId: targetSid,
      conversationId: cfg.conversationId || '',
      cwd: cfg.cwd || '',
      syncedMessageCount: cfg.syncedMessageCount || 0,
      compactCount: cfg.compactCount || 0,
      updatedAt: cfg.updatedAt || null,
      totalMessages: (cfg.chatMessages || []).length,
      includedBlocks: kept.length,
      omittedBlocks: Math.max(0, blocks.length - kept.length),
      text: kept.join('\n\n'),
    };
  }

  _clusterStatus(params = {}) {
    const target = this._resolveTarget(params);
    const sid = target.sessionId;
    const snap = this.orchestrator.getClusterSnapshot(sid);
    return {
      ok: true,
      sessionId: sid,
      enabled: Boolean(snap.enabled),
      status: snap.status,
      templateId: snap.templateId || snap.defaultTemplateId,
      topology: snap.policy?.topology || null,
      activeWorkerCount: snap.activeWorkerCount || 0,
      maxConcurrent: snap.policy?.maxConcurrent || 3,
      nodes: (snap.nodes || []).map((n) => ({
        id: n.id,
        role: n.role,
        label: n.label,
        status: n.status,
        parentNodeId: n.parentNodeId,
        summary: n.summary || '',
      })),
      pendingInbox: (snap.inbox || [])
        .filter((i) => i.status === 'pending')
        .map((i) => ({ id: i.id, type: i.type, priority: i.priority, content: String(i.content || '').slice(0, 240) })),
      recentCheckpoints: (snap.checkpoints || []).slice(-3),
      recentNotices: (snap.pendingMainNotices || []).slice(-3),
      lessonsCount: (snap.lessons || []).length,
    };
  }

  async _clusterControl(params = {}) {
    const target = this._resolveTarget(params);
    const sid = target.sessionId;
    const action = String(params.action || '').trim().toLowerCase();
    if (action === 'enable') {
      const res = this.orchestrator.enableCluster({
        mainSessionId: sid,
        mode: params.mode || 'resume',
        templateId: params.templateId || null,
      });
      return { ok: true, action, mode: res.mode, templateId: res.cluster.templateId, status: res.cluster.status };
    }
    if (action === 'drain') {
      return await this.orchestrator.exitCluster({ mainSessionId: sid, strategy: 'drain', force: true });
    }
    if (action === 'exit') {
      return await this.orchestrator.exitCluster({
        mainSessionId: sid,
        strategy: params.strategy || 'cancel',
        force: Boolean(params.force),
      });
    }
    if (action === 'reset_plan') {
      return await this.orchestrator.resetPlan({
        mainSessionId: sid,
        reason: params.reason || 'mcp_control',
      });
    }
    if (action === 'cancel_node') {
      if (!params.nodeId) throw new Error('cancel_node 缺少 nodeId');
      return await this.orchestrator.cancelNode({
        mainSessionId: sid,
        nodeId: String(params.nodeId),
        reason: params.reason || 'mcp_control',
      });
    }
    if (action === 'send_to_plan') {
      return await this.orchestrator.sendToPlan({
        mainSessionId: sid,
        type: params.type || 'directive',
        priority: params.priority || 'high',
        content: String(params.content || params.text || ''),
        pinAsLesson: Boolean(params.pinAsLesson),
      });
    }
    throw new Error(`不支持的集群控制操作：${action || '(空)'}`);
  }

  async _handleRequest(req, res) {
    if (!isLoopbackAddress(req.socket?.remoteAddress)) {
      return sendJson(res, 403, { ok: false, error: 'Loopback only' });
    }
    const auth = String(req.headers.authorization || '');
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!safeTokenEquals(token, this.token)) {
      return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
    }

    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, {
        ok: true,
        ...this.getInfo(),
        bindings: this.store.listMcpBindings(),
      });
    }

    if (req.method !== 'POST' || url.pathname !== '/rpc') {
      return sendJson(res, 404, { ok: false, error: 'Not found' });
    }

    try {
      const body = await readJsonBody(req);
      const op = String(body?.op || '').trim();
      const params = body?.params && typeof body.params === 'object' ? body.params : {};

      if (op === 'list_sessions') {
        return sendJson(res, 200, {
          ok: true,
          sessions: this._listSessions(params),
          bindings: this.store.listMcpBindings(),
        });
      }
      if (op === 'get_binding') {
        const binding = params.cwd
          ? this.store.getMcpBinding(params.cwd)
          : params.sessionId
          ? this.store.getMcpBindingBySession(params.sessionId)
          : null;
        return sendJson(res, 200, {
          ok: true,
          binding,
          allBindings: this.store.listMcpBindings(),
        });
      }
      if (op === 'bind_session') {
        if (params.clear) {
          const cleared = this.store.clearMcpBinding({
            cwd: params.cwd || '',
            sessionId: params.sessionId || '',
          });
          return sendJson(res, 200, {
            ok: true,
            cleared,
            allBindings: this.store.listMcpBindings(),
          });
        }
        const sid = String(params.sessionId || '').trim();
        if (!sid) throw new Error('bind_session 缺少 sessionId');
        const rec = this._getSessionRecord(sid);
        const resolvedCwd = String(params.cwd || rec?.cwd || '').trim();
        if (!resolvedCwd) throw new Error(`无法确定会话 ${sid} 的工作区路径 cwd，请显式传入 cwd`);
        const label = String(params.label || rec?.title || sid.slice(-8)).trim();
        const binding = this.store.setMcpBinding({ cwd: resolvedCwd, sessionId: sid, label });
        this.store.recordMcpActivity(sid, {
          kind: 'bind',
          title: '已通过外部 MCP 绑定本会话',
          detail: `工作区：${resolvedCwd}`,
        });
        return sendJson(res, 200, {
          ok: true,
          binding,
          allBindings: this.store.listMcpBindings(),
        });
      }
      if (op === 'read_session') {
        return sendJson(res, 200, this._readSession(params));
      }
      if (op === 'read_agy_history') {
        return sendJson(res, 200, this._readAgyHistory(params));
      }
      if (op === 'send_message') {
        return sendJson(res, 200, await this._sendMessage(params));
      }
      if (op === 'wait_turn') {
        const result = await this._waitTurn(params, req);
        return sendJson(res, 200, result);
      }
      if (op === 'cluster_status') {
        return sendJson(res, 200, this._clusterStatus(params));
      }
      if (op === 'cluster_control') {
        return sendJson(res, 200, await this._clusterControl(params));
      }
      return sendJson(res, 400, { ok: false, error: `Unknown bridge op: ${op}` });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
    }
  }
}
