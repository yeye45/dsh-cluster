/**
 * Private same-origin HTTP API + SSE stream for the DSH right-sidebar cluster dashboard (v0.2).
 */
const API_PATH = '/api/dsh-cluster';
const SSE_PATH = '/api/dsh-cluster/events';

function isLoopback(req) {
  const addr = String(req?.socket?.remoteAddress || '');
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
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
    let raw = '';
    let bytes = 0;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

export function registerClusterApi(ctx, store, orchestrator) {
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

          if (op === 'armStatus') {
            return sendJson(res, 200, {
              ok: true,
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
