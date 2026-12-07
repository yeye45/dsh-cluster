/**
 * dsh-cluster v0.2 — Native DSH browser UI (zero external deps).
 * Features:
 * - Header status pill + right-sidebar "Agent 集群控制台"
 * - Architecture templates selector (split / strict-review / unified Main+Plan / redteam-async)
 * - Live agent tree with reuse count, context health, and emergency direct intervention
 * - Scoped lessons board with one-click promote to global
 * - Local DSH model catalog dropdowns + linked reasoningEfforts + pinned/pool/range policies + custom roles
 */
window.__ModuleLoader__.load({
  id: 'dsh-cluster',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback, useMemo } = React;

    const inject = ['slots'];
    const API = '/api/dsh-cluster';
    const EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'max'];

    const CSS = `
.dc-pill{display:inline-flex;align-items:center;gap:6px;padding:3px 9px;border-radius:999px;font-size:12px;cursor:pointer;white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis;
  border:1px solid var(--dsw-alias-border-l1,#444);background:var(--dsw-alias-bg-layer-2,#222);color:var(--dsw-alias-label-primary,#eee)}
.dc-pill.on{border-color:rgba(77,166,255,.55);background:rgba(77,166,255,.14);color:#7cc0ff}
.dc-tab-chip{display:inline-flex;align-items:center;margin-left:2px}
.dc-tab-btn{display:inline-flex;align-items:center;gap:5px;padding:6px 10px;border:0;border-bottom:2px solid transparent;
  background:transparent;color:var(--dsw-alias-label-secondary,#71717a);font-size:13.5px;font-family:inherit;cursor:pointer;white-space:nowrap}
.dc-tab-btn:hover{color:var(--dsw-alias-label-primary,#18181b)}
.dc-tab-btn.on{color:var(--dsw-alias-brand-primary,#3b82f6);border-bottom-color:var(--dsw-alias-brand-primary,#3b82f6);font-weight:500}
.dc-dot{width:7px;height:7px;border-radius:50%;background:#888}
.dc-dot.on{background:#34d399;box-shadow:0 0 0 2px rgba(52,211,153,.22)}
.dc-dot.warn{background:#f59e0b}
.dc-dot.err{background:#ef4444}
.dc-dock{position:fixed;top:14px;right:14px;width:420px;max-width:calc(100vw - 28px);height:calc(100vh - 76px);z-index:35;
  display:flex;flex-direction:column;border-radius:12px;overflow:hidden;font-size:12.5px;line-height:1.5;
  color:var(--dsw-alias-label-primary,#eee);
  background:color-mix(in srgb,var(--dsw-alias-bg-layer-1,#18181b) 94%,transparent);
  backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);
  border:1px solid var(--dsw-alias-border-l1,#3f3f46);box-shadow:0 18px 48px rgba(0,0,0,.38)}
.dc-dock.left{right:auto;left:14px}
.dc-head{display:flex;align-items:center;gap:6px;padding:10px 12px;border-bottom:1px solid var(--dsw-alias-border-l1,#3f3f46);cursor:grab;user-select:none}
.dc-head:active{cursor:grabbing}
.dc-title{font-weight:600;font-size:13.5px;display:flex;align-items:center;gap:6px}
.dc-spacer{flex:1}
.dc-btn{border:1px solid var(--dsw-alias-border-l1,#444);background:var(--dsw-alias-bg-layer-2,#27272a);color:inherit;
  border-radius:6px;padding:3px 9px;font-size:12px;cursor:pointer}
.dc-btn:hover{border-color:var(--dsw-alias-border-l2,#666)}
.dc-btn.primary{background:rgba(77,166,255,.18);border-color:rgba(77,166,255,.5);color:#7cc0ff}
.dc-btn.danger{background:rgba(239,68,68,.15);border-color:rgba(239,68,68,.45);color:#fca5a5}
.dc-tabs{display:flex;gap:4px;padding:6px 12px 0;border-bottom:1px solid var(--dsw-alias-border-l1,#3f3f46)}
.dc-tab{padding:6px 9px;cursor:pointer;color:var(--dsw-alias-label-secondary,#a1a1aa);border-bottom:2px solid transparent;font-size:12px}
.dc-tab.on{color:var(--dsw-alias-label-primary,#fff);border-bottom-color:#4da6ff;font-weight:600}
.dc-body{flex:1;overflow:auto;padding:10px 12px;display:flex;flex-direction:column;gap:8px}
.dc-card{border:1px solid var(--dsw-alias-border-l1,#3f3f46);background:var(--dsw-alias-bg-layer-2,#202024);border-radius:8px;padding:8px 10px;display:flex;flex-direction:column;gap:6px}
.dc-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.dc-muted{color:var(--dsw-alias-label-secondary,#a1a1aa);font-size:11.5px}
.dc-badge{font-size:11px;padding:1px 6px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1,#444)}
.dc-input,.dc-select{background:var(--dsw-alias-bg-layer-1,#141417);color:inherit;border:1px solid var(--dsw-alias-border-l1,#444);border-radius:6px;padding:4px 7px;font-size:12px;min-width:80px}
.dc-input{flex:1}
`;

    function ensureStyle() {
      if (document.getElementById('dsh-cluster-style')) return;
      const el = document.createElement('style');
      el.id = 'dsh-cluster-style';
      el.textContent = CSS;
      document.head.appendChild(el);
    }

    async function callApi(payload) {
      const res = await fetch(API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      return res.json();
    }

    function currentSessionIdFromUrl() {
      try {
        const m = String(window.location.pathname || '').match(/\/sessions\/([^/?#]+)/);
        if (m && m[1]) return decodeURIComponent(m[1]);
        const qs = new URLSearchParams(window.location.search || '');
        return qs.get('session') || qs.get('sessionId') || '';
      } catch {
        return '';
      }
    }

    // Singleton shared state bus: ZERO permanent SSE connections (avoids HTTP/1.1 6-connection pool starvation)
    const uiBus = {
      open: false,
      sessionId: '',
      snap: null,
      err: '',
      inflight: false,
      listeners: new Set(),
      notify() {
        const state = { open: this.open, sessionId: this.sessionId, snap: this.snap, err: this.err };
        for (const fn of this.listeners) fn(state);
      },
      setOpen(v) {
        this.open = Boolean(v);
        this.notify();
        if (this.open) this.refresh();
      },
      toggle() {
        this.setOpen(!this.open);
      },
      setSessionId(sid) {
        const next = String(sid || '');
        if (this.sessionId === next) return;
        this.sessionId = next;
        this.notify();
        this.refresh();
      },
      async refresh() {
        if (this.inflight) return;
        this.inflight = true;
        try {
          const data = await callApi({ op: 'snapshot', sessionId: this.sessionId || '' });
          if (data && data.ok) {
            this.snap = data.snapshot;
            this.err = '';
          } else {
            this.err = (data && data.error) || '加载集群状态失败';
          }
        } catch (e) {
          this.err = e?.message || String(e);
        } finally {
          this.inflight = false;
          this.notify();
        }
      },
      subscribe(fn) {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
      },
    };

    function useUiBus() {
      const [state, setState] = useState(() => ({
        open: uiBus.open,
        sessionId: uiBus.sessionId,
        snap: uiBus.snap,
        err: uiBus.err,
      }));
      useEffect(() => uiBus.subscribe(setState), []);
      return state;
    }

    function HeaderPill(props) {
      ensureStyle();
      const hasSessionProp = props && ('sessionId' in props || 'session' in props);
      const propSid = props?.sessionId || props?.session?.id || '';
      const { snap } = useUiBus();

      useEffect(() => {
        if (hasSessionProp) uiBus.setSessionId(propSid);
      }, [hasSessionProp, propSid]);

      const enabled = Boolean(snap?.enabled);
      const activeWorkers = snap?.activeWorkerCount || 0;
      const maxC = snap?.policy?.maxConcurrent || 3;
      const label = enabled
        ? snap?.status === 'draining'
          ? `集群收尾 (${activeWorkers}/${maxC})`
          : `${snap?.policy?.topology === 'unified' ? '合体集群' : '集群'} (${activeWorkers}/${maxC})`
        : '集群: 关';

      return h(
        'button',
        {
          type: 'button',
          className: `dc-pill ${enabled ? 'on' : ''}`,
          onClick: () => uiBus.toggle(),
          title: '打开 / 收起 Agent 集群控制台',
        },
        h('span', { className: `dc-dot ${enabled ? 'on' : ''}` }),
        h('span', null, label)
      );
    }

    function buildTreeOrder(nodes) {
      const byParent = new Map();
      for (const n of nodes || []) {
        const p = n.parentNodeId || '__root__';
        if (!byParent.has(p)) byParent.set(p, []);
        byParent.get(p).push(n);
      }
      const ordered = [];
      const walk = (parentId) => {
        for (const item of byParent.get(parentId) || []) {
          ordered.push(item);
          walk(item.id);
        }
      };
      walk('__root__');
      return ordered;
    }

    function ClusterDock() {
      ensureStyle();
      const { open, sessionId, snap, err } = useUiBus();
      const [localErr, setLocalErr] = useState('');
      const [tab, setTab] = useState('tree');
      const [selectedTpl, setSelectedTpl] = useState('async-standard');
      const [exitPrompt, setExitPrompt] = useState(null);
      const [interveneTarget, setInterveneTarget] = useState(null);
      const [interveneText, setInterveneText] = useState('');
      const [intervenePin, setIntervenePin] = useState(true);
      const [roleScope, setRoleScope] = useState('global');
      const [roleDrafts, setRoleDrafts] = useState({});
      const [newRoleId, setNewRoleId] = useState('');
      const [dockSide, setDockSide] = useState('right'); // 'right' | 'left'
      const [dragPos, setDragPos] = useState(null); // { left, top } when dragged

      const onHeaderMouseDown = (e) => {
        if (e.target && e.target.closest && e.target.closest('button,select,input')) return;
        const dock = e.currentTarget.closest('.dc-dock');
        if (!dock) return;
        const rect = dock.getBoundingClientRect();
        const startX = e.clientX;
        const startY = e.clientY;
        const origLeft = rect.left;
        const origTop = rect.top;
        const onMove = (ev) => {
          const nextLeft = Math.max(8, Math.min(window.innerWidth - 160, origLeft + (ev.clientX - startX)));
          const nextTop = Math.max(8, Math.min(window.innerHeight - 120, origTop + (ev.clientY - startY)));
          setDragPos({ left: Math.round(nextLeft), top: Math.round(nextTop) });
        };
        const onUp = () => {
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
      };

      // Only poll lightly while dock is open (0 background connections when closed)
      useEffect(() => {
        if (!open) return;
        uiBus.refresh();
        const t = setInterval(() => uiBus.refresh(), 3000);
        return () => clearInterval(t);
      }, [open]);

      const orderedNodes = useMemo(() => buildTreeOrder(snap?.nodes || []), [snap]);
      const catalog = snap?.modelCatalog || [];
      const templates = snap?.templates || [];

      useEffect(() => {
        if (snap?.templateId) setSelectedTpl(snap.templateId);
        else if (snap?.defaultTemplateId) setSelectedTpl(snap.defaultTemplateId);
      }, [snap?.templateId, snap?.defaultTemplateId]);

      if (!open) return null;

      const refresh = () => uiBus.refresh();
      const displayErr = localErr || err;

      const runAction = async (payload) => {
        try {
          const res = await callApi({ sessionId: sessionId || '', ...payload });
          if (!res.ok && res.needsConfirmation) {
            setExitPrompt(res);
            return;
          }
          if (!res.ok) setLocalErr(res.error || '操作失败');
          else {
            setLocalErr('');
            setExitPrompt(null);
          }
          await uiBus.refresh();
        } catch (e) {
          setLocalErr(e?.message || String(e));
        }
      };

      const renderTopControls = () => {
        if (!sessionId) {
          return h(
            'div',
            { className: 'dc-card' },
            h('div', null, '当前为新建会话草稿页（尚未生成会话 ID）。'),
            h('div', { className: 'dc-muted' }, '发送第一条消息（或先切换到任意已有会话）后，即可在这里手动点击「开启集群」；你也可以现在先在下方「角色与模型」里配好全局默认模型。')
          );
        }
        if (snap?.isChildSession) {
          return h(
            'div',
            { className: 'dc-card' },
            h('div', null, `当前处于后台子代理会话（角色：${snap.role}）`),
            h('div', { className: 'dc-muted' }, `归属 Main 会话：${snap.mainSessionId}（请切回 Main 会话控制开关）`)
          );
        }

        if (!snap?.enabled) {
          const fc = snap?.forkContext;
          return h(
            'div',
            { className: 'dc-card' },
            h(
              'div',
              { className: 'dc-row' },
              h('span', { className: 'dc-muted' }, '架构模板：'),
              h(
                'select',
                {
                  className: 'dc-select',
                  style: { flex: 1 },
                  value: selectedTpl,
                  onChange: (e) => setSelectedTpl(e.target.value),
                },
                templates.map((t) => h('option', { key: t.id, value: t.id }, t.name))
              ),
              h(
                'button',
                {
                  className: 'dc-btn primary',
                  onClick: () =>
                    runAction({
                      op: 'enable',
                      mode: snap?.status === 'exited' ? 'resume' : 'fresh',
                      templateId: selectedTpl,
                    }),
                },
                snap?.status === 'exited' ? '恢复集群' : '开启集群'
              )
            ),
            fc &&
              h(
                'div',
                { className: 'dc-card', style: { marginTop: 4 } },
                h('div', null, `检测到由会话 ${fc.sourceMainSessionId} 分叉而来`),
                h(
                  'div',
                  { className: 'dc-row' },
                  h(
                    'button',
                    { className: 'dc-btn', onClick: () => runAction({ op: 'enable', mode: 'fresh', templateId: selectedTpl, sourceMainSessionId: fc.sourceMainSessionId }) },
                    '全新开启'
                  ),
                  fc.cleanCheckpointBeforeFork &&
                    h(
                      'button',
                      { className: 'dc-btn primary', onClick: () => runAction({ op: 'enable', mode: 'checkpoint', templateId: selectedTpl, sourceMainSessionId: fc.sourceMainSessionId }) },
                      '按分叉前检查点恢复'
                    ),
                  fc.canAdopt &&
                    h(
                      'button',
                      { className: 'dc-btn primary', onClick: () => runAction({ op: 'enable', mode: 'adopt', sourceMainSessionId: fc.sourceMainSessionId }) },
                      '过继接管原健康 Plan'
                    )
                )
              )
          );
        }

        const pol = snap.policy || {};
        return h(
          'div',
          { className: 'dc-card' },
          h(
            'div',
            { className: 'dc-row' },
            h('span', { className: 'dc-dot on' }),
            h('strong', null, `${pol.topology === 'unified' ? '合体模式' : '分离模式'} · ${snap.preset}`),
            h('span', { className: 'dc-badge' }, `并发 ${snap.activeWorkerCount}/${pol.maxConcurrent || 3}`),
            pol.requireReview && h('span', { className: 'dc-badge' }, '强制复核'),
            h('span', { className: 'dc-spacer' }),
            pol.topology !== 'unified' &&
              h('button', { className: 'dc-btn', onClick: () => runAction({ op: 'resetPlan' }) }, '重置 Plan'),
            h('button', { className: 'dc-btn danger', onClick: () => runAction({ op: 'exit', strategy: 'cancel', force: false }) }, '退出')
          ),
          exitPrompt &&
            h(
              'div',
              { className: 'dc-card', style: { borderColor: 'rgba(239,68,68,.5)' } },
              h('div', null, exitPrompt.message),
              h(
                'div',
                { className: 'dc-row' },
                h('button', { className: 'dc-btn danger', onClick: () => runAction({ op: 'exit', strategy: 'cancel', force: true }) }, '级联中止并退出'),
                h('button', { className: 'dc-btn primary', onClick: () => runAction({ op: 'exit', strategy: 'drain', force: true }) }, '收尾后退出'),
                h('button', { className: 'dc-btn', onClick: () => setExitPrompt(null) }, '取消')
              )
            )
        );
      };

      const renderTreeTab = () =>
        h(
          React.Fragment,
          null,
          interveneTarget &&
            h(
              'div',
              { className: 'dc-card', style: { borderColor: 'rgba(245,158,11,.55)' } },
              h('strong', null, `紧急直插纠偏 → ${interveneTarget.label}（自动同步 Plan & Main）`),
              h('input', {
                className: 'dc-input',
                placeholder: '输入更简单的方法或纠偏指令…',
                value: interveneText,
                onChange: (e) => setInterveneText(e.target.value),
              }),
              h(
                'div',
                { className: 'dc-row' },
                h(
                  'label',
                  { className: 'dc-row dc-muted', style: { cursor: 'pointer' } },
                  h('input', { type: 'checkbox', checked: intervenePin, onChange: (e) => setIntervenePin(e.target.checked) }),
                  '同步沉淀为高优共享经验'
                ),
                h('span', { className: 'dc-spacer' }),
                h(
                  'button',
                  {
                    className: 'dc-btn primary',
                    onClick: async () => {
                      await runAction({
                        op: 'directIntervene',
                        nodeId: interveneTarget.id,
                        message: interveneText,
                        pinAsLesson: intervenePin,
                      });
                      setInterveneTarget(null);
                      setInterveneText('');
                    },
                  },
                  '发送纠偏'
                ),
                h('button', { className: 'dc-btn', onClick: () => setInterveneTarget(null) }, '取消')
              )
            ),
          orderedNodes.length === 0
            ? h('div', { className: 'dc-muted' }, '暂无代理节点。开启集群后代理树会实时显示在这里。')
            : orderedNodes.map((n) =>
                h(
                  'div',
                  { key: n.id, className: 'dc-card', style: { marginLeft: Math.min(n.depth || 0, 4) * 14 } },
                  h(
                    'div',
                    { className: 'dc-row' },
                    h('span', {
                      className: `dc-dot ${
                        n.status === 'running'
                          ? 'on'
                          : ['blocked_by_model', 'failed'].includes(n.status)
                          ? 'err'
                          : n.status === 'waiting'
                          ? 'warn'
                          : ''
                      }`,
                    }),
                    h('strong', null, n.label || n.role),
                    h('span', { className: 'dc-badge' }, `${n.role} · d${n.depth}`),
                    h('span', { className: 'dc-badge' }, n.status),
                    n.reuseCount > 0 && h('span', { className: 'dc-badge' }, `复用×${n.reuseCount}`),
                    n.compactedCount > 0 && h('span', { className: 'dc-badge' }, `压缩×${n.compactedCount}`),
                    n.model?.model &&
                      h(
                        'span',
                        { className: 'dc-muted' },
                        `${n.model.model}${n.model.reasoningEffort ? ` (${n.model.reasoningEffort})` : ''}`
                      )
                  ),
                  n.domainTags?.length > 0 &&
                    h('div', { className: 'dc-muted' }, `领域：${n.domainTags.join(', ')}`),
                  n.summary && h('div', { className: 'dc-muted' }, n.summary),
                  n.role !== 'main' &&
                    h(
                      'div',
                      { className: 'dc-row' },
                      h('button', { className: 'dc-btn primary', onClick: () => setInterveneTarget(n) }, '直插纠偏'),
                      ['running', 'waiting'].includes(n.status) &&
                        h('button', { className: 'dc-btn danger', onClick: () => runAction({ op: 'controlNode', nodeId: n.id, action: 'cancel' }) }, '中止'),
                      h('button', { className: 'dc-btn', onClick: () => runAction({ op: 'controlNode', nodeId: n.id, action: 'discard' }) }, '作废'),
                      h('button', { className: 'dc-btn', onClick: () => runAction({ op: 'controlNode', nodeId: n.id, action: 'retry' }) }, '重派')
                    )
                )
              )
        );

      const renderLessonsTab = () =>
        h(
          React.Fragment,
          null,
          h('strong', null, `本集群作用域经验 (${(snap?.lessons || []).length})`),
          (snap?.lessons || []).length === 0
            ? h('div', { className: 'dc-muted' }, '暂无经验。子代理完工汇报或用户纠偏沉淀的经验会按作用域记录在此（绝不破坏 System Prompt 缓存）。')
            : (snap?.lessons || []).slice().reverse().map((l) =>
                h(
                  'div',
                  { key: l.id, className: 'dc-card' },
                  h(
                    'div',
                    { className: 'dc-row' },
                    h('span', { className: 'dc-badge' }, l.id),
                    h('span', { className: 'dc-badge' }, l.source === 'user' ? '用户钦定' : l.visibility),
                    (l.tags || []).map((t) => h('span', { key: t, className: 'dc-badge' }, `#${t}`)),
                    h('span', { className: 'dc-spacer' }),
                    !l.promoted &&
                      h('button', { className: 'dc-btn primary', onClick: () => runAction({ op: 'promoteLesson', lessonId: l.id }) }, '沉淀到全局')
                  ),
                  h('div', null, l.text)
                )
              ),
          h('strong', { style: { marginTop: 6 } }, `全局跨会话经验 (${(snap?.globalLessons || []).length})`),
          (snap?.globalLessons || []).slice(-10).reverse().map((l) =>
            h('div', { key: l.id, className: 'dc-card' }, h('div', null, l.text))
          )
        );

      const renderInboxTab = () =>
        h(
          React.Fragment,
          null,
          h('strong', null, `Plan Inbox (${(snap?.inbox || []).length})`),
          (snap?.inbox || []).slice(-12).reverse().map((m) =>
            h(
              'div',
              { key: m.id, className: 'dc-card' },
              h(
                'div',
                { className: 'dc-row' },
                h('span', { className: 'dc-badge' }, m.type),
                h('span', { className: 'dc-badge' }, m.status),
                h('span', { className: 'dc-spacer' }),
                m.status === 'pending' &&
                  h('button', { className: 'dc-btn danger', onClick: () => runAction({ op: 'retractInbox', messageId: m.id }) }, '撤回')
              ),
              h('div', null, m.content)
            )
          ),
          h('strong', { style: { marginTop: 6 } }, `干净检查点 (${(snap?.checkpoints || []).length})`),
          (snap?.checkpoints || []).slice(-10).reverse().map((cp) =>
            h(
              'div',
              { key: cp.id, className: 'dc-card' },
              h(
                'div',
                { className: 'dc-row' },
                h('span', { className: 'dc-badge' }, cp.id),
                cp.final && h('span', { className: 'dc-badge' }, '最终完工'),
                h('span', { className: 'dc-spacer' }),
                snap?.enabled &&
                  snap?.policy?.topology !== 'unified' &&
                  h('button', { className: 'dc-btn primary', onClick: () => runAction({ op: 'resetPlan', checkpointId: cp.id }) }, '从此恢复 Plan')
              ),
              h('div', null, cp.summary)
            )
          )
        );

      const renderRolesTab = () => {
        const rolesObj = roleScope === 'session' && snap?.roles ? snap.roles : snap?.defaultRoles || {};
        const rolesList = Object.values(rolesObj);

        const getDraft = (r) =>
          roleDrafts[`${roleScope}:${r.id}`] || {
            modelMode: r.modelPolicy?.mode || 'inherit',
            provider: r.modelPolicy?.defaultModel?.provider || (catalog[0]?.id || ''),
            model: r.modelPolicy?.defaultModel?.model || '',
            poolModels: (r.modelPolicy?.allowedModels || []).map((m) => `${m.provider || ''}:${m.model}`),
            effortMode: r.effortPolicy?.mode || 'inherit',
            defaultEffort: r.effortPolicy?.defaultEffort || 'medium',
            minEffort: r.effortPolicy?.minEffort || 'low',
            maxEffort: r.effortPolicy?.maxEffort || 'high',
            onExceed: r.effortPolicy?.onExceed || 'clamp',
          };

        const setDraft = (r, next) =>
          setRoleDrafts((prev) => ({ ...prev, [`${roleScope}:${r.id}`]: next }));

        return h(
          React.Fragment,
          null,
          h(
            'div',
            { className: 'dc-row' },
            h('span', { className: 'dc-muted' }, '配置范围：'),
            h('button', { className: `dc-btn ${roleScope === 'global' ? 'primary' : ''}`, onClick: () => setRoleScope('global') }, '全局默认'),
            snap?.enabled &&
              h('button', { className: `dc-btn ${roleScope === 'session' ? 'primary' : ''}`, onClick: () => setRoleScope('session') }, '仅当前会话')
          ),
          rolesList.map((r) => {
            const d = getDraft(r);
            const curProvider = catalog.find((p) => p.id === d.provider) || catalog[0];
            const modelsOfProvider = curProvider?.models || [];
            const curModelMeta = modelsOfProvider.find((m) => m.id === d.model);
            const supportedEfforts =
              curModelMeta && curModelMeta.reasoningEfforts?.length > 0
                ? curModelMeta.reasoningEfforts
                : EFFORTS;

            return h(
              'div',
              { key: r.id, className: 'dc-card' },
              h(
                'div',
                { className: 'dc-row' },
                h('strong', null, r.title || r.id),
                h('span', { className: 'dc-badge' }, r.canSpawn ? `可派生 d≤${r.maxDepth}` : '叶子禁派生'),
                r.blindReview && h('span', { className: 'dc-badge' }, '盲审隔离')
              ),
              h(
                'div',
                { className: 'dc-row' },
                h('span', { className: 'dc-muted' }, '模型：'),
                h(
                  'select',
                  {
                    className: 'dc-select',
                    value: d.modelMode,
                    onChange: (e) => setDraft(r, { ...d, modelMode: e.target.value }),
                  },
                  h('option', { value: 'inherit' }, '继承会话默认'),
                  h('option', { value: 'pinned' }, '固定锁定'),
                  h('option', { value: 'pool' }, '候选池范围')
                ),
                d.modelMode !== 'inherit' &&
                  h(
                    'select',
                    {
                      className: 'dc-select',
                      value: d.provider,
                      onChange: (e) => setDraft(r, { ...d, provider: e.target.value, model: '' }),
                    },
                    catalog.length === 0
                      ? h('option', { value: d.provider || 'workbuddy' }, d.provider || 'workbuddy')
                      : catalog.map((p) => h('option', { key: p.id, value: p.id }, p.displayName || p.id))
                  ),
                d.modelMode !== 'inherit' &&
                  (modelsOfProvider.length > 0
                    ? h(
                        'select',
                        {
                          className: 'dc-select',
                          style: { flex: 1 },
                          value: d.model,
                          onChange: (e) => setDraft(r, { ...d, model: e.target.value }),
                        },
                        h('option', { value: '' }, '选择首选模型…'),
                        modelsOfProvider.map((m) => h('option', { key: m.id, value: m.id }, `${m.name} (${m.id})`))
                      )
                    : h('input', {
                        className: 'dc-input',
                        placeholder: 'model id',
                        value: d.model,
                        onChange: (e) => setDraft(r, { ...d, model: e.target.value }),
                      }))
              ),
              h(
                'div',
                { className: 'dc-row' },
                h('span', { className: 'dc-muted' }, '思考强度：'),
                h(
                  'select',
                  {
                    className: 'dc-select',
                    value: d.effortMode,
                    onChange: (e) => setDraft(r, { ...d, effortMode: e.target.value }),
                  },
                  h('option', { value: 'inherit' }, '继承默认'),
                  h('option', { value: 'pinned' }, '固定档位'),
                  h('option', { value: 'range' }, '区间范围')
                ),
                d.effortMode === 'pinned' &&
                  h(
                    'select',
                    {
                      className: 'dc-select',
                      value: d.defaultEffort,
                      onChange: (e) => setDraft(r, { ...d, defaultEffort: e.target.value }),
                    },
                    supportedEfforts.map((ef) => h('option', { key: ef, value: ef }, ef))
                  ),
                d.effortMode === 'range' &&
                  h(
                    React.Fragment,
                    null,
                    h(
                      'select',
                      { className: 'dc-select', value: d.minEffort, onChange: (e) => setDraft(r, { ...d, minEffort: e.target.value }) },
                      supportedEfforts.map((ef) => h('option', { key: ef, value: ef }, `下限:${ef}`))
                    ),
                    h(
                      'select',
                      { className: 'dc-select', value: d.maxEffort, onChange: (e) => setDraft(r, { ...d, maxEffort: e.target.value }) },
                      supportedEfforts.map((ef) => h('option', { key: ef, value: ef }, `上限:${ef}`))
                    )
                  ),
                h('span', { className: 'dc-spacer' }),
                h(
                  'button',
                  {
                    className: 'dc-btn primary',
                    onClick: () => {
                      const defModel = d.model ? { provider: d.provider, model: d.model } : null;
                      const allowedModels =
                        d.modelMode === 'pool'
                          ? modelsOfProvider
                              .filter((m) => d.poolModels.includes(`${d.provider}:${m.id}`) || m.id === d.model)
                              .map((m) => ({ provider: d.provider, model: m.id }))
                          : defModel
                          ? [defModel]
                          : [];
                      runAction({
                        op: 'setRolePolicy',
                        scope: roleScope,
                        roleId: r.id,
                        patch: {
                          modelPolicy: { mode: d.modelMode, defaultModel: defModel, allowedModels },
                          effortPolicy: {
                            mode: d.effortMode,
                            defaultEffort: d.defaultEffort,
                            minEffort: d.minEffort,
                            maxEffort: d.maxEffort,
                            onExceed: d.onExceed,
                          },
                        },
                      });
                    },
                  },
                  '保存策略'
                )
              )
            );
          }),
          h(
            'div',
            { className: 'dc-card' },
            h('strong', null, '新增自定义子代理角色'),
            h(
              'div',
              { className: 'dc-row' },
              h('input', {
                className: 'dc-input',
                placeholder: '角色 ID（如 researcher / tester）',
                value: newRoleId,
                onChange: (e) => setNewRoleId(e.target.value),
              }),
              h(
                'button',
                {
                  className: 'dc-btn primary',
                  onClick: async () => {
                    if (!newRoleId.trim()) return;
                    await runAction({
                      op: 'setRolePolicy',
                      scope: 'global',
                      roleId: newRoleId.trim(),
                      patch: { title: newRoleId.trim(), canSpawn: false, allowPlanSpawn: true },
                    });
                    setNewRoleId('');
                  },
                },
                '添加角色'
              )
            )
          )
        );
      };

      const dockStyle = dragPos ? { left: `${dragPos.left}px`, top: `${dragPos.top}px`, right: 'auto' } : undefined;
      return h(
        'div',
        { className: `dc-dock ${dockSide === 'left' && !dragPos ? 'left' : ''}`, style: dockStyle },
        h(
          'div',
          { className: 'dc-head', onMouseDown: onHeaderMouseDown, title: '按住标题栏可自由拖动' },
          h('div', { className: 'dc-title' }, h('span', { className: `dc-dot ${snap?.enabled ? 'on' : ''}` }), 'Agent 集群控制台'),
          h('span', { className: 'dc-spacer' }),
          h(
            'button',
            {
              className: 'dc-btn',
              title: '切换靠左/靠右停靠（避开 RedTeam 等右侧面板）',
              onClick: () => {
                setDragPos(null);
                setDockSide((s) => (s === 'right' ? 'left' : 'right'));
              },
            },
            dockSide === 'right' ? '← 靠左' : '靠右 →'
          ),
          h('button', { className: 'dc-btn', onClick: refresh }, '刷新'),
          h('button', { className: 'dc-btn', onClick: () => uiBus.setOpen(false) }, '收起')
        ),
        h(
          'div',
          { className: 'dc-tabs' },
          h('div', { className: `dc-tab ${tab === 'tree' ? 'on' : ''}`, onClick: () => setTab('tree') }, '代理树'),
          h('div', { className: `dc-tab ${tab === 'lessons' ? 'on' : ''}`, onClick: () => setTab('lessons') }, '经验板'),
          h('div', { className: `dc-tab ${tab === 'inbox' ? 'on' : ''}`, onClick: () => setTab('inbox') }, 'Inbox/检查点'),
          h('div', { className: `dc-tab ${tab === 'roles' ? 'on' : ''}`, onClick: () => setTab('roles') }, '角色与模型')
        ),
        h(
          'div',
          { className: 'dc-body' },
          displayErr && h('div', { className: 'dc-card', style: { borderColor: 'rgba(239,68,68,.5)', color: '#fca5a5' } }, displayErr),
          renderTopControls(),
          tab === 'tree' && renderTreeTab(),
          tab === 'lessons' && renderLessonsTab(),
          tab === 'inbox' && renderInboxTab(),
          tab === 'roles' && renderRolesTab()
        )
      );
    }

    // Invisible listener to reliably capture DSH's active sessionId from conversation.input.right
    function SessionSync(props) {
      const hasSessionProp = props && ('sessionId' in props || 'session' in props);
      const propSid = props?.sessionId || props?.session?.id || '';
      useEffect(() => {
        if (hasSessionProp) uiBus.setSessionId(propSid);
      }, [hasSessionProp, propSid]);
      return null;
    }

    function TabRowClusterMount() {
      ensureStyle();
      const { open, snap } = useUiBus();
      const [host, setHost] = useState(null);

      useEffect(() => {
        let dead = false;
        const ensure = () => {
          if (dead || typeof document === 'undefined') return;
          const row =
            document.querySelector('[data-conversation-tabs]') ||
            document.querySelector('[data-conversation-tabrow]') ||
            document.querySelector("[role='tablist'][aria-label*='对话' i]") ||
            document.querySelector("[class*='conversation' i][class*='tab' i][class*='row' i]");
          if (!row) {
            setHost((prev) => (prev ? null : prev));
            return;
          }
          let el = row.querySelector(':scope > .dc-tab-chip');
          if (!el) {
            el = document.createElement('div');
            el.className = 'dc-tab-chip';
            el.setAttribute('data-testid', 'dsh-cluster-tab-chip');
            const purgeChip = row.querySelector(':scope > .dshp-tab-chip');
            if (purgeChip && purgeChip.nextSibling) {
              row.insertBefore(el, purgeChip.nextSibling);
            } else {
              row.appendChild(el);
            }
          }
          setHost((prev) => (prev === el ? prev : el));
        };
        ensure();
        const obs = typeof MutationObserver !== 'undefined' ? new MutationObserver(() => ensure()) : null;
        if (obs) obs.observe(document.body, { childList: true, subtree: true });
        const iv = setInterval(ensure, 1000);
        return () => {
          dead = true;
          if (obs) obs.disconnect();
          clearInterval(iv);
        };
      }, []);

      if (!host) return null;
      const enabled = Boolean(snap?.enabled);
      const activeWorkers = snap?.activeWorkerCount || 0;
      const maxC = snap?.policy?.maxConcurrent || 3;
      const label = enabled ? `集群 (${activeWorkers}/${maxC})` : '集群';

      const btn = h(
        'button',
        {
          type: 'button',
          className: `dc-tab-btn ${open || enabled ? 'on' : ''}`,
          title: enabled ? 'Agent 集群运行中 · 点击打开控制台' : 'Agent 集群 · 点击打开控制台',
          onClick: () => uiBus.toggle(),
        },
        enabled && h('span', { className: 'dc-dot on' }),
        h('span', null, label)
      );

      try {
        const rd = require('react-dom');
        if (rd && typeof rd.createPortal === 'function') return rd.createPortal(btn, host);
      } catch {
        // fallback ignored
      }
      return null;
    }

    function apply(ctx) {
      const slots = ctx?.get?.('slots') || ctx?.slots;
      if (!slots) return;
      ensureStyle();
      // Zero-footprint sessionId sync hook
      slots.inject('conversation.input.right', () =>
        slots.register(
          { name: 'conversation.input.right', id: 'dsh-cluster-session-sync', order: 99 },
          (props) => h(SessionSync, props)
        )
      );
      // Mount tab button next to dsh-purge in conversation tab row + dockable console overlay
      slots.inject('shell.overlay', () =>
        slots.register(
          { name: 'shell.overlay', id: 'dsh-cluster-dock', order: 25 },
          () => h(React.Fragment, null, h(TabRowClusterMount), h(ClusterDock))
        )
      );
    }

    exports.inject = inject;
    exports.apply = apply;
    exports.default = { inject, apply };
    return module.exports;
  },
});
