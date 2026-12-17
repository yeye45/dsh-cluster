/**
 * Built-in DSH-model supervisor chat engine (zero external deps, zero `agy` CLI calls).
 *
 * Uses DSH's own configured providers/models (e.g. GLM-5.3, Hy4, DeepSeek, etc.) via
 * native `subagents` sessions so users get an independent architect/supervisor chat
 * inside DSH with incremental context sync, auto-dispatch, auto-feedback review,
 * compaction, and traceless rewind — completely free of external CLI/OAuth risk.
 */
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  buildAgyRewindHandover,
  extractBlockText,
  formatDshHistoryForAgy,
  resolveCompactionSafeStartIndex,
} from './agy.js';

export function buildDshSupervisorPrompt(
  userText,
  {
    isFirstTurn = false,
    mode = 'plan',
    dshHistory = '',
    handoverSummary = '',
    totalDshMessages = 0,
    autoDispatch = true,
    allowAutoDispatchThisTurn = true,
    includeProtocol = true,
  } = {}
) {
  const parts = [];
  if (isFirstTurn) {
    parts.push(
      [
        '[协作约定] 你是用户在 DeepSeek Harness (DSH) 内置的「独立监工与思辨架构师」，与当前 DSH 主会话相互独立。',
        '- 请保持平等、坦诚、独立的专业判断：发现漏洞、逻辑矛盾、遗漏边界或更优解时直接指出并反驳，不要盲从。',
        '- 需求模糊或有关键取舍时先追问确认，不要急着派发。',
        mode === 'plan'
          ? '- 当前为只读讨论/审查模式（写入与终端命令工具已锁定），你可以读取工作区文件做深度分析，需要改文件或跑命令时通过 dsh-directive 交给 DSH 主会话执行。'
          : '- 当前为可编辑模式，你可以直接辅助检查或局部修改，也可以通过 dsh-directive 指挥 DSH 主会话/集群执行。',
      ].join('\n')
    );
  }
  if (handoverSummary) {
    parts.push(
      `[监工上下文交接单（上一阶段对话已压缩或无痕回退，请严格继承以下核心目标、红线约束与进展继续工作）]\n${handoverSummary}`
    );
  }
  if (includeProtocol && autoDispatch) {
    parts.push(
      [
        '[自动指挥 DSH 协议]',
        '- 当你还在与用户讨论、反驳、追问或仅分析验收而无需 DSH 行动时：正常回复，**不要**输出 `dsh-directive` 代码块。',
        '- 当方案已明确且需要立刻让 DSH 主会话（或集群 Plan）动手执行时，在回复末尾追加且仅追加一个如下代码块，里面写给 DSH 的精确、可执行规格（含目标文件、边界约束与验收标准）：',
        '```dsh-directive',
        '<给 DSH 执行的明确任务规格>',
        '```',
        '- 若你发现 DSH 已完成目标或出现需要用户拍板的分歧，直接汇报结论并停止输出 `dsh-directive`。',
      ].join('\n')
    );
  } else if (autoDispatch && !allowAutoDispatchThisTurn) {
    parts.push(
      '[提示] 本轮已达到自动联动轮数上限，请直接总结当前进展与下一步建议交由用户决定，不要输出 `dsh-directive` 代码块。'
    );
  }
  if (dshHistory) {
    parts.push(
      `[当前 DSH 主会话同步上下文（共 ${totalDshMessages} 条中的最新增量，已自动略去回声与常规工具噪音、保留工具报错）]\n${dshHistory}`
    );
  }
  parts.push(String(userText || '').trim());
  return parts.filter(Boolean).join('\n\n');
}

export function buildDshSupervisorFeedbackPrompt({
  sourceLabel = 'DSH 主会话已完成本轮执行',
  dshHistory = '',
  extraSummary = '',
  allowAutoDispatch = true,
  autoLoopCount = 1,
  maxAutoRounds = 10,
} = {}) {
  const roundLabel = maxAutoRounds > 0 ? `${autoLoopCount}/${maxAutoRounds}` : `${autoLoopCount}/不限`;
  const parts = [
    `[DSH 自动回传验收 · 第 ${roundLabel} 轮] ${sourceLabel}。`,
    '请像严格监工一样检查 DSH 本轮输出是否满足用户目标与红线约束，有没有漏项、报错或走偏：',
    '- 若已彻底达标、或需要用户拍板/补充信息：直接给出简明验收结论，**不要**输出 `dsh-directive`。',
    allowAutoDispatch
      ? '- 若有明确缺陷或明确的下一步可执行步骤：简要说明原因，并在回复末尾输出一个 ```dsh-directive``` 代码块让 DSH 继续执行。'
      : '- 已达到本次自动联动上限，请给出总结与下一步建议，不要再输出 `dsh-directive`。',
  ];
  if (extraSummary) parts.push(`[集群 Plan 汇报]\n${extraSummary}`);
  if (dshHistory) parts.push(`[DSH 本轮新增输出]\n${dshHistory}`);
  return parts.join('\n\n');
}

function extractAssistantTextFromBlocks(blocks) {
  if (!blocks) return '';
  if (typeof blocks === 'string') return blocks.trim();
  if (!Array.isArray(blocks)) return '';
  return blocks
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

function readLatestAssistantFromMessages(messages, baselineLen = 0) {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  const floor = messages.length < baselineLen ? 0 : baselineLen;
  if (messages.length <= floor) return '';
  for (let i = messages.length - 1; i >= floor; i -= 1) {
    const m = messages[i];
    if (String(m?.role || '').toLowerCase() === 'assistant') {
      const text = extractBlockText(m.content, { includeToolBlocks: false });
      if (text) return text;
    }
  }
  return '';
}

export class DshSupervisorManager {
  constructor({
    store,
    startChild,
    promptChild,
    interruptChild,
    readChildMessages,
    getChildStatus,
    getModelCatalog,
    onTurnComplete = null,
  }) {
    this.store = store;
    this.startChild = startChild;
    this.promptChild = promptChild;
    this.interruptChild = interruptChild;
    this.readChildMessages = readChildMessages;
    this.getChildStatus = getChildStatus;
    this.getModelCatalog = getModelCatalog || (() => []);
    this.onTurnComplete = onTurnComplete;
    this.sessions = new Map(); // ownerSessionId -> live state
    this.childToOwner = new Map(); // childSessionId -> ownerSessionId
    this.childModelKey = new Map(); // childSessionId -> JSON key of provider/model/effort
  }

  _ensure(sessionId) {
    const sid = String(sessionId || '').trim();
    if (!sid) throw new Error('缺少当前 DSH 会话 ID');
    let state = this.sessions.get(sid);
    if (!state) {
      const saved = this.store.getSessionSupervisorConfig(sid);
      state = {
        sessionId: sid,
        status: 'idle', // idle | streaming | error
        currentStep: '',
        messages: Array.isArray(saved.chatMessages) ? saved.chatMessages.map((m) => ({ ...m })) : [],
        activeTurn: null,
        pollTimer: null,
        listeners: new Set(),
      };
      if (saved.childSessionId) {
        this.childToOwner.set(saved.childSessionId, sid);
      }
      this.sessions.set(sid, state);
    }
    return state;
  }

  isSupervisorChild(childSessionId) {
    const cid = String(childSessionId || '').trim();
    if (!cid) return false;
    if (this.childToOwner.has(cid)) return true;
    const found = this.store.findSupervisorOwnerByChild(cid);
    if (found) {
      this.childToOwner.set(cid, found.ownerSessionId);
      return true;
    }
    return false;
  }

  getSupervisorChildSpec(childSessionId) {
    const cid = String(childSessionId || '').trim();
    if (!cid) return null;
    const ownerSid = this.childToOwner.get(cid) || this.store.findSupervisorOwnerByChild(cid)?.ownerSessionId;
    if (!ownerSid) return null;
    const cfg = this.store.getSessionSupervisorConfig(ownerSid);
    return { ownerSessionId: ownerSid, mode: cfg.mode || 'plan' };
  }

  _persistMessages(state) {
    const trimmed = state.messages.slice(-40).map((m) => ({
      id: m.id,
      role: m.role,
      text: String(m.text || ''),
      status: m.status || 'done',
      error: m.error || '',
      mode: m.mode || '',
      provider: m.provider || '',
      model: m.model || '',
      reasoningEffort: m.reasoningEffort || '',
      kind: m.kind || '',
      syncedDshCount: Number(m.syncedDshCount || 0),
      syncedDshChars: Number(m.syncedDshChars || 0),
      ...(Number.isFinite(m.syncedBeforeCount) ? { syncedBeforeCount: m.syncedBeforeCount } : {}),
      ...(Number.isFinite(m.syncedBeforeChars) ? { syncedBeforeChars: m.syncedBeforeChars } : {}),
      isAutoFeedback: Boolean(m.isAutoFeedback),
      dispatchedToDsh: m.dispatchedToDsh || null,
      durationSeconds: typeof m.durationSeconds === 'number' ? m.durationSeconds : null,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
    }));
    this.store.setSessionSupervisorConfig(state.sessionId, { chatMessages: trimmed });
  }

  _emit(state, event) {
    for (const fn of state.listeners) {
      try {
        fn(event);
      } catch {
        // ignore
      }
    }
  }

  subscribe(sessionId, listener) {
    const state = this._ensure(sessionId);
    state.listeners.add(listener);
    return () => state.listeners.delete(listener);
  }

  _clearPoll(state) {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  getState(sessionId, { totalDshMessages = 0, mcpInfo = null, legacyAgyInfo = null } = {}) {
    const sid = String(sessionId || '').trim();
    const saved = this.store.getSessionSupervisorConfig(sid);
    const live = sid ? this.sessions.get(sid) : null;
    const dshCatalog = (this.getModelCatalog() || []).filter((p) => p && p.id !== 'agy');
    return {
      sessionId: sid,
      activeTabMode: saved.activeTabMode || 'mcp',
      status: live?.status || 'idle',
      currentStep: live?.currentStep || '',
      childSessionId: saved.childSessionId || '',
      provider: saved.provider || '',
      model: saved.model || '',
      reasoningEffort: saved.reasoningEffort || '',
      mode: saved.mode || 'plan',
      autoDispatch: saved.autoDispatch !== undefined ? Boolean(saved.autoDispatch) : true,
      autoFeedback: saved.autoFeedback !== undefined ? Boolean(saved.autoFeedback) : true,
      maxAutoRounds: saved.maxAutoRounds === 0 ? 0 : saved.maxAutoRounds || 10,
      syncIncludeTools: Boolean(saved.syncIncludeTools),
      syncedMessageCount: saved.syncedMessageCount || 0,
      totalSyncedChars: saved.totalSyncedChars || 0,
      compactCount: saved.compactCount || 0,
      hasPendingHandover: Boolean(saved.pendingHandover),
      totalDshMessages,
      messages: live ? live.messages : saved.chatMessages || [],
      modelCatalog: dshCatalog,
      mcpInfo: mcpInfo || null,
      mcpActivity: sid ? this.store.getMcpActivityLog(sid, 25) : [],
      legacyAgyInfo: legacyAgyInfo || null,
    };
  }

  _completeTurn(state, { text = '', error = '', aborted = false } = {}) {
    const turn = state.activeTurn;
    if (!turn || turn.settled) return;
    turn.settled = true;
    state.activeTurn = null;
    state.currentStep = '';
    this._clearPoll(state);

    const now = new Date().toISOString();
    const elapsedMs = Math.max(0, Math.round(performance.now() - turn.startedAt));
    const finalText = String(text || turn.assistantMsg.text || '').trim();

    if (aborted || turn.aborted) {
      turn.assistantMsg.status = 'aborted';
      turn.assistantMsg.updatedAt = now;
      state.status = 'idle';
      this._persistMessages(state);
      this._emit(state, { type: 'aborted', message: { ...turn.assistantMsg } });
      turn.resolve({ ok: false, aborted: true, message: turn.assistantMsg });
      return;
    }

    if (error || !finalText) {
      const errMsg = error || '内置监工模型本轮未返回文本，请检查模型配置后重试。';
      turn.assistantMsg.status = 'error';
      turn.assistantMsg.error = errMsg;
      if (!turn.assistantMsg.text) turn.assistantMsg.text = errMsg;
      turn.assistantMsg.updatedAt = now;
      state.status = 'error';
      this._persistMessages(state);
      this._emit(state, { type: 'error', error: errMsg, message: { ...turn.assistantMsg } });
      turn.reject(new Error(errMsg));
      return;
    }

    turn.assistantMsg.text = finalText;
    turn.assistantMsg.status = 'done';
    turn.assistantMsg.durationSeconds = elapsedMs / 1000;
    turn.assistantMsg.updatedAt = now;
    state.status = 'idle';

    const prevCfg = this.store.getSessionSupervisorConfig(state.sessionId);
    const nextTotalSyncedChars = (prevCfg.totalSyncedChars || 0) + (turn.syncedChars || 0);
    const cfgPatch = {
      syncedMessageCount: turn.syncedTotalCount,
      totalSyncedChars: nextTotalSyncedChars,
      ...(turn.childSessionId ? { childSessionId: turn.childSessionId } : {}),
    };
    if (turn.consumedHandover) cfgPatch.pendingHandover = '';
    if (turn.nextProtocolKey) cfgPatch.protocolInjectedKey = turn.nextProtocolKey;
    this.store.setSessionSupervisorConfig(state.sessionId, cfgPatch);
    this._persistMessages(state);

    const finalize = (dispatchInfo = null) => {
      if (dispatchInfo) {
        turn.assistantMsg.dispatchedToDsh = dispatchInfo;
        this._persistMessages(state);
      }
      this._emit(state, {
        type: 'done',
        message: { ...turn.assistantMsg },
        childSessionId: turn.childSessionId,
        syncedMessageCount: turn.syncedTotalCount,
        totalSyncedChars: nextTotalSyncedChars,
        hasPendingHandover: false,
        ...(dispatchInfo ? { dispatchedToDsh: dispatchInfo } : {}),
      });
      turn.resolve({
        ok: true,
        message: turn.assistantMsg,
        childSessionId: turn.childSessionId,
        dispatchedToDsh: dispatchInfo,
      });
    };

    if (typeof this.onTurnComplete === 'function') {
      Promise.resolve(
        this.onTurnComplete({
          sessionId: state.sessionId,
          assistantMsg: turn.assistantMsg,
          rawUserText: turn.rawUserText,
          isAutoFeedback: turn.isAutoFeedback,
          autoLoopCount: turn.autoLoopCount,
        })
      )
        .then((dispatchInfo) => finalize(dispatchInfo || null))
        .catch(() => finalize(null));
    } else {
      finalize(null);
    }
  }

  handleSubagentEnd({ id, stopReason, lastAssistantMessage }) {
    const cid = String(id || '').trim();
    const ownerSid = this.childToOwner.get(cid);
    if (!ownerSid) return false;
    const state = this.sessions.get(ownerSid);
    const turn = state?.activeTurn;
    if (!turn || turn.childSessionId !== cid || turn.settled) return true;

    if (turn.aborted || stopReason === 'aborted' || stopReason === 'cancelled') {
      this._completeTurn(state, { aborted: true });
      return true;
    }
    const directText = extractAssistantTextFromBlocks(lastAssistantMessage);
    const fallbackText =
      directText || readLatestAssistantFromMessages(this.readChildMessages?.(cid) || [], turn.childBaselineCount);
    const error =
      stopReason === 'completed' || !stopReason
        ? ''
        : stopReason === 'refusal'
        ? '模型触发安全策略拒答'
        : `内置监工子会话异常结束 (${stopReason})`;
    this._completeTurn(state, { text: fallbackText, error });
    return true;
  }

  sendMessage({
    sessionId,
    text,
    displayText = '',
    provider,
    model,
    reasoningEffort,
    mode,
    syncDshHistory = true,
    includeTools,
    dshMessages = [],
    isAutoFeedback = false,
    autoLoopCount = 0,
    preformattedPrompt = '',
  }) {
    const state = this._ensure(sessionId);
    const rawUserText = String(text || '').trim();
    if (!rawUserText && !preformattedPrompt) throw new Error('发送内容不能为空');
    if (state.activeTurn) throw new Error('内置监工正在回复上一条消息，请稍候或先点击停止');

    const cfg = this.store.getSessionSupervisorConfig(state.sessionId);
    const effectiveMode = mode === 'accept-edits' || mode === 'plan' ? mode : cfg.mode || 'plan';
    const effectiveProvider = provider !== undefined ? String(provider || '').trim() : cfg.provider || '';
    const effectiveModel = model !== undefined ? String(model || '').trim() : cfg.model || '';
    const effectiveEffort =
      reasoningEffort !== undefined ? String(reasoningEffort || '').trim() : cfg.reasoningEffort || '';
    const effectiveIncludeTools =
      includeTools !== undefined ? Boolean(includeTools) : Boolean(cfg.syncIncludeTools);

    const modelKey = JSON.stringify({
      provider: effectiveProvider,
      model: effectiveModel,
      reasoningEffort: effectiveEffort,
    });

    // If user switched model/provider/effort mid-conversation, rotate to a fresh child session with handover
    let activeChildId = cfg.childSessionId || '';
    let handoverSummary = String(cfg.pendingHandover || '').trim();
    if (activeChildId && this.childModelKey.has(activeChildId) && this.childModelKey.get(activeChildId) !== modelKey) {
      activeChildId = '';
      if (!handoverSummary && state.messages.length > 0) {
        handoverSummary = buildAgyRewindHandover({
          remainingMessages: state.messages,
          dshMessages,
          syncedMessageCount: cfg.syncedMessageCount,
        });
      }
    }

    const prePatch = { activeTabMode: 'dsh' };
    if (effectiveMode !== cfg.mode) prePatch.mode = effectiveMode;
    if (effectiveProvider !== cfg.provider) prePatch.provider = effectiveProvider;
    if (effectiveModel !== cfg.model) prePatch.model = effectiveModel;
    if (effectiveEffort !== cfg.reasoningEffort) prePatch.reasoningEffort = effectiveEffort;
    if (effectiveIncludeTools !== cfg.syncIncludeTools) prePatch.syncIncludeTools = effectiveIncludeTools;
    if (activeChildId !== cfg.childSessionId) {
      prePatch.childSessionId = activeChildId;
      prePatch.preserveSync = true;
      prePatch.pendingHandover = handoverSummary;
    }
    this.store.setSessionSupervisorConfig(state.sessionId, prePatch);

    const hasPriorContext = Boolean(activeChildId || handoverSummary || cfg.compactCount > 0);
    const rawStartIdx = hasPriorContext ? cfg.syncedMessageCount : 0;
    const startIdx = resolveCompactionSafeStartIndex(dshMessages, rawStartIdx).startIndex;
    const hist = syncDshHistory
      ? formatDshHistoryForAgy(dshMessages, { startIndex: startIdx, includeTools: effectiveIncludeTools })
      : { text: '', chars: 0, totalCount: dshMessages.length, includedCount: 0 };

    const isFirstTurn = !activeChildId;
    const maxAutoRounds = cfg.maxAutoRounds === 0 ? 0 : cfg.maxAutoRounds || 10;
    const allowAutoDispatchThisTurn = cfg.autoDispatch && (maxAutoRounds === 0 || autoLoopCount < maxAutoRounds);
    const currentProtocolKey = `dsh-sup-v1|${cfg.autoDispatch ? 'ad1' : 'ad0'}|${effectiveMode}`;
    const shouldInjectProtocol = isFirstTurn || cfg.protocolInjectedKey !== currentProtocolKey;

    let fullPrompt = '';
    if (preformattedPrompt) {
      const preParts = [];
      if (isFirstTurn) {
        preParts.push(
          '[协作约定] 你是用户在 DeepSeek Harness (DSH) 内置的「独立监工与思辨架构师」：鼓励独立判断，不要盲从。'
        );
      }
      if (handoverSummary && !preformattedPrompt.includes('[监工上下文交接单')) {
        preParts.push(
          `[监工上下文交接单（上一阶段对话已压缩或切换模型，请严格继承以下约束与进展）]\n${handoverSummary}`
        );
      }
      preParts.push(preformattedPrompt);
      fullPrompt = preParts.filter(Boolean).join('\n\n');
    } else {
      fullPrompt = buildDshSupervisorPrompt(rawUserText, {
        isFirstTurn,
        mode: effectiveMode,
        dshHistory: hist.text,
        handoverSummary,
        totalDshMessages: hist.totalCount,
        autoDispatch: cfg.autoDispatch,
        allowAutoDispatchThisTurn,
        includeProtocol: shouldInjectProtocol,
      });
    }

    const startedAt = performance.now();
    const now = new Date().toISOString();
    const userMsg = {
      id: `sup-u-${randomUUID().slice(0, 8)}`,
      role: 'user',
      text: displayText || rawUserText,
      status: 'done',
      isAutoFeedback: Boolean(isAutoFeedback),
      syncedDshCount: hist.includedCount,
      syncedDshChars: hist.chars || 0,
      syncedBeforeCount: cfg.syncedMessageCount || 0,
      syncedBeforeChars: cfg.totalSyncedChars || 0,
      createdAt: now,
      updatedAt: now,
    };
    const assistantMsg = {
      id: `sup-a-${randomUUID().slice(0, 8)}`,
      role: 'assistant',
      text: '',
      status: 'streaming',
      error: '',
      mode: effectiveMode,
      provider: effectiveProvider,
      model: effectiveModel,
      reasoningEffort: effectiveEffort,
      syncedDshCount: hist.includedCount,
      syncedDshChars: hist.chars || 0,
      dispatchedToDsh: null,
      durationSeconds: null,
      createdAt: now,
      updatedAt: now,
    };
    state.messages.push(userMsg, assistantMsg);
    state.status = 'streaming';
    state.currentStep = activeChildId ? '思考中...' : '启动内置监工模型...';
    this._persistMessages(state);

    const deferred = Promise.withResolvers();
    const turn = {
      assistantMsg,
      rawUserText: displayText || rawUserText,
      isAutoFeedback: Boolean(isAutoFeedback),
      autoLoopCount: Number(autoLoopCount || 0),
      consumedHandover: Boolean(handoverSummary),
      syncedTotalCount: syncDshHistory ? hist.totalCount : cfg.syncedMessageCount,
      syncedChars: syncDshHistory ? hist.chars || 0 : 0,
      nextProtocolKey: shouldInjectProtocol ? currentProtocolKey : '',
      childSessionId: activeChildId,
      childBaselineCount: activeChildId ? (this.readChildMessages?.(activeChildId) || []).length : 0,
      aborted: false,
      settled: false,
      startedAt,
      resolve: deferred.resolve,
      reject: deferred.reject,
    };
    state.activeTurn = turn;

    this._emit(state, {
      type: 'start',
      userMessage: { ...userMsg },
      assistantMessage: { ...assistantMsg },
      step: state.currentStep,
    });

    const startPolling = () => {
      this._clearPoll(state);
      state.pollTimer = setInterval(() => {
        if (!state.activeTurn || state.activeTurn !== turn || turn.settled || !turn.childSessionId) return;
        const childMsgs = this.readChildMessages?.(turn.childSessionId) || [];
        const latest = readLatestAssistantFromMessages(childMsgs, turn.childBaselineCount);
        if (latest && latest.length > turn.assistantMsg.text.length) {
          const delta = latest.slice(turn.assistantMsg.text.length);
          turn.assistantMsg.text = latest;
          turn.assistantMsg.updatedAt = new Date().toISOString();
          state.currentStep = '生成中...';
          this._emit(state, {
            type: 'delta',
            messageId: turn.assistantMsg.id,
            delta,
            step: state.currentStep,
          });
        }
        const st = this.getChildStatus?.(turn.childSessionId);
        if (st === 'idle' && latest) {
          this._completeTurn(state, { text: latest });
        }
      }, 350);
      state.pollTimer.unref?.();
    };

    const modelSpec =
      effectiveProvider || effectiveModel || effectiveEffort
        ? {
            ...(effectiveProvider ? { provider: effectiveProvider } : {}),
            ...(effectiveModel ? { model: effectiveModel } : {}),
            ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {}),
          }
        : null;

    const launchNewChild = async () => {
      const started = await this.startChild({
        parentSessionId: state.sessionId,
        model: modelSpec,
        prompt: fullPrompt,
        onReserve: (cid) => {
          if (!cid) return;
          turn.childSessionId = cid;
          this.childToOwner.set(cid, state.sessionId);
          this.childModelKey.set(cid, modelKey);
        },
        onComplete: ({ text: doneText, error }) => {
          if (turn.settled) return;
          this._completeTurn(state, { text: doneText, error });
        },
      });
      const cid = String(started?.sessionId || turn.childSessionId || '').trim();
      if (!cid) throw new Error('未能启动内置监工子会话');
      turn.childSessionId = cid;
      this.childToOwner.set(cid, state.sessionId);
      this.childModelKey.set(cid, modelKey);
      this.store.setSessionSupervisorConfig(state.sessionId, { childSessionId: cid, preserveSync: true });
      this._emit(state, { type: 'step', step: '思考中...', childSessionId: cid });
      startPolling();
    };

    void Promise.resolve()
      .then(async () => {
        if (activeChildId) {
          try {
            this.childToOwner.set(activeChildId, state.sessionId);
            this.childModelKey.set(activeChildId, modelKey);
            await this.promptChild({
              parentSessionId: state.sessionId,
              childSessionId: activeChildId,
              prompt: fullPrompt,
            });
            startPolling();
            return;
          } catch {
            // Existing child is gone/unreachable -> fall back cleanly to a fresh child session
            turn.childBaselineCount = 0;
            turn.childSessionId = '';
          }
        }
        await launchNewChild();
      })
      .catch((err) => {
        if (!turn.settled) {
          this._completeTurn(state, { error: `内置监工调用失败：${err?.message || err}` });
        }
      });

    return {
      userMessage: userMsg,
      assistantMessage: assistantMsg,
      promise: deferred.promise,
    };
  }

  compact(sessionId, { dshMessages = [] } = {}) {
    const state = this._ensure(sessionId);
    if (state.activeTurn) throw new Error('内置监工正在回复中，请等本轮完成后再压缩');
    const cfg = this.store.getSessionSupervisorConfig(state.sessionId);
    if (!cfg.childSessionId && state.messages.length === 0) {
      throw new Error('当前还没有可压缩的监工对话记录');
    }

    const handover = buildAgyRewindHandover({
      remainingMessages: state.messages,
      dshMessages,
      syncedMessageCount: cfg.syncedMessageCount,
    });
    const now = new Date().toISOString();
    const compactCount = (cfg.compactCount || 0) + 1;
    const card = {
      id: `sup-c-${randomUUID().slice(0, 8)}`,
      role: 'assistant',
      kind: 'compact',
      text: handover || '已重置底层上下文窗口，下一轮将开启全新的内置监工会话。',
      status: 'done',
      error: '',
      mode: cfg.mode,
      provider: cfg.provider,
      model: cfg.model,
      reasoningEffort: cfg.reasoningEffort,
      syncedDshCount: 0,
      syncedDshChars: 0,
      dispatchedToDsh: null,
      durationSeconds: 0,
      createdAt: now,
      updatedAt: now,
    };
    state.messages.push(card);
    state.status = 'idle';
    state.currentStep = '';

    this.store.setSessionSupervisorConfig(state.sessionId, {
      childSessionId: '',
      preserveSync: true,
      compactCount,
      pendingHandover: handover,
      protocolInjectedKey: '',
      chatMessages: state.messages,
    });
    this._persistMessages(state);
    this._emit(state, {
      type: 'done',
      compacted: true,
      compactCount,
      hasPendingHandover: Boolean(handover),
      message: { ...card },
    });
    return { ok: true, compacted: true, compactCount, message: card };
  }

  rewind(sessionId, { turns = 1, toMessageId = '', dshMessages = [] } = {}) {
    const state = this._ensure(sessionId);
    if (state.activeTurn) {
      throw new Error('内置监工正在回复中，请先点击「停止」后再回退');
    }
    const msgs = state.messages || [];
    const targetId = String(toMessageId || '').trim();
    let cutIdx = -1;
    if (targetId) {
      cutIdx = msgs.findIndex((m) => m?.id === targetId && m.role === 'user');
      if (cutIdx < 0) throw new Error('未找到可回退的目标消息');
    } else {
      const wantTurns = Math.max(1, Math.floor(Number(turns) || 1));
      let seen = 0;
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        if (msgs[i]?.role === 'user') {
          seen += 1;
          if (seen === wantTurns) {
            cutIdx = i;
            break;
          }
        }
      }
      if (cutIdx < 0) throw new Error('没有可回退的上一轮对话');
    }

    const removed = msgs.slice(cutIdx);
    const remaining = msgs.slice(0, cutIdx);
    const firstRemovedUser = removed[0];
    const cfg = this.store.getSessionSupervisorConfig(state.sessionId);

    const nextSyncedCount = Number.isFinite(firstRemovedUser?.syncedBeforeCount)
      ? Math.max(0, Math.floor(firstRemovedUser.syncedBeforeCount))
      : remaining.some((m) => m?.role === 'user')
      ? Math.max(
          0,
          (cfg.syncedMessageCount || 0) -
            removed.filter((m) => m?.role === 'user').reduce((a, m) => a + Number(m.syncedDshCount || 0), 0)
        )
      : 0;
    const nextTotalSyncedChars = Number.isFinite(firstRemovedUser?.syncedBeforeChars)
      ? Math.max(0, Math.floor(firstRemovedUser.syncedBeforeChars))
      : remaining.length === 0
      ? 0
      : Math.max(
          0,
          (cfg.totalSyncedChars || 0) -
            removed.filter((m) => m?.role === 'user').reduce((a, m) => a + Number(m.syncedDshChars || 0), 0)
        );

    const handoverSummary = buildAgyRewindHandover({
      remainingMessages: remaining,
      dshMessages,
      syncedMessageCount: nextSyncedCount,
    });

    state.messages = remaining;
    state.status = 'idle';
    state.currentStep = '';
    this.store.setSessionSupervisorConfig(state.sessionId, {
      childSessionId: '',
      preserveSync: true,
      syncedMessageCount: nextSyncedCount,
      totalSyncedChars: nextTotalSyncedChars,
      compactCount: 0,
      pendingHandover: handoverSummary,
      protocolInjectedKey: '',
      chatMessages: remaining,
    });

    const restoredDraft = firstRemovedUser?.isAutoFeedback ? '' : String(firstRemovedUser?.text || '');
    return {
      ok: true,
      removedCount: removed.length,
      restoredDraft,
      wasAutoFeedback: Boolean(firstRemovedUser?.isAutoFeedback),
      hasPendingHandover: Boolean(handoverSummary),
      syncedMessageCount: nextSyncedCount,
    };
  }

  async abort(sessionId) {
    const state = this.sessions.get(String(sessionId || ''));
    if (!state || !state.activeTurn) return false;
    const turn = state.activeTurn;
    if (turn.aborted) return true;
    turn.aborted = true;
    if (turn.childSessionId) {
      try {
        await this.interruptChild?.(turn.childSessionId, state.sessionId);
      } catch {
        // ignore
      }
    }
    this._completeTurn(state, { aborted: true });
    return true;
  }

  async reset(sessionId) {
    const sid = String(sessionId || '').trim();
    const state = this.sessions.get(sid);
    if (state) {
      if (state.activeTurn) await this.abort(sid);
      this._clearPoll(state);
      state.messages = [];
      state.status = 'idle';
      state.currentStep = '';
      this._emit(state, { type: 'reset' });
    }
    if (sid) {
      this.store.setSessionSupervisorConfig(sid, {
        childSessionId: '',
        syncedMessageCount: 0,
        totalSyncedChars: 0,
        compactCount: 0,
        pendingHandover: '',
        protocolInjectedKey: '',
        chatMessages: [],
      });
    }
    return true;
  }

  disposeAll() {
    for (const state of this.sessions.values()) {
      this._clearPoll(state);
    }
    this.sessions.clear();
    this.childToOwner.clear();
    this.childModelKey.clear();
  }
}
