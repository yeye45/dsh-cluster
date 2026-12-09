/**
 * dsh-cluster — Native DSH conversation.view tab page (zero external deps).
 * Renders "集群" as a first-class native session view tab alongside 对话 / 轨迹 / 上下文 / 编队.
 */
window.__ModuleLoader__.load({
  id: 'dsh-cluster',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback, useMemo, useRef, useId } = React;

    const inject = ['slots'];
    const API = '/api/dsh-cluster';
    const EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'max'];
    const HERO_TEMPLATE_LABELS = new Map([
      ['async-standard', '异步标准'],
      ['async-strict-review', '严格复核'],
      ['unified-direct', '合体直连'],
      ['redteam-async', '红队异步'],
    ]);

    const CSS = `
.dc-page{width:100%;height:100%;overflow:auto;box-sizing:border-box;padding:16px 20px 64px;
  color:var(--dsw-alias-label-primary,#18181b);background:var(--dsw-alias-bg-layer-0,transparent);
  font-size:13px;line-height:1.55;font-family:inherit}
.dc-wrap{max-width:1120px;margin:0 auto;display:flex;flex-direction:column;gap:14px}
.dc-hero{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;
  padding:14px 18px;border-radius:14px;
  border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.22));
  background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.04))}
.dc-hero-left{display:flex;flex-direction:column;gap:3px}
.dc-hero-title{font-size:16px;font-weight:600;display:flex;align-items:center;gap:8px}
.dc-hero-sub{font-size:12px;color:var(--dsw-alias-label-secondary,#71717a)}
.dc-stats{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dc-stat{padding:6px 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2));
  background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.05));min-width:68px}
.dc-stat-k{font-size:11px;color:var(--dsw-alias-label-secondary,#71717a)}
.dc-stat-v{font-size:15px;font-weight:600;display:flex;align-items:center;gap:5px}
.dc-mini-btn{width:20px;height:20px;padding:0;display:inline-flex;align-items:center;justify-content:center;
  border-radius:6px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.3));
  background:var(--dsw-alias-bg-layer-0,transparent);color:inherit;font-size:13px;line-height:1;cursor:pointer}
.dc-mini-btn:hover{border-color:var(--dsw-alias-brand-primary,#2563eb);color:var(--dsw-alias-brand-primary,#2563eb)}
.dc-dot{width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-label-tertiary,#9ca3af);display:inline-block;flex:none}
.dc-dot.on{background:#10b981;box-shadow:0 0 0 3px rgba(16,185,129,.18)}
.dc-dot.warn{background:#f59e0b}
.dc-dot.err{background:#ef4444}
.dc-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:12px 16px;border-radius:12px;
  border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.22));
  background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.03))}
.dc-tabs{display:flex;gap:6px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2));padding-bottom:8px}
.dc-tab{padding:5px 12px;border-radius:8px;cursor:pointer;font-size:12.5px;border:1px solid transparent;
  color:var(--dsw-alias-label-secondary,#71717a);background:transparent}
.dc-tab:hover{color:var(--dsw-alias-label-primary,#18181b);background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08))}
.dc-tab.on{color:var(--dsw-alias-brand-primary,#2563eb);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 10%,transparent);
  border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 28%,transparent);font-weight:600}
.dc-card{border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.22));
  background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.03));
  border-radius:12px;padding:12px 14px;display:flex;flex-direction:column;gap:8px}
.dc-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:12px}
.dc-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dc-spacer{flex:1}
.dc-muted{color:var(--dsw-alias-label-secondary,#71717a);font-size:12px}
.dc-badge{font-size:11px;padding:2px 8px;border-radius:999px;
  border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.25));
  background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.07));
  color:var(--dsw-alias-label-secondary,#52525b)}
.dc-btn{border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.28));
  background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.06));
  color:var(--dsw-alias-label-primary,#18181b);
  border-radius:8px;padding:5px 11px;font-size:12.5px;cursor:pointer;font-family:inherit;white-space:nowrap}
.dc-btn:hover{border-color:var(--dsw-alias-border-l2,rgba(128,128,128,.45))}
.dc-btn.primary{background:var(--dsw-alias-brand-primary,#2563eb);border-color:var(--dsw-alias-brand-primary,#2563eb);color:#fff}
.dc-btn.primary:hover{opacity:.92}
.dc-btn.danger{background:rgba(239,68,68,.1);border-color:rgba(239,68,68,.38);color:#dc2626}
.dc-input,.dc-select{background:var(--dsw-alias-bg-layer-0,transparent);color:var(--dsw-alias-label-primary,#18181b);
  border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.28));border-radius:8px;padding:5px 9px;font-size:12.5px;font-family:inherit}
.dc-input{flex:1;min-width:140px}
.dc-pool-box{display:flex;flex-wrap:wrap;gap:6px;padding:6px 8px;border-radius:8px;
  border:1px dashed var(--dsw-alias-border-l1,rgba(128,128,128,.3));max-height:110px;overflow:auto}
.dc-pool-item{display:inline-flex;align-items:center;gap:4px;font-size:11.5px;padding:2px 6px;border-radius:6px;
  background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.07));cursor:pointer}
.dc-hero-chip{display:inline-flex;align-items:center;margin-right:6px;min-width:0;max-width:100%}
.dc-hero-btn{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:min(190px,46vw);
  min-height:28px;padding:0 10px;border-radius:999px;font:inherit;font-size:12px;line-height:1.2;
  border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.30));background:transparent;
  color:var(--dsw-alias-label-primary,CanvasText);cursor:pointer;white-space:nowrap}
.dc-hero-btn:hover,.dc-hero-btn[aria-expanded=true]{background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.10))}
.dc-hero-btn[aria-disabled=true]{cursor:default;opacity:.75}
.dc-hero-btn:focus-visible,.dc-hero-option:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:1px}
.dc-hero-value{min-width:0;overflow:hidden;text-overflow:ellipsis;color:var(--dsw-alias-label-secondary,#71717a)}
.dc-hero-btn.on .dc-hero-value{color:var(--dsw-alias-brand-primary,#2563eb);font-weight:600}
.dc-hero-chevron{flex:none;width:5px;height:5px;margin:0 2px 3px 0;transform:rotate(45deg);
  border:solid currentColor;border-width:0 1.4px 1.4px 0;opacity:.65}
.dc-hero-menu{position:fixed;inset:auto;margin:0;width:min(310px,calc(100vw - 16px));box-sizing:border-box;
  overflow:auto;overscroll-behavior:contain;padding:5px;border-radius:12px;
  border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.25));
  background:var(--dsw-alias-bg-layer-1,Canvas);color:var(--dsw-alias-label-primary,CanvasText);
  box-shadow:0 8px 28px rgba(0,0,0,.16),0 2px 6px rgba(0,0,0,.08);font-size:13px;line-height:1.4}
.dc-hero-menu-heading{padding:6px 8px 7px;font-weight:600}
.dc-hero-menu-hint{margin-top:2px;color:var(--dsw-alias-label-secondary,#71717a);font-size:11px;font-weight:400}
.dc-hero-option{display:flex;align-items:center;gap:6px;justify-content:space-between;width:100%;min-height:34px;
  box-sizing:border-box;padding:6px 8px;border:0;border-radius:7px;background:transparent;color:inherit;
  font:inherit;text-align:left;overflow-wrap:anywhere;cursor:pointer}
.dc-hero-option:hover,.dc-hero-option:focus-visible{background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.10))}
.dc-hero-option[aria-checked=true]{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 9%,transparent)}
.dc-hero-check{flex:none;color:var(--dsw-alias-brand-primary,#2563eb);font-weight:600}
.dc-hero-divider{margin:4px 3px;border-top:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.22))}
`;

    function ensureStyle() {
      const id = 'dsh-cluster-tab-style-v2';
      if (typeof document === 'undefined') return;
      let el = document.getElementById(id);
      if (el?.textContent === CSS) return;
      if (!el) {
        el = document.createElement('style');
        el.id = id;
        document.head.appendChild(el);
      }
      el.textContent = CSS;
    }

    async function callApi(payload, signal) {
      const res = await fetch(API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
      });
      return res.json();
    }

    // Lightweight shared sessionId cache in case conversation.view props omit sessionId
    const sessionBus = {
      sessionId: '',
      listeners: new Set(),
      set(sid) {
        const next = String(sid || '');
        if (this.sessionId === next) return;
        this.sessionId = next;
        for (const fn of this.listeners) fn(this.sessionId);
      },
      subscribe(fn) {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
      },
    };

    function SessionSync(props) {
      const hasSessionProp = props && ('sessionId' in props || 'session' in props);
      const propSid = props?.sessionId || props?.session?.id || '';
      useEffect(() => {
        if (hasSessionProp) sessionBus.set(propSid);
      }, [hasSessionProp, propSid]);
      return null;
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

    function ClusterTabPage(props) {
      ensureStyle();
      const propSid = props?.sessionId || props?.session?.id || props?.agent?.session?.id || '';
      const [busSid, setBusSid] = useState(sessionBus.sessionId);
      useEffect(() => sessionBus.subscribe(setBusSid), []);
      const sessionId = String(propSid || busSid || '');

      const [loadedSnap, setSnap] = useState(null);
      const snap = loadedSnap?.sessionId === sessionId ? loadedSnap : null;
      const [err, setErr] = useState('');
      const [tab, setTab] = useState('tree');
      const [selectedTpl, setSelectedTpl] = useState('async-standard');
      const [exitPrompt, setExitPrompt] = useState(null);
      const [interveneTarget, setInterveneTarget] = useState(null);
      const [interveneText, setInterveneText] = useState('');
      const [intervenePin, setIntervenePin] = useState(true);
      const [roleScope, setRoleScope] = useState('global');
      const [roleDrafts, setRoleDrafts] = useState({});
      const [newRoleId, setNewRoleId] = useState('');
      const [newRoleCanSpawn, setNewRoleCanSpawn] = useState(false);
      const [newRoleMaxDepth, setNewRoleMaxDepth] = useState(2);

      const refresh = useCallback(async () => {
        try {
          const data = await callApi({ op: 'snapshot', sessionId });
          if (data && data.ok) {
            setSnap(data.snapshot);
            setErr('');
          } else {
            setErr((data && data.error) || '加载集群状态失败');
          }
        } catch (e) {
          setErr(e?.message || String(e));
        }
      }, [sessionId]);

      useEffect(() => {
        refresh();
        const t = setInterval(refresh, 3000);
        return () => clearInterval(t);
      }, [refresh]);

      useEffect(() => {
        if (snap?.templateId) setSelectedTpl(snap.templateId);
        else if (snap?.defaultTemplateId) setSelectedTpl(snap.defaultTemplateId);
      }, [snap?.templateId, snap?.defaultTemplateId]);

      const orderedNodes = useMemo(() => buildTreeOrder(snap?.nodes || []), [snap]);
      const catalog = snap?.modelCatalog || [];
      const templates = snap?.templates || [];

      const runAction = async (payload) => {
        try {
          const res = await callApi({ sessionId, ...payload });
          if (!res.ok && res.needsConfirmation) {
            setExitPrompt(res);
            return;
          }
          if (!res.ok) setErr(res.error || '操作失败');
          else {
            setErr('');
            setExitPrompt(null);
          }
          await refresh();
        } catch (e) {
          setErr(e?.message || String(e));
        }
      };

      const enabled = Boolean(snap?.enabled);
      const curTplObj = templates.find((t) => t.id === selectedTpl) || templates[0] || {};
      const pol = enabled ? (snap?.policy || {}) : curTplObj;
      const curMaxConcurrent = Number(pol.maxConcurrent || 3);

      const adjustMaxConcurrent = (delta) => {
        const next = Math.max(1, Math.min(20, curMaxConcurrent + delta));
        if (next === curMaxConcurrent) return;
        if (enabled && sessionId) {
          runAction({ op: 'setTemplate', templateId: snap?.templateId || selectedTpl, policyOverrides: { maxConcurrent: next } });
        } else {
          runAction({ op: 'upsertTemplate', template: { ...curTplObj, id: curTplObj.id || selectedTpl, maxConcurrent: next } });
        }
      };

      const toggleRequireReview = (checked) => {
        if (enabled && sessionId) {
          runAction({ op: 'setTemplate', templateId: snap?.templateId || selectedTpl, policyOverrides: { requireReview: checked } });
        } else {
          runAction({ op: 'upsertTemplate', template: { ...curTplObj, id: curTplObj.id || selectedTpl, requireReview: checked } });
        }
      };

      const renderControlBar = () => {
        if (!sessionId) {
          return h(
            'div',
            { className: 'dc-bar' },
            h('span', { className: 'dc-muted' }, '当前会话尚未生成 ID（新建草稿页）。发出首条消息或切换至任意会话后，即可在此手动开启集群；你现在可以先在下方「角色与模型」里配好全局默认。')
          );
        }
        if (snap?.isChildSession) {
          return h(
            'div',
            { className: 'dc-bar' },
            h('strong', null, `当前为后台子代理会话（角色：${snap.role}）`),
            h('span', { className: 'dc-muted' }, `归属 Main 会话：${snap.mainSessionId}，请切回 Main 会话管理开关。`)
          );
        }
        if (!enabled) {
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
                snap?.status === 'exited' ? '恢复上次集群' : '开启集群模式'
              ),
              snap?.status === 'exited' &&
                h(
                  'button',
                  {
                    className: 'dc-btn',
                    onClick: () => runAction({ op: 'enable', mode: 'fresh', templateId: selectedTpl }),
                  },
                  '全新开启'
                )
            ),
            fc &&
              h(
                'div',
                { className: 'dc-row', style: { paddingTop: 4 } },
                h('span', { className: 'dc-muted' }, `检测到分叉自会话 ${fc.sourceMainSessionId}：`),
                fc.cleanCheckpointBeforeFork &&
                  h(
                    'button',
                    {
                      className: 'dc-btn primary',
                      onClick: () =>
                        runAction({
                          op: 'enable',
                          mode: 'checkpoint',
                          templateId: selectedTpl,
                          sourceMainSessionId: fc.sourceMainSessionId,
                        }),
                    },
                    '按分叉前检查点恢复'
                  ),
                fc.canAdopt &&
                  h(
                    'button',
                    {
                      className: 'dc-btn primary',
                      onClick: () =>
                        runAction({
                          op: 'enable',
                          mode: 'adopt',
                          sourceMainSessionId: fc.sourceMainSessionId,
                        }),
                    },
                    '过继接管原健康 Plan'
                  )
              )
          );
        }

        return h(
          'div',
          { className: 'dc-card' },
            h(
              'div',
              { className: 'dc-row' },
              h('span', { className: 'dc-dot on' }),
              h('strong', null, `${pol.topology === 'unified' ? '合体直连模式' : 'Main / Plan 异步分离'} · Preset: ${snap.preset}`),
              h('span', { className: 'dc-badge' }, `并发 ${snap.activeWorkerCount || 0}/${curMaxConcurrent}`),
              h(
                'label',
                { className: 'dc-row dc-muted', style: { cursor: 'pointer', gap: 4 } },
                h('input', {
                  type: 'checkbox',
                  checked: Boolean(pol.requireReview),
                  onChange: (e) => toggleRequireReview(e.target.checked),
                }),
                '强制复核'
              ),
              h('span', { className: 'dc-spacer' }),
              pol.topology !== 'unified' &&
                h('button', { className: 'dc-btn', onClick: () => runAction({ op: 'resetPlan' }) }, '重置 Plan'),
              h(
                'button',
                {
                  className: 'dc-btn danger',
                  onClick: () => runAction({ op: 'exit', strategy: 'cancel', force: false }),
                },
                '退出集群'
              )
            ),
          exitPrompt &&
            h(
              'div',
              { className: 'dc-row', style: { paddingTop: 6 } },
              h('span', { style: { color: '#dc2626' } }, exitPrompt.message),
              h('span', { className: 'dc-spacer' }),
              h('button', { className: 'dc-btn danger', onClick: () => runAction({ op: 'exit', strategy: 'cancel', force: true }) }, '级联中止并退出'),
              h('button', { className: 'dc-btn primary', onClick: () => runAction({ op: 'exit', strategy: 'drain', force: true }) }, '等收尾后退出'),
              h('button', { className: 'dc-btn', onClick: () => setExitPrompt(null) }, '取消')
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
              h(
                'div',
                { className: 'dc-row' },
                h('input', {
                  className: 'dc-input',
                  placeholder: '输入更简单的方法或纠偏指令…',
                  value: interveneText,
                  onChange: (e) => setInterveneText(e.target.value),
                }),
                h(
                  'label',
                  { className: 'dc-row dc-muted', style: { cursor: 'pointer' } },
                  h('input', { type: 'checkbox', checked: intervenePin, onChange: (e) => setIntervenePin(e.target.checked) }),
                  '沉淀为共享经验'
                ),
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
            ? h('div', { className: 'dc-card dc-muted' }, '暂无代理节点。开启集群并在「对话」页发送目标后，代理树会实时展开在此。')
            : h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
                orderedNodes.map((n) =>
                  h(
                    'div',
                    { key: n.id, className: 'dc-card', style: { marginLeft: Math.min(n.depth || 0, 4) * 20 } },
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
                      h('span', { className: 'dc-badge' }, `${n.role} · 深度 ${n.depth}`),
                      h('span', { className: 'dc-badge' }, n.status),
                      n.reuseCount > 0 && h('span', { className: 'dc-badge' }, `热复用×${n.reuseCount}`),
                      n.compactedCount > 0 && h('span', { className: 'dc-badge' }, `压缩×${n.compactedCount}`),
                      n.model?.model &&
                        h(
                          'span',
                          { className: 'dc-muted' },
                          `${n.model.model}${n.model.reasoningEffort ? ` (${n.model.reasoningEffort})` : ''}`
                        ),
                      h('span', { className: 'dc-spacer' }),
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
                    ),
                    n.domainTags?.length > 0 && h('div', { className: 'dc-muted' }, `领域标签：${n.domainTags.join(', ')}`),
                    n.summary && h('div', { className: 'dc-muted' }, n.summary)
                  )
                )
              )
        );

      const renderLessonsTab = () =>
        h(
          'div',
          { className: 'dc-grid' },
          h(
            'div',
            { className: 'dc-card' },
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
                )
          ),
          h(
            'div',
            { className: 'dc-card' },
            h('strong', null, `全局跨会话经验 (${(snap?.globalLessons || []).length})`),
            (snap?.globalLessons || []).length === 0
              ? h('div', { className: 'dc-muted' }, '暂无全局沉淀经验。')
              : (snap?.globalLessons || []).slice(-12).reverse().map((l) =>
                  h('div', { key: l.id, className: 'dc-card' }, h('div', null, l.text))
                )
          )
        );

      const renderInboxTab = () =>
        h(
          'div',
          { className: 'dc-grid' },
          h(
            'div',
            { className: 'dc-card' },
            h('strong', null, `Plan 异步收件箱 (${(snap?.inbox || []).length})`),
            (snap?.inbox || []).length === 0
              ? h('div', { className: 'dc-muted' }, '暂无收件箱消息。')
              : (snap?.inbox || []).slice(-12).reverse().map((m) =>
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
                )
          ),
          h(
            'div',
            { className: 'dc-card' },
            h('strong', null, `干净检查点 (${(snap?.checkpoints || []).length})`),
            (snap?.checkpoints || []).length === 0
              ? h('div', { className: 'dc-muted' }, '暂无检查点。')
              : (snap?.checkpoints || []).slice(-10).reverse().map((cp) =>
                  h(
                    'div',
                    { key: cp.id, className: 'dc-card' },
                    h(
                      'div',
                      { className: 'dc-row' },
                      h('span', { className: 'dc-badge' }, cp.id),
                      cp.final && h('span', { className: 'dc-badge' }, '最终完工'),
                      h('span', { className: 'dc-spacer' }),
                      enabled &&
                        pol.topology !== 'unified' &&
                        h('button', { className: 'dc-btn primary', onClick: () => runAction({ op: 'resetPlan', checkpointId: cp.id }) }, '从此恢复 Plan')
                    ),
                    h('div', null, cp.summary)
                  )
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
            enabled &&
              h('button', { className: `dc-btn ${roleScope === 'session' ? 'primary' : ''}`, onClick: () => setRoleScope('session') }, '仅当前会话')
          ),
          h(
            'div',
            { className: 'dc-grid' },
            rolesList.map((r) => {
              const d = getDraft(r);
              const curProvider = catalog.find((p) => p.id === d.provider) || catalog[0];
              const modelsOfProvider = curProvider?.models || [];
              const curModelMeta = modelsOfProvider.find((m) => m.id === d.model);
              const supportedEfforts =
                curModelMeta && curModelMeta.reasoningEfforts?.length > 0 ? curModelMeta.reasoningEfforts : EFFORTS;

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
                    { className: 'dc-select', value: d.modelMode, onChange: (e) => setDraft(r, { ...d, modelMode: e.target.value }) },
                    h('option', { value: 'inherit' }, '继承会话默认'),
                    h('option', { value: 'pinned' }, '固定锁定'),
                    h('option', { value: 'pool' }, '候选池范围')
                  ),
                  d.modelMode !== 'inherit' &&
                    h(
                      'select',
                      { className: 'dc-select', value: d.provider, onChange: (e) => setDraft(r, { ...d, provider: e.target.value, model: '' }) },
                      catalog.length === 0
                        ? h('option', { value: d.provider || 'workbuddy' }, d.provider || 'workbuddy')
                        : catalog.map((p) => h('option', { key: p.id, value: p.id }, p.displayName || p.id))
                    ),
                  d.modelMode !== 'inherit' &&
                    (modelsOfProvider.length > 0
                      ? h(
                          'select',
                          { className: 'dc-select', style: { flex: 1 }, value: d.model, onChange: (e) => setDraft(r, { ...d, model: e.target.value }) },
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
                d.modelMode === 'pool' &&
                  modelsOfProvider.length > 0 &&
                  h(
                    'div',
                    { className: 'dc-pool-box' },
                    modelsOfProvider.map((m) => {
                      const key = `${d.provider}:${m.id}`;
                      const checked = d.poolModels.includes(key) || m.id === d.model;
                      return h(
                        'label',
                        { key, className: 'dc-pool-item' },
                        h('input', {
                          type: 'checkbox',
                          checked,
                          onChange: (e) => {
                            const nextPool = e.target.checked
                              ? Array.from(new Set([...d.poolModels, key]))
                              : d.poolModels.filter((x) => x !== key);
                            setDraft(r, { ...d, poolModels: nextPool });
                          },
                        }),
                        m.name || m.id
                      );
                    })
                  ),
                h(
                  'div',
                  { className: 'dc-row' },
                  h('span', { className: 'dc-muted' }, '思考强度：'),
                  h(
                    'select',
                    { className: 'dc-select', value: d.effortMode, onChange: (e) => setDraft(r, { ...d, effortMode: e.target.value }) },
                    h('option', { value: 'inherit' }, '继承默认'),
                    h('option', { value: 'pinned' }, '固定档位'),
                    h('option', { value: 'range' }, '区间范围')
                  ),
                  d.effortMode === 'pinned' &&
                    h(
                      'select',
                      { className: 'dc-select', value: d.defaultEffort, onChange: (e) => setDraft(r, { ...d, defaultEffort: e.target.value }) },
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
                      ),
                      h(
                        'select',
                        { className: 'dc-select', value: d.onExceed, onChange: (e) => setDraft(r, { ...d, onExceed: e.target.value }) },
                        h('option', { value: 'clamp' }, '越界自动夹逼'),
                        h('option', { value: 'reject' }, '越界直接拒绝')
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
            })
          ),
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
                'label',
                { className: 'dc-row dc-muted', style: { cursor: 'pointer', gap: 4 } },
                h('input', {
                  type: 'checkbox',
                  checked: newRoleCanSpawn,
                  onChange: (e) => setNewRoleCanSpawn(e.target.checked),
                }),
                '允许再开子代理'
              ),
              newRoleCanSpawn &&
                h(
                  'select',
                  {
                    className: 'dc-select',
                    value: newRoleMaxDepth,
                    onChange: (e) => setNewRoleMaxDepth(Number(e.target.value)),
                  },
                  [1, 2, 3].map((d) => h('option', { key: d, value: d }, `最大深度:${d}`))
                ),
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
                      patch: {
                        title: newRoleId.trim(),
                        canSpawn: newRoleCanSpawn,
                        maxDepth: newRoleCanSpawn ? newRoleMaxDepth : 0,
                        allowedChildren: newRoleCanSpawn ? ['worker'] : [],
                        allowPlanSpawn: true,
                      },
                    });
                    setNewRoleId('');
                    setNewRoleCanSpawn(false);
                  },
                },
                '添加角色'
              )
            )
          )
        );
      };

      return h(
        'div',
        { className: 'dc-page' },
        h(
          'div',
          { className: 'dc-wrap' },
          h(
            'div',
            { className: 'dc-hero' },
            h(
              'div',
              { className: 'dc-hero-left' },
              h(
                'div',
                { className: 'dc-hero-title' },
                h('span', { className: `dc-dot ${enabled ? 'on' : ''}` }),
                'Agent 集群调度台'
              ),
              h('div', { className: 'dc-hero-sub' }, '异步 Main / Plan 分离、可控递归权限树、模型与思考强度策略、作用域经验与检查点恢复。')
            ),
            h(
              'div',
              { className: 'dc-stats' },
              h('div', { className: 'dc-stat' }, h('div', { className: 'dc-stat-k' }, '状态'), h('div', { className: 'dc-stat-v' }, enabled ? '运行中' : '未开启')),
              h(
                'div',
                { className: 'dc-stat' },
                h('div', { className: 'dc-stat-k' }, '活跃子代理（上限可调）'),
                h(
                  'div',
                  { className: 'dc-stat-v' },
                  h('span', null, `${snap?.activeWorkerCount || 0} / ${curMaxConcurrent}`),
                  h('button', { type: 'button', className: 'dc-mini-btn', title: '减少并发上限', onClick: () => adjustMaxConcurrent(-1) }, '−'),
                  h('button', { type: 'button', className: 'dc-mini-btn', title: '增加并发上限', onClick: () => adjustMaxConcurrent(1) }, '+')
                )
              ),
              h('div', { className: 'dc-stat' }, h('div', { className: 'dc-stat-k' }, '经验 / 检查点'), h('div', { className: 'dc-stat-v' }, `${(snap?.lessons || []).length} / ${(snap?.checkpoints || []).length}`)),
              h('button', { className: 'dc-btn', onClick: refresh }, '刷新')
            )
          ),
          err && h('div', { className: 'dc-card', style: { borderColor: 'rgba(239,68,68,.5)', color: '#dc2626' } }, err),
          renderControlBar(),
          h(
            'div',
            { className: 'dc-tabs' },
            h('div', { className: `dc-tab ${tab === 'tree' ? 'on' : ''}`, onClick: () => setTab('tree') }, '代理树'),
            h('div', { className: `dc-tab ${tab === 'roles' ? 'on' : ''}`, onClick: () => setTab('roles') }, '角色与模型'),
            h('div', { className: `dc-tab ${tab === 'lessons' ? 'on' : ''}`, onClick: () => setTab('lessons') }, '经验板'),
            h('div', { className: `dc-tab ${tab === 'inbox' ? 'on' : ''}`, onClick: () => setTab('inbox') }, 'Inbox & 检查点')
          ),
          tab === 'tree' && renderTreeTab(),
          tab === 'roles' && renderRolesTab(),
          tab === 'lessons' && renderLessonsTab(),
          tab === 'inbox' && renderInboxTab()
        )
      );
    }

    function positionHeroMenu(menu, trigger) {
      const margin = 8;
      const gap = 6;
      const { clientWidth, clientHeight } = document.documentElement;
      const anchor = trigger.getBoundingClientRect();
      const below = clientHeight - anchor.bottom - gap - margin;
      const above = anchor.top - gap - margin;
      const openAbove = below < menu.scrollHeight + 2 && above > below;
      menu.style.maxHeight = `${Math.max(0, openAbove ? above : below)}px`;
      menu.style.left = `${Math.max(margin, Math.min(anchor.left, clientWidth - menu.offsetWidth - margin))}px`;
      menu.style.top = `${openAbove ? anchor.top - gap - menu.offsetHeight : anchor.bottom + gap}px`;
    }

    // One-shot template picker in the workspace row on the new-session page.
    function HeroClusterMenu() {
      ensureStyle();
      const [host, setHost] = useState(null);
      const [viewSession, setViewSession] = useState(sessionBus.sessionId);
      const [armState, setArmState] = useState(null);
      const [menuOpen, setMenuOpen] = useState(false);
      const menuId = useId();
      const triggerRef = useRef(null);
      const menuRef = useRef(null);
      const sequence = useRef(0);
      const saving = useRef(false);
      useEffect(() => sessionBus.subscribe(next => {
        sequence.current += 1;
        setArmState(null);
        setViewSession(next);
      }), []);

      useEffect(() => {
        let dead = false;
        let currentHost = null;
        const updateHost = next => {
          if (next === currentHost) return;
          currentHost = next;
          sequence.current += 1;
          setArmState(null);
          setHost(next);
        };
        const ensure = () => {
          if (dead || typeof document === 'undefined') return;
          const row =
            document.querySelector('[data-dsh-hero-workspace-row]') ||
            document.querySelector('[data-conversation-hero]') ||
            document.querySelector('[class*="heroWorkspaceRow" i]') ||
            document.querySelector('[class*="hero" i][class*="workspace" i][class*="row" i]');
          if (!row?.getClientRects().length) {
            updateHost(null);
            return;
          }
          let el = row.querySelector(':scope > .dc-hero-chip');
          if (!el) {
            el = document.createElement('div');
            el.className = 'dc-hero-chip';
            el.setAttribute('data-testid', 'dsh-cluster-hero-chip');
            const purgeChip = row.querySelector(':scope > .dshp-hero-chip');
            if (purgeChip) row.insertBefore(el, purgeChip);
            else row.appendChild(el);
          }
          updateHost(el);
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

      useEffect(() => {
        if (!host) return;
        let active = true;
        let timer;
        const refresh = async () => {
          if (!saving.current) {
            const ticket = ++sequence.current;
            try {
              const data = await callApi({ op: 'armStatus' }, AbortSignal.timeout(5000));
              if (!data?.ok) throw new Error(data?.error || '无法读取集群开关');
              if (active && ticket === sequence.current) {
                setArmState({
                  host, viewSession,
                  armedNextSession: data.armedNextSession,
                  defaultTemplateId: data.defaultTemplateId,
                  templates: data.templates,
                });
              }
            } catch (e) {
              if (active && ticket === sequence.current) {
                setArmState({ host, viewSession, error: e?.message || '无法读取集群开关' });
              }
            }
          }
          if (active) timer = setTimeout(refresh, 1200);
        };
        refresh();
        return () => {
          active = false;
          clearTimeout(timer);
        };
      }, [host, viewSession]);

      useEffect(() => {
        const menu = menuRef.current;
        const trigger = triggerRef.current;
        setMenuOpen(false);
        if (!menu || !trigger) return;
        const syncOpen = () => setMenuOpen(menu.matches(':popover-open'));
        const reposition = () => {
          if (menu.matches(':popover-open')) positionHeroMenu(menu, trigger);
        };
        menu.addEventListener('toggle', syncOpen);
        window.addEventListener('resize', reposition);
        return () => {
          menu.removeEventListener('toggle', syncOpen);
          window.removeEventListener('resize', reposition);
          if (menu.matches(':popover-open')) menu.hidePopover();
        };
      }, [host, viewSession]);

      if (!host) return null;
      const state = armState?.host === host && armState.viewSession === viewSession ? armState : null;
      const templateId = state?.armedNextSession?.templateId ?? null;
      const armed = templateId !== null;
      const confirmed = state?.armedNextSession !== undefined && !state.saving && !state.error;
      const templates = state?.templates ?? [];
      const selectedTemplate = templates.find(t => t.id === templateId);
      const shortLabel = HERO_TEMPLATE_LABELS.get(templateId);
      const templateLabel = shortLabel && selectedTemplate?.name.startsWith(`${shortLabel}（`)
        ? shortLabel : selectedTemplate?.name ?? templateId;
      const label = state?.error ? '同步失败' : state?.saving ? '设置中…' :
        !confirmed ? '加载中…' : armed ? templateLabel : '关闭';

      const updateArm = async (enabled, nextTemplateId) => {
        if (!confirmed || saving.current) return;
        saving.current = true;
        const ticket = ++sequence.current;
        setArmState({ ...state, saving: true });
        try {
          const res = await callApi({
            op: 'armNext', enabled, once: true, templateId: nextTemplateId,
          }, AbortSignal.timeout(5000));
          if (!res?.ok) throw new Error(res?.error || '无法更新集群模板');
          if (ticket === sequence.current) {
            setArmState({ ...state, armedNextSession: res.armedNextSession });
          }
        } catch (e) {
          if (ticket === sequence.current) {
            setArmState({ ...state, error: e?.message || '无法更新集群模板' });
          }
        } finally {
          saving.current = false;
        }
      };

      const closeMenu = () => {
        menuRef.current.hidePopover();
        triggerRef.current.focus({ preventScroll: true });
      };
      const toggleMenu = e => {
        if (!confirmed) return;
        const menu = menuRef.current;
        const trigger = e.currentTarget;
        if (menu.matches(':popover-open')) {
          closeMenu();
          return;
        }
        menu.showPopover({ source: trigger });
        positionHeroMenu(menu, trigger);
        const initial = armed ? menu.querySelector('[aria-checked=true]') :
          menu.querySelector('[data-default-template]');
        (initial ?? menu.querySelector('[role=menuitemradio]'))?.focus({ preventScroll: true });
      };
      const onMenuKeyDown = e => {
        if (e.key === 'Escape' || e.key === 'Tab') {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
          }
          closeMenu();
          return;
        }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
        e.preventDefault();
        const items = [...menuRef.current.querySelectorAll('[role=menuitemradio]')];
        const current = items.indexOf(document.activeElement);
        const offset = e.key === 'ArrowUp' ? -1 : 1;
        const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 :
          (current + offset + items.length) % items.length;
        items[next]?.focus();
      };
      const option = (id, name) => h('button', {
        key: id === null ? 'off' : `template:${id}`,
        type: 'button',
        role: 'menuitemradio',
        tabIndex: -1,
        'aria-checked': templateId === id,
        'data-default-template': id === state?.defaultTemplateId ? '' : undefined,
        className: 'dc-hero-option',
        onClick: () => {
          closeMenu();
          if (templateId !== id) updateArm(id !== null, id);
        },
      }, h('span', null, name), templateId === id && h('span', { className: 'dc-hero-check', 'aria-hidden': true }, '✓'));

      const btn = h('button', {
        type: 'button',
        ref: triggerRef,
        className: `dc-hero-btn ${armed ? 'on' : ''}`,
        'aria-haspopup': 'menu',
        'aria-expanded': menuOpen,
        'aria-controls': menuId,
        'aria-disabled': !confirmed,
        title: state?.error || selectedTemplate?.name,
        onClick: toggleMenu,
      },
      h('span', { className: `dc-dot ${armed ? 'on' : ''}`, 'aria-hidden': true }),
      h('span', null, '集群'),
      h('span', { className: 'dc-hero-value' }, label),
      h('span', { className: 'dc-hero-chevron', 'aria-hidden': true }));

      const menu = h('div', {
        id: menuId,
        ref: menuRef,
        popover: 'auto',
        role: 'menu',
        'aria-label': '集群模板',
        'aria-describedby': `${menuId}-hint`,
        className: 'dc-hero-menu',
        onKeyDown: onMenuKeyDown,
      }, h('div', { className: 'dc-hero-menu-heading' }, '集群模板',
        h('div', { className: 'dc-hero-menu-hint', id: `${menuId}-hint` }, '发送首条消息时启用，仅本次生效')),
      templates.map(t => option(t.id, t.name)),
      h('div', { className: 'dc-hero-divider', role: 'separator' }),
      option(null, '关闭集群'));

      try {
        const rd = require('react-dom');
        if (rd && typeof rd.createPortal === 'function') {
          return rd.createPortal(h(React.Fragment, null, btn, menu), host);
        }
      } catch {
        // ignore
      }
      return null;
    }

    function apply(ctx) {
      const slots = ctx?.get?.('slots') || ctx?.slots;
      if (!slots) return;
      ensureStyle();
      // Native conversation view tab (same exact slot as dsh-context's 上下文 / 编队 tabs!)
      slots.inject('conversation.view', () =>
        slots.register(
          { name: 'conversation.view', id: 'dsh-cluster', order: 35, label: () => '集群' },
          (props) => h(ClusterTabPage, props)
        )
      );
      // Zero-footprint sessionId sync fallback
      slots.inject('conversation.input.right', () =>
        slots.register(
          { name: 'conversation.input.right', id: 'dsh-cluster-session-sync', order: 99 },
          (props) => h(SessionSync, props)
        )
      );
      // One-shot start-page template picker next to dsh-purge.
      slots.inject('shell.overlay', () =>
        slots.register(
          { name: 'shell.overlay', id: 'dsh-cluster-hero-toggle', order: 25 },
          () => h(HeroClusterMenu)
        )
      );
    }

    exports.inject = inject;
    exports.apply = apply;
    exports.default = { inject, apply };
    return module.exports;
  },
});
