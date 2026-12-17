/**
 * Official Antigravity CLI (`agy`) harness runner & model catalog discovery.
 * Zero external npm dependencies.
 *
 * Uses documented public `agy` CLI flags:
 *   -p <prompt> --output-format json --disable-slash-commands
 *   --mode <accept-edits|plan|auto> [--resume <id>] [--model <id>] [--effort <level>]
 */
import { spawn, execFile } from 'node:child_process';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

export const AGY_MODES = ['accept-edits', 'plan', 'auto'];
export const DEFAULT_AGY_MODE = 'accept-edits';
const WINDOWS_PROMPT_ARG_LIMIT = 22000;

function describeAgyAuthError(detail) {
  if (/(?:auth(?:entication)?|oauth)[^\r\n]*timed? out/i.test(detail)) {
    return 'Antigravity 登录认证超时。请检查网络连接，再从 DSH 的 Antigravity 面板点击「登录」。';
  }
  if (/auth|login|sign.?in|credential/i.test(detail)) {
    return 'Antigravity CLI 尚未完成登录认证。请在 DSH 的 Antigravity 面板点击「登录」后重试。';
  }
  return '';
}

function elapsedMilliseconds(startedAt) {
  return Math.round(performance.now() - startedAt);
}

function completeChatMessage(message, startedAt) {
  message.status = 'done';
  message.elapsedMs = elapsedMilliseconds(startedAt);
  message.durationSeconds = message.elapsedMs / 1000;
  message.updatedAt = new Date().toISOString();
}

function restoreChatMessages(messages) {
  if (!Array.isArray(messages)) return [];
  return messages.map(message => {
    if (message?.status !== 'done' || message.role !== 'assistant' || Number.isFinite(message.elapsedMs) ||
        typeof message.durationSeconds !== 'number') return { ...message };
    const interval = Date.parse(message.updatedAt) - Date.parse(message.createdAt);
    return { ...message, durationSeconds: Number.isFinite(interval) && interval >= 0 ? interval / 1000 : null };
  });
}

export function normalizeAgyMode(mode, fallback = DEFAULT_AGY_MODE) {
  const value = String(mode || '').trim().toLowerCase();
  return AGY_MODES.includes(value) ? value : fallback;
}

export function mapEffortToAgy(effort) {
  const value = String(effort || '').trim().toLowerCase();
  if (!value) return '';
  if (value === 'off') return 'none';
  if (value === 'minimal') return 'low';
  if (['none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(value)) return value;
  return '';
}

export function resolveAgyBinary(customPath = '') {
  const explicit = String(customPath || process.env.DSH_AGY_BIN || '').trim();
  if (explicit) return explicit;

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    const winDefault = join(localAppData, 'agy', 'bin', 'agy.exe');
    if (existsSync(winDefault)) return winDefault;
  } else {
    const unixCandidates = [
      join(homedir(), '.local', 'bin', 'agy'),
      '/usr/local/bin/agy',
    ];
    for (const candidate of unixCandidates) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return 'agy';
}

export function parseAgyModelsOutput(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  const models = [];
  const seen = new Set();
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('Fetching ')) continue;
    const parts = line.split(/\t+/);
    const id = String(parts[0] || '').trim();
    if (!id || /\s/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const name = String(parts[1] || id).trim();
    models.push({
      id,
      name,
      contextWindow: null,
      reasoningEfforts: ['off', 'low', 'medium', 'high', 'max'],
    });
  }
  return models;
}

export function parseAgyJsonOutput(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // fall through to line-by-line JSON extraction
  }
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].startsWith('{')) continue;
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === 'object' && ('response' in parsed || 'conversation_id' in parsed || 'status' in parsed)) {
        return parsed;
      }
    } catch {
      // continue searching
    }
  }
  return null;
}

export function parseReviewVerdict(text) {
  const lines = String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const match = lines.at(-1)?.match(/^\*{0,2}REVIEW_PASSED\*{0,2}\s*[:：=]\s*\*{0,2}(true|false)\*{0,2}$/i);
  if (!match) return undefined;
  return match[1].toLowerCase() === 'true';
}

export const DEFAULT_COMPACT_SYNC_MAX_CHARS = 6000;
export const DEFAULT_DETAILED_SYNC_MAX_CHARS = 14000;

export function computeMessageSignature(msg) {
  if (!msg || typeof msg !== 'object') return '';
  if (msg.id !== undefined && msg.id !== null && String(msg.id).trim()) {
    return `id:${String(msg.id).trim()}`;
  }
  const role = String(msg.role || '').toLowerCase();
  const ts = String(msg.createdAt || msg.timestamp || '').trim();
  const text = extractBlockText(msg.content, { includeToolBlocks: true }).replace(/\s+/g, ' ').trim();
  if (!role && !ts && !text) return '';
  const raw = `${role}|${ts}|${text.length}|${text.slice(0, 160)}`;
  return `h:${createHash('sha1').update(raw).digest('hex').slice(0, 16)}`;
}

export function findLastAssistantSignature(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { index: -1, signature: '' };
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (String(m?.role || '').toLowerCase() === 'assistant') {
      return { index: i, signature: computeMessageSignature(m) };
    }
  }
  return { index: -1, signature: '' };
}

/**
 * Resolve a DSH message start index safely even when DSH triggers internal context
 * compaction (e.g. message count drops from 1358 down to 198, or history is rewritten).
 */
export function resolveCompactionSafeStartIndex(
  messages,
  requestedStartIndex,
  { anchorKey = '', dispatchMessageId = '', fallbackTail = 12 } = {}
) {
  const list = Array.isArray(messages) ? messages : [];
  const total = list.length;
  const req = Math.max(0, Math.floor(Number(requestedStartIndex) || 0));
  const tailSize = Number.isFinite(Number(fallbackTail)) && Number(fallbackTail) > 0
    ? Math.floor(Number(fallbackTail))
    : 12;

  if (req === 0) {
    return { startIndex: 0, compacted: false, relocated: false };
  }

  if (req <= total) {
    if (!anchorKey || computeMessageSignature(list[req - 1]) === anchorKey) {
      return { startIndex: req, compacted: false, relocated: false };
    }
  }

  // Compaction / truncation / history rewrite detected (req > total or anchor shifted).
  // 1. Try relocating the exact pre-turn anchor message.
  if (anchorKey) {
    for (let i = total - 1; i >= 0; i -= 1) {
      if (computeMessageSignature(list[i]) === anchorKey) {
        return { startIndex: i + 1, compacted: true, relocated: true };
      }
    }
  }

  // 2. Try relocating the injected dispatch message itself (if preserved after compaction).
  if (dispatchMessageId) {
    const dispatchSig = `id:${String(dispatchMessageId).trim()}`;
    for (let i = total - 1; i >= 0; i -= 1) {
      if (computeMessageSignature(list[i]) === dispatchSig) {
        return { startIndex: i, compacted: true, relocated: true };
      }
    }
  }

  // 3. Fallback: start from the latest real user prompt (ignoring tool_result-only user messages) within a bounded tail window, else tailSize.
  const searchFloor = Math.max(0, total - Math.max(tailSize * 2, 24));
  for (let i = total - 1; i >= searchFloor; i -= 1) {
    if (String(list[i]?.role || '').toLowerCase() !== 'user') continue;
    if (extractBlockText(list[i]?.content, { includeToolBlocks: false })) {
      return { startIndex: i, compacted: true, relocated: false };
    }
  }

  return {
    startIndex: Math.max(0, total - tailSize),
    compacted: true,
    relocated: false,
  };
}

export function computeDshSessionFingerprint(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  const anchors = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const role = String(msg.role || '').toLowerCase();
    if (role !== 'user' && role !== 'assistant') continue;
    const text = extractBlockText(msg.content, { includeToolBlocks: false })
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) continue;
    anchors.push(`${role}:${text.slice(0, 120)}`);
    if (anchors.length >= 3) break;
  }
  if (anchors.length === 0) return '';
  return createHash('sha1').update(anchors.join('\n')).digest('hex').slice(0, 16);
}

export function buildAgyForkHandover({ sourceSessionId = '', sourceConfig = null, dshMessages = [] } = {}) {
  const sidLabel = sourceSessionId ? sourceSessionId.slice(-6) : '未知';
  const cfg = sourceConfig || {};
  const parts = [
    `# 分叉交接摘要（源 DSH 会话 ${sidLabel}${cfg.conversationId ? ` · 原 AGY ${cfg.conversationId.slice(0, 8)}` : ''}）`,
    '- 本会话是从原 DSH 会话分叉出的独立监工分支，与原会话的 Antigravity 互不干扰。',
  ];
  if (cfg.pendingHandover && String(cfg.pendingHandover).trim()) {
    parts.push(`## 原会话待续接交接单\n${String(cfg.pendingHandover).trim().slice(0, 1600)}`);
  }

  const chatMsgs = Array.isArray(cfg.chatMessages) ? cfg.chatMessages : [];
  const meaningful = chatMsgs.filter(
    (m) =>
      m &&
      m.status !== 'error' &&
      m.status !== 'streaming' &&
      m.kind !== 'inherit' &&
      String(m.text || '').trim()
  );
  if (meaningful.length > 0) {
    const recent = meaningful.slice(-6);
    const lines = recent.map((m) => {
      const who = m.role === 'user' ? '用户/回传' : m.kind === 'compact' ? '原压缩记录' : 'Antigravity';
      const body = String(m.text || '').trim();
      const limit = m.role === 'user' ? 320 : 520;
      return `### ${who}\n${body.length > limit ? `${body.slice(0, limit)}…` : body}`;
    });
    parts.push(`## 原 Antigravity 近期讨论与结论\n${lines.join('\n\n')}`);
  } else if (Array.isArray(dshMessages) && dshMessages.length > 0) {
    const startIdx = Math.max(0, dshMessages.length - 8);
    const tail = formatDshHistoryForAgy(dshMessages, {
      startIndex: startIdx,
      includeTools: false,
      maxChars: 2200,
    });
    if (tail.text) {
      parts.push(`## 分叉前 DSH 近期对话摘要\n${tail.text}`);
    }
  }

  return parts.join('\n\n').slice(0, 3600);
}

export function buildAgyRewindHandover({ remainingMessages = [], dshMessages = [], syncedMessageCount = 0 } = {}) {
  const retained = Array.isArray(remainingMessages) ? remainingMessages : [];
  const meaningful = retained.filter(
    (m) =>
      m &&
      m.status !== 'error' &&
      m.status !== 'streaming' &&
      String(m.text || '').trim()
  );
  if (meaningful.length === 0) return '';

  const parts = [
    '# 无痕回退后的上下文交接单',
    '- 用户已执行「无痕回退」，彻底撤回了之后的对话轮次并重建了全新的 Antigravity 会话。',
    '- 请仅基于以下已保留的历史讨论、决策与约束继续工作，不要假设任何已被撤回轮次中的内容。',
  ];

  // Include the latest retained inherit/handover card if one exists before the cut point
  const latestInherit = [...meaningful].reverse().find((m) => m.kind === 'inherit' && m.inheritMode === 'branch');
  if (latestInherit) {
    parts.push(`## 已保留的前置交接摘要\n${String(latestInherit.text || '').trim().slice(0, 1400)}`);
  }

  const turns = meaningful.filter((m) => m.kind !== 'inherit').slice(-10);
  if (turns.length > 0) {
    const lines = turns.map((m) => {
      const who =
        m.role === 'user'
          ? m.isAutoFeedback
            ? 'DSH 自动回传'
            : '用户'
          : m.kind === 'compact'
          ? '历史压缩摘要'
          : 'Antigravity';
      const body = String(m.text || '').trim();
      const limit = m.role === 'user' ? 320 : 520;
      return `### ${who}\n${body.length > limit ? `${body.slice(0, limit)}…` : body}`;
    });
    parts.push(`## 回退点之前保留的对话记录（最近 ${turns.length} 条）\n${lines.join('\n\n')}`);
  } else if (Array.isArray(dshMessages) && dshMessages.length > 0 && syncedMessageCount > 0) {
    const endIdx = Math.min(dshMessages.length, Math.max(0, syncedMessageCount));
    const startIdx = Math.max(0, endIdx - 6);
    const tail = formatDshHistoryForAgy(dshMessages.slice(0, endIdx), {
      startIndex: startIdx,
      includeTools: false,
      maxChars: 1800,
    });
    if (tail.text) {
      parts.push(`## 回退点之前的 DSH 近期对话摘要\n${tail.text}`);
    }
  }

  return parts.join('\n\n').slice(0, 4200);
}

export function extractBlockText(content, { includeToolBlocks = true } = {}) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text.trim());
    } else if (includeToolBlocks && (block.type === 'tool_use' || block.type === 'tool-call') && block.name) {
      const argHint = block.input || block.arguments;
      const argPreview = argHint ? JSON.stringify(argHint).slice(0, 140) : '';
      parts.push(`[调用工具 ${block.name}${argPreview ? `: ${argPreview}` : ''}]`);
    } else if (includeToolBlocks && (block.type === 'tool_result' || block.type === 'tool-result')) {
      const inner = extractBlockText(block.content, { includeToolBlocks: true });
      if (inner) parts.push(`[工具返回] ${inner.slice(0, 400)}`);
    }
  }
  return parts.join('\n').trim();
}

function isAgyEchoMessage(msg, text) {
  if (msg?.source?.kind === 'dsh-cluster-agy-dispatch' || msg?.source?.kind === 'dsh-cluster-mcp-dispatch') {
    return true;
  }
  const role = String(msg?.role || '').toLowerCase();
  if (role !== 'user') return false;
  const body = String(text || '');
  return (
    body.includes('【Antigravity 外援大脑把关并转译的精确执行规格') ||
    body.includes('【Antigravity 外援大脑暂停执行')
  );
}

function looksLikeToolError(msg, block, text) {
  if (msg?.isError === true || msg?.is_error === true || msg?.status === 'error') return true;
  if (block?.isError === true || block?.is_error === true || block?.status === 'error') return true;
  const s = String(text || '').trim();
  if (!s) return false;
  return (
    /^(?:Error|TypeError|SyntaxError|ReferenceError|RangeError|Traceback \(most recent call last\)|Command failed|Exception|FATAL|ERR!)\b/im.test(
      s
    ) || /\bexit(?:ed)?\s+(?:with\s+)?code\s+[1-9]\d*\b/i.test(s)
  );
}

export function formatDshHistoryForAgy(
  messages,
  { startIndex = 0, includeTools = false, maxChars } = {}
) {
  const budget =
    Number.isFinite(maxChars) && maxChars > 0
      ? maxChars
      : includeTools
      ? DEFAULT_DETAILED_SYNC_MAX_CHARS
      : DEFAULT_COMPACT_SYNC_MAX_CHARS;
  if (!Array.isArray(messages) || messages.length === 0) {
    return {
      text: '',
      chars: 0,
      totalCount: 0,
      includedCount: 0,
      omittedCount: 0,
      echoSkippedCount: 0,
      mode: includeTools ? 'detailed' : 'compact',
    };
  }
  const safeStart = Math.max(0, Math.min(Number(startIndex) || 0, messages.length));
  const slice = messages.slice(safeStart);
  if (slice.length === 0) {
    return {
      text: '',
      chars: 0,
      totalCount: messages.length,
      includedCount: 0,
      omittedCount: 0,
      echoSkippedCount: 0,
      mode: includeTools ? 'detailed' : 'compact',
    };
  }

  const formatted = [];
  let echoSkippedCount = 0;
  let toolBatch = null;

  const ensureToolBatch = () => {
    if (!toolBatch) toolBatch = { calls: new Map(), resultCount: 0, errorCount: 0, errors: [] };
    return toolBatch;
  };
  const recordToolCall = (name) => {
    const key = String(name || 'tool').trim() || 'tool';
    const b = ensureToolBatch();
    b.calls.set(key, (b.calls.get(key) || 0) + 1);
  };
  const recordToolResult = (toolName, msg, block, text) => {
    const b = ensureToolBatch();
    b.resultCount += 1;
    if (looksLikeToolError(msg, block, text)) {
      b.errorCount += 1;
      if (b.errors.length < 2) {
        const snippet = String(text || '').trim().slice(0, 300);
        if (snippet) b.errors.push(`${toolName || 'tool'}: ${snippet}`);
      }
    }
  };
  const flushToolBatch = () => {
    if (!toolBatch) return;
    const callSummary = [...toolBatch.calls.entries()]
      .map(([name, count]) => (count > 1 ? `${name}×${count}` : name))
      .join(', ');
    const base = callSummary
      ? `[期间 DSH 调用工具：${callSummary}${toolBatch.errorCount > 0 ? `（${toolBatch.errorCount} 次报错）` : ''}]`
      : `[期间 DSH 执行了 ${toolBatch.resultCount} 次工具调用${toolBatch.errorCount > 0 ? `（${toolBatch.errorCount} 次报错）` : ''}]`;
    const lines = [base];
    for (const errSnippet of toolBatch.errors) {
      lines.push(`[工具报错摘录] ${errSnippet}`);
    }
    formatted.push(lines.join('\n'));
    toolBatch = null;
  };

  for (const msg of slice) {
    if (!msg || typeof msg !== 'object') continue;
    const role = String(msg.role || '').toLowerCase();
    if (role === 'system' || role === 'developer') continue;

    if (!includeTools) {
      if (role === 'tool') {
        const rawTool = extractBlockText(msg.content, { includeToolBlocks: true });
        recordToolResult(msg.toolName || msg.name || 'tool', msg, null, rawTool);
        continue;
      }

      // Inspect structured blocks in compact mode: keep prose, summarize tool_use / tool_result
      if (Array.isArray(msg.content)) {
        const prose = extractBlockText(msg.content, { includeToolBlocks: false });
        if (prose) {
          flushToolBatch();
          if (isAgyEchoMessage(msg, prose)) {
            echoSkippedCount += 1;
            formatted.push('[已略去刚才由 Antigravity 下发给 DSH 的指令]');
          } else {
            const body = prose.length > 1800 ? `${prose.slice(0, 1800)}…[已截断 ${prose.length - 1800} 字符]` : prose;
            const label = role === 'user' ? '用户' : role === 'assistant' ? 'DSH助手' : role;
            formatted.push(`【${label}】\n${body}`);
          }
        }
        for (const block of msg.content) {
          if (!block || typeof block !== 'object') continue;
          if ((block.type === 'tool_use' || block.type === 'tool-call') && block.name) {
            recordToolCall(block.name);
          } else if (block.type === 'tool_result' || block.type === 'tool-result') {
            const inner = extractBlockText(block.content, { includeToolBlocks: true });
            recordToolResult(block.name || block.toolName || 'tool', msg, block, inner);
          }
        }
        continue;
      }

      const raw = extractBlockText(msg.content, { includeToolBlocks: false });
      if (!raw) continue;
      flushToolBatch();
      if (isAgyEchoMessage(msg, raw)) {
        echoSkippedCount += 1;
        formatted.push('[已略去刚才由 Antigravity 下发给 DSH 的指令]');
        continue;
      }
      const body = raw.length > 1800 ? `${raw.slice(0, 1800)}…[已截断 ${raw.length - 1800} 字符]` : raw;
      const label = role === 'user' ? '用户' : role === 'assistant' ? 'DSH助手' : role;
      formatted.push(`【${label}】\n${body}`);
      continue;
    }

    // Detailed mode: still deduplicate AGY echo, include per-step tool calls & truncated outputs
    const raw = extractBlockText(msg.content, { includeToolBlocks: true });
    if (!raw) continue;
    if (isAgyEchoMessage(msg, raw)) {
      echoSkippedCount += 1;
      formatted.push('[已略去刚才由 Antigravity 下发给 DSH 的指令]');
      continue;
    }
    const limit = role === 'tool' ? 500 : 1800;
    const body = raw.length > limit ? `${raw.slice(0, limit)}…[已截断 ${raw.length - limit} 字符]` : raw;
    const label = role === 'user' ? '用户' : role === 'assistant' ? 'DSH助手' : role === 'tool' ? `工具(${msg.toolName || msg.name || 'result'})` : role;
    formatted.push(`【${label}】\n${body}`);
  }
  flushToolBatch();

  if (formatted.length === 0) {
    return {
      text: '',
      chars: 0,
      totalCount: messages.length,
      includedCount: 0,
      omittedCount: 0,
      echoSkippedCount,
      mode: includeTools ? 'detailed' : 'compact',
    };
  }

  // Keep the most recent entries within budget
  const kept = [];
  let used = 0;
  for (let i = formatted.length - 1; i >= 0; i -= 1) {
    const entry = formatted[i];
    if (kept.length > 0 && used + entry.length + 2 > budget) break;
    kept.unshift(entry);
    used += entry.length + 2;
  }
  const omitted = formatted.length - kept.length;
  const modeTag = includeTools ? '详细' : '精简';
  const header =
    omitted > 0
      ? `[当前 DSH 会话上下文·${modeTag}（展示最近 ${kept.length} 段，较早省略 ${omitted} 段）]`
      : `[当前 DSH 会话上下文·${modeTag}（${startIndex > 0 ? '上次交流后新增 ' : '共 '}${kept.length} 段）]`;
  const text = `${header}\n${kept.join('\n\n')}`;
  return {
    text,
    chars: text.length,
    totalCount: messages.length,
    includedCount: kept.length,
    omittedCount: omitted,
    echoSkippedCount,
    mode: includeTools ? 'detailed' : 'compact',
  };
}

function headlessToolHint(mode, cwd = '') {
  const m = normalizeAgyMode(mode, DEFAULT_AGY_MODE);
  if (m === 'auto') return '';
  const cwdNote = cwd ? `（当前工作区：${cwd}）` : '';
  return `注意：你当前运行在无头模式（mode=${m}）${cwdNote}，**无法弹出审批框——调用 run_command / Bash，或直接读取/修改当前工作区目录之外的文件（例如其他盘符或外部目录），都会被宿主直接中断且导致空回复**。请只读取/搜索${m === 'accept-edits' ? '/编辑' : ''}当前工作区内的文件，不要去查 Antigravity 自己的 ConversationService；如需读取工作区外文件或运行终端命令，请通过 dsh-directive（或直接给出指令）交由 DSH / 用户代为读取并返回结果。`;
}

export function extractDshDirective(text) {
  const raw = String(text || '');
  const re = /```(?:dsh-directive|dsh_directive|dsh-command)\s*\r?\n([\s\S]*?)```/gi;
  const blocks = [];
  let match;
  while ((match = re.exec(raw)) !== null) {
    const body = String(match[1] || '').trim();
    if (body) blocks.push(body);
  }
  return {
    directive: blocks.join('\n\n').trim(),
    blocks,
  };
}

export function extractContextTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  const input = Number(usage.input_tokens || 0);
  const cacheRead = Number(usage.cache_read_tokens || 0);
  const combined = (Number.isFinite(input) ? input : 0) + (Number.isFinite(cacheRead) ? cacheRead : 0);
  if (combined > 0) return Math.floor(combined);
  const total = Number(usage.total_tokens || 0);
  return Number.isFinite(total) && total > 0 ? Math.floor(total) : 0;
}

export function normalizeDirectiveForLoopCheck(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[`*_~>#-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function buildAgyDirectPrompt(
  userText,
  {
    isFirstTurn = false,
    mode = DEFAULT_AGY_MODE,
    cwd = '',
    dshHistory = '',
    handoverSummary = '',
    totalDshMessages = 0,
    autoDispatch = true,
    allowAutoDispatchThisTurn = true,
    includeProtocol = true,
    includeHeadlessHint = true,
  } = {}
) {
  const raw = String(userText || '').trim();
  const parts = [];
  if (isFirstTurn) {
    parts.push(
      '[协作约定] 你是用户在 DeepSeek Harness (DSH) 中的外援架构师、长期监工与平等思辨伙伴：鼓励独立判断，不要盲从。如果用户的思路有隐患、过度设计、前提有误或有更优解，请直接指出、反驳并提出关键问题。用户提到“之前的会话/刚才/上面/它”时，指的是下方附带的当前 DSH（DeepSeek）对话记录与执行者。'
    );
  }
  if (handoverSummary) {
    parts.push(
      `[监工上下文交接单（上一阶段对话已压缩释放上下文，请严格继承以下核心目标、红线约束与最新进展无缝续接，不要重复已完成的步骤）]\n${String(handoverSummary).trim()}`
    );
  }
  if (autoDispatch && allowAutoDispatchThisTurn && includeProtocol && isFirstTurn) {
    parts.push(
      [
        '[自动指挥 DSH 协议（已开启）]',
        '- 如果本轮你只是在和用户讨论、分析、反驳或提问，请直接用自然中文回复，**不要**输出 `dsh-directive` 代码块（系统不会惊动 DeepSeek）。',
        '- 当用户要求你“指导它/指挥它/让它改”或你们已敲定明确可执行方案准备交由 DSH (DeepSeek) 执行时：先简明向用户说明判断，然后在回复**末尾**附上一个如下格式的代码块，系统会自动立刻下发给 DSH 执行：',
        '```dsh-directive',
        '给 DSH / DeepSeek 的清晰、无歧义执行指令与验收标准',
        '```',
      ].join('\n')
    );
  } else if (autoDispatch && allowAutoDispatchThisTurn && includeProtocol && !isFirstTurn) {
    parts.push(
      [
        '[自动指挥 DSH 协议（已开启/更新）]',
        '- 仅在需要交由 DSH (DeepSeek) 执行时于回复末尾输出 ```dsh-directive ... ``` 代码块；纯讨论/提问时不要输出。',
      ].join('\n')
    );
  } else if (autoDispatch && !allowAutoDispatchThisTurn) {
    parts.push('[自动指挥提示] 已达到连续自动联动上限，本轮请只向用户汇报验收结论与建议，**不要**输出 `dsh-directive` 代码块，等待用户拍板。');
  }
  const hint = headlessToolHint(mode, cwd);
  if (hint && includeHeadlessHint) parts.push(hint);
  if (dshHistory) {
    parts.push(dshHistory);
  } else if (isFirstTurn && totalDshMessages === 0 && !handoverSummary) {
    parts.push('[当前 DSH 会话上下文] 当前 DSH 会话尚无更早的对话记录。');
  }
  parts.push(`【用户本次发言】\n${raw}`);
  return parts.filter(Boolean).join('\n\n');
}

export function buildDshFeedbackPrompt({
  sourceLabel = 'DSH 已完成本轮执行',
  dshHistory = '',
  extraSummary = '',
  handoverSummary = '',
  allowAutoDispatch = true,
  autoLoopCount = 1,
  maxAutoRounds = 10,
} = {}) {
  const roundLabel = maxAutoRounds > 0 ? `自动联动第 ${autoLoopCount}/${maxAutoRounds} 轮` : `自动联动第 ${autoLoopCount} 轮（不限上限）`;
  const parts = [];
  if (handoverSummary) {
    parts.push(
      `[监工上下文交接单（上一阶段对话已自动压缩释放上下文，请严格继承以下核心目标、红线约束与进展继续验收）]\n${String(handoverSummary).trim()}`
    );
  }
  parts.push(
    `[DSH 执行结果自动回传验收 · ${sourceLabel}（${roundLabel}）]`,
    'DSH（DeepSeek）刚刚执行完了你下发的指令。请结合下方它最新的对话/工具结果严格验收：',
    '1. 若已准确满足要求：直接向用户给出简明验收结论（不要输出 `dsh-directive` 代码块）。',
    allowAutoDispatch
      ? '2. 若发现漏改、报错、未达标或需要推进下一阶段且方向明确：简明指出结论，并在末尾附上新的 ```dsh-directive ... ``` 代码块继续指导 DSH 执行（不要重复下发与上一轮完全相同的指令）。'
      : '2. 本轮已达连续自动联动上限：若仍有未解决的问题，请只向用户清晰汇报问题与建议，**不要**再输出 `dsh-directive` 代码块，等待用户决定。',
    '3. 若遇到需要用户拍板的歧义、高风险改动或反复修不动的死结：直接向用户提问，不要输出 `dsh-directive`。'
  );
  if (extraSummary) parts.push(`[集群回报摘要]\n${extraSummary}`);
  if (dshHistory) parts.push(dshHistory);
  return parts.filter(Boolean).join('\n\n');
}

export function buildAgyTranslationPrompt(
  userText,
  { isClusterActive = false, forceExecute = false, dshHistory = '' } = {}
) {
  const raw = String(userText || '').trim();
  const isContinueAgreed = !raw;
  return [
    '你是用户的「外援架构师、思辨伙伴与意图把关人」。用户正在 DeepSeek Harness (DSH) 中工作，希望先和你平等交流、由你把关，再把清晰无歧义的规格交给下级模型（DeepSeek）执行。',
    '请保持只读（不要修改任何文件，不要调用 run_command / Bash，也不要直接读取当前工作区目录之外的文件，避免无头模式审批中断），结合下方 DSH 会话上下文与当前工作区内的只读文件读取，做出判断并**严格在第一行输出决策标签**：',
    '',
    forceExecute
      ? '- 用户已明确要求立即执行：第一行必须输出 `ACTION: EXECUTE`，随后直接输出给 DSH 的精确执行规格书。'
      : '- 如果你认为用户的想法存在明显漏洞/风险、有更优替代方案值得反驳、缺少关键决策信息需要提问，或用户本身是在跟你探讨/征求意见而非下达最终开工令：第一行输出 `ACTION: DISCUSS`，随后直接向用户坦诚反驳、分析利弊并提出 1~3 个具体问题（暂不派发给 DeepSeek）。',
    '- 如果用户意图清晰合理（或用户听取你的意见后已拍板/坚持原方案），可以直接开工：第一行输出 `ACTION: EXECUTE`，随后输出给 DSH 的精确中文执行规格书（写清目标、改动边界、关键文件/命令与验收标准；简单任务保持简短）。',
    isClusterActive
      ? '- 注：当前已开启多代理集群模式，输出 `ACTION: EXECUTE` 时可顺带建议合理的分工与复核要点。'
      : '',
    dshHistory ? `\n${dshHistory}` : '',
    '',
    isContinueAgreed
      ? '【用户指令】请把我们刚才讨论敲定的方案，整理成一份可直接交给 DSH 执行的精确规格书。'
      : `【用户原始发言】\n${raw}`,
  ]
    .filter((line) => line !== null && line !== undefined)
    .join('\n');
}

export function parseAgyGateDecision(text) {
  const raw = String(text || '').trim();
  const match = raw.match(/^\s*\*?\*?ACTION\*?\*?\s*[:：=]\s*\*?\*?(DISCUSS|EXECUTE)\*?\*?\s*(?:\r?\n|$)/i);
  if (!match) {
    return { action: 'execute', body: raw };
  }
  const action = match[1].toLowerCase() === 'discuss' ? 'discuss' : 'execute';
  const body = raw.slice(match[0].length).trim();
  return { action, body: body || raw };
}

export function formatTranslatedMessageForDsh(rawUserText, translatedBrief) {
  const parts = [];
  if (String(rawUserText || '').trim()) {
    parts.push('【用户原始发言】', String(rawUserText).trim(), '');
  }
  parts.push(
    '【Antigravity 外援大脑把关并转译的精确执行规格（请严格以此为准，禁止偏离或自行脑补）】',
    String(translatedBrief || '').trim()
  );
  return parts.join('\n');
}

export function formatDiscussMessageForDsh(rawUserText, discussText) {
  return [
    '【Antigravity 外援大脑暂停执行 · 需要先与用户讨论确认】',
    '重要规则：本轮所有执行与派发工具均已禁用。请将下方 Antigravity 对用户想法的评估、反驳意见与提问**完整、原样、清晰地转达给用户**（不要削弱反驳语气、不要擅自替用户做决定、不要假装已经执行），然后结束本轮等待用户回复。',
    '',
    `（用户原话：${String(rawUserText || '').trim().slice(0, 300)}）`,
    '',
    '--- Antigravity 回复正文 ---',
    String(discussText || '').trim(),
  ].join('\n');
}

function killProcessTree(child) {
  if (!child || child.killed) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      });
      return;
    }
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
}

// `agy acp --login` prints the link and then reads one authorization code from stdin.
export class AgyLoginManager {
  constructor(runner) {
    this.runner = runner;
    this.attempt = null;
  }

  _timeout(attempt, ms, message) {
    clearTimeout(attempt.timer);
    attempt.timer = setTimeout(() => this._stop(attempt, message), ms);
    attempt.timer.unref();
  }

  _stop(attempt, message) {
    if (attempt.phase === 'stopping') return;
    attempt.phase = 'stopping';
    clearTimeout(attempt.timer);
    attempt.pending?.reject(new Error(message));
    attempt.pending = null;
    killProcessTree(attempt.child);
  }

  async start(id) {
    if (this.attempt) throw new Error('已有 Antigravity 登录正在进行，请先完成或取消。');
    const child = this.runner.spawnFn(this.runner.getBinaryPath(), ['acp', '--login'], {
      env: this.runner.getProcessEnv(), windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
    });
    return new Promise((resolve, reject) => {
      const attempt = { id, child, phase: 'starting', pending: { resolve, reject }, timer: null };
      this.attempt = attempt;
      this._timeout(attempt, 12000, '获取 Antigravity 授权链接超时，请检查网络后重试。');
      let output = '';
      const readLink = (chunk) => {
        if (attempt.phase !== 'starting') return;
        output = (output + chunk).slice(-16384);
        if (!/paste[^\r\n]*authorization code/i.test(output)) return;
        const candidates = output.match(/https:\/\/accounts\.google\.com\/[^\s<>"\x1b]+/g) || [];
        for (const candidate of candidates) {
          let url;
          try { url = new URL(candidate); } catch { continue; }
          if (url.origin !== 'https://accounts.google.com' || url.username || url.password ||
              !/^\/o\/oauth2\/(?:v2\/)?auth$/.test(url.pathname)) continue;
          attempt.phase = 'waiting';
          attempt.pending = null;
          output = '';
          this._timeout(attempt, 5 * 60 * 1000, '授权已超时，请重新开始登录。');
          resolve(url.href);
          return;
        }
      };
      child.stdout.setEncoding('utf8').on('data', readLink);
      child.stderr.setEncoding('utf8').on('data', readLink);
      child.stdin.on('error', () => this._stop(attempt, '授权进程已退出，请重新开始登录。'));
      child.on('error', (error) => {
        this._stop(attempt, error?.code === 'ENOENT' ? '未找到 Antigravity CLI。' : '无法启动 Antigravity 授权。');
      });
      child.on('close', (code) => {
        clearTimeout(attempt.timer);
        if (this.attempt === attempt) this.attempt = null;
        if (attempt.phase === 'verifying' && code === 0) attempt.pending.resolve();
        else attempt.pending?.reject(new Error(attempt.phase === 'verifying'
          ? 'Antigravity 未接受授权码，请检查网络并重新获取授权码。'
          : 'Antigravity 未提供授权链接，请确认 CLI 支持 acp --login。'));
        attempt.pending = null;
        attempt.phase = 'stopping';
      });
    });
  }

  async submit(id, value) {
    const attempt = this.attempt;
    if (attempt?.id !== id || attempt.phase !== 'waiting') throw new Error('当前授权已结束，请重新开始登录。');
    const code = typeof value === 'string' ? value.trim() : '';
    if (!/^4\/[A-Za-z0-9._~/-]{8,2046}$/.test(code)) throw new Error('请粘贴 Google 网页显示的完整授权码。');
    await new Promise((resolve, reject) => {
      attempt.phase = 'verifying';
      attempt.pending = { resolve, reject };
      this._timeout(attempt, 30000, '验证超时，请检查网络后重新登录。');
      attempt.child.stdin.end(`${code}\n`);
    });
  }

  cancel(id) {
    if (this.attempt?.id === id) this._stop(this.attempt, '已取消 Antigravity 登录。');
  }

  dispose() {
    if (this.attempt) this.cancel(this.attempt.id);
  }
}

function execCapture(execFileFn, bin, args, timeoutMs, signal, env) {
  return new Promise((resolve, reject) => {
    let child = null;
    const onAbort = () => killProcessTree(child);
    if (signal) {
      if (signal.aborted) {
        reject(new Error('Aborted'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    child = execFileFn(
      bin,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024, env },
      (err, stdout, stderr) => {
        signal?.removeEventListener?.('abort', onAbort);
        if (err) {
          reject(Object.assign(err, { stdout: String(stdout || ''), stderr: String(stderr || '') }));
          return;
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      }
    );
  });
}

export class AgyHarnessRunner {
  constructor(options = {}) {
    this.customBinaryPath = options.binaryPath || '';
    this.proxy = String(options.proxy || '').trim();
    this.disableAutoUpdate = options.disableAutoUpdate === true;
    this.promptDir = options.promptDir || '';
    this.defaultMode = normalizeAgyMode(options.defaultMode, DEFAULT_AGY_MODE);
    this.defaultTimeoutSec = Number.isFinite(options.defaultTimeoutSec) ? options.defaultTimeoutSec : 600;
    this.spawnFn = options.spawnFn || spawn;
    this.execFileFn = options.execFileFn || execFile;
    this.activeRuns = new Map();
    this.cachedModels = [];
    this.cachedVersion = '';
    this.available = null;
    this.lastError = '';
    this.modelsFetchedAt = 0;
    this._refreshPromise = null;
    this._disposeController = new AbortController();
  }

  getBinaryPath() {
    return resolveAgyBinary(this.customBinaryPath);
  }

  getProcessEnv() {
    if (!this.proxy && !this.disableAutoUpdate) return undefined;
    const env = { ...process.env };
    for (const name of Object.keys(env)) {
      if ((this.proxy && /^https?_proxy$/i.test(name)) ||
          (this.disableAutoUpdate && /^agy_cli_disable_auto_update$/i.test(name))) delete env[name];
    }
    if (this.proxy) {
      env.HTTP_PROXY = this.proxy;
      env.HTTPS_PROXY = this.proxy;
    }
    if (this.disableAutoUpdate) env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
    return env;
  }

  getStatus() {
    const binaryPath = this.getBinaryPath();
    const binaryExists = binaryPath !== 'agy' ? existsSync(binaryPath) : this.available === true;
    return {
      available: this.available !== null ? this.available : binaryExists,
      binaryPath,
      version: this.cachedVersion || '',
      modelsCount: this.cachedModels.length,
      models: this.cachedModels,
      defaultMode: this.defaultMode,
      activeRuns: [...this.activeRuns.values()].map((r) => ({
        runKey: r.runKey,
        startedAt: r.startedAt,
        mode: r.mode,
        model: r.model || '',
        conversationId: r.conversationId || '',
      })),
      lastError: this.lastError || '',
    };
  }

  getCachedProvider() {
    const status = this.getStatus();
    if (!status.available && status.models.length === 0) return null;
    return {
      id: 'agy',
      displayName: 'Antigravity (agy CLI)',
      harness: 'agy',
      models: status.models,
    };
  }

  async refreshCatalog({ force = false } = {}) {
    const now = Date.now();
    if (!force && this.modelsFetchedAt && now - this.modelsFetchedAt < 60000 && this.cachedModels.length > 0) {
      return this.getCachedProvider();
    }
    if (this._refreshPromise) return this._refreshPromise;
    this._refreshPromise = (async () => {
      const bin = this.getBinaryPath();
      try {
        const sig = this._disposeController.signal;
        const env = this.getProcessEnv();
        const [verRes, modRes] = await Promise.all([
          execCapture(this.execFileFn, bin, ['--version'], 10000, sig, env).catch(() => ({ stdout: '' })),
          execCapture(this.execFileFn, bin, ['models'], 15000, sig, env),
        ]);
        this.cachedVersion = String(verRes.stdout || '').trim().split(/\r?\n/)[0] || '';
        this.cachedModels = parseAgyModelsOutput(modRes.stdout);
        this.available = true;
        this.lastError = '';
        this.modelsFetchedAt = Date.now();
        return this.getCachedProvider();
      } catch (err) {
        this.available = bin !== 'agy' ? existsSync(bin) : false;
        this.lastError = String(err?.stderr || err?.message || err).trim().slice(0, 240);
        this.modelsFetchedAt = Date.now();
        return this.getCachedProvider();
      } finally {
        this._refreshPromise = null;
      }
    })();
    return this._refreshPromise;
  }

  isRunning(runKey) {
    return this.activeRuns.has(String(runKey || ''));
  }

  cancel(runKey) {
    const key = String(runKey || '');
    const entry = this.activeRuns.get(key);
    if (!entry) return false;
    entry.cancelled = true;
    killProcessTree(entry.child);
    return true;
  }

  cancelAll() {
    try {
      this._disposeController.abort();
    } catch {
      // ignore
    }
    this._disposeController = new AbortController();
    for (const key of [...this.activeRuns.keys()]) {
      this.cancel(key);
    }
  }

  async runTurn({
    runKey = `agy-run-${randomUUID().slice(0, 8)}`,
    prompt,
    cwd = '',
    conversationId = '',
    mode = '',
    model = '',
    effort = '',
    addDirs = [],
    timeoutSec = null,
    signal = null,
  }) {
    const key = String(runKey);
    const rawPrompt = String(prompt || '').trim();
    if (!rawPrompt) {
      throw new Error('发送给 Antigravity 的 prompt 不能为空');
    }

    const bin = this.getBinaryPath();
    const effectiveMode = normalizeAgyMode(mode, this.defaultMode);
    const effectiveModel = String(model || '').trim();
    const effectiveEffort = mapEffortToAgy(effort);
    const effectiveTimeout = Number.isFinite(timeoutSec) && timeoutSec >= 0 ? Math.floor(timeoutSec) : this.defaultTimeoutSec;
    const effectiveCwd = cwd && existsSync(cwd) ? cwd : process.cwd();

    let tempPromptFile = '';
    let cliPrompt = rawPrompt;
    const extraDirs = Array.isArray(addDirs) ? addDirs.map((d) => String(d || '').trim()).filter(Boolean) : [];

    if (process.platform === 'win32' && rawPrompt.length > WINDOWS_PROMPT_ARG_LIMIT && this.promptDir) {
      mkdirSync(this.promptDir, { recursive: true });
      tempPromptFile = join(this.promptDir, `prompt-${randomUUID().slice(0, 8)}.md`);
      writeFileSync(tempPromptFile, rawPrompt, 'utf8');
      cliPrompt = `请先完整读取并严格执行任务文件 ${tempPromptFile} 中的全部要求，然后直接给出完整结果。`;
      if (!extraDirs.includes(this.promptDir)) extraDirs.push(this.promptDir);
    }

    const args = [
      '-p',
      cliPrompt,
      '--output-format',
      'json',
      '--mode',
      effectiveMode,
    ];
    if (conversationId) {
      args.push('--resume', String(conversationId).trim());
    }
    if (effectiveModel) {
      args.push('--model', effectiveModel);
    }
    if (effectiveEffort) {
      args.push('--effort', effectiveEffort);
    }
    for (const dir of extraDirs) {
      args.push('--add-dir', dir);
    }
    if (effectiveTimeout > 0) {
      args.push('--print-timeout', `${effectiveTimeout}s`);
    }

    const startedAt = performance.now();
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = this.spawnFn(bin, args, {
          cwd: effectiveCwd,
          env: this.getProcessEnv(),
          windowsHide: true,
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        if (tempPromptFile) {
          try { unlinkSync(tempPromptFile); } catch { /* ignore */ }
        }
        reject(new Error(`无法启动 Antigravity CLI (${bin}): ${err?.message || err}`));
        return;
      }

      const entry = {
        runKey: key,
        child,
        cancelled: false,
        startedAt: new Date().toISOString(),
        mode: effectiveMode,
        model: effectiveModel,
        conversationId: conversationId || '',
      };
      this.activeRuns.set(key, entry);

      let stdout = '';
      let stderr = '';
      child.stdout?.setEncoding?.('utf8');
      child.stderr?.setEncoding?.('utf8');
      child.stdout?.on('data', (chunk) => {
        stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk) => {
        stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      });

      const onAbort = () => {
        this.cancel(key);
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      const cleanup = () => {
        this.activeRuns.delete(key);
        signal?.removeEventListener?.('abort', onAbort);
        if (tempPromptFile) {
          try { unlinkSync(tempPromptFile); } catch { /* ignore */ }
        }
      };

      child.on('error', (err) => {
        cleanup();
        const msg = err?.code === 'ENOENT'
          ? `未找到 Antigravity CLI (${bin})，请先安装官方 agy CLI 并完成登录`
          : `Antigravity CLI 执行异常: ${err?.message || err}`;
        reject(new Error(msg));
      });

      child.on('close', (code, termSignal) => {
        cleanup();
        if (entry.cancelled) {
          reject(new Error('Antigravity 任务已中止'));
          return;
        }
        const parsed = parseAgyJsonOutput(stdout);
        const errCombined = `${stderr}\n${stdout}`.trim();
        if (parsed) {
          const parsedStatus = String(parsed.status || (code === 0 ? 'SUCCESS' : 'ERROR'));
          const responseText = typeof parsed.response === 'string' ? parsed.response.trim() : '';
          if (parsedStatus === 'SUCCESS' && responseText) {
            resolve({
              ok: true,
              conversationId: String(parsed.conversation_id || conversationId || ''),
              status: parsedStatus,
              response: responseText,
              durationSeconds: elapsedMilliseconds(startedAt) / 1000,
              numTurns: typeof parsed.num_turns === 'number' ? parsed.num_turns : null,
              usage: parsed.usage || null,
              mode: effectiveMode,
              model: effectiveModel || null,
            });
            return;
          }
          if (!responseText) {
            const convNote = parsed.conversation_id ? `（会话 ${String(parsed.conversation_id).slice(0, 8)}）` : '';
            const extraDetail = parsed.error || stderr.trim();
            const authError = describeAgyAuthError(extraDetail);
            if (authError) {
              reject(new Error(authError));
              return;
            }
            reject(
              new Error(
                `Antigravity 本轮未返回文本${convNote}（status=${parsedStatus}）。通常是因为无头模式（mode=${effectiveMode}）下触发了需要交互审批的操作（如运行终端命令或读取当前工作区之外的文件）而被自动中断。${
                  extraDetail ? ` 详情：${String(extraDetail).slice(0, 240)}` : ''
                }`
              )
            );
            return;
          }
        }

        const authError = describeAgyAuthError(errCombined);
        if (authError) {
          reject(new Error(authError));
          return;
        }

        if (code === 0 && stdout.trim()) {
          resolve({
            ok: true,
            conversationId: String(conversationId || ''),
            status: 'SUCCESS',
            response: stdout.trim(),
            durationSeconds: elapsedMilliseconds(startedAt) / 1000,
            numTurns: null,
            usage: null,
            mode: effectiveMode,
            model: effectiveModel || null,
          });
          return;
        }

        const detail = (parsed?.error || stderr || stdout || termSignal || `exit ${code}`).toString().trim().slice(0, 400);
        reject(new Error(`Antigravity CLI 返回错误 (code=${code ?? 'signal'}): ${detail}`));
      });
    });
  }
}

function describeStepType(stepType) {
  const s = String(stepType || '').toLowerCase();
  if (!s) return '处理中...';
  if (s.includes('response') || s.includes('assistant')) return '生成中...';
  if (s.includes('think') || s.includes('plan')) return '思考中...';
  if (s.includes('read') || s.includes('file') || s.includes('search') || s.includes('grep') || s.includes('find')) {
    return '检索文件中...';
  }
  if (s.includes('edit') || s.includes('write')) return '编辑文件中...';
  if (s.includes('tool') || s.includes('generic')) return '调用工具中...';
  return `${stepType}...`;
}

/**
 * Warm per-DSH-session persistent Antigravity streaming chat manager.
 * Uses `agy --input-format stream-json --output-format stream-json` so:
 * - Turn 2+ reuses the warm process with zero 4s cold startup overhead.
 * - Real-time `text_delta` and `step_update` events stream directly to the UI.
 * - Idle processes auto-dispose after `idleTimeoutMs` (default 10 min).
 */
export class AgyChatManager {
  constructor({ runner, store, idleTimeoutMs = 10 * 60 * 1000, onTurnComplete = null }) {
    this.runner = runner;
    this.store = store;
    this.idleTimeoutMs = idleTimeoutMs;
    this.onTurnComplete = onTurnComplete;
    this.sessions = new Map();
  }

  _ensure(sessionId) {
    const sid = String(sessionId || '').trim();
    if (!sid) throw new Error('会话 ID 不能为空');
    let state = this.sessions.get(sid);
    if (!state) {
      const saved = this.store.getSessionAgyConfig(sid);
      state = {
        sessionId: sid,
        status: 'idle', // idle | streaming | error
        currentStep: '',
        messages: restoreChatMessages(saved.chatMessages),
        child: null,
        childConfigKey: '',
        childConversationId: '',
        stdoutBuf: '',
        stderrBuf: '',
        activeTurn: null, // { assistantMsg, resolve, reject, aborted, startedAt, syncedTotalCount }
        idleTimer: null,
        listeners: new Set(),
      };
      this.sessions.set(sid, state);
    }
    return state;
  }

  _persistMessages(state) {
    const trimmed = state.messages.slice(-40).map((m) => ({
      id: m.id,
      role: m.role,
      text: String(m.text || ''),
      status: m.status || 'done',
      error: m.error || '',
      mode: m.mode || '',
      model: m.model || '',
      kind: m.kind || '',
      ...(m.inheritMode ? { inheritMode: m.inheritMode } : {}),
      ...(m.sourceSessionId ? { sourceSessionId: m.sourceSessionId } : {}),
      beforeTokens: Number(m.beforeTokens || 0),
      contextTokens: Number(m.contextTokens || 0),
      syncedDshCount: Number(m.syncedDshCount || 0),
      syncedDshChars: Number(m.syncedDshChars || 0),
      ...(Number.isFinite(m.syncedBeforeCount) ? { syncedBeforeCount: m.syncedBeforeCount } : {}),
      ...(Number.isFinite(m.syncedBeforeChars) ? { syncedBeforeChars: m.syncedBeforeChars } : {}),
      isAutoFeedback: Boolean(m.isAutoFeedback),
      dispatchedToDsh: m.dispatchedToDsh || null,
      durationSeconds: typeof m.durationSeconds === 'number' ? m.durationSeconds : null,
      ...(Number.isFinite(m.elapsedMs) ? { elapsedMs: m.elapsedMs } : {}),
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
    }));
    this.store.setSessionAgyConfig(state.sessionId, { chatMessages: trimmed });
  }

  _emit(state, event) {
    for (const fn of state.listeners) {
      try {
        fn(event);
      } catch {
        // ignore listener errors
      }
    }
  }

  subscribe(sessionId, listener) {
    const state = this._ensure(sessionId);
    state.listeners.add(listener);
    return () => state.listeners.delete(listener);
  }

  _clearIdleTimer(state) {
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
  }

  _scheduleIdleCleanup(state) {
    this._clearIdleTimer(state);
    if (!state.child || this.idleTimeoutMs <= 0) return;
    state.idleTimer = setTimeout(() => {
      if (state.status !== 'streaming') {
        this._killChild(state);
      }
    }, this.idleTimeoutMs);
    state.idleTimer.unref?.();
  }

  _killChild(state) {
    this._clearIdleTimer(state);
    if (state.child) {
      const child = state.child;
      state.child = null;
      state.childConfigKey = '';
      state.childConversationId = '';
      state.stdoutBuf = '';
      state.stderrBuf = '';
      try {
        child.stdin?.end?.();
      } catch {
        // ignore
      }
      if (this.runner.spawnFn !== spawn) {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      } else {
        killProcessTree(child);
      }
    }
  }

  getState(sessionId, { totalDshMessages = 0, forkContext = null, inheritCandidates = [] } = {}) {
    const sid = String(sessionId || '').trim();
    const saved = this.store.getSessionAgyConfig(sid);
    const live = sid ? this.sessions.get(sid) : null;
    const agyStatus = this.runner.getStatus();
    return {
      sessionId: sid,
      status: live?.status || 'idle',
      currentStep: live?.currentStep || '',
      warmProcessAlive: Boolean(live?.child),
      conversationId: saved.conversationId || '',
      inheritedFrom: saved.inheritedFrom || '',
      transferredTo: saved.transferredTo || '',
      forkOfferDismissed: Boolean(saved.forkOfferDismissed),
      forkContext: forkContext || null,
      inheritCandidates: Array.isArray(inheritCandidates) ? inheritCandidates : [],
      mode: saved.mode || 'accept-edits',
      model: saved.model || '',
      effort: saved.effort || '',
      autoTranslate: Boolean(saved.autoTranslate),
      autoDispatch: saved.autoDispatch !== undefined ? Boolean(saved.autoDispatch) : true,
      autoFeedback: saved.autoFeedback !== undefined ? Boolean(saved.autoFeedback) : true,
      maxAutoRounds: saved.maxAutoRounds === 0 ? 0 : saved.maxAutoRounds || 10,
      autoCompactTokens: saved.autoCompactTokens === 0 ? 0 : saved.autoCompactTokens || 180000,
      lastContextTokens: saved.lastContextTokens || 0,
      lastNumTurns: saved.lastNumTurns || 0,
      compactCount: saved.compactCount || 0,
      hasPendingHandover: Boolean(saved.pendingHandover),
      syncedMessageCount: saved.syncedMessageCount || 0,
      totalSyncedChars: saved.totalSyncedChars || 0,
      syncIncludeTools: Boolean(saved.syncIncludeTools),
      totalDshMessages,
      messages: live ? live.messages : restoreChatMessages(saved.chatMessages),
      agyStatus,
    };
  }

  _handleStreamLine(state, line) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      return;
    }
    if (!ev || typeof ev !== 'object') return;
    const turn = state.activeTurn;

    if (ev.event === 'init') {
      const cid = String(ev.conversation_id || '').trim();
      if (cid && !turn?.isCompacting) {
        state.childConversationId = cid;
        this.store.setSessionAgyConfig(state.sessionId, { conversationId: cid });
      }
      if (!turn?.isCompacting) state.currentStep = '思考中...';
      this._emit(state, {
        type: 'step', step: state.currentStep, conversationId: turn?.isCompacting ? turn.conversationId : cid,
      });
      return;
    }

    if (ev.event === 'step_update' && ev.step_update) {
      const su = ev.step_update;
      const cid = String(su.conversation_id || '').trim();
      if (turn?.isCompacting && su.step_type === 'checkpoint' && su.state === 'DONE' && cid === turn.conversationId) {
        turn.checkpointDone = true;
      }
      if (cid && !this.store.getSessionAgyConfig(state.sessionId).conversationId && !turn?.isCompacting) {
        this.store.setSessionAgyConfig(state.sessionId, { conversationId: cid });
      }
      if (su.usage && turn) {
        const stepTokens = extractContextTokens(su.usage);
        if (stepTokens > 0) turn.lastStepTokens = stepTokens;
      }
      if (typeof su.text_delta === 'string' && su.text_delta.length > 0 && turn) {
        turn.assistantMsg.text += su.text_delta;
        turn.assistantMsg.updatedAt = new Date().toISOString();
        state.currentStep = turn.isCompacting ? '生成交接单中...' : '生成中...';
        this._emit(state, {
          type: 'delta',
          messageId: turn.assistantMsg.id,
          delta: su.text_delta,
          step: state.currentStep,
        });
      } else if (su.step_type && su.step_type !== 'user_input' && turn) {
        const nextStep = turn.isCompacting ? '整理上下文交接单...' : describeStepType(su.step_type);
        if (nextStep !== state.currentStep) {
          state.currentStep = nextStep;
          this._emit(state, { type: 'step', step: nextStep });
        }
      }
      return;
    }

    if (ev.event === 'result' && ev.result && turn) {
      const res = ev.result;
      const cid = String(res.conversation_id || this.store.getSessionAgyConfig(state.sessionId).conversationId || '');
      const status = String(res.status || 'SUCCESS');
      const finalResp = String(res.response || '').trim() || String(turn.assistantMsg.text || '').trim();
      const observedTokens = turn.lastStepTokens || extractContextTokens(res.usage);

      state.activeTurn = null;
      state.currentStep = '';

      if (turn.isCompacting && status === 'SUCCESS' && turn.checkpointDone && cid === turn.conversationId) {
        const prevCfg = this.store.getSessionAgyConfig(state.sessionId);
        const compactCount = prevCfg.compactCount + 1;
        turn.assistantMsg.text = '';
        completeChatMessage(turn.assistantMsg, turn.startedAt);
        state.status = 'idle';
        // Checkpoint usage measures the compaction operation, not the next turn's context size.
        this.store.setSessionAgyConfig(state.sessionId, { lastContextTokens: 0, compactCount });
        this._persistMessages(state);
        this._scheduleIdleCleanup(state);
        this._emit(state, {
          type: 'done', compacted: true, message: { ...turn.assistantMsg }, conversationId: cid,
          lastContextTokens: 0, compactCount,
        });
        turn.resolve({
          ok: true, compacted: true, conversationId: cid, beforeTokens: turn.beforeTokens,
          compactCount, message: turn.assistantMsg,
        });
        return;
      }

      if (!turn.isCompacting && status === 'SUCCESS' && finalResp) {
        turn.assistantMsg.text = finalResp;
        completeChatMessage(turn.assistantMsg, turn.startedAt);
        state.status = 'idle';

        const prevCfg = this.store.getSessionAgyConfig(state.sessionId);
        const nextTotalSyncedChars = (prevCfg.totalSyncedChars || 0) + (turn.syncedChars || 0);
        const nextContextTokens = observedTokens > 0 ? observedTokens : prevCfg.lastContextTokens || 0;
        const nextNumTurns = typeof res.num_turns === 'number' ? res.num_turns : (prevCfg.lastNumTurns || 0) + 1;
        if (nextContextTokens > 0) turn.assistantMsg.contextTokens = nextContextTokens;
        const cfgPatch = {
          syncedMessageCount: turn.syncedTotalCount,
          totalSyncedChars: nextTotalSyncedChars,
          lastContextTokens: nextContextTokens,
          lastNumTurns: nextNumTurns,
          ...(turn.cwd ? { cwd: turn.cwd } : {}),
          ...(turn.dshFirstMsgKey ? { dshFirstMsgKey: turn.dshFirstMsgKey } : {}),
        };
        if (turn.consumedHandover) cfgPatch.pendingHandover = '';
        if (turn.nextProtocolKey) cfgPatch.protocolInjectedKey = turn.nextProtocolKey;
        if (cid) {
          state.childConversationId = cid;
          cfgPatch.conversationId = cid;
        }
        this.store.setSessionAgyConfig(state.sessionId, cfgPatch);
        if (cid) {
          this.store.recordAgySession({
            sessionId: state.sessionId,
            conversationId: cid,
            label: `chat:${state.sessionId.slice(-6)}`,
            cwd: turn.cwd,
            mode: turn.mode,
            model: turn.model,
            lastPrompt: turn.rawUserText,
            lastSummary: finalResp,
            numTurns: nextNumTurns,
          });
        }
        this._persistMessages(state);
        this._scheduleIdleCleanup(state);
        const finalizeEvent = (dispatchInfo = null) => {
          if (dispatchInfo) {
            turn.assistantMsg.dispatchedToDsh = dispatchInfo;
            this._persistMessages(state);
          }
          this._emit(state, {
            type: 'done',
            message: { ...turn.assistantMsg },
            conversationId: cid,
            syncedMessageCount: turn.syncedTotalCount,
            totalSyncedChars: nextTotalSyncedChars,
            lastContextTokens: nextContextTokens,
            lastNumTurns: nextNumTurns,
            hasPendingHandover: false,
            ...(dispatchInfo ? { dispatchedToDsh: dispatchInfo } : {}),
          });
          turn.resolve({ ok: true, message: turn.assistantMsg, conversationId: cid, dispatchedToDsh: dispatchInfo });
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
            .then((dispatchInfo) => finalizeEvent(dispatchInfo || null))
            .catch(() => finalizeEvent(null));
        } else {
          finalizeEvent(null);
        }
        return;
      }

      const noResult = turn.isCompacting
        ? '这次没有收到当前 Antigravity 会话的压缩检查点。'
        : `Antigravity 本轮未返回文本（status=${status}）。无头模式下若触发需审批的操作（如运行终端命令、或读取当前工作区之外的文件）会被宿主直接中断；请让 DSH 代为读取外部文件/执行命令，或切到 auto 模式后重试。`;
      const errMsg = res.error ? describeAgyAuthError(res.error) || `Antigravity 返回错误：${res.error}` : noResult;
      turn.assistantMsg.status = 'error';
      turn.assistantMsg.error = errMsg;
      if (!turn.assistantMsg.text) turn.assistantMsg.text = errMsg;
      turn.assistantMsg.updatedAt = new Date().toISOString();
      state.status = 'error';
      if (cid && !turn.isCompacting) this.store.setSessionAgyConfig(state.sessionId, { conversationId: cid });
      this._persistMessages(state);
      this._scheduleIdleCleanup(state);
      this._emit(state, { type: 'error', error: errMsg, message: { ...turn.assistantMsg } });
      turn.reject(new Error(errMsg));
    }
  }

  _spawnWarmChild(state, { cwd, mode, model, effort, conversationId }) {
    this._killChild(state);
    const bin = this.runner.getBinaryPath();
    const effectiveMode = normalizeAgyMode(mode, this.runner.defaultMode);
    const effectiveEffort = mapEffortToAgy(effort);
    const effectiveCwd = cwd && existsSync(cwd) ? cwd : process.cwd();

    const args = [
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--mode',
      effectiveMode,
    ];
    if (conversationId) args.push('--resume', conversationId);
    if (model) args.push('--model', model);
    if (effectiveEffort) args.push('--effort', effectiveEffort);

    const child = this.runner.spawnFn(bin, args, {
      cwd: effectiveCwd,
      env: this.runner.getProcessEnv(),
      windowsHide: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    state.child = child;
    state.childConfigKey = JSON.stringify({ cwd: effectiveCwd, mode: effectiveMode, model, effort: effectiveEffort });
    state.childConversationId = conversationId || '';
    state.stdoutBuf = '';
    state.stderrBuf = '';

    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');

    child.stdout?.on('data', (chunk) => {
      if (state.child !== child) return;
      state.stdoutBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const lines = state.stdoutBuf.split(/\r?\n/);
      state.stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        if (state.child !== child) break;
        if (line.trim()) this._handleStreamLine(state, line.trim());
      }
    });

    child.stderr?.on('data', (chunk) => {
      if (state.child !== child) return;
      state.stderrBuf = (state.stderrBuf + (typeof chunk === 'string' ? chunk : chunk.toString('utf8'))).slice(-2000);
    });

    child.on('error', (err) => {
      if (state.child !== child) return;
      state.child = null;
      const turn = state.activeTurn;
      if (turn) {
        state.activeTurn = null;
        state.status = 'error';
        state.currentStep = '';
        const msg = err?.code === 'ENOENT'
          ? `未找到 Antigravity CLI (${bin})`
          : `Antigravity 进程异常：${err?.message || err}`;
        turn.assistantMsg.status = 'error';
        turn.assistantMsg.error = msg;
        if (!turn.assistantMsg.text) turn.assistantMsg.text = msg;
        this._persistMessages(state);
        this._emit(state, { type: 'error', error: msg, message: { ...turn.assistantMsg } });
        turn.reject(new Error(msg));
      }
    });

    child.on('close', (code) => {
      if (state.child !== child) {
        // _killChild clears the slot immediately; preserve the active abort's close handling.
        const abortedTurn = state.activeTurn?.abortingChild === child ? state.activeTurn : null;
        if (abortedTurn) {
          state.activeTurn = null;
          state.currentStep = '';
          abortedTurn.assistantMsg.status = 'aborted';
          abortedTurn.assistantMsg.updatedAt = new Date().toISOString();
          state.status = 'idle';
          this._persistMessages(state);
          this._emit(state, { type: 'aborted', message: { ...abortedTurn.assistantMsg } });
          abortedTurn.resolve({ ok: false, aborted: true, message: abortedTurn.assistantMsg });
        }
        return;
      }
      if (state.stdoutBuf.trim()) {
        this._handleStreamLine(state, state.stdoutBuf.trim());
        state.stdoutBuf = '';
      }
      if (state.child === child) {
        state.child = null;
        state.childConfigKey = '';
        state.childConversationId = '';
      }
      const turn = state.activeTurn;
      if (turn) {
        state.activeTurn = null;
        state.currentStep = '';
        if (turn.aborted) {
          turn.assistantMsg.status = 'aborted';
          turn.assistantMsg.updatedAt = new Date().toISOString();
          state.status = 'idle';
          this._persistMessages(state);
          this._emit(state, { type: 'aborted', message: { ...turn.assistantMsg } });
          turn.resolve({ ok: false, aborted: true, message: turn.assistantMsg });
        } else {
          const detail = state.stderrBuf.trim().slice(0, 300) || `exit ${code}`;
          const msg = describeAgyAuthError(detail) || `Antigravity 进程提前退出 (${detail})`;
          turn.assistantMsg.status = 'error';
          turn.assistantMsg.error = msg;
          if (!turn.assistantMsg.text) turn.assistantMsg.text = msg;
          turn.assistantMsg.updatedAt = new Date().toISOString();
          state.status = 'error';
          this._persistMessages(state);
          this._emit(state, { type: 'error', error: msg, message: { ...turn.assistantMsg } });
          turn.reject(new Error(msg));
        }
      }
    });

    return child;
  }

  sendMessage({
    sessionId,
    text,
    displayText = '',
    cwd = '',
    mode = '',
    model = '',
    effort = '',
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
    if (state.activeTurn) throw new Error('Antigravity 正在回复上一条消息，请稍候或先点击停止');

    const cfg = this.store.getSessionAgyConfig(state.sessionId);
    const effectiveMode = normalizeAgyMode(mode || cfg.mode, this.runner.defaultMode);
    const effectiveModel = model !== undefined && model !== '' ? String(model).trim() : cfg.model || '';
    const effectiveEffort = effort || cfg.effort || '';
    const effectiveCwd = cwd && existsSync(cwd) ? cwd : process.cwd();
    const effectiveIncludeTools = includeTools !== undefined ? Boolean(includeTools) : Boolean(cfg.syncIncludeTools);
    const dshFirstMsgKey = computeDshSessionFingerprint(dshMessages) || cfg.dshFirstMsgKey || '';

    const prePatch = {};
    if (effectiveMode !== cfg.mode) prePatch.mode = effectiveMode;
    if (effectiveModel !== cfg.model) prePatch.model = effectiveModel;
    if (effectiveIncludeTools !== cfg.syncIncludeTools) prePatch.syncIncludeTools = effectiveIncludeTools;
    if (effectiveCwd && effectiveCwd !== cfg.cwd) prePatch.cwd = effectiveCwd;
    if (dshFirstMsgKey && dshFirstMsgKey !== cfg.dshFirstMsgKey) prePatch.dshFirstMsgKey = dshFirstMsgKey;
    if (Object.keys(prePatch).length > 0) {
      this.store.setSessionAgyConfig(state.sessionId, prePatch);
    }

    const hasPriorContext = Boolean(cfg.conversationId || cfg.pendingHandover || cfg.compactCount > 0);
    const rawStartIdx = hasPriorContext ? cfg.syncedMessageCount : 0;
    const startIdx = resolveCompactionSafeStartIndex(dshMessages, rawStartIdx).startIndex;
    const hist = syncDshHistory
      ? formatDshHistoryForAgy(dshMessages, { startIndex: startIdx, includeTools: effectiveIncludeTools })
      : { text: '', chars: 0, totalCount: dshMessages.length, includedCount: 0 };

    const pendingHandover = String(cfg.pendingHandover || '').trim();
    const isFirstTurn = !cfg.conversationId;
    const maxAutoRounds = cfg.maxAutoRounds === 0 ? 0 : cfg.maxAutoRounds || 10;
    const allowAutoDispatchThisTurn = cfg.autoDispatch && (maxAutoRounds === 0 || autoLoopCount < maxAutoRounds);
    const currentProtocolKey = `v2|${cfg.autoDispatch ? 'ad1' : 'ad0'}|${effectiveMode}|${effectiveCwd}`;
    const shouldInjectProtocol = isFirstTurn || cfg.protocolInjectedKey !== currentProtocolKey;

    let fullPrompt = '';
    if (preformattedPrompt) {
      const preParts = [];
      if (isFirstTurn) {
        preParts.push(
          '[协作约定] 你是用户在 DeepSeek Harness (DSH) 中的外援架构师、长期监工与平等思辨伙伴：鼓励独立判断，不要盲从。'
        );
      }
      if (pendingHandover && !preformattedPrompt.includes('[监工上下文交接单')) {
        preParts.push(
          `[监工上下文交接单（上一阶段对话已压缩释放上下文，请严格继承以下核心目标、红线约束与进展继续监工验收）]\n${pendingHandover}`
        );
      }
      const hint = headlessToolHint(effectiveMode, effectiveCwd);
      if (hint && shouldInjectProtocol) preParts.push(hint);
      preParts.push(preformattedPrompt);
      fullPrompt = preParts.filter(Boolean).join('\n\n');
    } else {
      fullPrompt = buildAgyDirectPrompt(rawUserText, {
        isFirstTurn,
        mode: effectiveMode,
        cwd: effectiveCwd,
        dshHistory: hist.text,
        handoverSummary: pendingHandover,
        totalDshMessages: hist.totalCount,
        autoDispatch: cfg.autoDispatch,
        allowAutoDispatchThisTurn,
        includeProtocol: shouldInjectProtocol,
        includeHeadlessHint: shouldInjectProtocol,
      });
    }

    const startedAt = performance.now();
    const now = new Date().toISOString();
    const userMsg = {
      id: `agy-u-${randomUUID().slice(0, 8)}`,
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
      id: `agy-a-${randomUUID().slice(0, 8)}`,
      role: 'assistant',
      text: '',
      status: 'streaming',
      error: '',
      mode: effectiveMode,
      model: effectiveModel,
      syncedDshCount: hist.includedCount,
      syncedDshChars: hist.chars || 0,
      dispatchedToDsh: null,
      durationSeconds: null,
      createdAt: now,
      updatedAt: now,
    };
    state.messages.push(userMsg, assistantMsg);
    state.status = 'streaming';
    state.currentStep = state.child ? '思考中...' : '启动 Antigravity...';
    this._clearIdleTimer(state);
    this._persistMessages(state);

    const wantedKey = JSON.stringify({
      cwd: effectiveCwd,
      mode: effectiveMode,
      model: effectiveModel,
      effort: mapEffortToAgy(effectiveEffort),
    });

    if (!state.child || state.childConfigKey !== wantedKey) {
      this._spawnWarmChild(state, {
        cwd: effectiveCwd,
        mode: effectiveMode,
        model: effectiveModel,
        effort: effectiveEffort,
        conversationId: cfg.conversationId || '',
      });
    }

    const deferred = Promise.withResolvers();
    state.activeTurn = {
      assistantMsg,
      rawUserText: displayText || rawUserText,
      cwd: effectiveCwd,
      mode: effectiveMode,
      model: effectiveModel,
      isAutoFeedback: Boolean(isAutoFeedback),
      isCompacting: false,
      consumedHandover: Boolean(pendingHandover),
      lastStepTokens: 0,
      autoLoopCount: Number(autoLoopCount || 0),
      syncedTotalCount: syncDshHistory ? hist.totalCount : cfg.syncedMessageCount,
      syncedChars: syncDshHistory ? hist.chars || 0 : 0,
      dshFirstMsgKey,
      nextProtocolKey: shouldInjectProtocol ? currentProtocolKey : '',
      aborted: false,
      startedAt,
      resolve: deferred.resolve,
      reject: deferred.reject,
    };

    this._emit(state, {
      type: 'start',
      userMessage: { ...userMsg },
      assistantMessage: { ...assistantMsg },
      step: state.currentStep,
    });

    try {
      state.child.stdin.write(`${JSON.stringify({ event: 'user', message: { content: fullPrompt } })}\n`);
    } catch (err) {
      this._killChild(state);
      state.activeTurn = null;
      state.status = 'error';
      state.currentStep = '';
      const msg = `写入 Antigravity 进程失败：${err?.message || err}`;
      assistantMsg.status = 'error';
      assistantMsg.error = msg;
      assistantMsg.text = msg;
      this._persistMessages(state);
      this._emit(state, { type: 'error', error: msg, message: { ...assistantMsg } });
      deferred.reject(new Error(msg));
    }

    return {
      userMessage: userMsg,
      assistantMessage: assistantMsg,
      promise: deferred.promise,
    };
  }

  compact(sessionId, { cwd = '', reason = 'manual' } = {}) {
    const state = this._ensure(sessionId);
    if (state.activeTurn) throw new Error('Antigravity 正在回复中，请等本轮完成后再压缩');
    const cfg = this.store.getSessionAgyConfig(state.sessionId);
    if (!cfg.conversationId) {
      throw new Error('当前还没有已建立的 Antigravity 对话上下文，无需压缩');
    }

    const effectiveMode = normalizeAgyMode(cfg.mode, this.runner.defaultMode);
    const effectiveModel = cfg.model || '';
    const effectiveEffort = cfg.effort || '';
    const effectiveCwd = cwd && existsSync(cwd) ? cwd : process.cwd();
    const beforeTokens = cfg.lastContextTokens || 0;

    const startedAt = performance.now();
    const now = new Date().toISOString();
    const assistantMsg = {
      id: `agy-c-${randomUUID().slice(0, 8)}`,
      role: 'assistant',
      kind: 'compact',
      beforeTokens,
      text: '',
      status: 'streaming',
      error: '',
      mode: effectiveMode,
      model: effectiveModel,
      syncedDshCount: 0,
      syncedDshChars: 0,
      dispatchedToDsh: null,
      durationSeconds: null,
      createdAt: now,
      updatedAt: now,
    };
    state.messages.push(assistantMsg);
    state.status = 'streaming';
    state.currentStep = reason === 'auto' ? '正在自动压缩上下文…' : '正在压缩上下文…';
    this._clearIdleTimer(state);
    this._persistMessages(state);

    const wantedKey = JSON.stringify({
      cwd: effectiveCwd,
      mode: effectiveMode,
      model: effectiveModel,
      effort: mapEffortToAgy(effectiveEffort),
    });
    if (!state.child || state.childConfigKey !== wantedKey || state.childConversationId !== cfg.conversationId) {
      this._spawnWarmChild(state, {
        cwd: effectiveCwd,
        mode: effectiveMode,
        model: effectiveModel,
        effort: effectiveEffort,
        conversationId: cfg.conversationId,
      });
    }

    const deferred = Promise.withResolvers();
    state.activeTurn = {
      assistantMsg,
      rawUserText: '[上下文压缩]',
      cwd: effectiveCwd,
      mode: effectiveMode,
      model: effectiveModel,
      isAutoFeedback: false,
      isCompacting: true,
      beforeTokens,
      conversationId: cfg.conversationId,
      checkpointDone: false,
      consumedHandover: false,
      lastStepTokens: 0,
      autoLoopCount: 0,
      syncedTotalCount: cfg.syncedMessageCount,
      syncedChars: 0,
      nextProtocolKey: '',
      aborted: false,
      startedAt,
      resolve: deferred.resolve,
      reject: deferred.reject,
    };

    this._emit(state, {
      type: 'start',
      assistantMessage: { ...assistantMsg },
      step: state.currentStep,
    });

    try {
      state.child.stdin.write(`${JSON.stringify({ event: 'user', message: { content: '/compact' } })}\n`);
    } catch (err) {
      this._killChild(state);
      state.activeTurn = null;
      state.status = 'error';
      state.currentStep = '';
      const msg = `压缩上下文失败：${err?.message || err}`;
      assistantMsg.status = 'error';
      assistantMsg.error = msg;
      assistantMsg.text = msg;
      this._persistMessages(state);
      this._emit(state, { type: 'error', error: msg, message: { ...assistantMsg } });
      deferred.reject(new Error(msg));
    }

    return {
      assistantMessage: assistantMsg,
      promise: deferred.promise,
    };
  }

  rewind(sessionId, { turns = 1, toMessageId = '', dshMessages = [] } = {}) {
    const state = this._ensure(sessionId);
    if (state.activeTurn) {
      throw new Error('Antigravity 正在回复中，请先点击「停止」后再回退');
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
    const cfg = this.store.getSessionAgyConfig(state.sessionId);

    // Compute exact rolled-back DSH sync cursor and synced char total
    let nextSyncedCount;
    if (Number.isFinite(firstRemovedUser?.syncedBeforeCount)) {
      nextSyncedCount = Math.max(0, Math.floor(firstRemovedUser.syncedBeforeCount));
    } else {
      const hasRemainingUserOrInherit = remaining.some((m) => m?.role === 'user' || m?.kind === 'inherit');
      if (!hasRemainingUserOrInherit) {
        nextSyncedCount = 0;
      } else {
        const removedSynced = removed
          .filter((m) => m?.role === 'user')
          .reduce((acc, m) => acc + Number(m.syncedDshCount || 0), 0);
        nextSyncedCount = Math.max(0, (cfg.syncedMessageCount || 0) - removedSynced);
      }
    }

    let nextTotalSyncedChars;
    if (Number.isFinite(firstRemovedUser?.syncedBeforeChars)) {
      nextTotalSyncedChars = Math.max(0, Math.floor(firstRemovedUser.syncedBeforeChars));
    } else if (remaining.length === 0) {
      nextTotalSyncedChars = 0;
    } else {
      const removedChars = removed
        .filter((m) => m?.role === 'user')
        .reduce((acc, m) => acc + Number(m.syncedDshChars || 0), 0);
      nextTotalSyncedChars = Math.max(0, (cfg.totalSyncedChars || 0) - removedChars);
    }

    // Kill the existing warm child so the rewound turns are completely discarded.
    this._killChild(state);

    // Build a clean handover strictly from messages retained BEFORE the cut point.
    const handoverSummary = buildAgyRewindHandover({
      remainingMessages: remaining,
      dshMessages,
      syncedMessageCount: nextSyncedCount,
    });

    state.messages = remaining;
    state.status = 'idle';
    state.currentStep = '';

    this.store.setSessionAgyConfig(state.sessionId, {
      conversationId: '',
      preserveSync: true,
      syncedMessageCount: nextSyncedCount,
      totalSyncedChars: nextTotalSyncedChars,
      lastContextTokens: 0,
      lastNumTurns: 0,
      compactCount: 0,
      pendingHandover: handoverSummary,
      protocolInjectedKey: '',
      chatMessages: remaining,
    });

    const restoredDraft = firstRemovedUser?.isAutoFeedback ? '' : String(firstRemovedUser?.text || '');
    const totalDshMessages = Array.isArray(dshMessages) ? dshMessages.length : 0;
    this._emit(state, {
      type: 'state',
      chat: this.getState(state.sessionId, { totalDshMessages }),
    });

    return {
      ok: true,
      removedCount: removed.length,
      restoredDraft,
      wasAutoFeedback: Boolean(firstRemovedUser?.isAutoFeedback),
      rebuiltFresh: true,
      hasPendingHandover: Boolean(handoverSummary),
      syncedMessageCount: nextSyncedCount,
    };
  }

  abort(sessionId) {
    const state = this.sessions.get(String(sessionId || ''));
    if (!state || !state.activeTurn) return false;
    if (state.activeTurn.aborted) return true;
    state.activeTurn.aborted = true;
    state.activeTurn.abortingChild = state.child;
    this._killChild(state);
    return true;
  }

  adoptFromSession({
    fromSessionId,
    toSessionId,
    currentDshMessageCount = null,
    cwd = '',
    dshFirstMsgKey = '',
  }) {
    const fromSid = String(fromSessionId || '').trim();
    const toSid = String(toSessionId || '').trim();
    const fromLive = fromSid ? this.sessions.get(fromSid) : null;
    const toLive = toSid ? this.sessions.get(toSid) : null;
    if (fromLive?.activeTurn) {
      throw new Error('原会话的 Antigravity 正在回复中，请等本轮完成后再接管，或改用「带摘要独立新开」');
    }
    if (toLive?.activeTurn) {
      throw new Error('当前会话的 Antigravity 正在回复中，无法执行继承');
    }
    if (fromLive) this._killChild(fromLive);
    if (toLive) this._killChild(toLive);

    const { from, to } = this.store.adoptSessionAgyConfig({
      fromSessionId: fromSid,
      toSessionId: toSid,
      currentDshMessageCount,
      cwd,
      dshFirstMsgKey,
    });

    if (fromLive) {
      fromLive.messages = restoreChatMessages(from.chatMessages);
      fromLive.status = 'idle';
      fromLive.currentStep = '';
      this._emit(fromLive, { type: 'state', chat: this.getState(fromSid) });
    }
    const targetState = this._ensure(toSid);
    targetState.messages = restoreChatMessages(to.chatMessages);
    targetState.status = 'idle';
    targetState.currentStep = '';
    this._emit(targetState, {
      type: 'state',
      chat: this.getState(toSid, {
        totalDshMessages: Number.isFinite(currentDshMessageCount) ? currentDshMessageCount : 0,
      }),
    });

    return {
      ok: true,
      mode: 'adopt',
      fromSessionId: fromSid,
      toSessionId: toSid,
      conversationId: to.conversationId,
      syncedMessageCount: to.syncedMessageCount,
    };
  }

  branchFromSession({
    fromSessionId,
    toSessionId,
    currentDshMessageCount = null,
    cwd = '',
    dshFirstMsgKey = '',
    dshMessages = [],
  }) {
    const fromSid = String(fromSessionId || '').trim();
    const toSid = String(toSessionId || '').trim();
    const toLive = toSid ? this.sessions.get(toSid) : null;
    if (toLive?.activeTurn) {
      throw new Error('当前会话的 Antigravity 正在回复中，无法执行继承');
    }
    if (toLive) this._killChild(toLive);

    const sourceConfig = this.store.getSessionAgyConfig(fromSid);
    const handoverSummary = buildAgyForkHandover({
      sourceSessionId: fromSid,
      sourceConfig,
      dshMessages,
    });
    const { to } = this.store.branchSessionAgyConfig({
      fromSessionId: fromSid,
      toSessionId: toSid,
      handoverSummary,
      currentDshMessageCount,
      cwd,
      dshFirstMsgKey,
    });

    const targetState = this._ensure(toSid);
    targetState.messages = restoreChatMessages(to.chatMessages);
    targetState.status = 'idle';
    targetState.currentStep = '';
    this._emit(targetState, {
      type: 'state',
      chat: this.getState(toSid, {
        totalDshMessages: Number.isFinite(currentDshMessageCount) ? currentDshMessageCount : 0,
      }),
    });

    return {
      ok: true,
      mode: 'branch',
      fromSessionId: fromSid,
      toSessionId: toSid,
      syncedMessageCount: to.syncedMessageCount,
      handoverSummary,
    };
  }

  reset(sessionId) {
    const sid = String(sessionId || '').trim();
    const state = this.sessions.get(sid);
    if (state) {
      if (state.activeTurn) state.activeTurn.aborted = true;
      this._killChild(state);
      state.messages = [];
      state.status = 'idle';
      state.currentStep = '';
      state.activeTurn = null;
      this._emit(state, { type: 'reset' });
    }
    if (sid) {
      this.store.setSessionAgyConfig(sid, {
        conversationId: '',
        inheritedFrom: '',
        transferredTo: '',
        syncedMessageCount: 0,
        totalSyncedChars: 0,
        lastContextTokens: 0,
        lastNumTurns: 0,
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
      if (!this.abort(state.sessionId)) this._killChild(state);
    }
    this.sessions.clear();
  }
}
