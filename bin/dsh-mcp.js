#!/usr/bin/env node
/**
 * Zero-dependency Model Context Protocol (MCP) stdio server for controlling a local
 * DeepSeek Harness (DSH) desktop instance via `dsh-cluster`'s private 127.0.0.1 bridge.
 *
 * Designed so official Antigravity (App / IDE / CLI) or any MCP host acts as the
 * high-level architect/supervisor and dispatches/reviews tasks in DSH cleanly,
 * with explicit per-workspace/per-conversation session binding and zero headless `agy` calls.
 */
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { callBridgeRpc } from '../lib/mcp-client.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const WATCH_SCRIPT_PATH = join(__dirname, 'dsh-watch.js');

const SERVER_INFO = {
  name: 'dsh-mcp',
  version: '0.1.0',
};

const TOOLS = [
  {
    name: 'dsh_list_sessions',
    description:
      'List active and recent DeepSeek Harness (DSH) sessions with their title, workspace cwd, status (running/idle/closed), message count, cluster status, and whether they are bound as the MCP default target.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Optional workspace directory path to filter/prioritize matching DSH sessions.',
        },
        includeSubagents: {
          type: 'boolean',
          description: 'Include background subagent sessions (default false).',
        },
        limit: {
          type: 'number',
          description: 'Maximum sessions to return (default 20).',
        },
      },
    },
  },
  {
    name: 'dsh_bind',
    description:
      'Bind a specific DSH session as the default MCP target for a workspace (or inspect/clear the current binding). Only bound sessions are operated on implicitly; you can also always pass an explicit sessionId to any tool so parallel conversations never collide.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'DSH session ID to bind (omit with clear=false to inspect current bindings).',
        },
        cwd: {
          type: 'string',
          description: 'Workspace directory path for the binding (auto-inferred from sessionId if omitted).',
        },
        label: {
          type: 'string',
          description: 'Optional human-readable label for the binding.',
        },
        clear: {
          type: 'boolean',
          description: 'If true, remove the binding for the given cwd/sessionId.',
        },
      },
    },
  },
  {
    name: 'dsh_read_session',
    description:
      'Read messages from a DSH session in compact mode (default: skips routine tool noise while preserving tool errors and prose) or detailed mode. Supports stateless incremental cursors via afterIndex -> nextIndex.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Explicit DSH session ID (recommended when supervising multiple sessions). If omitted, uses the workspace binding for cwd.',
        },
        cwd: {
          type: 'string',
          description: 'Workspace directory path used to resolve the bound DSH session when sessionId is omitted.',
        },
        afterIndex: {
          type: 'number',
          description: 'Read only messages starting from this 0-based index (pass previous nextIndex for incremental sync).',
        },
        tail: {
          type: 'number',
          description: 'When afterIndex is omitted, read the last N messages (default 12).',
        },
        includeTools: {
          type: 'boolean',
          description: 'Include truncated tool call/result details (default false = compact mode).',
        },
        maxChars: {
          type: 'number',
          description: 'Maximum characters in the formatted transcript.',
        },
      },
    },
  },
  {
    name: 'dsh_send',
    description:
      'Send a clear task or directive to the bound DSH session (normal session via followup/send, or split cluster via Plan inbox). Returns baselineCount and lastNoticeId so you can immediately call dsh_wait or start a background dsh-watch.js wakeup task.',
    inputSchema: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'The exact, unambiguous instruction or specification to send to DSH.',
        },
        sessionId: {
          type: 'string',
          description: 'Explicit DSH session ID (optional if bound for cwd).',
        },
        cwd: {
          type: 'string',
          description: 'Workspace directory path used to resolve the bound DSH session when sessionId is omitted.',
        },
        mode: {
          type: 'string',
          enum: ['auto', 'direct'],
          description: 'auto (default): route to Plan inbox when split cluster is active, else direct session. direct: force sending to the main session.',
        },
        type: {
          type: 'string',
          enum: ['goal', 'amend', 'note', 'directive'],
          description: 'Cluster Plan inbox message type when split cluster is active (default goal).',
        },
        priority: {
          type: 'string',
          enum: ['high', 'normal'],
          description: 'Cluster Plan inbox priority (default high).',
        },
        pinAsLesson: {
          type: 'boolean',
          description: 'Pin this directive as a cluster lesson when sending to Plan.',
        },
      },
      required: ['text'],
    },
  },
  {
    name: 'dsh_wait',
    description:
      'Wait for the bound DSH session to finish its current turn (or for split cluster Plan to post a final/blocked/needs_input notice) and return the compact incremental result. For long-running tasks (>2 min) or passive waiting for user activity in DSH, prefer running the background watcher script bin/dsh-watch.js so the chat stays unblocked.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Explicit DSH session ID (optional if bound for cwd).',
        },
        cwd: {
          type: 'string',
          description: 'Workspace directory path used to resolve the bound DSH session when sessionId is omitted.',
        },
        afterIndex: {
          type: 'number',
          description: 'Baseline message index returned by dsh_send or previous dsh_read_session.',
        },
        lastNoticeId: {
          type: 'string',
          description: 'Baseline cluster notice ID returned by dsh_send.',
        },
        timeoutSec: {
          type: 'number',
          description: 'Max seconds to wait before returning current progress (default 120, max 300).',
        },
        includeTools: {
          type: 'boolean',
          description: 'Include tool details in the returned incremental transcript (default false).',
        },
        maxChars: {
          type: 'number',
          description: 'Maximum characters in the returned transcript.',
        },
      },
    },
  },
  {
    name: 'dsh_read_agy_history',
    description:
      'Read saved legacy Antigravity supervisor chat history stored locally in dsh-cluster state.json (up to the latest 40 turns) so a fresh official Antigravity conversation can seamlessly inherit prior context and decisions.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Optional DSH session ID whose saved Antigravity chat history to read. If omitted, picks the bound session or most recent saved history for cwd.',
        },
        cwd: {
          type: 'string',
          description: 'Optional workspace directory path to locate the most recent saved Antigravity history.',
        },
        limit: {
          type: 'number',
          description: 'Maximum recent messages to include (default 40).',
        },
        maxChars: {
          type: 'number',
          description: 'Maximum characters to return (default 18000).',
        },
      },
    },
  },
  {
    name: 'dsh_cluster_status',
    description:
      'Inspect the dsh-cluster orchestration status for a DSH session: template, active worker tree, pending Plan inbox, recent checkpoints, and notices.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Explicit DSH session ID (optional if bound for cwd).',
        },
        cwd: {
          type: 'string',
          description: 'Workspace directory path used to resolve the bound DSH session when sessionId is omitted.',
        },
      },
    },
  },
  {
    name: 'dsh_cluster_control',
    description:
      'Control dsh-cluster orchestration on a DSH session: enable cluster mode, drain, exit, reset_plan, cancel_node, or send_to_plan.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['enable', 'drain', 'exit', 'reset_plan', 'cancel_node', 'send_to_plan'],
          description: 'Cluster control action to execute.',
        },
        sessionId: {
          type: 'string',
          description: 'Explicit DSH session ID (optional if bound for cwd).',
        },
        cwd: {
          type: 'string',
          description: 'Workspace directory path used to resolve the bound DSH session when sessionId is omitted.',
        },
        templateId: {
          type: 'string',
          description: 'Template ID for enable (e.g. async-standard, async-strict-review, unified-direct).',
        },
        nodeId: {
          type: 'string',
          description: 'Target node ID for cancel_node.',
        },
        content: {
          type: 'string',
          description: 'Instruction text for send_to_plan.',
        },
        force: {
          type: 'boolean',
          description: 'Force exit even if workers are active.',
        },
        reason: {
          type: 'string',
          description: 'Optional reason for reset_plan / cancel_node.',
        },
      },
      required: ['action'],
    },
  },
];

function formatWatchHint({ sessionId, afterIndex, lastNoticeId }) {
  const parts = [`node "${WATCH_SCRIPT_PATH}"`, `--session "${sessionId}"`];
  if (Number.isFinite(afterIndex)) parts.push(`--after ${Math.floor(afterIndex)}`);
  if (lastNoticeId) parts.push(`--notice "${lastNoticeId}"`);
  return parts.join(' ');
}

function formatToolResult(toolName, data) {
  if (toolName === 'dsh_list_sessions') {
    const sessions = data.sessions || [];
    if (sessions.length === 0) {
      return '当前未检测到打开的 DSH 会话。请先在 DeepSeek Harness 桌面端打开目标会话。';
    }
    const lines = [`找到 ${sessions.length} 个 DSH 会话：`];
    for (const s of sessions) {
      const flags = [];
      if (s.isBoundDefault) flags.push('★已绑定默认');
      flags.push(s.status);
      if (s.clusterEnabled) flags.push(`集群:${s.clusterTopology || s.clusterStatus}`);
      if (Number.isFinite(s.messageCount)) flags.push(`${s.messageCount}条`);
      lines.push(`- ${s.sessionId} | ${s.title} | [${flags.join(', ')}] | cwd=${s.cwd || '(未知)'}`);
    }
    return lines.join('\n');
  }

  if (toolName === 'dsh_bind') {
    if (data.cleared !== undefined) {
      return data.cleared ? '已取消该 MCP 会话绑定。' : '未找到需要取消的绑定。';
    }
    if (data.binding) {
      const b = data.binding;
      return [
        `已绑定 DSH 会话：${b.sessionId}（${b.label || b.sessionId.slice(-8)}）`,
        `工作区：${b.cwd}`,
        `后台被动监听命令（仅在需要自动唤醒时运行）：${formatWatchHint({ sessionId: b.sessionId })}`,
      ].join('\n');
    }
    const all = data.allBindings || [];
    if (all.length === 0) return '当前尚未绑定任何 DSH 会话。';
    return [
      `当前已绑定的 DSH 会话（${all.length}）：`,
      ...all.map((b) => `- ${b.sessionId}（${b.label || ''}） @ ${b.cwd}`),
    ].join('\n');
  }

  if (toolName === 'dsh_read_session') {
    const header = [
      `[DSH 会话 ${data.sessionId} | ${data.title} | status=${data.status} | 消息 ${data.startIndex}..${data.nextIndex}/${data.totalCount} | nextIndex=${data.nextIndex} | 模式=${data.mode}${data.compacted ? ' | 已触发内部压缩' : ''}]`,
    ];
    if (data.compacted) {
      header.push(
        `[提示] 检测到 DSH 触发内部上下文压缩（原游标 ${data.requestedAfterIndex ?? data.startIndex} > 当前总消息 ${data.totalCount}），已自动回退读取最新片段并将 nextIndex 重置为 ${data.nextIndex}。`
      );
    }
    if (data.cluster) {
      header.push(
        `[集群 ${data.cluster.status} | 模板=${data.cluster.templateId} | 活跃Worker=${data.cluster.activeWorkerCount} | 待处理Inbox=${data.cluster.pendingInboxCount}]`
      );
    }
    const body = data.text || '（该区间暂无新增对话内容）';
    return `${header.join('\n')}\n\n${body}`;
  }

  if (toolName === 'dsh_send') {
    const watchCmd = formatWatchHint({
      sessionId: data.sessionId,
      afterIndex: data.baselineCount,
      lastNoticeId: data.lastNoticeId,
    });
    return [
      `${data.note}`,
      `sessionId=${data.sessionId} | target=${data.target} | baselineCount=${data.baselineCount}${
        data.lastNoticeId ? ` | lastNoticeId=${data.lastNoticeId}` : ''
      }`,
      `如需后台无阻塞等待完工并自动唤醒，可运行：${watchCmd}`,
    ].join('\n');
  }

  if (toolName === 'dsh_wait') {
    const stateTag = data.timedOut
      ? `等待超时（${Math.round((data.elapsedMs || 0) / 1000)}s，DSH ${data.stillRunning ? '仍在运行' : data.status}）`
      : `已完成（${data.reason}，耗时 ${Math.round((data.elapsedMs || 0) / 1000)}s）`;
    const parts = [
      `[DSH ${data.sessionId} · ${stateTag} | baselineIndex=${data.baselineIndex} -> nextIndex=${data.nextIndex}${data.compacted ? ' | 已触发内部压缩' : ''}]`,
    ];
    if (data.compacted) {
      parts.push(
        `[提示] 检测到 DSH 触发内部上下文压缩（原游标 ${data.requestedAfterIndex ?? data.baselineIndex} -> 当前总消息 ${data.nextIndex}），已自动重置游标并返回最新输出。`
      );
    }
    if (data.notice) {
      parts.push(`[集群 Plan 通知 · ${data.notice.kind}]\n${data.notice.text}`);
    }
    if (data.text) {
      parts.push(data.text);
    } else if (!data.notice) {
      parts.push('（暂未产生新的文本回复）');
    }
    return parts.join('\n\n');
  }

  if (toolName === 'dsh_read_agy_history') {
    if (!data.found) {
      return '未找到本地保存的原 Antigravity 监工历史记录。';
    }
    return [
      `[原 DSH 内置 Antigravity 监工记录 | DSH会话=${data.sessionId} | 原AGY=${data.conversationId || '无'} | synced=${data.syncedMessageCount} | 展示 ${data.includedBlocks}/${data.includedBlocks + data.omittedBlocks} 段]`,
      '',
      data.text,
    ].join('\n');
  }

  return JSON.stringify(data, null, 2);
}

export async function dispatchMcpTool(toolName, args = {}, { homeDir = '' } = {}) {
  const p = args && typeof args === 'object' ? args : {};
  if (toolName === 'dsh_list_sessions') {
    const data = await callBridgeRpc('list_sessions', p, { homeDir });
    return { data, text: formatToolResult(toolName, data) };
  }
  if (toolName === 'dsh_bind') {
    const op = p.clear || p.sessionId ? 'bind_session' : 'get_binding';
    const data = await callBridgeRpc(op, p, { homeDir });
    return { data, text: formatToolResult(toolName, data) };
  }
  if (toolName === 'dsh_read_session') {
    const data = await callBridgeRpc('read_session', p, { homeDir });
    return { data, text: formatToolResult(toolName, data) };
  }
  if (toolName === 'dsh_send') {
    const data = await callBridgeRpc('send_message', p, { homeDir });
    return { data, text: formatToolResult(toolName, data) };
  }
  if (toolName === 'dsh_wait') {
    const clampedTimeoutSec = Math.min(300, Math.max(1, Number(p.timeoutSec) || 120));
    const data = await callBridgeRpc(
      'wait_turn',
      { ...p, timeoutSec: clampedTimeoutSec },
      { homeDir, timeoutMs: (clampedTimeoutSec + 15) * 1000 }
    );
    return { data, text: formatToolResult(toolName, data) };
  }
  if (toolName === 'dsh_read_agy_history') {
    const data = await callBridgeRpc('read_agy_history', p, { homeDir });
    return { data, text: formatToolResult(toolName, data) };
  }
  if (toolName === 'dsh_cluster_status') {
    const data = await callBridgeRpc('cluster_status', p, { homeDir });
    return { data, text: formatToolResult(toolName, data) };
  }
  if (toolName === 'dsh_cluster_control') {
    const data = await callBridgeRpc('cluster_control', p, { homeDir });
    return { data, text: formatToolResult(toolName, data) };
  }
  throw new Error(`Unknown tool: ${toolName}`);
}

export async function handleJsonRpcMessage(msg, { homeDir = '' } = {}) {
  if (!msg || typeof msg !== 'object') return null;
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return null;
  }

  try {
    if (method === 'initialize') {
      const clientVersion = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05';
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: clientVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: SERVER_INFO,
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: TOOLS,
        },
      };
    }

    if (method === 'tools/call') {
      const toolName = String(params?.name || '').trim();
      const toolArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      try {
        const { text } = await dispatchMcpTool(toolName, toolArgs, { homeDir });
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text }],
            isError: false,
          },
        };
      } catch (toolErr) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `Error: ${toolErr?.message || String(toolErr)}` }],
            isError: true,
          },
        };
      }
    }

    if (isNotification) return null;
    return {
      jsonrpc: '2.0',
      id,
      error: {
        code: -32601,
        message: `Method not found: ${method}`,
      },
    };
  } catch (err) {
    if (isNotification) return null;
    return {
      jsonrpc: '2.0',
      id,
      error: {
        code: -32603,
        message: err?.message || String(err),
      },
    };
  }
}

function startStdioServer() {
  let rawBuf = Buffer.alloc(0);
  let useContentLength = false;

  const writeResponse = (resp) => {
    if (!resp) return;
    const payload = JSON.stringify(resp);
    if (useContentLength) {
      const header = `Content-Length: ${Buffer.byteLength(payload, 'utf8')}\r\n\r\n`;
      process.stdout.write(header + payload);
    } else {
      process.stdout.write(`${payload}\n`);
    }
  };

  const processMessageText = (text) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    void handleJsonRpcMessage(parsed).then(writeResponse);
  };

  process.stdin.on('data', (chunk) => {
    rawBuf = Buffer.concat([rawBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);

    while (rawBuf.length > 0) {
      const headStr = rawBuf.slice(0, Math.min(rawBuf.length, 64)).toString('utf8');
      if (/^Content-Length:/i.test(headStr)) {
        useContentLength = true;
        const sepIdx = rawBuf.indexOf('\r\n\r\n');
        if (sepIdx < 0) break;
        const headers = rawBuf.slice(0, sepIdx).toString('utf8');
        const m = headers.match(/Content-Length:\s*(\d+)/i);
        if (!m) {
          rawBuf = rawBuf.slice(sepIdx + 4);
          continue;
        }
        const len = Number(m[1]);
        const bodyStart = sepIdx + 4;
        if (rawBuf.length < bodyStart + len) break;
        const body = rawBuf.slice(bodyStart, bodyStart + len).toString('utf8');
        rawBuf = rawBuf.slice(bodyStart + len);
        processMessageText(body);
      } else {
        const nlIdx = rawBuf.indexOf(0x0a);
        if (nlIdx < 0) break;
        const line = rawBuf.slice(0, nlIdx).toString('utf8');
        rawBuf = rawBuf.slice(nlIdx + 1);
        processMessageText(line);
      }
    }
  });

  process.stdin.on('end', () => {
    process.exit(0);
  });
  process.stdin.resume();
}

const isDirectRun =
  process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === process.argv[1].toLowerCase();
if (isDirectRun) {
  startStdioServer();
}
