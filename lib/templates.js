/**
 * Built-in and custom cluster architecture templates.
 *
 * Supports:
 * - topology: 'split' (Main <-> async Plan) | 'unified' (Main+Plan combined)
 * - requireReview: enforce at least one passed reviewer node before final completion
 * - maxConcurrent: cap simultaneous running subagents
 * - maxTotalNodes: cap total spawned subagents per cluster
 */

export const BUILTIN_TEMPLATES = {
  'async-standard': {
    id: 'async-standard',
    name: '异步标准（Main / Plan 分离）',
    description: '前台 Main 绝不阻塞，后台 Plan 独立调度；普通 Worker 禁派生，Reviewer/Archivist 可控递归。',
    builtin: true,
    topology: 'split',
    requireReview: false,
    maxConcurrent: 3,
    maxTotalNodes: 24,
    globalMaxDepth: 4,
    mainModelFollowsSession: true,
  },
  'async-strict-review': {
    id: 'async-strict-review',
    name: '严格复核（强制 Reviewer 验收）',
    description: 'Main / Plan 异步分离 + 强制复核门禁：未通过 Reviewer 节点验收前禁止宣告最终完工。',
    builtin: true,
    topology: 'split',
    requireReview: true,
    maxConcurrent: 3,
    maxTotalNodes: 24,
    globalMaxDepth: 4,
    mainModelFollowsSession: true,
  },
  'unified-direct': {
    id: 'unified-direct',
    name: '合体直连（Main + Plan 不分开）',
    description: '当前会话直接兼任 Plan，少一跳通信延迟，同时保留角色权限树、模型范围、防污染与代理树面板。',
    builtin: true,
    topology: 'unified',
    requireReview: false,
    maxConcurrent: 3,
    maxTotalNodes: 20,
    globalMaxDepth: 4,
    mainModelFollowsSession: true,
  },
  'redteam-async': {
    id: 'redteam-async',
    name: '红队异步（兼容 redteam 演练台）',
    description: 'Main 保留红队只读查询与前台汇报，后台 Plan 继承靶标绑定与并发槽位（≤3）调度执行角色。',
    builtin: true,
    topology: 'split',
    requireReview: false,
    maxConcurrent: 3,
    maxTotalNodes: 30,
    globalMaxDepth: 4,
    mainModelFollowsSession: true,
  },
};

export function cloneBuiltinTemplates() {
  const out = {};
  for (const [id, tpl] of Object.entries(BUILTIN_TEMPLATES)) {
    out[id] = { ...tpl };
  }
  return out;
}

export function normalizeTemplate(input, fallbackId = 'custom') {
  const id = String(input?.id || fallbackId).trim() || fallbackId;
  const topology = input?.topology === 'unified' ? 'unified' : 'split';
  const maxConcurrent = Math.max(1, Math.min(20, Number(input?.maxConcurrent) || 3));
  const maxTotalNodes = Math.max(1, Math.min(200, Number(input?.maxTotalNodes) || 24));
  const globalMaxDepth = Math.max(1, Math.min(8, Number(input?.globalMaxDepth) || 4));
  return {
    id,
    name: String(input?.name || id),
    description: String(input?.description || ''),
    builtin: Boolean(input?.builtin),
    topology,
    requireReview: Boolean(input?.requireReview),
    maxConcurrent,
    maxTotalNodes,
    globalMaxDepth,
    mainModelFollowsSession: input?.mainModelFollowsSession !== false,
  };
}
