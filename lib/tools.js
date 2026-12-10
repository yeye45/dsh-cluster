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
    // The host snapshots this value before calling output.render. Normalize the JSON DTO here.
    async execute(args, exec) {
      return JSON.parse(JSON.stringify(await execute(args, exec)));
    },
  };
}

function sessionIdOfExec(exec) {
  return String(exec?.agent?.session?.id ?? exec?.session?.id ?? exec?.agent?.id ?? '');
}

export function createClusterTools(store, orchestrator, getHostStatus = () => null) {
  const deadlines = new WeakMap();
  const describeWorker = node => ({
    nodeId: node.id,
    status: node.status,
    hostStatus: node.sessionId ? getHostStatus(node.sessionId) ?? null : null,
    nodeStateUpdatedAt: node.updatedAt ?? null,
    lastRecordedAt: node.updatedAt ?? null, // Legacy alias for the node state timestamp.
    errorReason: node.errorReason || null,
  });
  const isWorking = node => ['running', 'waiting'].includes(node.status) ||
    Boolean(node.sessionId && getHostStatus(node.sessionId) === 'running');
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
      '查看共享状态板、代理树、收件箱与通知。等待 Worker 回报时使用 cluster_wait。超时后可查看节点与宿主状态。',
      {
        includeTree: { type: 'boolean', description: '是否包含完整子代理节点列表' },
      },
      [],
      async (args, exec) => {
        const g = guardCaller('cluster_status', exec);
        if (!g.ok) return g;
        const snap = orchestrator.getClusterSnapshot(g.sid);
        const includeTree = Boolean(args?.includeTree);
        const unhandledHighPriority = snap.inbox.filter(item => item.status === 'acked' &&
          item.requiresHandling && !item.handledAt);
        if (!includeTree) {
          return {
            ok: true,
            status: snap.status,
            topology: snap.policy?.topology || 'split',
            activeWorkerCount: snap.activeWorkerCount,
            maxConcurrent: snap.policy?.maxConcurrent || 3,
            pendingInbox: snap.inbox.filter((m) => m.status === 'pending').length,
            unhandledHighPriorityCount: unhandledHighPriority.length,
            latestCheckpoint: snap.checkpoints[snap.checkpoints.length - 1] || null,
            notices: snap.pendingMainNotices.slice(-5),
          };
        }
        return {
          ok: true,
          status: snap.status,
          policy: snap.policy,
          nodes: snap.nodes.map((n) => ({
            id: n.id,
            ...describeWorker(n),
            parentNodeId: n.parentNodeId,
            role: n.role,
            harness: n.harness || 'dsh',
            ...(n.harness === 'agy' ? { agyMode: n.agyMode || 'accept-edits', agyConversationId: n.agyConversationId || null } : {}),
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
          unhandledHighPriorityIds: unhandledHighPriority.map(item => item.id),
          checkpoints: snap.checkpoints.slice(-5),
          notices: snap.pendingMainNotices.slice(-5),
        };
      }
    ),

    makeTool(
      'cluster_wait',
      'Plan 等待 Worker 回报、结束、新指令或超时。elapsedMs 是本次实测等待；timeoutMs 是时限设置。同一 Worker 尝试只设一次时限。',
      {
        nodeIds: { type: 'array', items: { type: 'string' }, description: '要等待的 Worker 节点 ID。省略则等待当前运行的 Worker。' },
        timeoutMs: { type: 'integer', minimum: 1, maximum: 3600000, description: '等待时限，单位毫秒，默认 120000。' },
      },
      [],
      async (args, exec) => {
        const g = guardCaller('cluster_wait', exec);
        if (!g.ok) return g;
        const { cluster, mainSessionId, node: plan } = g.resolved;
        if (!plan) return { ok: false, error: '未找到当前 Plan 节点' };
        const timeoutMs = args.timeoutMs ?? 120000;
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3600000) {
          return { ok: false, error: 'timeoutMs 必须是 1 至 3600000 的整数' };
        }
        const directWorkers = Object.values(cluster.nodes).filter(node => node.parentNodeId === plan.id && isWorking(node));
        const ids = [...new Set(args.nodeIds?.length ? args.nodeIds : directWorkers.map(node => node.id))];
        const workers = ids.map(id => cluster.nodes[id]);
        if (workers.some(node => !node || ['main', 'plan'].includes(node.role) || node.parentNodeId !== plan.id)) {
          return { ok: false, error: 'nodeIds 必须为当前 Plan 直接派发的执行节点 ID' };
        }
        const started = performance.now();
        const result = (outcome, selected = workers) => ({
          ok: true, outcome, elapsedMs: Math.round(performance.now() - started), workers: selected.map(describeWorker),
        });
        const watched = workers.filter(isWorking).map(node => {
          const attempt = node.reuseCount || 0;
          let limit = deadlines.get(node);
          if (!limit || limit.attempt !== attempt) {
            limit = { attempt, at: started + timeoutMs };
            deadlines.set(node, limit);
          }
          return { node, limit };
        });
        const inspect = () => {
          if (store.getCluster(mainSessionId) !== cluster || cluster.planNodeId !== plan.id ||
              !['active', 'draining'].includes(cluster.status)) return result('plan_changed');
          if (exec.signal?.aborted) return result('interrupted');
          const pending = cluster.inbox.filter(item => item.status === 'pending');
          const instructions = pending.filter(item => item.type !== 'worker_result')
            .sort((a, b) => Number(b.priority === 'high') - Number(a.priority === 'high'));
          if (instructions.length) return { ...result('new_instruction'), messageIds: instructions.map(item => item.id) };
          const reported = pending.filter(item => {
            if (item.type !== 'worker_result') return false;
            const target = cluster.nodes[item.result?.nodeId];
            if (!target || target.parentNodeId !== plan.id) return false;
            if (!args.nodeIds?.length) return true;
            const worker = workers.find(node => node.id === item.result?.nodeId);
            return worker && (worker.reuseCount || 0) === (item.result.attempt || 0);
          });
          if (reported.length) {
            const reportedWorkers = [...new Set(reported.map(item => cluster.nodes[item.result.nodeId]))];
            return { ...result('worker_finished', reportedWorkers), messageIds: reported.map(item => item.id) };
          }
          const finished = workers.filter(node => !isWorking(node));
          if (finished.length) return result('worker_finished', finished);
          if (!watched.length) return result('no_workers');
          const previous = plan.timedOutWorkers || {};
          const remaining = watched.filter(({ node, limit }) => previous[node.id] !== limit.attempt);
          if (!remaining.length) return { ...result('timeout'), alreadyReported: true };
          const expired = remaining.filter(({ limit }) => performance.now() >= limit.at);
          if (!expired.length) return null;
          store.updateNode(mainSessionId, plan.id, {
            timedOutWorkers: {
              ...previous,
              ...Object.fromEntries(expired.map(({ node, limit }) => [node.id, limit.attempt])),
            },
          });
          return { ...result('timeout', expired.map(({ node }) => node)), alreadyReported: false };
        };
        const immediate = inspect();
        if (immediate) return immediate;
        return new Promise(resolve => {
          const check = () => {
            // Detach before reporting a timeout, which also saves the Plan's diagnostic state.
            if (!subscribed) return;
            subscribed = false;
            const value = inspect();
            if (!value) {
              subscribed = true;
              return;
            }
            clearTimeout(timer);
            stop();
            exec.signal?.removeEventListener('abort', check);
            resolve(value);
          };
          let subscribed = true;
          const stop = store.onChange(check);
          let timer;
          const schedule = () => {
            const previous = plan.timedOutWorkers || {};
            const deadline = Math.min(...watched.filter(({ node, limit }) => previous[node.id] !== limit.attempt)
              .map(({ limit }) => limit.at));
            timer = setTimeout(() => {
              check();
              if (subscribed) schedule();
            }, Math.max(1, Math.ceil(deadline - performance.now())));
          };
          schedule();
          exec.signal?.addEventListener('abort', check, { once: true });
          check();
        });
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
      '读取并确认收到指令和 Worker 回报，高优优先。处理完高优指令后用 handledIds 登记，已读但未处理的高优指令会阻止完工。',
      {
        ackIds: { type: 'array', items: { type: 'string' } },
        handledIds: { type: 'array', items: { type: 'string' }, description: '已处理完毕的高优指令 ID' },
      },
      [],
      async (args, exec) => {
        const g = guardCaller('cluster_inbox_pull', exec);
        if (!g.ok) return g;
        const { mainSessionId, cluster } = g.resolved;
        const messages = args.handledIds?.length && !args.ackIds ? [] : store.ackInbox(mainSessionId, args.ackIds || []);
        store.markInboxHandled(mainSessionId, args.handledIds || []);
        const unhandledHighPriority = cluster.inbox.filter(item => item.status === 'acked' &&
          item.requiresHandling && !item.handledAt);
        return { ok: true, messages, unhandledHighPriority };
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
        if (!['main', 'plan'].includes(g.resolved.role)) {
          const descendants = store.getDescendantNodeIds(g.resolved.mainSessionId, g.resolved.node?.id);
          if (!descendants.includes(args.nodeId)) {
            return { ok: false, error: `严格逐级封装：角色 ${g.resolved.role} 只能控制自己派生的下级节点` };
          }
        }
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
      '记录检查点。final=true 要求 Worker 和可见后台任务收尾、Inbox 和待办清空，并满足复核门禁。通过后自动回传 Main。',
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
        const result = orchestrator.recordCheckpoint({
          mainSessionId: g.resolved.mainSessionId,
          summary: args.summary,
          completedTasks: args.completedTasks || [],
          pendingTasks: args.pendingTasks || [],
          final: Boolean(args.final),
        });
        if (result.ok && args.final && g.resolved.role === 'plan') {
          const delivery = await orchestrator.notifyMain({
            mainSessionId: g.resolved.mainSessionId,
            planSessionId: g.sid,
            kind: 'final',
            text: result.checkpoint.summary,
            checkpointId: result.checkpoint.id,
            signal: exec.signal,
          });
          return delivery.ok ? { ...result, notice: delivery.notice } : { ...result, noticeError: delivery.error };
        }
        return result;
      }
    ),

    makeTool(
      'cluster_notify_main',
      'Plan 留存进展或超时供查询。blocked（确认无法继续）和 needs_input（需用户决定）才主动通知 Main。最终结果由 final 检查点回传。',
      {
        kind: { type: 'string', enum: ['milestone', 'blocked', 'needs_input', 'waiting'], description: '默认 milestone，仅写状态板' },
        text: { type: 'string' },
      },
      ['text'],
      async (args, exec) => {
        const g = guardCaller('cluster_notify_main', exec);
        if (!g.ok) return g;
        return orchestrator.notifyMain({
          mainSessionId: g.resolved.mainSessionId,
          planSessionId: g.sid,
          kind: args.kind || 'milestone',
          text: args.text,
          signal: exec.signal,
        });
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

export function createAgyTools(store, agyRunner, getSessionCwd = () => process.cwd()) {
  return [
    makeTool(
      'agy_ask',
      '调用本机官方 Antigravity CLI (agy) 作为外援专家执行架构规划、复杂排错、代码审查或直接编辑（默认 accept-edits 可写模式）。传入 conversationId 可多轮续接上下文。',
      {
        prompt: { type: 'string', description: '明确的任务目标、背景、相关文件路径或审查要求' },
        conversationId: { type: 'string', description: '可选：续接本 DSH 会话下的 Antigravity 会话 ID（从本会话的 agy_ask 或 agy_status 获取）' },
        mode: {
          type: 'string',
          enum: ['accept-edits', 'plan', 'auto'],
          description: '权限模式，默认 accept-edits（可编辑工作区文件）；纯只读分析/规划可传 plan',
        },
        model: { type: 'string', description: '可选：指定 Antigravity 模型 ID（可通过 agy_status 查看可用模型列表）' },
        effort: {
          type: 'string',
          enum: ['off', 'low', 'medium', 'high', 'max'],
          description: '可选：思考强度',
        },
        label: { type: 'string', description: '可选：给本次 Antigravity 会话打一个简短标签便于后续查找' },
        timeoutSec: {
          type: 'integer',
          minimum: 10,
          maximum: 1800,
          description: '可选：超时秒数，默认 300',
        },
      },
      ['prompt'],
      async (args, exec) => {
        const sid = sessionIdOfExec(exec);
        const resolved = store.resolveSession(sid);
        if (resolved && ['active', 'draining'].includes(resolved.cluster.status)) {
          const check = evaluateToolPermission({
            role: resolved.role,
            roleSpec: resolved.cluster.roles?.[resolved.role],
            toolName: 'agy_ask',
            topology: resolved.cluster.policy?.topology || 'split',
          });
          if (!check.allowed) return { ok: false, error: check.reason };
        }
        const conversationId = String(args.conversationId || '').trim();
        if (conversationId && !store.canResumeAgySession(sid, conversationId)) {
          return { ok: false, error: '当前 DSH 会话没有该 Antigravity 会话的续接权限' };
        }
        const cwd = getSessionCwd(exec) || process.cwd();
        try {
          const res = await agyRunner.runTurn({
            prompt: args.prompt,
            cwd,
            conversationId,
            mode: args.mode || '',
            model: args.model || '',
            effort: args.effort || '',
            timeoutSec: args.timeoutSec ?? 300,
            signal: exec?.signal || null,
          });
          if (res.conversationId) {
            store.recordAgySession({
              sessionId: sid,
              conversationId: res.conversationId,
              label: args.label || '',
              cwd,
              mode: res.mode,
              model: res.model || '',
              lastPrompt: args.prompt,
              lastSummary: res.response,
              numTurns: res.numTurns,
            });
          }
          return res;
        } catch (err) {
          return {
            ok: false,
            error: String(err?.message || err),
          };
        }
      }
    ),

    makeTool(
      'agy_status',
      '查看本机官方 Antigravity CLI (agy) 的可用状态、版本号、可用模型及当前 DSH 会话最近可续接的 conversationId。',
      {
        refreshModels: { type: 'boolean', description: '是否强制刷新可用模型列表' },
      },
      [],
      async (args, exec) => {
        if (args?.refreshModels || agyRunner.getStatus().modelsCount === 0) {
          await agyRunner.refreshCatalog({ force: Boolean(args?.refreshModels) });
        }
        const status = agyRunner.getStatus();
        return {
          ok: true,
          ...status,
          recentSessions: store.listAgySessions(sessionIdOfExec(exec), 15),
        };
      }
    ),
  ];
}
