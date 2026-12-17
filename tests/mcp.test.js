import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { fileURLToPath } from 'node:url';
import { apply } from '../lib/index.js';
import { callBridgeRpc, resolveBridgeFilePath } from '../lib/mcp-client.js';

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
