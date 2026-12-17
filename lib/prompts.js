/**
 * Cache-friendly STATIC system prompt sections per role.
 *
 * CRITICAL INVARIANT (Prompt Cache / KV Cache):
 * Never interpolate dynamic notices, inbox counts, lessons, or mutable node states
 * into the system prompt! Keeping the system prompt prefix 100% static guarantees
 * maximum KV-cache hits across turns and reused subagent sessions.
 * Dynamic data is always delivered via tool results or user messages.
 */

import { evaluateToolPermission } from './guard.js';

const DEFAULT_CODING_PERSONA_RE = /^You are a coding agent powered by the \{\{model\}\} model\.?$/i;

/**
 * DSH core built-in prompt sections mapped to the tool(s) that justify them.
 * Third-party plugin sections are intentionally NEVER listed or touched here.
 */
const BUILTIN_SECTION_TOOLS = {
  'tool:bash': ['bash'],
  'tool:pwsh': ['pwsh'],
  'tool:read': ['read'],
  'tool:write': ['write'],
  'tool:edit': ['edit'],
  'tool:apply_patch': ['apply_patch'],
  'tool:glob': ['glob'],
  'tool:grep': ['grep'],
  'tool:jobs': ['job_output', 'job_list', 'job_kill'],
  'tool:pty': ['terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close', 'terminal_list'],
  'tool:pty-panel': ['user_terminal_list', 'user_terminal_read'],
  'tool:web_search': ['web_search'],
  'tool:web_fetch': ['web_fetch'],
  'tool:goal': ['get_goal', 'create_goal', 'update_goal'],
  'tool:schedule': ['schedule_create', 'schedule_edit', 'schedule_delete', 'schedule_list'],
  'tool:session-query': ['session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read'],
  'tool:ralph': ['ralph'],
  'tool:workflow': ['workflow'],
  'tool:subagent': ['subagent'],
  'tool:subagent_fork': ['subagent_fork'],
  'tool:subagent_codex': ['subagent_codex'],
  'tool:subagent_claude_code': ['subagent_claude_code'],
  'team:policy': ['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update'],
  'context:file-reference': ['read'],
  'ui:deliverable-file-references': ['present'],
};

const BUILTIN_CONTEXT_TOOLS = {
  'tool:subagent': ['subagent'],
  'tool:subagent_fork': ['subagent_fork'],
  'tool:subagent_codex': ['subagent_codex'],
  'tool:subagent_claude_code': ['subagent_claude_code'],
  'sandbox:policy': ['bash', 'pwsh', 'write', 'edit', 'apply_patch'],
  'approval:policy': ['bash', 'pwsh', 'write', 'edit', 'apply_patch'],
};

const BUILTIN_DSH_TOOL_NAMES = new Set([
  'bash',
  'pwsh',
  'read',
  'write',
  'edit',
  'apply_patch',
  'glob',
  'grep',
  'read_image',
  'job_output',
  'job_list',
  'job_kill',
  'terminal_open',
  'terminal_send',
  'terminal_read',
  'terminal_signal',
  'terminal_close',
  'terminal_list',
  'user_terminal_list',
  'user_terminal_read',
  'web_search',
  'web_fetch',
  'get_goal',
  'create_goal',
  'update_goal',
  'schedule_create',
  'schedule_edit',
  'schedule_delete',
  'schedule_list',
  'session_search',
  'session_event_search',
  'session_trace',
  'session_event_trace',
  'session_event_read',
  'ralph',
  'workflow',
  'subagent',
  'subagent_fork',
  'subagent_codex',
  'subagent_claude_code',
  'list_subagent_models',
  'list_agents',
  'wait_agent',
  'send_message',
  'interrupt_agent',
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
  'ask_user_question',
  'enter_plan_mode',
  'exit_plan_mode',
  'skill',
  'todo_write',
  'present',
  'run_code',
]);

/**
 * Group non-builtin, non-cluster plugin tool names into deterministic prefix tokens
 * (e.g. browser_*, codex_link_*, redteam_*) so Plan knows what extensions Workers have
 * without hardcoding any third-party plugin or exposing their schemas to Plan.
 */
export function summarizeExtensionToolGroups(toolNames) {
  if (!toolNames) return [];
  const extras = [...toolNames]
    .map((n) => String(n || '').trim())
    .filter((n) => n && !n.startsWith('cluster_') && !BUILTIN_DSH_TOOL_NAMES.has(n))
    .sort();
  if (!extras.length) return [];

  const buckets = new Map();
  for (const name of extras) {
    const first = name.split('_')[0];
    if (!buckets.has(first)) buckets.set(first, []);
    buckets.get(first).push(name);
  }

  const groups = [];
  for (const list of buckets.values()) {
    if (list.length === 1) {
      groups.push(list[0]);
      continue;
    }
    const split = list.map((n) => n.split('_'));
    const common = [];
    for (let i = 0; i < split[0].length - 1; i++) {
      const seg = split[0][i];
      if (split.every((parts) => parts.length > i + 1 && parts[i] === seg)) {
        common.push(seg);
      } else {
        break;
      }
    }
    groups.push(common.length ? `${common.join('_')}_*` : `${split[0][0]}_*`);
  }
  return groups.sort();
}

function anyToolAllowed(toolNames, permCtx) {
  return toolNames.some((toolName) => evaluateToolPermission({ ...permCtx, toolName }).allowed);
}

/**
 * Lightweight, DSH-core-only assembly sanitizer for active cluster sessions.
 * - Drops DSH core built-in tool:* sections & contexts when their tools are denied for this role.
 * - Refines the generic default `deployment:persona-prefix` on split Main/Plan (`standard` preset only).
 * - Leaves all third-party plugin sections/contexts (dsh-purge, dsh-prompt-scope, learning-bridge, etc.)
 *   and custom presets (redteam, darkroom) completely untouched.
 */
export function filterClusterPromptAssembly(assembly, resolved) {
  if (!assembly || !resolved || !resolved.cluster) return assembly;
  const role = resolved.role;
  const cluster = resolved.cluster;
  const topology = cluster.policy?.topology || 'split';
  const roleSpec = cluster.roles?.[role];
  const permCtx = { role, roleSpec, topology };

  const sections = Array.isArray(assembly.sections)
    ? assembly.sections
        .filter((section) => {
          const name = String(section?.name || '');
          const requiredTools = BUILTIN_SECTION_TOOLS[name];
          if (requiredTools && !anyToolAllowed(requiredTools, permCtx)) {
            return false;
          }
          return true;
        })
        .map((section) => {
          if (
            section?.name === 'deployment:persona-prefix' &&
            topology === 'split' &&
            (cluster.preset || 'standard') === 'standard' &&
            DEFAULT_CODING_PERSONA_RE.test(String(section.text || '').trim())
          ) {
            if (role === 'main') {
              return {
                ...section,
                text: 'You are the front-desk coordinator (Main) powered by the {{model}} model.',
              };
            }
            if (role === 'plan') {
              return {
                ...section,
                text: 'You are the background orchestration planner (Plan) powered by the {{model}} model.',
              };
            }
          }
          return section;
        })
    : assembly.sections;

  const contexts = Array.isArray(assembly.contexts)
    ? assembly.contexts.filter((entry) => {
        const name = String(entry?.name || '');
        const requiredTools = BUILTIN_CONTEXT_TOOLS[name];
        if (requiredTools && !anyToolAllowed(requiredTools, permCtx)) {
          return false;
        }
        return true;
      })
    : assembly.contexts;

  return {
    ...assembly,
    sections,
    contexts,
  };
}

export function buildRolePrompt({ role, cluster, workerExtensionTools = [], agyDisabled = false }) {
  if (!cluster) return '';
  const topology = cluster.policy?.topology || 'split';
  const requireReview = Boolean(cluster.policy?.requireReview);
  const maxConcurrent = cluster.policy?.maxConcurrent || 3;

  const agyRoles = agyDisabled
    ? []
    : Object.values(cluster.roles || {})
        .filter((r) => r && r.harness === 'agy')
        .map((r) => `${r.id}(${r.agyMode || 'accept-edits'})`)
        .sort();

  // Unified topology: Main acts as Plan directly
  if (role === 'main' && topology === 'unified') {
    return [
      '## [dsh-cluster] 当前角色：Main + Plan（合体直连调度模式）',
      `- 你直接与用户沟通并负责规划、派发和动态调整子代理（并发子代理上限：${maxConcurrent}）。`,
      '- 优先评估是否复用已完成同类任务的 `idle` 热子代理（`cluster_reuse`，吃满上下文与 KV Cache）；若跨领域、接近压缩线或需要独立盲审，则用 `cluster_spawn` 新建干净子代理。',
      '- 如需按标签查阅历史经验，调用 `cluster_lesson_search`；派发新子代理时仅通过 `attachLessonIds` 按需挂载真正相关的经验。',
      agyRoles.length > 0
        ? `- 已配置外部 Antigravity (agy CLI) 专家角色：${agyRoles.join('、')}。需要高阶架构设计、疑难代码排错、跨文件改造或严格代码审查时，可直接通过 \`cluster_spawn\` 派发对应角色并用 \`cluster_reuse\` 续接多轮上下文。`
        : '',
      requireReview
        ? '- **强制复核门禁已开启**：宣告最终完工前，必须至少派发一次 `reviewer` 节点完成独立盲审通过。'
        : '',
      cluster.preset === 'redteam'
        ? '- 当前继承 `redteam` Preset：派发红队执行角色时可在 `cluster_spawn` 传入 `redteamRole`。'
        : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  if (role === 'main') {
    return [
      '## [dsh-cluster] 当前角色：Main（前台非阻塞总接口人）',
      '- 明确的新任务或变更：先调用 `cluster_send_plan`，传入目标、约束、已有背景和验收条件。拿到入队回执后，简短告诉用户已交给 Plan，再结束当前回复。',
      '- 明确的纠偏：用 `cluster_send_plan` 的 `directive` 类型，原样保留用户改动的要求。有目标节点 ID 时传入 `targetNodeId`。',
      '- 进度询问：查一次 `cluster_status`，按调度台上的结果说明哪些工作已完成、哪些还在运行、哪些需要用户决定。',
      '- 缺少会改变执行方向的信息：问用户一个明确的问题。',
      '- Plan 负责后台调度和汇总。主动回报只在真正受阻、需要用户决定或验收完工时出现。收到后分别说明阻塞、提出问题或交付结果。用户问进度时查一次状态板。',
      '- 用通过工具门禁的最终检查点确认完工。转述指标时保留测量口径、单位和证据；如果新旧数字不同，说明哪一份已更正、差异来自哪里。',
      '- 入队回执报错或结果不明：查一次状态确认指令是否已经入队。若仍无法确认，说明错误和未确认的步骤，等待用户决定。',
    ].join('\n');
  }

  if (role === 'plan') {
    return [
      '## [dsh-cluster] 当前角色：Plan（后台独立调度中枢）',
      `- 你在后台异步运行，并发子代理上限为 ${maxConcurrent}。`,
      '1. 收到 Main 的任务或纠偏时，调用 `cluster_inbox_pull`。先处理高优指令，保留 ID，执行完成后传入 `handledIds`。`unhandledHighPriority` 列出已读待办，恢复会话时继续处理。',
      '2. 派发当前可独立完成的工作。写清输入和产物路径、允许的改动、必须保留的中间结果，以及可核对的验收条件。查文件、读代码、搜索、验证和编写都交给 Worker。背景不足时先派范围明确的只读调查。',
      '3. 有可用的同类 Worker 时用 `cluster_reuse`；跨领域、需要隔离上下文或独立复核时用 `cluster_spawn`。需要选节点时查一次 `cluster_status` 的完整代理树。仅在确有相关经验时检索并附上对应条目。',
      '4. 派发后保留节点 ID，用 `cluster_wait` 等这批 Worker。收到回报或结束事件后（即使宿主已直接展示子代理结束消息），仍须调用 `cluster_inbox_pull` 清空待处理回报并读取证据；还有未超时的 Worker 时只等这些节点。收到新指令也先读收件箱。',
      '5. 等待超时表示尚未收到结果。时长用 `elapsedMs`。`nodeStateUpdatedAt` 只是节点记录时间。首次超时诊断一次，用 `cluster_notify_main(kind="waiting")` 写状态板，保留 Worker 等迟到回报。只有确认整体无法继续时才上报 `blocked`。',
      '6. 派发报错或回执不明时，查看一次代理树确认是否已创建节点。已有节点就等它回报，对状态仍无把握时报告 Main。只有明确的新指令或已有证据支持时才调整、取消或重派。',
      '7. 收到 Worker 结果后验证并决定下一步。普通回报、中间检查点和里程碑由你保管，需要查阅时 Main 会读状态板。仅在确认整体无法继续（`blocked`）或需要用户决定（`needs_input`）时主动上报，说明证据和所需决定。',
      '8. 最终汇报前核对上一份报告和本轮证据。产物由独立读取核对写入已结束和快照一致，比较结果要给有效条数、分母和差异；性能比较须同输入、同计算语义、同计时口径。差异未解释或只有抽样证据时，如实记录范围和剩余验证。',
      '9. **重要：你直接输出的纯文本回复不会发给 Main，用户也看不到。**满足验收后，必须先用 `cluster_inbox_pull` 清空收件箱，再调用 `cluster_checkpoint(final=true)` 提交完整结果和证据（禁止只输出纯文本总结就结束本轮）。门禁拦截时处理返回的阻塞项；证据仍不足时留阶段检查点并汇报受阻。最终检查点通过后系统会自动回传 Main；回执 `stored` 表示报告保存在状态板，投递未确认。',
      requireReview
        ? '- **强制复核门禁已开启**：在 `cluster_checkpoint(final=true)` 前，必须先由独立的 `reviewer` 节点完成盲审通过。'
        : '',
      cluster.preset === 'redteam'
        ? '- 当前继承 `redteam` Preset：派发红队执行角色时请传 `redteamRole`（`recon`/`assess`/`vuln-scan`/`exploit`/`internal`）。'
        : '',
      agyRoles.length > 0
        ? `- 已配置外部 Antigravity (agy CLI) 专家角色：${agyRoles.join('、')}。需要高阶架构规划、复杂排错、代码实现或独立审查时，可直接 \`cluster_spawn\` 派发这些角色，并用 \`cluster_reuse\` 续接同一 Antigravity 会话。`
        : '',
      Array.isArray(workerExtensionTools) && workerExtensionTools.length > 0
        ? `- 下级 Worker 可用的已加载扩展工具：${workerExtensionTools.join('、')}。需要浏览器、外部协同、记忆或领域插件能力时，在任务说明里指示 Worker 调用即可。`
        : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  const spec = cluster.roles?.[role];
  if (role === 'worker' || !spec?.canSpawn) {
    return [
      `## [dsh-cluster] 当前角色：${spec?.title || role}（叶子执行子代理）`,
      '- 按父级给定的目标、范围和验收条件亲自执行。范围只读时，返回查到的证据和结论。',
      '- 保留已产出的结果与需要核对的脚本版本。完成前等后台写入退出，独立读取产物核对数量、差异和稳定性；单独标注抽样、推断和未检验项。测量用实测耗时和明确单位，比对用同一口径。',
      '- 完成或受阻时，调用 `cluster_report`。摘要写清做了什么、证据的位置，以及仍待验证的内容或阻塞原因。有产物时填入 `artifacts`。报告后给出简短结论并结束本轮，宿主会把结论交回父级。',
      '- 操作报错时，保留错误和最后成功的步骤，做一次必要的只读核对。仍失败、权限不足或缺少输入时提交受阻报告，交由父级决定下一步。等待期间收到新的明确指令后，再按新范围继续。',
      role === 'reviewer'
        ? '- 独立验证证据。提交报告时明确填写 `reviewPassed`，并写出通过依据或阻止通过的问题。'
        : '',
      spec?.customPrompt ? `\n### 角色补充指令\n${spec.customPrompt}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  return [
    `## [dsh-cluster] 当前角色：${spec.title}（可递归特殊子代理）`,
    `- 你允许通过 \`cluster_spawn\` / \`cluster_reuse\` 在授权范围内管理下级子代理（允许角色：${(spec.allowedChildren || []).join(', ')}，最大嵌套深度：${spec.maxDepth}）。`,
    spec.blindReview
      ? '- 独立读取并验证证据。调用 `cluster_report` 时明确提交 `reviewPassed`，并说明通过的依据或阻止通过的问题。'
      : '',
    '- 完成或受阻时调用 `cluster_report`，写清结论、证据和阻塞原因；已有任务的结果不明时先核对一次，再让父级决定是否重试。',
    spec.customPrompt ? `\n### 角色补充指令\n${spec.customPrompt}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export function buildExitHandoffMessage(handoffText) {
  if (!handoffText) return '';
  return [
    '[dsh-cluster 退出交接摘要（一次性上下文）]',
    '当前会话已退出集群模式并恢复为普通单代理模式。以下是退出前的进度快照：',
    handoffText,
  ].join('\n');
}
