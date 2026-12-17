#!/usr/bin/env node
/**
 * Reactive wakeup watcher for a bound DeepSeek Harness (DSH) session.
 *
 * Launch as a background task in Antigravity (e.g. `node bin/dsh-watch.js --session <sid> --after <n>`).
 * Uses zero LLM tokens and negligible CPU while waiting on the local 127.0.0.1 bridge.
 * Exits immediately when the bound DSH session finishes a turn (either from an Antigravity directive
 * or when the user chats directly in DSH) or when a split cluster Plan emits a notice, printing the
 * compact incremental summary so Antigravity wakes up automatically with full context.
 */
import { callBridgeRpc } from '../lib/mcp-client.js';

function parseArgs(argv) {
  const out = {
    sessionId: '',
    cwd: '',
    afterIndex: undefined,
    lastNoticeId: '',
    timeoutSec: 1800,
    includeTools: false,
    maxChars: undefined,
    homeDir: '',
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if ((arg === '--session' || arg === '-s') && argv[i + 1]) {
      out.sessionId = argv[++i];
    } else if ((arg === '--cwd' || arg === '-c') && argv[i + 1]) {
      out.cwd = argv[++i];
    } else if ((arg === '--after' || arg === '-a') && argv[i + 1] !== undefined) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n)) out.afterIndex = Math.max(0, Math.floor(n));
    } else if (arg === '--notice' && argv[i + 1]) {
      out.lastNoticeId = argv[++i];
    } else if ((arg === '--timeout' || arg === '-t') && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) out.timeoutSec = Math.min(7200, n);
    } else if (arg === '--tools') {
      out.includeTools = true;
    } else if (arg === '--max-chars' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) out.maxChars = Math.floor(n);
    } else if (arg === '--home' && argv[i + 1]) {
      out.homeDir = argv[++i];
    } else if (arg === '--json') {
      out.json = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: node bin/dsh-watch.js [--session <sessionId> | --cwd <dir>] [--after <index>] [--notice <id>] [--timeout <sec>] [--tools] [--json]',
          'Waits silently on the local DSH MCP bridge until the bound session completes a turn, then prints the compact incremental diff and exits 0.',
        ].join('\n')
      );
      process.exit(0);
    }
  }
  return out;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const waitForNewActivity = opts.afterIndex === undefined;
  const result = await callBridgeRpc(
    'wait_turn',
    {
      sessionId: opts.sessionId,
      cwd: opts.cwd,
      afterIndex: opts.afterIndex,
      lastNoticeId: opts.lastNoticeId,
      timeoutSec: opts.timeoutSec,
      includeTools: opts.includeTools,
      maxChars: opts.maxChars,
      waitForNewActivity,
    },
    {
      homeDir: opts.homeDir,
      timeoutMs: (opts.timeoutSec + 30) * 1000,
    }
  );

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  const lines = [
    `[DSH WATCH WAKEUP]`,
    `SESSION_ID=${result.sessionId}`,
    `TITLE=${result.title || ''}`,
    `STATUS=${result.status}`,
    `REASON=${result.reason}`,
    `TIMED_OUT=${result.timedOut ? 'true' : 'false'}`,
    `COMPACTED=${result.compacted ? 'true' : 'false'}`,
    ...(Number.isFinite(result.requestedAfterIndex) ? [`REQUESTED_AFTER=${result.requestedAfterIndex}`] : []),
    `BASELINE_INDEX=${result.baselineIndex}`,
    `NEXT_INDEX=${result.nextIndex}`,
  ];
  if (result.compacted) {
    lines.push(
      '',
      `[提示] DSH 会话已触发内部上下文压缩（原游标 ${result.requestedAfterIndex ?? result.baselineIndex} -> 当前总消息 ${result.nextIndex}），已自动重置游标并读取压缩后的最新输出；后续请改用 --after ${result.nextIndex}。`
    );
  }
  if (result.notice) {
    lines.push('', `[集群 Plan 通知 · ${result.notice.kind}]`, result.notice.text);
  }
  if (result.text) {
    lines.push('', '[DSH 本轮增量输出]', result.text);
  } else if (!result.notice) {
    lines.push('', '（未检测到新的文本回复）');
  }
  console.log(lines.join('\n'));
}

main().catch((err) => {
  console.error(`[dsh-watch error] ${err?.message || err}`);
  process.exit(1);
});
