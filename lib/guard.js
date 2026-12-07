/**
 * Runtime tool guardrails & anti-pollution sanitizer (v0.2).
 */

const NATIVE_SPAWN_TOOLS = new Set([
  'subagent',
  'subagent_fork',
  'subagent_codex',
  'subagent_claude_code',
  'workflow',
  'ralph',
  'send_message',
  'interrupt_agent',
  'wait_agent',
  'revive_session',
]);

const MAIN_COORDINATION_TOOLS = new Set(['ask_user_question']);
const PLAN_INSPECTION_TOOLS = new Set([
  'ask_user_question',
  'glob',
  'grep',
  'read',
  'read_image',
  'working_directory',
  'web_fetch',
  'web_search',
]);

const REFUSAL_PATTERNS = [
  /content_filter/i,
  /safety\s+polic(y|ies)/i,
  /violates?\s+(our\s+)?(usage|content|safety)\s+polic(y|ies)/i,
  /i\s+(cannot|can't|am\s+unable\s+to)\s+(assist|help|comply|fulfill)\s+with\s+that/i,
  /抱歉[，,]?\s*我(无法|不能)(协助|帮助|提供|满足|处理)/,
  /根据相关(法律法规|安全规范|内容政策)/,
  /触发了?(内容|安全)(审核|审查|风控)/,
];

export function evaluateToolPermission({ role, roleSpec, toolName, topology = 'split' }) {
  const name = String(toolName || '').trim();
  if (!name || !role) return { allowed: true };

  const isUnifiedMain = topology === 'unified' && role === 'main';

  if (name.startsWith('cluster_')) {
    if (isUnifiedMain) {
      const unifiedAllowed = new Set([
        'cluster_status',
        'cluster_spawn',
        'cluster_reuse',
        'cluster_node_control',
        'cluster_checkpoint',
        'cluster_lesson_search',
        'cluster_signal',
      ]);
      if (!unifiedAllowed.has(name)) {
        return { allowed: false, reason: `合体模式下 Main+Plan 禁止调用 ${name}` };
      }
      return { allowed: true };
    }

    if (role === 'main') {
      const mainAllowed = new Set(['cluster_send_plan', 'cluster_status', 'cluster_signal']);
      if (!mainAllowed.has(name)) {
        return {
          allowed: false,
          reason: `Main 角色禁止调用 ${name}（仅允许 cluster_send_plan / cluster_status / cluster_signal）`,
        };
      }
      return { allowed: true };
    }

    if (role === 'plan') {
      const planAllowed = new Set([
        'cluster_inbox_pull',
        'cluster_spawn',
        'cluster_reuse',
        'cluster_node_control',
        'cluster_checkpoint',
        'cluster_status',
        'cluster_notify_main',
        'cluster_lesson_search',
      ]);
      if (!planAllowed.has(name)) {
        return { allowed: false, reason: `Plan 角色禁止调用 ${name}` };
      }
      return { allowed: true };
    }

    // Worker or Special subagent
    if (name === 'cluster_spawn' || name === 'cluster_reuse' || name === 'cluster_node_control') {
      if (!roleSpec?.canSpawn) {
        return {
          allowed: false,
          reason: `角色 ${role} 为叶子节点，禁止调用 ${name} 派生或控制下级子代理`,
        };
      }
      return { allowed: true };
    }
    if (name === 'cluster_report' || name === 'cluster_status' || name === 'cluster_lesson_search') {
      return { allowed: true };
    }
    return { allowed: false, reason: `子代理角色 ${role} 禁止调用 ${name}` };
  }

  // Block raw native subagent tools so every spawn passes through cluster_spawn (enforcing limits & policies)
  if (NATIVE_SPAWN_TOOLS.has(name)) {
    if (role === 'main' && !isUnifiedMain) {
      return {
        allowed: false,
        reason: '集群模式下 Main 禁止直接调用阻塞式原生 subagent，请使用非阻塞的 cluster_send_plan',
      };
    }
    if (!roleSpec?.allowNativeSubagent) {
      return {
        allowed: false,
        reason:
          roleSpec?.canSpawn || isUnifiedMain
            ? `集群模式下请统一使用 cluster_spawn / cluster_reuse（受并发上限、模型范围与防污染保护），禁止直接调用原生 ${name}`
            : `角色 ${role} 为叶子节点，物理禁止调用 ${name} 派生子代理`,
      };
    }
  }

  if (role === 'main' && !isUnifiedMain && !roleSpec?.allowExecutionTools && !MAIN_COORDINATION_TOOLS.has(name)) {
    return {
      allowed: false,
      reason: `集群模式下 Main 只负责对接用户与状态查询，禁止直接调用执行工具 ${name}；请通过 cluster_send_plan 交给后台 Plan`,
    };
  }
  if (role === 'plan' && !roleSpec?.allowExecutionTools && !PLAN_INSPECTION_TOOLS.has(name)) {
    return { allowed: false, reason: `Plan 负责规划和派发，请使用 cluster_spawn 或 cluster_reuse 将执行任务交给子代理（${name}）` };
  }

  return { allowed: true };
}

export function isContaminatedText(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  return s.length < 1200 && REFUSAL_PATTERNS.some((re) => re.test(s));
}

export function sanitizeSubagentReport({
  rawText = '',
  error = null,
  artifacts = [],
  lessons = [],
  maxSummaryChars = 1600,
}) {
  const errMsg = error ? String(error?.message || error) : '';
  const text = String(rawText || '').trim();

  const hitRefusal =
    REFUSAL_PATTERNS.some((re) => re.test(errMsg)) || isContaminatedText(text);

  if (hitRefusal) {
    return {
      status: 'blocked_by_model',
      contaminated: true,
      summary:
        '子代理触发模型安全审查/拒答，原始文本已隔离拦截，未向父级透传。建议更换该角色模型或改写任务表述后重派。',
      artifacts: [],
      lessons: [],
      errorReason: 'model_policy_block',
    };
  }

  if (errMsg) {
    const cleanErr = errMsg.replace(/\s+/g, ' ').slice(0, 300);
    return {
      status: 'failed',
      contaminated: false,
      summary: `子代理执行失败（${cleanErr}）。原始堆栈已隔离，可在右侧栏查看详情或重派。`,
      artifacts: Array.isArray(artifacts) ? artifacts.slice(0, 20) : [],
      lessons: [],
      errorReason: cleanErr,
    };
  }

  const trimmed =
    text.length > maxSummaryChars
      ? `${text.slice(0, maxSummaryChars)}\n...[已截断 ${text.length - maxSummaryChars} 字符以防上下文污染]`
      : text;

  const cleanLessons = (Array.isArray(lessons) ? lessons : [])
    .slice(0, 3)
    .map((item) => {
      if (typeof item === 'string') return { text: item.trim(), tags: [], visibility: 'plan_only' };
      if (!item || typeof item !== 'object') return null;
      return {
        text: String(item.text || '').trim(),
        tags: Array.isArray(item.tags) ? item.tags : [],
        visibility: item.visibility || 'plan_only',
        roles: Array.isArray(item.roles) ? item.roles : [],
      };
    })
    .filter((l) => l && l.text && !isContaminatedText(l.text));

  return {
    status: 'done',
    contaminated: false,
    summary: trimmed || '（子代理未返回文本摘要）',
    artifacts: Array.isArray(artifacts) ? artifacts.slice(0, 20) : [],
    lessons: cleanLessons,
    errorReason: '',
  };
}
