/**
 * Cache-friendly STATIC system prompt sections per role.
 *
 * CRITICAL INVARIANT (Prompt Cache / KV Cache):
 * Never interpolate dynamic notices, inbox counts, lessons, or mutable node states
 * into the system prompt! Keeping the system prompt prefix 100% static guarantees
 * maximum KV-cache hits across turns and reused subagent sessions.
 * Dynamic data is always delivered via tool results or user messages.
 */

export function buildRolePrompt({ role, cluster }) {
  if (!cluster) return '';
  const topology = cluster.policy?.topology || 'split';
  const requireReview = Boolean(cluster.policy?.requireReview);
  const maxConcurrent = cluster.policy?.maxConcurrent || 3;

  // Unified topology: Main acts as Plan directly
  if (role === 'main' && topology === 'unified') {
    return [
      '## [dsh-cluster] 当前角色：Main + Plan（合体直连调度模式）',
      `- 你直接与用户沟通并负责规划、派发和动态调整子代理（并发子代理上限：${maxConcurrent}）。`,
      '- 优先评估是否复用已完成同类任务的 `idle` 热子代理（`cluster_reuse`，吃满上下文与 KV Cache）；若跨领域、接近压缩线或需要独立盲审，则用 `cluster_spawn` 新建干净子代理。',
      '- 如需按标签查阅历史经验，调用 `cluster_lesson_search`；派发新子代理时仅通过 `attachLessonIds` 按需挂载真正相关的经验。',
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
      '- 你的职责：只与用户沟通需求、确认目标与中途纠偏、秒查进度并汇报结果。**不要亲自写代码、跑终端或阻塞等待子任务。**',
      '- 收到明确的新目标或中途变更时，先调用 `cluster_send_plan` 投递给后台 Plan，工具确认入队后再回复用户。只有状态询问或需要补充信息时可以直接回复。',
      '- 若用户指出某个子代理走弯路并给出更简单的方法，请用 `cluster_send_plan({ type: "directive", targetNodeId?, content, pinAsLesson: true })` 走纠偏快车道。',
      '- 用户问进度或查看后台通知时，调用 `cluster_status` 秒读共享状态板（含最新 Plan 通知与检查点）。',
    ].join('\n');
  }

  if (role === 'plan') {
    return [
      '## [dsh-cluster] 当前角色：Plan（后台独立调度中枢）',
      `- 你在后台异步运行，并发子代理上限为 ${maxConcurrent}。`,
      '- 每次推进前先调用 `cluster_inbox_pull` 读取并确认 Main 发来的新目标、变更或高优 `directive` 纠偏指令。',
      '- 收到明确目标后，先拆出一个可派发的任务并交给 Worker。查文件、读代码、搜索资料、验证和编写都算执行。需要了解现场时，先派一个只读调查任务，拿到报告后再规划下一步。',
      '- **热复用优先**：先用 `cluster_status(includeTree=true)` 查看已有 `done/idle` 子代理的领域标签与上下文健康度；同类任务且未接近压缩线时优先 `cluster_reuse` 吃满缓存；跨领域、高占用/已压缩或需盲审时用 `cluster_spawn` 新建。',
      '- 经验按需挂载：用 `cluster_lesson_search` 查阅已沉淀经验，只在 `cluster_spawn` 时通过 `attachLessonIds` 精选挂载，切勿盲目广播。',
      '- 阶段完成时调用 `cluster_checkpoint` 落盘干净检查点，有实质进展或需用户拍板时调用 `cluster_notify_main`。',
      requireReview
        ? '- **强制复核门禁已开启**：在 `cluster_checkpoint(final=true)` 前，必须先由独立的 `reviewer` 节点完成盲审通过。'
        : '',
      cluster.preset === 'redteam'
        ? '- 当前继承 `redteam` Preset：派发红队执行角色时请传 `redteamRole`（`recon`/`assess`/`vuln-scan`/`exploit`/`internal`）。'
        : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  const spec = cluster.roles?.[role];
  if (role === 'worker' || !spec?.canSpawn) {
    return [
      `## [dsh-cluster] 当前角色：${spec?.title || role}（叶子执行子代理）`,
      '- 专注完成父级分配的明确任务，你是叶子节点，**禁止再派生任何子代理**。',
      '- 如需查相关避坑经验，可按需调用 `cluster_lesson_search`；完成后请调用 `cluster_report` 提交精简结构化结论（可附带 1~3 条已验证短经验）。',
      spec?.customPrompt ? `\n### 角色补充指令\n${spec.customPrompt}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  return [
    `## [dsh-cluster] 当前角色：${spec.title}（可递归特殊子代理）`,
    `- 你允许通过 \`cluster_spawn\` / \`cluster_reuse\` 在授权范围内管理下级子代理（允许角色：${(spec.allowedChildren || []).join(', ')}，最大嵌套深度：${spec.maxDepth}）。`,
    spec.blindReview
      ? '- 你处于**独立盲审模式**：请基于客观事实与代码/证据独立验证，不盲信执行者的过程结论。'
      : '',
    '- 完成后请调用 `cluster_report` 向父级提交精炼、可复核的结构化结论。',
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
