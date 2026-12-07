/**
 * Model-facing cluster tools (v0.2, zero external deps).
 */
import { evaluateToolPermission } from './guard.js';

function makeTool(name, description, properties, required, execute) {
  return {
    name,
    description,
    parameters: {
      type: 'object',
      properties,
      required,
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute,
  };
}

function sessionIdOfExec(exec) {
  return String(exec?.agent?.session?.id ?? exec?.session?.id ?? exec?.agent?.id ?? '');
}

function planProgress(snapshot) {
  return JSON.stringify([
    snapshot.status,
    snapshot.nodes.map(node => [node.id, node.status, node.reuseCount]),
    snapshot.inbox.filter(item => item.status === 'pending').map(item => item.id),
  ]);
}

export function createClusterTools(store, orchestrator, waitForAgentInput = () => undefined) {
  const observedPlanProgress = new WeakMap();
  const guardCaller = (toolName, exec) => {
    const sid = sessionIdOfExec(exec);
    const resolved = store.resolveSession(sid);
    if (!resolved || !['active', 'draining'].includes(resolved.cluster.status)) {
      return {
        ok: false,
        error: `当前会话未开启集群模式，禁止调用 ${toolName}`,
      };
    }
    const roleSpec = resolved.cluster.roles?.[resolved.role];
    const topology = resolved.cluster.policy?.topology || 'split';
    const check = evaluateToolPermission({ role: resolved.role, roleSpec, toolName, topology });
    if (!check.allowed) {
      return { ok: false, error: check.reason };
    }
    return { ok: true, sid, resolved };
  };

  return [
    makeTool(
      'cluster_send_plan',
      '非阻塞：将用户目标、中途变更或高优纠偏指令（directive）投递到后台 Plan 收件箱并立即返回。仅分离模式 Main 可用。',
      {
        type: { type: 'string', enum: ['goal', 'amend', 'note', 'directive'], description: '指令类型：新目标/中途变更/补充/高优纠偏' },
        content: { type: 'string', description: '清晰、自包含的目标或纠偏方法' },
        priority: { type: 'string', enum: ['normal', 'high'], description: '优先级' },
        targetNodeId: { type: 'string', description: '可选：directive 纠偏指向的具体子代理节点 ID' },
        pinAsLesson: { type: 'boolean', description: '可选：是否将该用户纠偏方法同步沉淀为高优共享经验' },
        lessonTags: { type: 'array', items: { type: 'string' }, description: '可选：经验标签' },
        contextBrief: { type: 'string', description: '可选：首次交接时的简短前情摘要' },
      },
      ['content'],
      async (args, exec) => {
        const g = guardCaller('cluster_send_plan', exec);
        if (!g.ok) return g;
        return orchestrator.sendToPlan({
          mainSessionId: g.resolved.mainSessionId,
          type: args.type || 'goal',
          content: args.content,
          priority: args.priority || 'normal',
          targetNodeId: args.targetNodeId || null,
          pinAsLesson: Boolean(args.pinAsLesson),
          lessonTags: args.lessonTags || [],
          contextBrief: args.contextBrief || '',
        });
      }
    ),

    makeTool(
      'cluster_status',
      '查看共享状态板、代理树进度、待处理 Inbox 与最新通知。Plan 重复查询无变化的运行中任务时，会等待新消息。派发后直接用 wait_agent 等待 Worker 回报。',
      {
        includeTree: { type: 'boolean', description: '是否包含完整子代理节点列表' },
      },
      [],
      async (args, exec) => {
        const g = guardCaller('cluster_status', exec);
        if (!g.ok) return g;
        let snap = orchestrator.getClusterSnapshot(g.sid);
        const includeTree = Boolean(args?.includeTree);
        let wait;
        if (g.resolved.role === 'plan' && g.resolved.node) {
          const previous = observedPlanProgress.get(g.resolved.node);
          let progress = planProgress(snap);
          const alreadyObserved = previous?.progress === progress && (!includeTree || previous.includeTree);
          if (alreadyObserved && snap.activeWorkerCount > 0 && !snap.inbox.some(item => item.status === 'pending')) {
            wait = await waitForAgentInput(exec);
            snap = orchestrator.getClusterSnapshot(g.sid);
            progress = planProgress(snap);
          }
          observedPlanProgress.set(g.resolved.node, {
            progress,
            includeTree: includeTree || (previous?.progress === progress && previous.includeTree),
          });
        }
        const waitStatus = wait ? { wait } : {};
        if (!includeTree) {
          return {
            ok: true,
            status: snap.status,
            topology: snap.policy?.topology || 'split',
            activeWorkerCount: snap.activeWorkerCount,
            maxConcurrent: snap.policy?.maxConcurrent || 3,
            pendingInbox: snap.inbox.filter((m) => m.status === 'pending').length,
            latestCheckpoint: snap.checkpoints[snap.checkpoints.length - 1] || null,
            notices: snap.pendingMainNotices.slice(-5),
            ...waitStatus,
          };
        }
        return {
          ok: true,
          status: snap.status,
          policy: snap.policy,
          nodes: snap.nodes.map((n) => ({
            id: n.id,
            parentNodeId: n.parentNodeId,
            role: n.role,
            depth: n.depth,
            status: n.status,
            label: n.label,
            domainTags: n.domainTags || [],
            reuseCount: n.reuseCount,
            compactedCount: n.compactedCount,
            contextUsageRatio: n.contextUsageRatio,
            reviewPassed: n.reviewPassed === true,
            summary: n.summary,
          })),
          pendingInbox: snap.inbox.filter((m) => m.status === 'pending'),
          checkpoints: snap.checkpoints.slice(-5),
          notices: snap.pendingMainNotices.slice(-5),
          ...waitStatus,
        };
      }
    ),

    makeTool(
      'cluster_signal',
      '非阻塞：发控制信号（取消/作废节点、重置 Plan、撤回 Inbox）。',
      {
        action: { type: 'string', enum: ['cancel_node', 'discard_node', 'reset_plan', 'retract_inbox'] },
        nodeId: { type: 'string' },
        messageId: { type: 'string' },
        reason: { type: 'string' },
      },
      ['action'],
      async (args, exec) => {
        const g = guardCaller('cluster_signal', exec);
        if (!g.ok) return g;
        const mainId = g.resolved.mainSessionId;
        if (args.action === 'retract_inbox') {
          return { ok: store.retractInbox(mainId, args.messageId), messageId: args.messageId };
        }
        if (args.action === 'reset_plan') {
          return orchestrator.resetPlan({ mainSessionId: mainId, reason: args.reason || '' });
        }
        if (args.action === 'cancel_node' || args.action === 'discard_node') {
          return orchestrator.controlNode({
            mainSessionId: mainId,
            nodeId: args.nodeId,
            action: args.action === 'discard_node' ? 'discard' : 'cancel',
          });
        }
        return { ok: false, error: `未知信号：${args.action}` };
      }
    ),

    makeTool(
      'cluster_inbox_pull',
      '读取并确认消费来自 Main 的待处理目标、变更与高优 directive 纠偏指令。仅 Plan 可用。',
      {
        ackIds: { type: 'array', items: { type: 'string' } },
      },
      [],
      async (args, exec) => {
        const g = guardCaller('cluster_inbox_pull', exec);
        if (!g.ok) return g;
        return { ok: true, messages: store.ackInbox(g.resolved.mainSessionId, args?.ackIds || []) };
      }
    ),

    makeTool(
      'cluster_spawn',
      '新建干净子代理（受角色权限树、并发上限、模型候选池与思考强度范围校验；支持 attachLessonIds 按需挂载经验而不破坏缓存）。',
      {
        role: { type: 'string', description: '子代理角色 ID，如 worker / reviewer / archivist 或自定义角色' },
        prompt: { type: 'string', description: '清晰、自包含的子任务说明' },
        label: { type: 'string', description: '可选：显示在代理树上的标签' },
        domainTags: { type: 'array', items: { type: 'string' }, description: '可选：该子代理负责的领域标签（便于后续热复用判断）' },
        attachLessonIds: { type: 'array', items: { type: 'string' }, description: '可选：精选挂载给该子代理的经验 ID 列表' },
        redteamRole: { type: 'string', description: '可选（红队 Preset）：recon / assess / vuln-scan / exploit / internal' },
        provider: { type: 'string', description: '可选：在角色候选池内指定 provider' },
        model: { type: 'string', description: '可选：在角色候选池内指定 model' },
        reasoningEffort: { type: 'string', enum: ['off', 'minimal', 'low', 'medium', 'high', 'max'], description: '可选：在角色允许区间内指定思考强度' },
      },
      ['role', 'prompt'],
      async (args, exec) => {
        const g = guardCaller('cluster_spawn', exec);
        if (!g.ok) return g;
        const modelOverride =
          args.provider || args.model ? { provider: args.provider || '', model: args.model || '' } : null;
        return orchestrator.spawnSubagent({
          callerSessionId: g.sid,
          role: args.role,
          prompt: args.prompt,
          label: args.label || '',
          domainTags: args.domainTags || [],
          attachLessonIds: args.attachLessonIds || [],
          redteamRole: args.redteamRole || '',
          modelOverride,
          effortOverride: args.reasoningEffort || '',
        });
      }
    ),

    makeTool(
      'cluster_reuse',
      '复用已完成（done/idle）的同领域热子代理继续执行新任务，吃满已有上下文与 Prompt Cache；若上下文接近压缩线会自动提醒新建。',
      {
        nodeId: { type: 'string', description: '要复用的已完成子代理节点 ID' },
        prompt: { type: 'string', description: '下发给该热子代理的新任务' },
        attachLessonIds: { type: 'array', items: { type: 'string' }, description: '可选：附带的相关经验 ID' },
        forceDespiteCompaction: { type: 'boolean', description: '可选：即使已高占用/多次压缩仍强制复用' },
      },
      ['nodeId', 'prompt'],
      async (args, exec) => {
        const g = guardCaller('cluster_reuse', exec);
        if (!g.ok) return g;
        return orchestrator.reuseSubagent({
          callerSessionId: g.sid,
          nodeId: args.nodeId,
          prompt: args.prompt,
          attachLessonIds: args.attachLessonIds || [],
          forceDespiteCompaction: Boolean(args.forceDespiteCompaction),
        });
      }
    ),

    makeTool(
      'cluster_lesson_search',
      '按标签或关键词按需检索可见作用域内的经验（不破坏 System Prompt 缓存；Reviewer 默认盲审隔离）。',
      {
        tags: { type: 'array', items: { type: 'string' } },
        query: { type: 'string' },
      },
      [],
      async (args, exec) => {
        const g = guardCaller('cluster_lesson_search', exec);
        if (!g.ok) return g;
        const lessons = store.queryLessons({
          mainSessionId: g.resolved.mainSessionId,
          callerRole: g.resolved.role,
          roleSpec: g.resolved.cluster.roles?.[g.resolved.role],
          tags: args?.tags || [],
          query: args?.query || '',
        });
        return { ok: true, lessons };
      }
    ),

    makeTool(
      'cluster_node_control',
      '动态调整、发消息、中止、作废或换模型/思考强度重派下级子代理节点。',
      {
        nodeId: { type: 'string' },
        action: { type: 'string', enum: ['message', 'cancel', 'discard', 'retry'] },
        message: { type: 'string' },
        provider: { type: 'string' },
        model: { type: 'string' },
        reasoningEffort: { type: 'string', enum: ['off', 'minimal', 'low', 'medium', 'high', 'max'] },
      },
      ['nodeId', 'action'],
      async (args, exec) => {
        const g = guardCaller('cluster_node_control', exec);
        if (!g.ok) return g;
        const modelOverride =
          args.provider || args.model ? { provider: args.provider || '', model: args.model || '' } : null;
        return orchestrator.controlNode({
          mainSessionId: g.resolved.mainSessionId,
          nodeId: args.nodeId,
          action: args.action,
          message: args.message || '',
          modelOverride,
          effortOverride: args.reasoningEffort || '',
        });
      }
    ),

    makeTool(
      'cluster_checkpoint',
      '落盘干净检查点（若模板开启 requireReview，传 final=true 时会校验是否已有通过的 reviewer 节点）。',
      {
        summary: { type: 'string' },
        completedTasks: { type: 'array', items: { type: 'string' } },
        pendingTasks: { type: 'array', items: { type: 'string' } },
        final: { type: 'boolean', description: '是否为最终完工检查点' },
      },
      ['summary'],
      async (args, exec) => {
        const g = guardCaller('cluster_checkpoint', exec);
        if (!g.ok) return g;
        return orchestrator.recordCheckpoint({
          mainSessionId: g.resolved.mainSessionId,
          summary: args.summary,
          completedTasks: args.completedTasks || [],
          pendingTasks: args.pendingTasks || [],
          final: Boolean(args.final),
        });
      }
    ),

    makeTool(
      'cluster_notify_main',
      '向 Main 推送阶段进展、完工通知或需用户拍板的事项。仅 Plan 可用。',
      {
        text: { type: 'string' },
      },
      ['text'],
      async (args, exec) => {
        const g = guardCaller('cluster_notify_main', exec);
        if (!g.ok) return g;
        const cluster = g.resolved.cluster;
        const notice = {
          id: `notice-${Date.now().toString(36)}`,
          createdAt: new Date().toISOString(),
          text: String(args.text || '').slice(0, 1200),
        };
        cluster.pendingMainNotices = [...(cluster.pendingMainNotices || []).slice(-19), notice];
        store.save('notice:pushed');
        return { ok: true, notice };
      }
    ),

    makeTool(
      'cluster_report',
      '子代理向父级提交结构化完工摘要（经过防污染过滤），可附带 1~3 条已验证短经验（默认 plan_only 作用域）。',
      {
        summary: { type: 'string' },
        artifacts: { type: 'array', items: { type: 'string' } },
        reviewPassed: { type: 'boolean', description: '仅 reviewer 角色：复核是否通过' },
        lessons: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              text: { type: 'string' },
              tags: { type: 'array', items: { type: 'string' } },
              visibility: { type: 'string', enum: ['plan_only', 'roles', 'global'] },
              roles: { type: 'array', items: { type: 'string' } },
            },
            required: ['text'],
          },
        },
      },
      ['summary'],
      async (args, exec) => {
        const g = guardCaller('cluster_report', exec);
        if (!g.ok) return g;
        const res = orchestrator.recordSubagentCompletion({
          mainSessionId: g.resolved.mainSessionId,
          nodeId: g.resolved.node.id,
          rawText: args.summary,
          artifacts: args.artifacts || [],
          lessons: args.lessons || [],
          reviewPassed: args.reviewPassed,
        });
        return {
          ok: true,
          status: res?.report?.status || 'done',
          savedLessonIds: (res?.savedLessons || []).map((l) => l.id),
        };
      }
    ),
  ];
}
