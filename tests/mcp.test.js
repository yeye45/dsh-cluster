import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { apply } from '../lib/index.js';
import { callBridgeRpc, resolveBridgeFilePath } from '../lib/mcp-client.js';
import { handleJsonRpcMessage } from '../bin/dsh-mcp.js';

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url));
const MCP_BIN = join(ROOT_DIR, 'bin', 'dsh-mcp.js');
const WATCH_BIN = join(ROOT_DIR, 'bin', 'dsh-watch.js');

function rawHttpJson({ port, path = '/rpc', method = 'POST', token = '', body = {} }) {
  return new Promise((resolve, reject) => {
    const bodyStr = method === 'GET' ? '' : JSON.stringify(body);
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          ...(bodyStr ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyStr) } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ statusCode: res.statusCode, json: text ? JSON.parse(text) : null });
        });
      }
    );
    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

function createHostFixture(home) {
  const effects = [];
  const handlers = new Map();
  const agents = new Map();
  const followups = [];
  const sessionsMeta = new Map();

  const emitEvent = (event, payload) => {
    for (const fn of handlers.get(event) || []) fn(payload);
  };

  const addAgent = ({ id, cwd, title = '', messages = [], status = 'idle', header = {} }) => {
    const msgs = [...messages];
    const ag = {
      id,
      status,
      cwd,
      messages: msgs,
      session: {
        id,
        title,
        header: { cwd, title, delegationDepth: 0, ...header },
        deriveMessages: () => msgs,
      },
      async followup(msg) {
        followups.push({ sessionId: id, msg });
        msgs.push(msg);
        ag.status = 'running';
        emitEvent('agent/status', { agent: ag, status: 'running' });
      },
      completeTurn(replyText, { toolError = '' } = {}) {
        if (toolError) {
          msgs.push({
            role: 'tool',
            toolName: 'pwsh',
            isError: true,
            content: [{ type: 'text', text: toolError }],
          });
        }
        msgs.push({ role: 'assistant', content: [{ type: 'text', text: replyText }] });
        ag.status = 'idle';
        emitEvent('agent/status', { agent: ag, status: 'idle' });
      },
      pushUserAndReply(userText, replyText) {
        msgs.push({ role: 'user', content: [{ type: 'text', text: userText }] });
        ag.status = 'running';
        emitEvent('agent/status', { agent: ag, status: 'running' });
        msgs.push({ role: 'assistant', content: [{ type: 'text', text: replyText }] });
        ag.status = 'idle';
        emitEvent('agent/status', { agent: ag, status: 'idle' });
      },
    };
    agents.set(id, ag);
    sessionsMeta.set(id, ag.session);
    return ag;
  };

  const ctx = {
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') effects.push(dispose);
      return dispose;
    },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(fn);
      return () => handlers.get(event)?.delete(fn);
    },
    get(name) {
      if (name === 'sessions') {
        return {
          get: (id) => sessionsMeta.get(id) || null,
          list: () => [...sessionsMeta.values()],
        };
      }
      return null;
    },
    agents: {
      get: (id) => agents.get(id) || null,
      list: () => [...agents.values()],
    },
    tools: { register: () => () => {}, guard: () => () => {}, view: () => ({ restrictableNames: [] }) },
    commands: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    subagents: {},
    webServer: { register: () => () => {} },
  };

  const plugin = apply(ctx, { homeDir: home, skipAgyProbe: true, disableAgyTools: true });
  return {
    plugin,
    addAgent,
    emitEvent,
    followups,
    dispose() {
      for (const d of effects.reverse()) d?.();
    },
  };
}

test('DSH MCP bridge enforces token auth, explicit binding, incremental compact reads, and reactive wakeup via dsh-mcp & dsh-watch', { timeout: 15000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-mcp-bridge-'));
  const host = createHostFixture(home);
  t.after(() => {
    host.dispose();
    rmSync(home, { recursive: true, force: true });
  });

  // Wait for loopback bridge to start
  const info = await host.plugin.mcpBridge.start();
  assert.equal(info.running, true);
  assert.ok(info.port > 0);
  const bridgeFile = resolveBridgeFilePath(home);
  assert.equal(existsSync(bridgeFile), true);
  const bridgeCfg = JSON.parse(readFileSync(bridgeFile, 'utf8'));
  assert.equal(bridgeCfg.port, info.port);
  assert.ok(bridgeCfg.token.length >= 32);

  // 1. Unauthorized requests are rejected with 401
  const unauth = await rawHttpJson({ port: info.port, path: '/health', method: 'GET', token: 'wrong-token' });
  assert.equal(unauth.statusCode, 401);

  const wsA = 'C:\\work\\project-a';
  const wsB = 'C:\\work\\project-b';
  const sessA = host.addAgent({
    id: 'session-aaa-111111',
    cwd: wsA,
    title: 'YOLO模型识别触手 (8)',
    messages: [
      { role: 'user', content: [{ type: 'text', text: '先检查数据集完整性' }] },
      { role: 'assistant', content: [{ type: 'text', text: '共找到 180 张有效样本。' }] },
    ],
  });
  host.addAgent({
    id: 'session-bbb-222222',
    cwd: wsB,
    title: '另一个项目',
    messages: [{ role: 'user', content: [{ type: 'text', text: '无关项目消息' }] }],
  });

  // 2. Unbound workspace refuses implicit read/send instead of guessing
  await assert.rejects(
    () => callBridgeRpc('read_session', { cwd: wsA }, { homeDir: home }),
    /尚未绑定 DSH 会话/
  );

  // 3. Spawn real `bin/dsh-mcp.js` over stdio JSON-RPC
  const mcpProc = spawn(process.execPath, [MCP_BIN], {
    env: { ...process.env, DSH_CLUSTER_HOME: home },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    try {
      mcpProc.kill();
    } catch {
      // ignore
    }
  });

  let stdoutBuf = '';
  const pendingRpc = new Map();
  mcpProc.stdout.setEncoding('utf8');
  mcpProc.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      const waiter = pendingRpc.get(msg.id);
      if (waiter) {
        pendingRpc.delete(msg.id);
        waiter.resolve(msg);
      }
    }
  });

  let rpcId = 0;
  const sendRpc = (method, params = {}) => {
    rpcId += 1;
    const id = rpcId;
    const p = new Promise((resolve, reject) => {
      pendingRpc.set(id, { resolve, reject });
    });
    mcpProc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return p;
  };

  const initRes = await sendRpc('initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'test', version: '1.0' } });
  assert.equal(initRes.result.serverInfo.name, 'dsh-mcp');

  const listToolsRes = await sendRpc('tools/list');
  const toolNames = listToolsRes.result.tools.map((tool) => tool.name);
  assert.ok(toolNames.includes('dsh_list_sessions'));
  assert.ok(toolNames.includes('dsh_bind'));
  assert.ok(toolNames.includes('dsh_read_session'));
  assert.ok(toolNames.includes('dsh_send'));
  assert.ok(toolNames.includes('dsh_wait'));

  // List sessions filtered by workspace A
  const listRes = await sendRpc('tools/call', { name: 'dsh_list_sessions', arguments: { cwd: wsA } });
  assert.equal(listRes.result.isError, false);
  assert.match(listRes.result.content[0].text, /session-aaa-111111/);
  assert.doesNotMatch(listRes.result.content[0].text, /session-bbb-222222/);

  // Bind session A to workspace A
  const bindRes = await sendRpc('tools/call', {
    name: 'dsh_bind',
    arguments: { sessionId: 'session-aaa-111111', cwd: wsA },
  });
  assert.equal(bindRes.result.isError, false);
  assert.match(bindRes.result.content[0].text, /已绑定 DSH 会话：session-aaa-111111/);

  // Read bound session implicitly by cwd
  const readRes = await sendRpc('tools/call', { name: 'dsh_read_session', arguments: { cwd: wsA } });
  assert.equal(readRes.result.isError, false);
  assert.match(readRes.result.content[0].text, /共找到 180 张有效样本/);
  assert.match(readRes.result.content[0].text, /nextIndex=2/);

  // Send instruction via MCP -> dispatches to DSH agent
  const sendRes = await sendRpc('tools/call', {
    name: 'dsh_send',
    arguments: { cwd: wsA, text: '执行验证集评测并汇报 mAP' },
  });
  assert.equal(sendRes.result.isError, false);
  assert.equal(host.followups.length, 1);
  assert.equal(host.followups[0].msg.source.kind, 'dsh-cluster-mcp-dispatch');
  assert.match(sendRes.result.content[0].text, /baselineCount=2/);

  // 4. Spawn real `bin/dsh-watch.js` while DSH is running -> wakes up immediately when DSH finishes
  const watchOutput = await new Promise((resolve, reject) => {
    const w = spawn(
      process.execPath,
      [WATCH_BIN, '--home', home, '--session', 'session-aaa-111111', '--after', '2', '--timeout', '10'],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let out = '';
    let err = '';
    w.stdout.on('data', (c) => {
      out += c.toString('utf8');
    });
    w.stderr.on('data', (c) => {
      err += c.toString('utf8');
    });
    setTimeout(() => {
      sessA.completeTurn('验证集评测完成：mAP50=0.912。', { toolError: 'Error: missing 1 label file' });
    }, 120);
    w.on('close', (code) => {
      if (code !== 0) reject(new Error(`dsh-watch exited ${code}: ${err}`));
      else resolve(out);
    });
  });

  assert.match(watchOutput, /\[DSH WATCH WAKEUP\]/);
  assert.match(watchOutput, /REASON=dsh_turn_completed/);
  assert.match(watchOutput, /NEXT_INDEX=5/);
  assert.match(watchOutput, /mAP50=0\.912/);
  assert.match(watchOutput, /missing 1 label file/, 'compact watcher must preserve tool errors');
  assert.doesNotMatch(watchOutput, /执行验证集评测并汇报 mAP/, 'MCP dispatch echo must be folded');

  // 5. Passive watch mode (no --after): DSH is currently idle, user chats manually in DSH -> watcher wakes up!
  const passiveWatchOutput = await new Promise((resolve, reject) => {
    const w = spawn(
      process.execPath,
      [WATCH_BIN, '--home', home, '--cwd', wsA, '--timeout', '10'],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let out = '';
    let err = '';
    w.stdout.on('data', (c) => {
      out += c.toString('utf8');
    });
    w.stderr.on('data', (c) => {
      err += c.toString('utf8');
    });
    setTimeout(() => {
      sessA.pushUserAndReply('我在 DSH 里手动问一句：batch size 改成 8', '好的，已将 batch size 调整为 8。');
    }, 150);
    w.on('close', (code) => {
      if (code !== 0) reject(new Error(`passive dsh-watch exited ${code}: ${err}`));
      else resolve(out);
    });
  });

  assert.match(passiveWatchOutput, /batch size 改成 8/);
  assert.match(passiveWatchOutput, /已将 batch size 调整为 8/);
  assert.match(passiveWatchOutput, /NEXT_INDEX=7/);

  // 6. Legacy AGY history export via dsh_read_agy_history lets a new Antigravity chat inherit saved supervisor turns
  host.plugin.store.setSessionAgyConfig('session-aaa-111111', {
    conversationId: 'legacy-agy-conv-999',
    cwd: wsA,
    syncedMessageCount: 5,
    chatMessages: [
      { id: 'm1', role: 'user', text: '盯紧 train7 清洗规则', createdAt: '2026-12-17T00:10:00.000Z' },
      { id: 'm2', role: 'assistant', text: '收到，绝不修改原图目录。', createdAt: '2026-12-17T00:10:05.000Z' },
    ],
  });
  const legacyRes = await sendRpc('tools/call', {
    name: 'dsh_read_agy_history',
    arguments: { cwd: wsA },
  });
  assert.equal(legacyRes.result.isError, false);
  assert.match(legacyRes.result.content[0].text, /legacy-agy-conv-999/);
  assert.match(legacyRes.result.content[0].text, /绝不修改原图目录/);

  // 7. Unbind cleans up binding so subsequent implicit calls require re-binding
  const unbindRes = await sendRpc('tools/call', {
    name: 'dsh_bind',
    arguments: { cwd: wsA, clear: true },
  });
  assert.equal(unbindRes.result.isError, false);
  assert.match(unbindRes.result.content[0].text, /已取消/);

  const readAfterUnbind = await sendRpc('tools/call', { name: 'dsh_read_session', arguments: { cwd: wsA } });
  assert.equal(readAfterUnbind.result.isError, true);
  assert.match(readAfterUnbind.result.content[0].text, /尚未绑定 DSH 会话/);

  // Bridge file is cleaned up on host dispose
  host.dispose();
  assert.equal(existsSync(bridgeFile), false);
});

test('2-in-1 Supervisor Hub supports built-in DSH model supervisor (plan read-only guard, auto-dispatch, auto-feedback, compact, traceless rewind) and MCP activity view', { timeout: 10000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-sup-hub-'));
  const effects = [];
  t.after(() => {
    for (const d of effects.reverse()) d?.();
    rmSync(home, { recursive: true, force: true });
  });

  const routes = new Map();
  const handlers = new Map();
  const agents = new Map();
  const followups = [];
  const childPrompts = [];
  let guardFn = null;
  let nextReply = () => '好的，先讨论方案。';
  let childCount = 0;

  const mainMsgs = [
    { role: 'user', content: [{ type: 'text', text: '主会话需求：训练 YOLO 检测器' }] },
    { role: 'assistant', content: [{ type: 'text', text: '主会话已检查 180 张样本。' }] },
  ];

  const mainAgent = {
    id: 'session-main-sup-1',
    status: 'idle',
    cwd: 'C:\\work\\sup-test',
    session: {
      id: 'session-main-sup-1',
      title: 'YOLO 监工测试',
      header: { cwd: 'C:\\work\\sup-test', delegationDepth: 0 },
      deriveMessages: () => mainMsgs,
    },
    async followup(msg) {
      followups.push(msg);
      mainMsgs.push(msg);
      mainAgent.status = 'running';
    },
  };
  agents.set(mainAgent.id, mainAgent);

  const subagents = {
    async startActivation(spec) {
      childCount += 1;
      const cid = spec.childId || `sup-child-${childCount}`;
      const promptText = spec.prompt?.[0]?.text || '';
      childPrompts.push({ cid, model: spec.agentOptions || null, text: promptText });
      const reply = nextReply(promptText);
      const childMsgs = [
        { role: 'user', content: [{ type: 'text', text: promptText }] },
        { role: 'assistant', content: [{ type: 'text', text: reply }] },
      ];
      const childAgent = {
        id: cid,
        status: 'idle',
        session: { id: cid, header: { origin: 'subagent', parentSession: mainAgent.id }, deriveMessages: () => childMsgs },
      };
      agents.set(cid, childAgent);
      return {
        childSessionId: cid,
        result: Promise.resolve({
          stopReason: 'completed',
          output: [{ type: 'text', text: reply }],
        }),
      };
    },
    async sendMessage(_sender, targetId, content) {
      const promptText = content?.[0]?.text || '';
      childPrompts.push({ cid: targetId, model: null, text: promptText });
      const reply = nextReply(promptText);
      const child = agents.get(targetId);
      const arr = child.session.deriveMessages();
      arr.push(
        { role: 'user', content: [{ type: 'text', text: promptText }] },
        { role: 'assistant', content: [{ type: 'text', text: reply }] }
      );
      process.nextTick(() => {
        for (const h of handlers.get('subagent/end') || []) {
          h({ id: targetId, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: reply }] });
        }
      });
      return { ok: true };
    },
    interrupt() {},
  };

  const ctx = {
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') effects.push(dispose);
      return dispose;
    },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(fn);
      return () => handlers.get(event)?.delete(fn);
    },
    get(name) {
      if (name === 'subagents') return subagents;
      if (name === 'sessions') return { get: (id) => agents.get(id)?.session || null, list: () => [...agents.values()].map((a) => a.session) };
      return null;
    },
    agents: { get: (id) => agents.get(id) || null, list: () => [...agents.values()] },
    tools: {
      register: () => () => {},
      guard: (fn) => {
        guardFn = fn;
        return () => {};
      },
      view: () => ({ restrictableNames: ['read', 'write', 'pwsh', 'subagent'] }),
    },
    commands: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    subagents,
    webServer: {
      register: (route) => {
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    },
  };

  apply(ctx, { homeDir: home, skipAgyProbe: true, disableAgyTools: true });

  const callJson = async (body) => {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), {
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1' },
    });
    let payload = '';
    await routes.get('/api/dsh-cluster').handler(req, {
      writeHead() {},
      end(chunk) {
        payload = String(chunk || '');
      },
    });
    return JSON.parse(payload);
  };

  const callStream = (body) => {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), {
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1' },
    });
    const events = [];
    return new Promise((resolve) => {
      routes.get('/api/dsh-cluster/supervisor-chat').handler(req, {
        headersSent: false,
        writeHead() {
          this.headersSent = true;
        },
        write(chunk) {
          for (const line of String(chunk).split('\n')) {
            if (line.trim()) events.push(JSON.parse(line));
          }
        },
        end() {
          resolve(events);
        },
      });
    });
  };

  // 1. Default tab mode is 'mcp' and works even when disableAgyTools=true
  const initState = await callJson({ op: 'supervisorState', sessionId: mainAgent.id });
  assert.equal(initState.ok, true);
  assert.equal(initState.supervisor.activeTabMode, 'mcp');
  assert.equal(initState.supervisor.mcpInfo.bridge.running, true);

  // 2. Switch to built-in DSH model supervisor with provider/model and plan (read-only) mode
  await callJson({
    op: 'setSupervisorConfig',
    sessionId: mainAgent.id,
    patch: { activeTabMode: 'dsh', provider: 'workbuddy', model: 'cn:glm-5.3', reasoningEffort: 'high', mode: 'plan' },
  });

  // Round 1: built-in supervisor emits dsh-directive -> auto-dispatches to Main DSH session
  nextReply = () => '先跑一轮基线评测。\n```dsh-directive\n执行基线验证集评测并汇报 mAP\n```';
  const ev1 = await callStream({ op: 'send', sessionId: mainAgent.id, text: '帮我盯一下基线评测' });
  const done1 = ev1.find((e) => e.type === 'done');
  assert.ok(done1.childSessionId);
  assert.equal(childPrompts[0].model.provider, 'workbuddy');
  assert.equal(childPrompts[0].model.model, 'cn:glm-5.3');
  assert.equal(followups.length, 1);

  // Verify read-only plan mode blocks write/pwsh/subagent on the supervisor child, while allowing read
  const supChildAgent = agents.get(done1.childSessionId);
  assert.ok(guardFn({ agent: supChildAgent, name: 'write' }), 'plan mode must deny write');
  assert.ok(guardFn({ agent: supChildAgent, name: 'pwsh' }), 'plan mode must deny pwsh');
  assert.ok(guardFn({ agent: supChildAgent, name: 'subagent' }), 'supervisor child must deny subagent');
  assert.equal(guardFn({ agent: supChildAgent, name: 'read' }), undefined, 'plan mode must allow read');

  // 3. Main DSH completes turn -> triggers auto-feedback to built-in supervisor!
  nextReply = () => '验收通过：mAP50=0.92 达标，无需继续派发。';
  mainMsgs.push({ role: 'assistant', content: [{ type: 'text', text: '基线评测完成：mAP50=0.92。' }] });
  mainAgent.status = 'idle';
  for (const h of handlers.get('agent/status') || []) h({ agent: mainAgent, status: 'idle' });
  await setImmediate();
  await setImmediate();
  await setImmediate();

  const afterFb = await callJson({ op: 'supervisorState', sessionId: mainAgent.id });
  assert.equal(afterFb.supervisor.messages.length, 4, 'initial turn + auto-feedback turn');
  assert.match(afterFb.supervisor.messages[3].text, /验收通过/);

  // 4. Compact creates handover card and clears childSessionId while preserving visible chat
  const compacted = await callJson({ op: 'supervisorCompact', sessionId: mainAgent.id });
  assert.equal(compacted.ok, true);
  assert.equal(compacted.supervisor.compactCount, 1);
  assert.equal(compacted.supervisor.childSessionId, '');
  assert.equal(compacted.supervisor.hasPendingHandover, true);

  // 5. Traceless rewind removes last user turn and resets childSessionId cleanly
  const rw = await callJson({ op: 'supervisorRewind', sessionId: mainAgent.id, turns: 1 });
  assert.equal(rw.ok, true);
  assert.equal(rw.supervisor.childSessionId, '');
  assert.equal(rw.supervisor.messages.length, 2, 'rewound back to after Turn 1');
});

test('dsh-watch, dsh_wait, and dsh_read_session recover cleanly when DSH triggers internal context compaction (message count drops)', { timeout: 15000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-mcp-compact-'));
  const ws = 'C:\\work\\compact-proj';
  const host = createHostFixture(home);
  t.after(() => {
    host.dispose();
    rmSync(home, { recursive: true, force: true });
  });

  await host.plugin.mcpBridge.start();

  // Seed a long session (30 messages, simulating 1358 -> compacted down to 4)
  const initialHistory = [];
  for (let i = 0; i < 15; i += 1) {
    initialHistory.push(
      { id: `u-${i}`, role: 'user', content: [{ type: 'text', text: `历史问题 #${i}` }] },
      { id: `a-${i}`, role: 'assistant', content: [{ type: 'text', text: `历史回答 #${i}` }] }
    );
  }
  const sess = host.addAgent({
    id: 'session-compact-01',
    title: '长会话压缩测试',
    cwd: ws,
    messages: initialHistory,
  });

  // Bind session
  await handleJsonRpcMessage(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'dsh_bind', arguments: { sessionId: 'session-compact-01', cwd: ws } } },
    { homeDir: home }
  );

  // Send instruction at messageCount = 30
  const sendResp = await handleJsonRpcMessage(
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'dsh_send', arguments: { cwd: ws, text: '执行阶段 1 训练并汇报结果' } } },
    { homeDir: home }
  );
  assert.equal(sendResp.result.isError, false);
  assert.match(sendResp.result.content[0].text, /baselineCount=30/);

  // Case 1: While dsh-watch.js --after 30 is waiting, DSH compacts 31 msgs down to 4 msgs (even summarizing away the old anchor) and completes Stage 1!
  const watchOut1 = await new Promise((resolve, reject) => {
    const w = spawn(
      process.execPath,
      [WATCH_BIN, '--home', home, '--session', 'session-compact-01', '--after', '30', '--timeout', '8'],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let out = '';
    let err = '';
    w.stdout.on('data', (c) => { out += c.toString('utf8'); });
    w.stderr.on('data', (c) => { err += c.toString('utf8'); });
    setTimeout(() => {
      // Simulate DSH internal compaction: replace entire message array with a much shorter compacted history + final Stage 1 reply
      sess.messages.splice(
        0,
        sess.messages.length,
        { id: 'cmp-sum-1', role: 'user', content: [{ type: 'text', text: '[历史压缩摘要] 此前完成数据准备。' }] },
        { id: 'cmp-a-1', role: 'assistant', content: [{ type: 'text', text: '了解，继续执行阶段 1。' }] },
        { id: 'cmp-u-2', role: 'user', content: [{ type: 'text', text: '继续完成阶段 1 并输出报告' }] },
        { id: 'cmp-a-2', role: 'assistant', content: [{ type: 'text', text: '阶段 1 已全部完成：loss=0.12, mAP=0.94。' }] }
      );
      sess.status = 'idle';
      host.emitEvent('agent/status', { agent: sess, status: 'idle' });
    }, 150);
    w.on('close', (code) => {
      if (code !== 0) reject(new Error(`dsh-watch exited ${code}: ${err}`));
      else resolve(out);
    });
  });

  assert.match(watchOut1, /\[DSH WATCH WAKEUP\]/);
  assert.match(watchOut1, /COMPACTED=true/);
  assert.match(watchOut1, /REQUESTED_AFTER=30/);
  assert.match(watchOut1, /NEXT_INDEX=4/);
  assert.match(watchOut1, /阶段 1 已全部完成：loss=0\.12, mAP=0\.94/);

  // Case 2: Compaction ALREADY happened BEFORE dsh_wait / dsh-watch starts with stale afterIndex=1358 -> fast path wakes up immediately instead of hanging!
  const staleWaitResp = await handleJsonRpcMessage(
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'dsh_wait', arguments: { sessionId: 'session-compact-01', afterIndex: 1358, timeoutSec: 3 } },
    },
    { homeDir: home }
  );
  assert.equal(staleWaitResp.result.isError, false);
  const staleWaitText = staleWaitResp.result.content[0].text;
  assert.match(staleWaitText, /已触发内部压缩/);
  assert.match(staleWaitText, /nextIndex=4/);
  assert.match(staleWaitText, /阶段 1 已全部完成/);

  // Case 3: dsh_read_session with stale afterIndex=1358 recovers tail instead of returning empty!
  const staleReadResp = await handleJsonRpcMessage(
    {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'dsh_read_session', arguments: { sessionId: 'session-compact-01', afterIndex: 1358 } },
    },
    { homeDir: home }
  );
  assert.equal(staleReadResp.result.isError, false);
  const staleReadText = staleReadResp.result.content[0].text;
  assert.match(staleReadText, /已触发内部压缩/);
  assert.match(staleReadText, /nextIndex=4/);
  assert.match(staleReadText, /阶段 1 已全部完成/);

  // Case 4: Exact relocation when dispatch message survives compaction (e.g., 10 msgs -> compacted to 3 msgs keeping dispatch msg)
  for (let i = 0; i < 6; i += 1) {
    sess.messages.push({ id: `pad-${i}`, role: 'assistant', content: [{ type: 'text', text: `pad ${i}` }] });
  }
  const sendResp2 = await handleJsonRpcMessage(
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'dsh_send', arguments: { sessionId: 'session-compact-01', text: '阶段 2 指令' } } },
    { homeDir: home }
  );
  assert.match(sendResp2.result.content[0].text, /baselineCount=10/);
  const injectedMsg = host.followups.at(-1).msg;

  const waitPromise = handleJsonRpcMessage(
    {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'dsh_wait', arguments: { sessionId: 'session-compact-01', afterIndex: 10, timeoutSec: 5 } },
    },
    { homeDir: home }
  );

  setTimeout(() => {
    // Compact older history but preserve the injected dispatch message + new reply
    sess.messages.splice(
      0,
      sess.messages.length,
      { id: 'cmp-sum-2', role: 'user', content: [{ type: 'text', text: '[摘要] 阶段 1 完成' }] },
      injectedMsg,
      { id: 'stage2-reply', role: 'assistant', content: [{ type: 'text', text: '阶段 2 精准重定位回复。' }] }
    );
    sess.status = 'idle';
    host.emitEvent('agent/status', { agent: sess, status: 'idle' });
  }, 120);

  const waitResp2 = await waitPromise;
  assert.equal(waitResp2.result.isError, false);
  assert.match(waitResp2.result.content[0].text, /阶段 2 精准重定位回复/);
  assert.match(waitResp2.result.content[0].text, /nextIndex=3/);
  assert.doesNotMatch(waitResp2.result.content[0].text, /\[摘要\] 阶段 1 完成/, 'relocated cursor must not leak pre-dispatch summary');
});

test('apply() disables DSH-side agy.exe probing and tools by default (fail-safe)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-cluster-failsafe-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  let probeCount = 0;
  const fakeRunner = {
    refreshCatalog: async () => {
      probeCount += 1;
      return { available: false, models: [] };
    },
    getCatalog: () => ({ available: false, models: [] }),
    isRunning: () => false,
    cancelAll: () => {},
  };

  const tools = [];
  const commands = [];
  const cleanups = [];
  const ctx = {
    effect(fn) {
      const dispose = fn?.();
      if (typeof dispose === 'function') cleanups.push(dispose);
      return () => {};
    },
    on: () => () => {},
    get: () => null,
    agents: { get: () => null, list: () => [] },
    subagents: {},
    systemPrompt: { register: () => () => {} },
    tools: {
      register: (tool) => {
        tools.push(tool.name);
        return () => {};
      },
      guard: () => () => {},
    },
    commands: {
      register: (cmd) => {
        commands.push(cmd.name);
        return () => {};
      },
    },
    webServer: {
      register: () => () => {},
      get: () => () => {},
      post: () => () => {},
    },
  };
  t.after(() => {
    for (const fn of cleanups) {
      try {
        fn();
      } catch {}
    }
  });

  // Call apply() with NO disableAgyTools / skipAgyProbe options
  apply(ctx, { homeDir: home, agyRunner: fakeRunner });
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(probeCount, 0, 'must never probe agy.exe by default');
  assert.equal(tools.some((n) => n.startsWith('agy_')), false, 'must not register agy_* tools by default');
  assert.equal(commands.includes('agy'), false, 'must not register /agy command by default');
});
