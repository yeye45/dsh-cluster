/**
 * Private same-origin HTTP API + SSE stream for the DSH right-sidebar cluster dashboard (v0.2).
 */
const API_PATH = '/api/dsh-cluster';
const SSE_PATH = '/api/dsh-cluster/events';
const AGY_CHAT_STREAM_PATH = '/api/dsh-cluster/agy-chat';
const SUPERVISOR_CHAT_STREAM_PATH = '/api/dsh-cluster/supervisor-chat';
const AGY_LOGIN_PATH = '/api/dsh-cluster/agy-login';

function isLoopback(req) {
  const addr = String(req?.socket?.remoteAddress || '');
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function isSameOriginJson(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return false;
  try {
    const origin = new URL(req.headers.origin);
    return origin.protocol === 'http:' && origin.host === req.headers.host &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname);
  } catch {
    return false;
  }
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req, maxBytes = 131072) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(buffer);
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

export function registerClusterApi(
  ctx,
  store,
  orchestrator,
  agyBridge = null,
  mcpBridge = null,
  supervisorBridge = null
) {
  const sseClients = new Set();

  const unsubscribe = store.onChange((reason) => {
    const payload = `data: ${JSON.stringify({ reason, ts: Date.now() })}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  });

  ctx.effect(() => () => {
    unsubscribe();
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
  });

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: SSE_PATH,
      handler: (_req, res) => {
        // Disabled to prevent browser HTTP/1.1 per-origin 6-connection pool starvation
        sendJson(res, 410, { ok: false, error: 'SSE disabled; use POST /api/dsh-cluster snapshot polling' });
      },
    })
  );

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: AGY_LOGIN_PATH,
      handler: async (req, res) => {
        if (!isLoopback(req) || !isSameOriginJson(req)) return sendJson(res, 403, { ok: false, error: '登录仅限本机 DSH 面板。' });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
        const login = agyBridge?.login;
        if (!login) return sendJson(res, 503, { ok: false, error: 'Antigravity 登录未启用。' });
        try {
          const { op, attemptId, code } = await readJsonBody(req, 4096);
          if (typeof attemptId !== 'string' || !/^[a-f0-9-]{36}$/i.test(attemptId)) {
            return sendJson(res, 400, { ok: false, error: '无效的授权会话。' });
          }
          if (op === 'start') {
            res.once('close', () => { if (!res.writableEnded) login.cancel(attemptId); });
            return sendJson(res, 200, { ok: true, url: await login.start(attemptId) });
          }
          if (op === 'verify') {
            await login.submit(attemptId, code);
            void agyBridge.onLogin?.();
            return sendJson(res, 200, { ok: true });
          }
          if (op === 'cancel') {
            login.cancel(attemptId);
            return sendJson(res, 200, { ok: true });
          }
          return sendJson(res, 400, { ok: false, error: '未知的登录操作。' });
        } catch (err) {
          if (!res.destroyed) sendJson(res, 400, { ok: false, error: err?.message || 'Antigravity 登录失败。' });
        }
      },
    })
  );

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: AGY_CHAT_STREAM_PATH,
      handler: async (req, res) => {
        if (!isLoopback(req)) return sendJson(res, 403, { ok: false, error: 'Loopback only' });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
        if (!agyBridge?.chat) return sendJson(res, 503, { ok: false, error: 'Antigravity 对话引擎未启用' });
        try {
          const body = await readJsonBody(req, 262144);
          const sessionId = String(body?.sessionId || '').trim();
          const requestedOp = String(body?.op || 'send').trim();
          const isCompactCommand = requestedOp === 'send' && String(body?.text || '').trim().toLowerCase() === '/compact';
          const op = isCompactCommand ? 'compact' : requestedOp;
          if (!sessionId) return sendJson(res, 400, { ok: false, error: '缺少 sessionId' });

          res.writeHead(200, {
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });

          let closed = false;
          let unsubscribe = () => {};
          const finish = () => {
            if (closed) return;
            closed = true;
            unsubscribe();
            try {
              res.end();
            } catch {
              // ignore
            }
          };
          const writeEvent = (ev) => {
            if (closed) return;
            try {
              res.write(`${JSON.stringify(ev)}\n`);
            } catch {
              finish();
            }
          };

          res.on?.('close', finish);

          if (op === 'attach') {
            const chat = agyBridge.getChatState(sessionId, {
              includeDshMessageCount: body?.includeDshMessageCount !== false,
            });
            writeEvent({ type: 'state', chat });
            if (chat.status !== 'streaming') {
              finish();
              return;
            }
            unsubscribe = agyBridge.chat.subscribe(sessionId, (ev) => {
              writeEvent(ev);
              if (['done', 'aborted', 'error', 'reset'].includes(ev.type)) finish();
            });
            return;
          }

          if (op === 'compact') {
            unsubscribe = agyBridge.chat.subscribe(sessionId, (ev) => {
              writeEvent(ev);
              if (['done', 'aborted', 'error', 'reset'].includes(ev.type)) finish();
            });
            try {
              const started = agyBridge.compactChat({
                sessionId,
                reason: !isCompactCommand && body?.reason === 'auto' ? 'auto' : 'manual',
              });
              started.promise.catch(() => {
                // error event already emitted to subscriber
              });
            } catch (compactErr) {
              writeEvent({ type: 'error', error: compactErr?.message || String(compactErr) });
              finish();
            }
            return;
          }

          unsubscribe = agyBridge.chat.subscribe(sessionId, (ev) => {
            writeEvent(ev);
            if (['done', 'aborted', 'error', 'reset'].includes(ev.type)) finish();
          });

          try {
            const started = agyBridge.sendChatMessage({
              sessionId,
              text: body?.text || '',
              mode: body?.mode || '',
              model: body?.model !== undefined ? body.model : undefined,
              syncDshHistory: body?.syncDshHistory !== false,
              includeTools: body?.includeTools !== undefined ? Boolean(body.includeTools) : undefined,
            });
            started.promise.catch(() => {
              // error event already emitted to subscriber
            });
          } catch (sendErr) {
            writeEvent({ type: 'error', error: sendErr?.message || String(sendErr) });
            finish();
          }
        } catch (err) {
          if (!res.headersSent) {
            sendJson(res, 400, { ok: false, error: err?.message || String(err) });
          } else {
            try {
              res.end();
            } catch {
              // ignore
            }
          }
        }
      },
    })
  );

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: SUPERVISOR_CHAT_STREAM_PATH,
      handler: async (req, res) => {
        if (!isLoopback(req)) return sendJson(res, 403, { ok: false, error: 'Loopback only' });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
        if (!supervisorBridge?.chat) return sendJson(res, 503, { ok: false, error: '内置监工引擎未启用' });
        try {
          const body = await readJsonBody(req, 262144);
          const sessionId = String(body?.sessionId || '').trim();
          const op = String(body?.op || 'send').trim();
          if (!sessionId) return sendJson(res, 400, { ok: false, error: '缺少 sessionId' });

          res.writeHead(200, {
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });

          let closed = false;
          let unsubscribe = () => {};
          const finish = () => {
            if (closed) return;
            closed = true;
            unsubscribe();
            try {
              res.end();
            } catch {
              // ignore
            }
          };
          const writeEvent = (ev) => {
            if (closed) return;
            try {
              res.write(`${JSON.stringify(ev)}\n`);
            } catch {
              finish();
            }
          };
          res.on?.('close', finish);

          if (op === 'attach') {
            const chat = supervisorBridge.getState(sessionId, {
              includeDshMessageCount: body?.includeDshMessageCount !== false,
            });
            writeEvent({ type: 'state', chat });
            if (chat.status !== 'streaming') {
              finish();
              return;
            }
            unsubscribe = supervisorBridge.chat.subscribe(sessionId, (ev) => {
              writeEvent(ev);
              if (['done', 'aborted', 'error', 'reset'].includes(ev.type)) finish();
            });
            return;
          }

          unsubscribe = supervisorBridge.chat.subscribe(sessionId, (ev) => {
            writeEvent(ev);
            if (['done', 'aborted', 'error', 'reset'].includes(ev.type)) finish();
          });

          try {
            const started = supervisorBridge.sendMessage({
              sessionId,
              text: body?.text || '',
              provider: body?.provider !== undefined ? body.provider : undefined,
              model: body?.model !== undefined ? body.model : undefined,
              reasoningEffort: body?.reasoningEffort !== undefined ? body.reasoningEffort : undefined,
              mode: body?.mode || undefined,
              syncDshHistory: body?.syncDshHistory !== false,
              includeTools: body?.includeTools !== undefined ? Boolean(body.includeTools) : undefined,
            });
            started.promise.catch(() => {
              // error event already emitted to subscriber
            });
          } catch (sendErr) {
            writeEvent({ type: 'error', error: sendErr?.message || String(sendErr) });
            finish();
          }
        } catch (err) {
          if (!res.headersSent) {
            sendJson(res, 400, { ok: false, error: err?.message || String(err) });
          } else {
            try {
              res.end();
            } catch {
              // ignore
            }
          }
        }
      },
    })
  );

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: API_PATH,
      handler: async (req, res) => {
        if (!isLoopback(req)) return sendJson(res, 403, { ok: false, error: 'Loopback only' });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
        try {
          const body = await readJsonBody(req);
          const { op, sessionId } = body || {};

          if (op === 'snapshot') {
            return sendJson(res, 200, {
              ok: true,
              snapshot: orchestrator.getClusterSnapshot(sessionId),
            });
          }

          if (op === 'mcpBind') {
            const meta = orchestrator.runtime.getSessionMeta?.(sessionId) || {};
            const cwd = String(body.cwd || meta.cwd || '').trim();
            if (!sessionId || !cwd) {
              return sendJson(res, 400, { ok: false, error: '无法绑定：缺少 sessionId 或工作区路径 cwd' });
            }
            const binding = store.setMcpBinding({
              cwd,
              sessionId,
              label: String(body.label || sessionId.slice(-8)),
            });
            return sendJson(res, 200, {
              ok: true,
              binding,
              bridge: mcpBridge ? mcpBridge.getInfo() : null,
              snapshot: orchestrator.getClusterSnapshot(sessionId),
            });
          }

          if (op === 'mcpUnbind') {
            const meta = orchestrator.runtime.getSessionMeta?.(sessionId) || {};
            const cleared = store.clearMcpBinding({
              cwd: String(body.cwd || meta.cwd || '').trim(),
              sessionId: String(sessionId || '').trim(),
            });
            return sendJson(res, 200, {
              ok: true,
              cleared,
              snapshot: orchestrator.getClusterSnapshot(sessionId),
            });
          }

          if (op === 'refreshAgy') {
            await orchestrator.runtime.refreshAgyCatalog?.();
            return sendJson(res, 200, {
              ok: true,
              snapshot: orchestrator.getClusterSnapshot(sessionId),
            });
          }

          if (op === 'setSessionAgyConfig') {
            const config = store.setSessionAgyConfig(sessionId, body.patch || {});
            return sendJson(res, 200, {
              ok: true,
              sessionAgyConfig: config,
              snapshot: orchestrator.getClusterSnapshot(sessionId),
            });
          }

          if (op === 'supervisorState') {
            if (!supervisorBridge) return sendJson(res, 503, { ok: false, error: '内置监工引擎未启用' });
            return sendJson(res, 200, {
              ok: true,
              supervisor: supervisorBridge.getState(sessionId, {
                includeDshMessageCount: body?.includeDshMessageCount !== false,
              }),
            });
          }

          if (op === 'setSupervisorConfig') {
            if (!supervisorBridge) return sendJson(res, 503, { ok: false, error: '内置监工引擎未启用' });
            const config = store.setSessionSupervisorConfig(sessionId, body.patch || {});
            return sendJson(res, 200, {
              ok: true,
              config,
              supervisor: supervisorBridge.getState(sessionId, { includeDshMessageCount: false }),
            });
          }

          if (op === 'supervisorAbort') {
            if (!supervisorBridge) return sendJson(res, 503, { ok: false, error: '内置监工引擎未启用' });
            const aborted = await supervisorBridge.chat.abort(sessionId);
            return sendJson(res, 200, {
              ok: true,
              aborted,
              supervisor: supervisorBridge.getState(sessionId),
            });
          }

          if (op === 'supervisorCompact') {
            if (!supervisorBridge) return sendJson(res, 503, { ok: false, error: '内置监工引擎未启用' });
            const resCompact = supervisorBridge.compact({ sessionId });
            return sendJson(res, 200, {
              ...resCompact,
              supervisor: supervisorBridge.getState(sessionId),
            });
          }

          if (op === 'supervisorRewind') {
            if (!supervisorBridge) return sendJson(res, 503, { ok: false, error: '内置监工引擎未启用' });
            const resRewind = supervisorBridge.rewind({
              sessionId,
              turns: body.turns ?? 1,
              toMessageId: body.toMessageId || '',
            });
            return sendJson(res, 200, {
              ...resRewind,
              supervisor: supervisorBridge.getState(sessionId),
            });
          }

          if (op === 'supervisorReset') {
            if (!supervisorBridge) return sendJson(res, 503, { ok: false, error: '内置监工引擎未启用' });
            await supervisorBridge.chat.reset(sessionId);
            return sendJson(res, 200, {
              ok: true,
              supervisor: supervisorBridge.getState(sessionId),
            });
          }

          if (op === 'supervisorDispatch') {
            if (!supervisorBridge) return sendJson(res, 503, { ok: false, error: '内置监工引擎未启用' });
            const resDispatch = await supervisorBridge.dispatchToDsh({
              sessionId,
              text: body.text || '',
              userPrompt: body.userPrompt || '',
            });
            return sendJson(res, 200, {
              ...resDispatch,
              supervisor: supervisorBridge.getState(sessionId),
            });
          }

          if (op === 'legacyAgyHistory') {
            if (!supervisorBridge) return sendJson(res, 503, { ok: false, error: '内置监工引擎未启用' });
            return sendJson(res, 200, supervisorBridge.getLegacyAgyHistory(sessionId));
          }

          if (op === 'agyChatState') {
            if (!agyBridge) return sendJson(res, 503, { ok: false, error: 'Antigravity 对话引擎未启用' });
            return sendJson(res, 200, {
              ok: true,
              chat: agyBridge.getChatState(sessionId, {
                includeDshMessageCount: body?.includeDshMessageCount !== false,
              }),
            });
          }

          if (op === 'agyChatAbort') {
            if (!agyBridge) return sendJson(res, 503, { ok: false, error: 'Antigravity 对话引擎未启用' });
            const aborted = agyBridge.chat.abort(sessionId);
            return sendJson(res, 200, {
              ok: true,
              aborted,
              chat: agyBridge.getChatState(sessionId),
            });
          }

          if (op === 'agyChatCompact') {
            if (!agyBridge) return sendJson(res, 503, { ok: false, error: 'Antigravity 对话引擎未启用' });
            const started = agyBridge.compactChat({
              sessionId,
              reason: body?.reason === 'auto' ? 'auto' : 'manual',
            });
            const result = await started.promise;
            return sendJson(res, 200, {
              ok: true,
              ...result,
              chat: agyBridge.getChatState(sessionId),
            });
          }

          if (op === 'agyChatReset') {
            if (!agyBridge) return sendJson(res, 503, { ok: false, error: 'Antigravity 对话引擎未启用' });
            agyBridge.chat.reset(sessionId);
            return sendJson(res, 200, {
              ok: true,
              chat: agyBridge.getChatState(sessionId),
            });
          }

          if (op === 'agyChatInherit') {
            if (!agyBridge) return sendJson(res, 503, { ok: false, error: 'Antigravity 对话引擎未启用' });
            const resInherit = agyBridge.inheritChat({
              sessionId,
              fromSessionId: body.fromSessionId || '',
              mode: body.mode || 'adopt',
            });
            return sendJson(res, 200, {
              ...resInherit,
              chat: agyBridge.getChatState(sessionId),
            });
          }

          if (op === 'agyChatDismissFork') {
            if (!agyBridge) return sendJson(res, 503, { ok: false, error: 'Antigravity 对话引擎未启用' });
            agyBridge.dismissForkOffer(sessionId);
            return sendJson(res, 200, {
              ok: true,
              chat: agyBridge.getChatState(sessionId),
            });
          }

          if (op === 'agyChatRewind') {
            if (!agyBridge) return sendJson(res, 503, { ok: false, error: 'Antigravity 对话引擎未启用' });
            const resRewind = agyBridge.rewindChat({
              sessionId,
              turns: body.turns ?? 1,
              toMessageId: body.toMessageId || '',
            });
            return sendJson(res, 200, {
              ...resRewind,
              chat: agyBridge.getChatState(sessionId),
            });
          }

          if (op === 'agyChatDispatch') {
            if (!agyBridge) return sendJson(res, 503, { ok: false, error: 'Antigravity 对话引擎未启用' });
            const resDispatch = await agyBridge.dispatchToDsh({
              sessionId,
              text: body.text || '',
              userPrompt: body.userPrompt || '',
            });
            return sendJson(res, 200, {
              ...resDispatch,
              chat: agyBridge.getChatState(sessionId),
            });
          }

          if (op === 'armStatus') {
            return sendJson(res, 200, {
              ok: true,
              agyDisabled: Boolean(orchestrator.runtime.isAgyDisabled?.()),
              armedNextSession: store.state.armedNextSession,
              defaultTemplateId: store.state.defaultTemplateId,
              templates: Object.values(store.state.templates).map(({ id, name }) => ({ id, name })),
            });
          }

          if (op === 'armNext') {
            const armed = store.armNextSession({
              enabled: body.enabled !== false,
              templateId: body.templateId || null,
              once: body.once !== false,
            });
            return sendJson(res, 200, {
              ok: true,
              armedNextSession: armed,
              snapshot: orchestrator.getClusterSnapshot(sessionId),
            });
          }

          if (op === 'enable') {
            const result = orchestrator.enableCluster({
              mainSessionId: sessionId,
              mode: body.mode || 'fresh',
              templateId: body.templateId || null,
              policyOverrides: body.policyOverrides || {},
              sourceMainSessionId: body.sourceMainSessionId || null,
              beforeIso: body.beforeIso || null,
              roleOverrides: body.roleOverrides || {},
            });
            return sendJson(res, 200, {
              ...result,
              snapshot: orchestrator.getClusterSnapshot(sessionId),
            });
          }

          if (op === 'exit') {
            const result = await orchestrator.exitCluster({
              mainSessionId: sessionId,
              strategy: body.strategy || 'cancel',
              force: Boolean(body.force),
            });
            return sendJson(res, 200, {
              ...result,
              snapshot: orchestrator.getClusterSnapshot(sessionId),
            });
          }

          if (op === 'setTemplate') {
            if (body.scope === 'global') {
              store.setDefaultTemplate(body.templateId);
            } else {
              store.updateClusterPolicy(sessionId, body.templateId, body.policyOverrides || {});
            }
            return sendJson(res, 200, {
              ok: true,
              snapshot: orchestrator.getClusterSnapshot(sessionId),
            });
          }

          if (op === 'upsertTemplate') {
            const tpl = store.upsertTemplate(body.template);
            return sendJson(res, 200, {
              ok: true,
              template: tpl,
              snapshot: orchestrator.getClusterSnapshot(sessionId),
            });
          }

          if (op === 'setRolePolicy') {
            const role =
              body.scope === 'global' || !store.getCluster(sessionId)
                ? store.upsertDefaultRole(body.roleId, body.patch || {})
                : store.updateRoleModel(sessionId, body.roleId, body.patch || {});
            return sendJson(res, 200, {
              ok: true,
              role,
              snapshot: orchestrator.getClusterSnapshot(sessionId),
            });
          }

          if (op === 'deleteRole') {
            const ok = store.deleteDefaultRole(body.roleId);
            return sendJson(res, 200, {
              ok,
              snapshot: orchestrator.getClusterSnapshot(sessionId),
            });
          }

          if (op === 'directIntervene') {
            const result = await orchestrator.directIntervene({
              mainSessionId: sessionId,
              nodeId: body.nodeId,
              message: body.message,
              pinAsLesson: body.pinAsLesson !== false,
              tags: body.tags || [],
            });
            return sendJson(res, 200, {
              ...result,
              snapshot: orchestrator.getClusterSnapshot(sessionId),
            });
          }

          if (op === 'promoteLesson') {
            const lesson = store.promoteLessonToGlobal(sessionId, body.lessonId);
            return sendJson(res, 200, {
              ok: Boolean(lesson),
              lesson,
              snapshot: orchestrator.getClusterSnapshot(sessionId),
            });
          }

          if (op === 'retractInbox') {
            const ok = store.retractInbox(sessionId, body.messageId);
            return sendJson(res, 200, {
              ok,
              snapshot: orchestrator.getClusterSnapshot(sessionId),
            });
          }

          if (op === 'controlNode') {
            const result = await orchestrator.controlNode({
              mainSessionId: sessionId,
              nodeId: body.nodeId,
              action: body.action,
              message: body.message || '',
              modelOverride: body.modelOverride || null,
              effortOverride: body.effortOverride || '',
            });
            return sendJson(res, 200, {
              ...result,
              snapshot: orchestrator.getClusterSnapshot(sessionId),
            });
          }

          if (op === 'resetPlan') {
            const result = await orchestrator.resetPlan({
              mainSessionId: sessionId,
              checkpointId: body.checkpointId || null,
              modelOverride: body.modelOverride || null,
              reason: body.reason || 'panel_reset',
            });
            return sendJson(res, 200, {
              ...result,
              snapshot: orchestrator.getClusterSnapshot(sessionId),
            });
          }

          return sendJson(res, 400, { ok: false, error: `Unknown op: ${op}` });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
        }
      },
    })
  );
}
