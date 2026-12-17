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
    const AGY_STREAM_API = '/api/dsh-cluster/agy-chat';
    const SUPERVISOR_STREAM_API = '/api/dsh-cluster/supervisor-chat';
    const AGY_LOGIN_API = '/api/dsh-cluster/agy-login';
    const agyChatCache = window[Symbol.for('dsh-cluster.agyChatCache')] ??= new Map();
    const supervisorCache = window[Symbol.for('dsh-cluster.supervisorCache')] ??= new Map();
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
/* DSH measures the conversation scroller and its native composer on the parent. */
.dc-chat-page{width:100%;height:calc(var(--dsh-conversation-viewport-height,100%) - var(--dsh-composer-height,0px));
  flex:none;display:flex;flex-direction:column;box-sizing:border-box;
  color:var(--dsw-alias-label-primary,#18181b);background:var(--dsw-alias-bg-layer-0,transparent);
  font-size:13.5px;line-height:1.6;font-family:inherit;overflow:hidden}
.dc-chat-head{flex:none;position:sticky;top:0;z-index:2;display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 18px;
  border-bottom:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2));
  background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.03))}
.dc-chat-head-status,.dc-chat-head-tools,.dc-chat-head-actions{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;min-width:0;max-width:100%}
.dc-chat-head-status{flex:1 1 250px}
.dc-chat-head-title,.dc-chat-head-actions .dc-btn{white-space:nowrap}
.dc-chat-head-tools{margin-left:auto;justify-content:flex-end}
.dc-chat-head-tools .dc-select{min-width:0;max-width:min(12rem,100%);text-overflow:ellipsis}
.dc-agy-login{box-sizing:border-box;width:min(420px,calc(100vw - 24px));padding:20px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.25));border-radius:14px;background:var(--dsw-alias-bg-layer-1,Canvas);color:var(--dsw-alias-label-primary,CanvasText);box-shadow:0 12px 40px rgba(0,0,0,.17)}
.dc-agy-login::backdrop{background:rgba(0,0,0,.26)}
.dc-agy-login h2{font-size:16px;margin:0 0 12px}
.dc-agy-login p{margin:0 0 12px;line-height:1.5}
.dc-agy-login .dc-btn{text-decoration:none}
.dc-agy-login-label{display:grid;gap:6px;margin:14px 0;font-size:13px}
.dc-agy-login-label input{box-sizing:border-box;width:100%;min-width:0;padding:7px 9px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.35));border-radius:8px;background:var(--dsw-alias-bg-layer-0,transparent);color:inherit;font:inherit}
.dc-agy-login-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;margin-top:14px}
.dc-chat-body{flex:1;min-height:0;overflow:auto;overscroll-behavior:contain;padding:18px 20px 24px;display:flex;flex-direction:column;gap:14px}
.dc-chat-inner{width:100%;max-width:860px;margin:0 auto;display:flex;flex-direction:column;gap:14px}
.dc-msg-user{align-self:flex-end;max-width:82%;padding:10px 14px;border-radius:14px 14px 4px 14px;
  background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 12%,var(--dsw-alias-bg-layer-1,transparent));
  border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 24%,transparent);
  white-space:pre-wrap;word-break:break-word}
.dc-msg-user-actions{display:flex;justify-content:flex-end;margin-top:4px;opacity:0;transition:opacity .15s}
.dc-msg-user:hover .dc-msg-user-actions,.dc-msg-user:focus-within .dc-msg-user-actions{opacity:1}
.dc-mini-link{border:none;background:transparent;padding:1px 4px;border-radius:4px;font:inherit;font-size:11px;
  color:var(--dsw-alias-label-secondary,#71717a);cursor:pointer}
.dc-mini-link:hover:not(:disabled){color:var(--dsw-alias-brand-primary,#2563eb);background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.12))}
.dc-mini-link:disabled{opacity:.45;cursor:not-allowed}
.dc-msg-agy{align-self:stretch;padding:12px 16px;border-radius:14px;
  border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2));
  background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.03));display:flex;flex-direction:column;gap:8px}
.dc-msg-agy.err{border-color:rgba(239,68,68,.45);background:rgba(239,68,68,.05)}
.dc-msg-agy.compact{border-color:rgba(245,158,11,.45);background:rgba(245,158,11,.06)}
.dc-msg-agy.inherit{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 36%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 5%,transparent)}
.dc-inherit-banner{border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 38%,transparent);
  background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 6%,transparent);
  border-radius:12px;padding:12px 14px;display:flex;flex-direction:column;gap:8px}
.dc-transfer-banner{border:1px solid rgba(245,158,11,.42);background:rgba(245,158,11,.07);
  border-radius:10px;padding:10px 14px;font-size:12.5px;color:var(--dsw-alias-label-primary,#18181b)}
.dc-inherit-manual{border-top:1px dashed var(--dsw-alias-border-l1,rgba(128,128,128,.25));padding-top:10px;display:flex;flex-direction:column;gap:8px}
.dc-mode-switch{display:inline-flex;align-items:center;padding:2px;border-radius:10px;
  border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.25));
  background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.07));gap:2px}
.dc-mode-btn{border:none;background:transparent;color:var(--dsw-alias-label-secondary,#71717a);
  font:inherit;font-size:12px;padding:4px 10px;border-radius:8px;cursor:pointer;white-space:nowrap}
.dc-mode-btn:hover{color:var(--dsw-alias-label-primary,#18181b)}
.dc-mode-btn.on{background:var(--dsw-alias-bg-layer-0,#fff);color:var(--dsw-alias-brand-primary,#2563eb);
  font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.08)}
.dc-mcp-feed{display:flex;flex-direction:column;gap:8px}
.dc-mcp-item{padding:10px 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2));
  background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.03));display:flex;flex-direction:column;gap:4px}
.dc-mcp-item-detail{font-size:12px;color:var(--dsw-alias-label-secondary,#52525b);white-space:pre-wrap;word-break:break-word;
  max-height:140px;overflow:auto}
.dc-badge.warn{border-color:rgba(245,158,11,.55);background:rgba(245,158,11,.12);color:#b45309}
.dc-msg-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:11.5px;
  color:var(--dsw-alias-label-secondary,#71717a)}
.dc-msg-text{word-break:break-word;display:flex;flex-direction:column;gap:6px}
.dc-msg-text p{margin:0;white-space:pre-wrap}
.dc-msg-text pre{margin:4px 0;padding:10px 12px;border-radius:8px;overflow:auto;font-size:12px;line-height:1.5;
  background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.1));
  border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.18));font-family:ui-monospace,Consolas,monospace}
.dc-msg-text code{padding:1px 5px;border-radius:5px;font-size:12px;
  background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.12));font-family:ui-monospace,Consolas,monospace}
.dc-msg-text pre code{padding:0;background:transparent}
.dc-legacy-handover summary{width:fit-content;color:var(--dsw-alias-label-secondary,#71717a);font-size:12px;cursor:pointer}
.dc-legacy-handover[open] summary{margin-bottom:8px}
.dc-chat-state{padding:12px 2px;color:var(--dsw-alias-label-secondary,#71717a)}
.dc-chat-state .dc-btn{margin-left:8px}
.dc-cursor{display:inline-block;width:7px;height:14px;margin-left:3px;vertical-align:-2px;
  background:var(--dsw-alias-brand-primary,#2563eb);animation:dc-blink 1s steps(2,start) infinite}
@keyframes dc-blink{0%,100%{opacity:1}50%{opacity:.15}}
.dc-chat-foot{flex:none;padding:8px 18px 12px;
  border-top:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2));
  background:var(--dsw-alias-bg-layer-0,transparent)}
.dc-composer{max-width:860px;margin:0 auto;display:flex;flex-direction:column;gap:7px;
  padding:10px 12px;border-radius:14px;
  border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.3));
  background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.04))}
.dc-composer:focus-within{border-color:var(--dsw-alias-brand-primary,#2563eb)}
.dc-composer-wrap{position:relative;max-width:860px;margin:0 auto;width:100%}
.dc-composer-tools{display:flex;align-items:center;gap:8px;min-height:30px;padding-top:4px;border-top:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.16))}
.dc-composer-tool-btn{display:inline-flex;align-items:center;gap:6px;min-height:28px;padding:4px 9px;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary,#71717a);font:inherit;font-size:12px;cursor:pointer}
.dc-composer-tool-btn:hover,.dc-composer-tool-btn[aria-expanded=true]{border-color:var(--dsw-alias-border-l1,rgba(128,128,128,.22));background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08));color:var(--dsw-alias-label-primary,CanvasText)}
.dc-composer-tool-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:1px}
.dc-composer-send{margin-left:auto;min-height:30px;padding:5px 12px;border-radius:9px}
.dc-composer-send:disabled{opacity:.45;cursor:default}
.dc-settings-menu{position:fixed;inset:auto;margin:0;width:min(360px,calc(100vw - 16px));overflow:auto;box-sizing:border-box;padding:10px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.25));border-radius:12px;background:var(--dsw-alias-bg-layer-1,Canvas);color:var(--dsw-alias-label-primary,CanvasText);box-shadow:0 10px 30px rgba(0,0,0,.18),0 2px 7px rgba(0,0,0,.08);font-size:12.5px}
.dc-settings-heading{padding:2px 4px 9px;font-weight:600}
.dc-settings-grid{display:grid;grid-template-columns:1fr 1fr;gap:5px 8px}
.dc-settings-item{display:flex;align-items:flex-start;gap:7px;min-width:0;padding:7px 6px;border-radius:7px;line-height:1.4;cursor:pointer}
.dc-settings-item:hover{background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.07))}
.dc-settings-item input{margin:2px 0 0;flex:none;accent-color:var(--dsw-alias-brand-primary,#2563eb)}
.dc-settings-item:has(:disabled){opacity:.55;cursor:default}
.dc-settings-item span{min-width:0}
.dc-settings-selects{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:9px;padding-top:9px;border-top:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.18))}
.dc-settings-field{display:grid;gap:4px;min-width:0;padding:0 4px 4px;color:var(--dsw-alias-label-secondary,#71717a)}
.dc-settings-selects .dc-select{width:100%;min-width:0;max-width:100%;font-size:11.5px}
@media(max-width:480px){.dc-settings-grid,.dc-settings-selects{grid-template-columns:1fr}}
.dc-command-feedback{display:flex;align-items:center;gap:8px;justify-content:space-between;box-sizing:border-box;
  max-width:860px;margin:0 auto 8px;padding:6px 10px;border-radius:8px;
  border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.24));font-size:12.5px;overflow-wrap:anywhere}
.dc-command-feedback.err{border-color:rgba(220,38,38,.35)}
.dc-command-menu{position:absolute;z-index:4;left:0;right:0;bottom:calc(100% + 6px);max-height:min(240px,40vh);overflow:auto;
  padding:5px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.25));border-radius:10px;
  background:var(--dsw-alias-bg-layer-1,Canvas);box-shadow:0 8px 28px rgba(0,0,0,.16);color:inherit}
.dc-command-option{display:flex;width:100%;flex-direction:column;gap:1px;text-align:left;padding:7px 9px;border:0;border-radius:7px;
  background:transparent;color:inherit;font:inherit;cursor:pointer}
.dc-command-option:hover,.dc-command-option[aria-selected=true]{background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.1))}
.dc-command-name{font-weight:600}.dc-command-desc{font-size:11.5px;color:var(--dsw-alias-label-secondary,#71717a)}
.dc-textarea{width:100%;min-height:44px;max-height:180px;resize:none;border:0;outline:0;
  background:transparent;color:inherit;font:inherit;line-height:1.55;box-sizing:border-box}
.dc-chip-btn{border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.28));
  background:var(--dsw-alias-bg-layer-1,transparent);color:inherit;
  border-radius:999px;padding:6px 12px;font-size:12.5px;cursor:pointer;text-align:left}
.dc-chip-btn:hover{border-color:var(--dsw-alias-brand-primary,#2563eb);color:var(--dsw-alias-brand-primary,#2563eb)}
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

    async function callAgyLogin(payload, timeoutMs) {
      const response = await fetch(AGY_LOGIN_API, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload), signal: AbortSignal.timeout(timeoutMs),
      });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || 'Antigravity 登录请求失败。');
      return data;
    }

    async function streamNdjson(url, payload, onEvent, signal) {
      const connection = new AbortController();
      const timer = setTimeout(() => connection.abort(new DOMException('连接服务超时', 'TimeoutError')), 10000);
      let res;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.any([signal, connection.signal]),
        });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try {
          const j = await res.json();
          if (j?.error) msg = j.error;
        } catch {
          // ignore
        }
        throw new Error(msg);
      }
      if (!res.body) return;
      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buf = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            onEvent(JSON.parse(line));
          } catch {
            // ignore malformed line
          }
        }
      }
      if (buf.trim()) {
        try {
          onEvent(JSON.parse(buf.trim()));
        } catch {
          // ignore
        }
      }
    }

    function streamAgyChat(payload, onEvent, signal) {
      return streamNdjson(AGY_STREAM_API, payload, onEvent, signal);
    }

    function streamSupervisorChat(payload, onEvent, signal) {
      return streamNdjson(SUPERVISOR_STREAM_API, payload, onEvent, signal);
    }

    function renderInlineText(text) {
      const parts = String(text || '').split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
      return parts.map((seg, i) => {
        if (seg.startsWith('`') && seg.endsWith('`') && seg.length >= 2) {
          return h('code', { key: i }, seg.slice(1, -1));
        }
        if (seg.startsWith('**') && seg.endsWith('**') && seg.length >= 4) {
          return h('strong', { key: i }, seg.slice(2, -2));
        }
        return seg;
      });
    }

    function formatElapsedSeconds(seconds) {
      if (seconds < 0.1) return '<0.1 秒';
      if (seconds < 60) return `${seconds.toFixed(1)} 秒`;
      const rounded = Math.round(seconds);
      if (rounded >= 3600) return `${Math.floor(rounded / 3600)} 小时 ${Math.floor((rounded % 3600) / 60)} 分`;
      return `${Math.floor(rounded / 60)} 分 ${rounded % 60} 秒`;
    }

    function AgyElapsedTime({ message }) {
      const measured = Number.isFinite(message.elapsedMs) && message.elapsedMs >= 0;
      let seconds = measured ? message.elapsedMs / 1000 : message.durationSeconds;
      // Cached chat data can still contain the old CLI value while the desktop host reconnects.
      if (!measured && message.status === 'done' && Number.isFinite(seconds)) {
        seconds = (Date.parse(message.updatedAt) - Date.parse(message.createdAt)) / 1000;
      }
      if (!Number.isFinite(seconds) || seconds < 0) return null;
      return h('span', { title: measured ? '本轮实测耗时' : '按记录的起止时间计算' }, formatElapsedSeconds(seconds));
    }

    function renderRichMessage(text, isStreaming) {
      const raw = String(text || '');
      const segments = raw.split(/(```[\s\S]*?```)/g);
      const nodes = [];
      segments.forEach((seg, idx) => {
        if (seg.startsWith('```') && seg.endsWith('```')) {
          const inner = seg.slice(3, -3).replace(/^[a-zA-Z0-9_-]*\r?\n/, '');
          nodes.push(h('pre', { key: `c-${idx}` }, h('code', null, inner)));
          return;
        }
        const trimmed = seg.trim();
        if (!trimmed) return;
        const paras = trimmed.split(/\n{2,}/);
        paras.forEach((p, pi) => {
          const isLast = idx === segments.length - 1 && pi === paras.length - 1;
          nodes.push(
            h(
              'p',
              { key: `p-${idx}-${pi}` },
              renderInlineText(p),
              isLast && isStreaming ? h('span', { className: 'dc-cursor', 'aria-hidden': true }) : null
            )
          );
        });
      });
      if (nodes.length === 0 && isStreaming) {
        nodes.push(h('p', { key: 'cursor-only' }, h('span', { className: 'dc-cursor', 'aria-hidden': true })));
      }
      return h('div', { className: 'dc-msg-text' }, nodes);
    }

    function LegacyAgyHandover({ text }) {
      const [expanded, setExpanded] = useState(false);
      return h('details', {
        className: 'dc-legacy-handover', onToggle: e => setExpanded(e.currentTarget.open),
      }, h('summary', null, '查看旧版交接单'), expanded && renderRichMessage(text, false));
    }

    function sameAgyChat(previous, next) {
      if (!previous) return false;
      const { messages = [], agyStatus, forkContext, inheritCandidates, ...fields } = next;
      return Object.entries(fields).every(([key, value]) => previous[key] === value) &&
        JSON.stringify(previous.agyStatus) === JSON.stringify(agyStatus) &&
        JSON.stringify(previous.forkContext || null) === JSON.stringify(forkContext || null) &&
        JSON.stringify(previous.inheritCandidates || []) === JSON.stringify(inheritCandidates || []) &&
        previous.messages?.length === messages.length && messages.every((message, index) => {
          const old = previous.messages[index];
          return old.id === message.id && old.updatedAt === message.updatedAt && old.status === message.status &&
            old.kind === message.kind && old.text === message.text && old.durationSeconds === message.durationSeconds &&
            old.dispatchedToDsh?.at === message.dispatchedToDsh?.at;
        });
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
      const [newRoleHarness, setNewRoleHarness] = useState('dsh');
      const [newRoleAgyMode, setNewRoleAgyMode] = useState('accept-edits');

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
                      n.harness === 'agy' && h('span', { className: 'dc-badge' }, `AGY · ${n.agyMode || 'accept-edits'}`),
                      h('span', { className: 'dc-badge' }, n.status),
                      n.reuseCount > 0 && h('span', { className: 'dc-badge' }, `热复用×${n.reuseCount}`),
                      n.compactedCount > 0 && h('span', { className: 'dc-badge' }, `压缩×${n.compactedCount}`),
                      n.agyConversationId &&
                        h('span', { className: 'dc-muted', title: n.agyConversationId }, `会话:${String(n.agyConversationId).slice(0, 8)}`),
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
        const agyDisabled = Boolean(snap?.agyDisabled);
        const rolesObj = roleScope === 'session' && snap?.roles ? snap.roles : snap?.defaultRoles || {};
        const rolesList = Object.values(rolesObj).filter(
          (r) => !agyDisabled || (r.id !== 'agy' && r.harness !== 'agy')
        );
        const agyStatus = snap?.agyStatus || null;
        const agySessions = snap?.agySessions || [];
        const dshProviders = catalog.filter((p) => p.id !== 'agy');
        const agyProvider = catalog.find((p) => p.id === 'agy') || null;

        const getDraft = (r) => {
          const harness = r.harness === 'agy' ? 'agy' : 'dsh';
          const fallbackProvider = harness === 'agy' ? 'agy' : dshProviders[0]?.id || catalog[0]?.id || '';
          return (
            roleDrafts[`${roleScope}:${r.id}`] || {
              harness,
              agyMode: r.agyMode || 'accept-edits',
              modelMode: r.modelPolicy?.mode || 'inherit',
              provider: r.modelPolicy?.defaultModel?.provider || fallbackProvider,
              model: r.modelPolicy?.defaultModel?.model || '',
              poolModels: (r.modelPolicy?.allowedModels || []).map((m) => `${m.provider || ''}:${m.model}`),
              effortMode: r.effortPolicy?.mode || 'inherit',
              defaultEffort: r.effortPolicy?.defaultEffort || 'medium',
              minEffort: r.effortPolicy?.minEffort || 'low',
              maxEffort: r.effortPolicy?.maxEffort || 'high',
              onExceed: r.effortPolicy?.onExceed || 'clamp',
            }
          );
        };

        const setDraft = (r, next) =>
          setRoleDrafts((prev) => ({ ...prev, [`${roleScope}:${r.id}`]: next }));

        return h(
          React.Fragment,
          null,
          !agyDisabled &&
            h(
              'div',
              { className: 'dc-card' },
              h(
                'div',
                { className: 'dc-row' },
                h('span', { className: `dc-dot ${agyStatus?.available ? 'on' : 'warn'}` }),
                h('strong', null, 'Antigravity 外援引擎（agy CLI）'),
                h(
                  'span',
                  { className: 'dc-badge' },
                  agyStatus?.available
                    ? `就绪${agyStatus.version ? ` v${agyStatus.version}` : ''} · ${agyStatus.modelsCount || 0} 模型`
                    : '未检测到 agy CLI'
                ),
                agyStatus?.activeRuns?.length > 0 &&
                  h('span', { className: 'dc-badge' }, `运行中×${agyStatus.activeRuns.length}`),
                h('span', { className: 'dc-spacer' }),
                h(
                  'button',
                  { className: 'dc-btn', onClick: () => runAction({ op: 'refreshAgy' }) },
                  '刷新 Antigravity 模型'
                )
              ),
              h(
                'div',
                { className: 'dc-muted' },
                agyStatus?.available
                  ? '普通会话可直接调用 agy_ask / agy_status；集群模式下可将任意子代理角色（如 agy / reviewer / worker）的引擎切换为 Antigravity。'
                  : agyStatus?.lastError || '请先安装官方 agy CLI 并完成一次登录。'
              )
            ),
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
              const isTopLevel = r.id === 'main' || r.id === 'plan';
              const isAgy = !isTopLevel && d.harness === 'agy';
              const selectableProviders = isAgy
                ? agyProvider
                  ? [agyProvider]
                  : [{ id: 'agy', displayName: 'Antigravity (agy CLI)', models: [] }]
                : dshProviders.length > 0
                ? dshProviders
                : catalog;
              const curProvider =
                selectableProviders.find((p) => p.id === d.provider) || selectableProviders[0];
              const effectiveProviderId = curProvider?.id || (isAgy ? 'agy' : d.provider || 'workbuddy');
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
                  h(
                    'span',
                    { className: 'dc-badge' },
                    isTopLevel
                      ? 'DSH 编排引擎'
                      : isAgy
                      ? `Antigravity · ${d.agyMode || 'accept-edits'}`
                      : r.canSpawn
                      ? `DSH · 可派生 d≤${r.maxDepth}`
                      : 'DSH · 叶子禁派生'
                  ),
                  r.blindReview && h('span', { className: 'dc-badge' }, '盲审隔离')
                ),
                !isTopLevel &&
                  !agyDisabled &&
                  h(
                    'div',
                    { className: 'dc-row' },
                    h('span', { className: 'dc-muted' }, '引擎：'),
                    h(
                      'select',
                      {
                        className: 'dc-select',
                        value: d.harness,
                        onChange: (e) => {
                          const nextHarness = e.target.value === 'agy' ? 'agy' : 'dsh';
                          const nextProvider =
                            nextHarness === 'agy' ? 'agy' : dshProviders[0]?.id || '';
                          setDraft(r, {
                            ...d,
                            harness: nextHarness,
                            provider: nextProvider,
                            model: '',
                            poolModels: [],
                          });
                        },
                      },
                      h('option', { value: 'dsh' }, 'DSH 原生'),
                      h('option', { value: 'agy' }, 'Antigravity (agy CLI)')
                    ),
                    isAgy &&
                      h(
                        React.Fragment,
                        null,
                        h('span', { className: 'dc-muted' }, '权限：'),
                        h(
                          'select',
                          {
                            className: 'dc-select',
                            value: d.agyMode || 'accept-edits',
                            onChange: (e) => setDraft(r, { ...d, agyMode: e.target.value }),
                          },
                          h('option', { value: 'accept-edits' }, 'accept-edits（可写，默认）'),
                          h('option', { value: 'plan' }, 'plan（只读规划/审查）'),
                          h('option', { value: 'auto' }, 'auto（自动执行）')
                        )
                      )
                  ),
                h(
                  'div',
                  { className: 'dc-row' },
                  h('span', { className: 'dc-muted' }, '模型：'),
                  h(
                    'select',
                    { className: 'dc-select', value: d.modelMode, onChange: (e) => setDraft(r, { ...d, modelMode: e.target.value }) },
                    h('option', { value: 'inherit' }, isAgy ? '使用 agy 默认模型' : '继承会话默认'),
                    h('option', { value: 'pinned' }, '固定锁定'),
                    h('option', { value: 'pool' }, '候选池范围')
                  ),
                  d.modelMode !== 'inherit' &&
                    h(
                      'select',
                      { className: 'dc-select', value: effectiveProviderId, onChange: (e) => setDraft(r, { ...d, provider: e.target.value, model: '' }) },
                      selectableProviders.length === 0
                        ? h('option', { value: effectiveProviderId }, effectiveProviderId)
                        : selectableProviders.map((p) => h('option', { key: p.id, value: p.id }, p.displayName || p.id))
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
                          placeholder: isAgy ? '如 gemini-4-neon-high' : 'model id',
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
                      const key = `${effectiveProviderId}:${m.id}`;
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
                        const defModel = d.model ? { provider: effectiveProviderId, model: d.model } : null;
                        const allowedModels =
                          d.modelMode === 'pool'
                            ? modelsOfProvider
                                .filter((m) => d.poolModels.includes(`${effectiveProviderId}:${m.id}`) || m.id === d.model)
                                .map((m) => ({ provider: effectiveProviderId, model: m.id }))
                            : defModel
                            ? [defModel]
                            : [];
                        runAction({
                          op: 'setRolePolicy',
                          scope: roleScope,
                          roleId: r.id,
                          patch: {
                            ...(!isTopLevel ? { harness: d.harness, agyMode: d.agyMode || 'accept-edits' } : {}),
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
                placeholder: '角色 ID（如 architect / tester）',
                value: newRoleId,
                onChange: (e) => setNewRoleId(e.target.value),
              }),
              !agyDisabled &&
                h(
                  'select',
                  {
                    className: 'dc-select',
                    value: newRoleHarness,
                    onChange: (e) => {
                      const next = e.target.value === 'agy' ? 'agy' : 'dsh';
                      setNewRoleHarness(next);
                      if (next === 'agy') setNewRoleCanSpawn(false);
                    },
                  },
                  h('option', { value: 'dsh' }, 'DSH 原生'),
                  h('option', { value: 'agy' }, 'Antigravity (agy)')
                ),
              !agyDisabled && newRoleHarness === 'agy' &&
                h(
                  'select',
                  {
                    className: 'dc-select',
                    value: newRoleAgyMode,
                    onChange: (e) => setNewRoleAgyMode(e.target.value),
                  },
                  h('option', { value: 'accept-edits' }, 'accept-edits'),
                  h('option', { value: 'plan' }, 'plan (只读)'),
                  h('option', { value: 'auto' }, 'auto')
                ),
              newRoleHarness !== 'agy' &&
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
              newRoleHarness !== 'agy' &&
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
                    const allowSpawn = newRoleHarness !== 'agy' && newRoleCanSpawn;
                    await runAction({
                      op: 'setRolePolicy',
                      scope: 'global',
                      roleId: newRoleId.trim(),
                      patch: {
                        title: newRoleId.trim(),
                        harness: newRoleHarness,
                        agyMode: newRoleAgyMode,
                        canSpawn: allowSpawn,
                        maxDepth: allowSpawn ? newRoleMaxDepth : 0,
                        allowedChildren: allowSpawn ? ['worker', 'agy'] : [],
                        allowPlanSpawn: true,
                      },
                    });
                    setNewRoleId('');
                    setNewRoleCanSpawn(false);
                    setNewRoleHarness('dsh');
                    setNewRoleAgyMode('accept-edits');
                  },
                },
                '添加角色'
              )
            )
          ),
          !agyDisabled && agySessions.length > 0 &&
            h(
              'div',
              { className: 'dc-card' },
              h('strong', null, `近期 Antigravity 独立会话（${agySessions.length}）`),
              agySessions.slice(0, 8).map((s) =>
                h(
                  'div',
                  { key: s.conversationId, className: 'dc-row' },
                  h('span', { className: 'dc-badge', title: s.conversationId }, s.conversationId.slice(0, 8)),
                  s.label && h('span', { className: 'dc-badge' }, s.label),
                  h('span', { className: 'dc-badge' }, `${s.mode || 'accept-edits'} · ${s.numTurns || 1}轮`),
                  h('span', { className: 'dc-muted', style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, s.lastPrompt || s.lastSummary || '')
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
          !snap?.isChildSession &&
            sessionId &&
            (() => {
              const mcpInfo = snap?.mcpInfo || null;
              const bridge = mcpInfo?.bridge || null;
              const boundHere = Boolean(mcpInfo?.isCurrentSessionBound);
              const otherBound =
                mcpInfo?.workspaceBinding && mcpInfo.workspaceBinding.sessionId !== sessionId
                  ? mcpInfo.workspaceBinding
                  : null;
              const copyBindPhrase = () => {
                const phrase = mcpInfo?.cwd
                  ? `请用 dsh-mcp 绑定并监督这个 DSH 会话：sessionId=${sessionId}，cwd=${mcpInfo.cwd}`
                  : `请用 dsh-mcp 绑定并监督这个 DSH 会话：sessionId=${sessionId}`;
                try {
                  navigator.clipboard?.writeText?.(phrase);
                  setErr('');
                } catch {
                  // ignore
                }
              };
              return h(
                'div',
                { className: 'dc-card' },
                h(
                  'div',
                  { className: 'dc-row' },
                  h('span', { className: `dc-dot ${boundHere ? 'on' : bridge?.running ? 'warn' : ''}` }),
                  h('strong', null, '外部 MCP 桥接（Antigravity / Codex 等）'),
                  h(
                    'span',
                    { className: 'dc-badge' },
                    bridge?.running
                      ? `本机就绪 127.0.0.1:${bridge.port}${bridge.activeWatchers > 0 ? ` · 监听中(${bridge.activeWatchers})` : ''}`
                      : '桥接未启动'
                  ),
                  boundHere && h('span', { className: 'dc-badge' }, '★ 当前为本工作区 MCP 绑定目标'),
                  h('span', { className: 'dc-spacer' }),
                  boundHere
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'dc-btn',
                          onClick: () => runAction({ op: 'mcpUnbind', cwd: mcpInfo?.cwd || '' }),
                        },
                        '取消 MCP 绑定'
                      )
                    : h(
                        'button',
                        {
                          type: 'button',
                          className: 'dc-btn primary',
                          onClick: () => runAction({ op: 'mcpBind', cwd: mcpInfo?.cwd || '' }),
                        },
                        '设为本工作区 MCP 绑定目标'
                      ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dc-btn',
                      title: '复制绑定口令，粘贴到官方 Antigravity 对话即可直接绑定本会话',
                      onClick: copyBindPhrase,
                    },
                    '复制绑定口令'
                  )
                ),
                h(
                  'div',
                  { className: 'dc-muted' },
                  boundHere
                    ? '已绑定：在官方 Antigravity 中可直接通过 dsh-mcp 读取本会话、派发指令，并按需开启后台自动唤醒监听（未绑定时不打扰）。'
                    : otherBound
                    ? `当前工作区已绑定到会话 ${otherBound.sessionId.slice(-8)}；如果你刚分叉出本会话，点右侧按钮即可一键切换。`
                    : '推荐用法：在官方 Antigravity 客户端通过 MCP 操控本机 DSH（零套壳风险，仅在绑定后启用）。'
                )
              );
            })(),
          !snap?.isChildSession &&
            !snap?.agyDisabled &&
            sessionId &&
            (() => {
              const agyCfg = snap?.sessionAgyConfig || {};
              const agyProv = catalog.find((p) => p.id === 'agy');
              const agyModels = agyProv?.models || [];
              const agyReady = Boolean(snap?.agyStatus?.available);
              return h(
                'div',
                { className: 'dc-card' },
                h(
                  'div',
                  { className: 'dc-row' },
                  h('span', { className: `dc-dot ${agyCfg.autoTranslate ? 'on' : agyReady ? 'warn' : ''}` }),
                  h('strong', null, 'Antigravity 前置大脑'),
                  h(
                    'label',
                    { className: 'dc-row', style: { cursor: 'pointer', gap: 5 } },
                    h('input', {
                      type: 'checkbox',
                      checked: Boolean(agyCfg.autoTranslate),
                      onChange: (e) =>
                        runAction({
                          op: 'setSessionAgyConfig',
                          patch: { autoTranslate: e.target.checked },
                        }),
                    }),
                    '本会话自动把关转译（先经 AGY 讨论/反驳或转译，确认可行再交 DeepSeek）'
                  ),
                  h('span', { className: 'dc-spacer' }),
                  h(
                    'select',
                    {
                      className: 'dc-select',
                      title: '本会话 /agy 直通权限模式',
                      value: agyCfg.mode || 'accept-edits',
                      onChange: (e) => runAction({ op: 'setSessionAgyConfig', patch: { mode: e.target.value } }),
                    },
                    h('option', { value: 'accept-edits' }, '直通:accept-edits'),
                    h('option', { value: 'plan' }, '直通:plan 只读'),
                    h('option', { value: 'auto' }, '直通:auto')
                  ),
                  agyModels.length > 0 &&
                    h(
                      'select',
                      {
                        className: 'dc-select',
                        title: '本会话 /agy 与自动转译模型',
                        value: agyCfg.model || '',
                        onChange: (e) => runAction({ op: 'setSessionAgyConfig', patch: { model: e.target.value } }),
                      },
                      h('option', { value: '' }, '模型:默认'),
                      agyModels.map((m) => h('option', { key: m.id, value: m.id }, m.name || m.id))
                    ),
                  agyCfg.conversationId &&
                    h(
                      'button',
                      {
                        className: 'dc-btn',
                        title: `当前绑定 AGY 会话：${agyCfg.conversationId}`,
                        onClick: () => runAction({ op: 'setSessionAgyConfig', patch: { conversationId: '' } }),
                      },
                      `重置上下文 (${agyCfg.conversationId.slice(0, 6)})`
                    )
                ),
                h(
                  'div',
                  { className: 'dc-muted' },
                  '在对话页输入 `/agy <想法>` 直接与 Antigravity 交流/辩论（不经 DeepSeek）；聊妥后发 `/agy go`（或 `/agy dispatch <需求>`）一键派给 DSH/集群；或勾选上方「本会话自动把关转译」直接正常发言（AGY 有异议会自动锁死本轮工具先跟你讨论）。'
                )
              );
            })(),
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

    function positionPopover(menu, trigger) {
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
          if (menu.matches(':popover-open')) positionPopover(menu, trigger);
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
        positionPopover(menu, trigger);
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

    function AgyLoginButton({ disabled, onSuccess }) {
      const dialog = useRef(null);
      const input = useRef(null);
      const active = useRef(null);
      const id = useId();
      const [view, setView] = useState({ stage: 'starting' });

      function cancel() {
        const attemptId = active.current;
        active.current = null;
        if (input.current) input.current.value = '';
        if (attemptId) void callAgyLogin({ op: 'cancel', attemptId }, 5000).catch(() => {});
      }

      useEffect(() => cancel, []);

      async function start() {
        const attemptId = crypto.randomUUID();
        active.current = attemptId;
        setView({ stage: 'starting' });
        if (!dialog.current.open) dialog.current.showModal();
        try {
          const { url } = await callAgyLogin({ op: 'start', attemptId }, 15000);
          if (active.current === attemptId) setView({ stage: 'waiting', url });
          else void callAgyLogin({ op: 'cancel', attemptId }, 5000).catch(() => {});
        } catch (error) {
          if (active.current === attemptId) {
            cancel();
            setView({ stage: 'error', error: error.name === 'TimeoutError' ? '连接 DSH 超时，请重试。' : error.message });
          }
        }
      }

      async function verify(event) {
        event.preventDefault();
        const attemptId = active.current;
        if (!attemptId || view.stage !== 'waiting' || !input.current) return;
        const code = input.current.value.trim();
        if (!/^4\/[A-Za-z0-9._~/-]{8,2046}$/.test(code)) {
          setView({ ...view, error: '请粘贴 Google 网页显示的完整授权码。' });
          input.current.focus();
          return;
        }
        input.current.value = '';
        setView({ stage: 'verifying' });
        try {
          await callAgyLogin({ op: 'verify', attemptId, code }, 35000);
          if (active.current !== attemptId) return;
          active.current = null;
          setView({ stage: 'done' });
          onSuccess?.();
        } catch (error) {
          if (active.current === attemptId) {
            cancel();
            setView({ stage: 'error', error: error.name === 'TimeoutError' ? '等待验证结果超时，请重新登录。' : error.message });
          }
        }
      }

      const status = { starting: '正在获取授权链接…', verifying: '正在验证授权码…', done: '登录成功，可以继续使用 Antigravity。' }[view.stage];
      return h(React.Fragment, null,
        h('button', { type: 'button', className: 'dc-btn', disabled, 'aria-haspopup': 'dialog', onClick: start }, '登录'),
        h('dialog', { ref: dialog, className: 'dc-agy-login', 'aria-labelledby': id, onClose: cancel },
          h('h2', { id }, '登录 Antigravity'),
          status && h('p', { role: 'status' }, status),
          view.error && h('p', { role: 'alert' }, view.error),
          h('form', { autoComplete: 'off', onSubmit: verify },
            view.stage === 'waiting' && h(React.Fragment, null,
              h('p', null, '在浏览器完成 Google 授权，再把网页给出的授权码粘贴到这里。'),
              h('a', { className: 'dc-btn', href: view.url, target: '_blank', rel: 'noopener noreferrer' }, '打开 Google 授权页'),
              h('label', { className: 'dc-agy-login-label' }, '授权码', h('input', {
                ref: input, type: 'password', autoComplete: 'off', spellCheck: false, required: true, maxLength: 2048,
              }))),
            h('div', { className: 'dc-agy-login-actions' },
              h('button', { type: 'button', className: 'dc-btn', onClick: () => dialog.current.close() }, view.stage === 'done' ? '完成' : '关闭'),
              view.stage === 'error' && h('button', { type: 'button', className: 'dc-btn primary', onClick: start }, '重新获取链接'),
              view.stage === 'waiting' && h('button', { type: 'submit', className: 'dc-btn primary' }, '验证')))));
    }

    function AgyChatTabPage(props) {
      ensureStyle();
      const propSid = props?.sessionId || props?.session?.id || props?.agent?.session?.id || '';
      const [busSid, setBusSid] = useState(sessionBus.sessionId);
      const [viewSid, setViewSid] = useState(null);
      const pageRef = useRef(null);
      useEffect(() => sessionBus.subscribe(setBusSid), []);
      useEffect(() => {
        // A hot-reloaded view can mount before the native input slot publishes its session.
        const container = pageRef.current?.closest('[data-conversation-content]');
        if (!container) {
          setViewSid(undefined);
          return;
        }
        const syncSession = () => setViewSid(container.getAttribute('data-conversation-session') || '');
        syncSession();
        const observer = new MutationObserver(syncSession);
        observer.observe(container, { attributes: true, attributeFilter: ['data-conversation-session'] });
        return () => observer.disconnect();
      }, []);
      const sessionId = String(propSid || (viewSid === undefined ? busSid : viewSid) || '');

      const [chatState, setChat] = useState(null);
      const chat = chatState?.sessionId === sessionId ? chatState : agyChatCache.get(sessionId) || null;
      const [historyError, setHistoryError] = useState('');
      const [draft, setDraft] = useState('');
      const [commandIndex, setCommandIndex] = useState(0);
      const commandMenuId = useId();
      const settingsId = useId();
      const settingsRef = useRef(null);
      const settingsButtonRef = useRef(null);
      const [settingsOpen, setSettingsOpen] = useState(false);
      const [syncDsh, setSyncDsh] = useState(true);
      const [toast, setToast] = useState('');
      const [err, setErr] = useState('');
      const [inheritBusy, setInheritBusy] = useState(false);
      const [rewindBusy, setRewindBusy] = useState(false);
      const [manualSourceId, setManualSourceId] = useState('');
      const bodyRef = useRef(null);
      const stickBottomRef = useRef(true);
      const sessionScope = useRef(null);
      const composingRef = useRef(false);
      const textareaRef = useRef(null);

      useEffect(() => {
        const menu = settingsRef.current;
        if (!menu) return;
        const syncOpen = () => setSettingsOpen(menu.matches(':popover-open'));
        const reposition = () => {
          if (menu.matches(':popover-open') && settingsButtonRef.current) {
            positionPopover(menu, settingsButtonRef.current);
          }
        };
        menu.addEventListener('toggle', syncOpen);
        window.addEventListener('resize', reposition);
        return () => {
          menu.removeEventListener('toggle', syncOpen);
          window.removeEventListener('resize', reposition);
        };
      }, []);

      useEffect(() => {
        const menu = settingsRef.current;
        if (menu?.matches(':popover-open')) menu.hidePopover();
      }, [sessionId]);

      const applyStreamEvent = useCallback((ev) => {
        if (sessionScope.current?.id !== sessionId || !ev || typeof ev !== 'object') return;
        if (ev.type === 'state' && ev.chat) {
          setChat(previous => ({
            ...ev.chat,
            totalDshMessages: ev.chat.totalDshMessages ?? (previous?.sessionId === sessionId ? previous.totalDshMessages : undefined),
          }));
          return;
        }
        if (ev.type === 'start') {
          setErr('');
          setChat((prev) => {
            const base = prev || { sessionId, messages: [] };
            const existingIds = new Set((base.messages || []).map((m) => m.id));
            const nextMsgs = [...(base.messages || [])];
            if (ev.userMessage && !existingIds.has(ev.userMessage.id)) nextMsgs.push(ev.userMessage);
            if (ev.assistantMessage && !existingIds.has(ev.assistantMessage.id)) nextMsgs.push(ev.assistantMessage);
            return { ...base, status: 'streaming', currentStep: ev.step || '思考中...', messages: nextMsgs };
          });
          return;
        }
        if (ev.type === 'step') {
          setChat((prev) =>
            prev
              ? {
                  ...prev,
                  currentStep: ev.step || prev.currentStep,
                  ...(ev.conversationId ? { conversationId: ev.conversationId } : {}),
                }
              : prev
          );
          return;
        }
        if (ev.type === 'delta') {
          setChat((prev) => {
            if (!prev) return prev;
            const msgs = (prev.messages || []).map((m) =>
              m.id === ev.messageId ? { ...m, text: (m.text || '') + (ev.delta || ''), status: 'streaming' } : m
            );
            return { ...prev, status: 'streaming', currentStep: ev.step || '生成中...', messages: msgs };
          });
          return;
        }
        if (ev.type === 'done' || ev.type === 'aborted' || ev.type === 'error') {
          setChat((prev) => {
            if (!prev) return prev;
            const msgs = ev.message
              ? (prev.messages || []).map((m) => (m.id === ev.message.id ? ev.message : m))
              : prev.messages || [];
            return {
              ...prev,
              status: ev.type === 'error' ? 'error' : 'idle',
              currentStep: '',
              warmProcessAlive: ev.type === 'done' ? true : prev.warmProcessAlive,
              ...(ev.conversationId !== undefined ? { conversationId: ev.conversationId } : {}),
              ...(typeof ev.syncedMessageCount === 'number' ? { syncedMessageCount: ev.syncedMessageCount } : {}),
              ...(typeof ev.totalSyncedChars === 'number' ? { totalSyncedChars: ev.totalSyncedChars } : {}),
              ...(typeof ev.lastContextTokens === 'number' ? { lastContextTokens: ev.lastContextTokens } : {}),
              ...(typeof ev.lastNumTurns === 'number' ? { lastNumTurns: ev.lastNumTurns } : {}),
              ...(typeof ev.compactCount === 'number' ? { compactCount: ev.compactCount } : {}),
              ...(typeof ev.hasPendingHandover === 'boolean' ? { hasPendingHandover: ev.hasPendingHandover } : {}),
              messages: msgs,
            };
          });
          if (ev.type === 'done' && ev.compacted) {
            setToast('已压缩当前 Antigravity 会话的上下文');
          }
          if (ev.type === 'error' && ev.error) setErr(ev.error);
          return;
        }
        if (ev.type === 'reset') {
          setChat((prev) =>
            prev
              ? {
                  ...prev,
                  status: 'idle',
                  currentStep: '',
                  conversationId: '',
                  syncedMessageCount: 0,
                  totalSyncedChars: 0,
                  lastContextTokens: 0,
                  lastNumTurns: 0,
                  compactCount: 0,
                  hasPendingHandover: false,
                  messages: [],
                }
              : prev
          );
        }
      }, [sessionId]);

      const scrollToBottom = useCallback(() => {
        const doScroll = () => {
          const el = bodyRef.current;
          if (!el) return;
          if (el.scrollHeight > el.clientHeight + 2) {
            el.scrollTop = el.scrollHeight;
          }
        };
        doScroll();
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => {
            doScroll();
            requestAnimationFrame(doScroll);
          });
        }
      }, []);

      const runStream = useCallback(async payload => {
        const scope = sessionScope.current;
        if (!scope || scope.id !== sessionId) return;
        scope.stream?.abort();
        const controller = new AbortController();
        scope.stream = controller;
        scope.streamRevision += 1;
        try {
          await streamAgyChat({ ...payload, sessionId }, event => {
            if (sessionScope.current === scope && scope.stream === controller) applyStreamEvent(event);
          }, controller.signal);
        } finally {
          if (scope.stream === controller) scope.stream = null;
        }
      }, [sessionId, applyStreamEvent]);

      const loadState = useCallback((includeDshMessageCount = false) => {
        const scope = sessionScope.current;
        if (!scope || scope.id !== sessionId) return;
        if (scope.request) return scope.request;
        const streamRevision = scope.streamRevision;
        const signal = AbortSignal.any([scope.controller.signal, AbortSignal.timeout(5000)]);
        scope.request = callApi({ op: 'agyChatState', sessionId, includeDshMessageCount }, signal)
          .then(data => {
            if (sessionScope.current !== scope || scope.streamRevision !== streamRevision) return;
            if (!data?.ok || data.chat?.sessionId !== sessionId) throw new Error(data?.error || '无法读取 Antigravity 历史');
            scope.historyLoaded = true;
            scope.failures = 0;
            if (Number.isFinite(data.chat.totalDshMessages)) scope.countAt = Date.now();
            setHistoryError('');
            setChat(previous => {
              const prior = previous?.sessionId === sessionId ? previous : null;
              const incoming = { ...data.chat, totalDshMessages: data.chat.totalDshMessages ?? prior?.totalDshMessages };
              return sameAgyChat(prior, incoming) ? prior : incoming;
            });
            if (data.chat.status === 'streaming' && !scope.stream) {
              runStream({ op: 'attach', includeDshMessageCount: false }).catch(() => {});
            }
          })
          .catch(() => {
            if (sessionScope.current === scope && !scope.controller.signal.aborted) {
              scope.failures += 1;
              setHistoryError('Antigravity 历史连接暂时不可用，正在重连。');
            }
          })
          .finally(() => { scope.request = null; });
        return scope.request;
      }, [sessionId, runStream]);

      useEffect(() => {
        setChat(agyChatCache.get(sessionId) || null);
        setHistoryError('');
        setErr('');
        stickBottomRef.current = true;
        if (!sessionId) return;
        const scope = {
          id: sessionId, controller: new AbortController(), stream: null, request: null,
          historyLoaded: false, countAt: 0, streamRevision: 0, failures: 0,
        };
        sessionScope.current = scope;
        let timer;
        const refresh = async () => {
          if (scope.controller.signal.aborted) return;
          if (!scope.stream) await loadState(scope.historyLoaded && Date.now() - scope.countAt >= 15000);
          if (scope.controller.signal.aborted) return;
          const delay = scope.failures ? Math.min(8000, 1000 * 2 ** Math.min(scope.failures, 3)) : 2500;
          timer = setTimeout(refresh, delay);
        };
        refresh();
        return () => {
          scope.controller.abort();
          scope.stream?.abort();
          clearTimeout(timer);
          if (sessionScope.current === scope) sessionScope.current = null;
        };
      }, [sessionId, loadState]);

      useEffect(() => {
        if (chatState?.sessionId !== sessionId || chatState.status === 'streaming') return;
        agyChatCache.delete(sessionId);
        agyChatCache.set(sessionId, chatState);
        if (agyChatCache.size > 6) agyChatCache.delete(agyChatCache.keys().next().value);
      }, [chatState, sessionId]);

      // Auto-scroll to latest message whenever the tab becomes visible again (e.g. hidden -> shown)
      useEffect(() => {
        const el = bodyRef.current;
        if (!el || typeof ResizeObserver === 'undefined') return;
        let wasHidden = el.clientHeight === 0;
        const ro = new ResizeObserver(() => {
          const isHidden = el.clientHeight === 0;
          if (wasHidden && !isHidden) {
            stickBottomRef.current = true;
            scrollToBottom();
          } else if (!isHidden && stickBottomRef.current) {
            scrollToBottom();
          }
          wasHidden = isHidden;
        });
        ro.observe(el);
        return () => ro.disconnect();
      }, [scrollToBottom]);

      useEffect(() => {
        if (!stickBottomRef.current) return;
        scrollToBottom();
      }, [chat?.messages, chat?.currentStep, scrollToBottom]);

      const isStreaming = chat?.status === 'streaming';
      const commands = [
        { name: '/rewind', description: '无痕回退上一轮（撤回并放回输入框，新开干净会话）', run: () => handleRewind() },
        { name: '/compact', description: '为当前 Antigravity 会话生成压缩检查点', run: () => handleCompact() },
        { name: '/stop', description: '停止当前 Antigravity 回复', run: () => handleAbort() },
        { name: '/help', description: '显示可用的本地命令', run: () => {
          setErr('');
          setToast('可用命令：/rewind 无痕回退上一轮 · /compact 压缩续聊 · /stop 停止回复 · /help 显示帮助');
        } },
      ];
      const commandPrefix = draft.match(/^\s*(\/[^\s]*)$/)?.[1]?.toLowerCase();
      const commandSuggestions = commandPrefix && commandIndex >= 0
        ? commands.filter((command) => command.name.startsWith(commandPrefix))
        : [];
      const models = chat?.agyStatus?.models || [];
      const hasDshMessageCount = Number.isFinite(chat?.totalDshMessages);
      const unsyncedCount = Math.max(0, Number(chat?.totalDshMessages || 0) - Number(chat?.syncedMessageCount || 0));
      const fmtChars = (n) => {
        const v = Number(n || 0);
        if (v <= 0) return '0 字';
        return v >= 1000 ? `${(v / 1000).toFixed(1)}K 字` : `${v} 字`;
      };
      const fmtTokens = (n) => {
        const v = Number(n || 0);
        if (v <= 0) return '0';
        return v >= 1000 ? `${(v / 1000).toFixed(v >= 100000 ? 0 : 1)}K` : String(v);
      };
      const contextTokens = Number(chat?.lastContextTokens || 0);
      const compactThreshold = chat?.autoCompactTokens === 0 ? 0 : Number(chat?.autoCompactTokens || 180000);
      const contextWarn =
        contextTokens > 0 &&
        ((compactThreshold > 0 && contextTokens >= compactThreshold * 0.8) || contextTokens >= 160000);

      const runCommand = command => {
        setDraft('');
        setCommandIndex(0);
        if (textareaRef.current) textareaRef.current.style.height = '44px';
        command.run();
      };

      const handleSend = async (overrideText) => {
        const text = String(overrideText !== undefined ? overrideText : draft).trim();
        if (!text || !sessionId) return;
        if (overrideText === undefined) {
          const command = commands.find((item) => item.name === text.toLowerCase());
          if (command) {
            runCommand(command);
            return;
          }
        }
        const scope = sessionScope.current;
        if (!chat || isStreaming || scope?.stream) return;
        if (overrideText === undefined) {
          setDraft('');
          if (textareaRef.current) textareaRef.current.style.height = '44px';
        }
        setErr('');
        setToast('');
        stickBottomRef.current = true;
        try {
          await runStream({
            op: 'send', text, mode: chat.mode || 'accept-edits', model: chat.model || '',
            syncDshHistory: syncDsh, includeTools: Boolean(chat.syncIncludeTools),
          });
        } catch (e) {
          if (sessionScope.current === scope && e?.name !== 'AbortError') {
            setErr(e?.message || String(e));
            loadState();
          }
        }
      };

      const handleAbort = async () => {
        if (!sessionId) return;
        try {
          const res = await callApi({ op: 'agyChatAbort', sessionId });
          if (!res?.ok) throw new Error(res?.error || '无法停止 Antigravity 回复');
          setErr('');
          setToast(res.aborted ? '' : '当前没有正在生成的回复。');
          await loadState();
        } catch (e) {
          setErr(e?.message || String(e));
        }
      };

      const handleCompact = async () => {
        if (!sessionId) return;
        setErr('');
        const scope = sessionScope.current;
        if (!chat || isStreaming || scope?.stream || !chat.conversationId) {
          const waiting = isStreaming || scope?.stream;
          setToast(waiting ? '请等本轮回复结束后再压缩。' : chat ? '还没有可压缩的 Antigravity 对话。' : '正在加载会话，请稍后再压缩。');
          return;
        }
        setToast('');
        stickBottomRef.current = true;
        try {
          await runStream({ op: 'compact', reason: 'manual' });
        } catch (e) {
          if (sessionScope.current === scope && e?.name !== 'AbortError') {
            setErr(e?.message || String(e));
            loadState();
          }
        }
      };

      const handleRewind = async ({ turns = 1, toMessageId = '' } = {}) => {
        const scope = sessionScope.current;
        if (!scope || scope.id !== sessionId || rewindBusy) return;
        setErr('');
        if (!chat || isStreaming || scope.stream) {
          setToast(isStreaming || scope.stream ? '请先点击「停止」后再回退。' : '正在加载会话，请稍后再试。');
          return;
        }
        const currentMessages = chat.messages || [];
        if (!currentMessages.some((m) => m?.role === 'user')) {
          setToast('没有可回退的上一轮对话。');
          return;
        }
        setRewindBusy(true);
        setToast('');
        try {
          const res = await callApi(
            { op: 'agyChatRewind', sessionId, turns, toMessageId },
            scope.controller.signal
          );
          if (sessionScope.current !== scope) return;
          if (!res?.ok || !res.chat) throw new Error(res?.error || '回退失败');
          stickBottomRef.current = true;
          setChat(res.chat);
          if (res.restoredDraft) {
            setDraft(res.restoredDraft);
            requestAnimationFrame(() => {
              const ta = textareaRef.current;
              if (ta) {
                ta.style.height = '44px';
                ta.style.height = `${Math.min(180, ta.scrollHeight)}px`;
                ta.focus();
              }
            });
          }
          setToast(
            res.restoredDraft
              ? '已无痕回退，原消息已放回输入框（下一轮将用全新干净会话续聊）'
              : res.wasAutoFeedback
              ? '已无痕回退上一轮自动回传验收（下一轮将用全新干净会话续聊）'
              : '已无痕回退（下一轮将用全新干净会话续聊）'
          );
        } catch (e) {
          if (sessionScope.current === scope && e?.name !== 'AbortError') {
            setErr(e?.message || String(e));
          }
        } finally {
          if (sessionScope.current === scope) setRewindBusy(false);
        }
      };

      const handleReset = async () => {
        const scope = sessionScope.current;
        if (!scope || scope.id !== sessionId) return;
        try {
          scope.stream?.abort();
          scope.streamRevision += 1;
          const res = await callApi({ op: 'agyChatReset', sessionId }, scope.controller.signal);
          if (sessionScope.current !== scope) return;
          if (!res?.ok || !res.chat) throw new Error(res?.error || '无法开启 Antigravity 新对话');
          setChat(res.chat);
          setErr('');
          setToast('已开启全新的 Antigravity 对话');
        } catch (e) {
          if (sessionScope.current === scope) setErr(e?.message || String(e));
        }
      };

      const inheritCandidates = Array.isArray(chat?.inheritCandidates) ? chat.inheritCandidates : [];
      const selectedManualSourceId =
        inheritCandidates.some((c) => c.sessionId === manualSourceId)
          ? manualSourceId
          : inheritCandidates[0]?.sessionId || '';

      const handleInherit = async (fromSessionId, mode) => {
        const scope = sessionScope.current;
        if (!scope || scope.id !== sessionId || !fromSessionId || inheritBusy) return;
        setInheritBusy(true);
        setErr('');
        setToast('');
        try {
          const res = await callApi(
            { op: 'agyChatInherit', sessionId, fromSessionId, mode },
            scope.controller.signal
          );
          if (sessionScope.current !== scope) return;
          if (!res?.ok || !res.chat) throw new Error(res?.error || '继承 Antigravity 失败');
          stickBottomRef.current = true;
          setChat(res.chat);
          setToast(
            mode === 'branch'
              ? `已携带原会话（${fromSessionId.slice(-6)}）摘要开启独立分支，发送消息将自动注入背景`
              : `已接管原会话（${fromSessionId.slice(-6)}）的 Antigravity 监工上下文`
          );
        } catch (e) {
          if (sessionScope.current === scope && e?.name !== 'AbortError') {
            setErr(e?.message || String(e));
          }
        } finally {
          if (sessionScope.current === scope) setInheritBusy(false);
        }
      };

      const handleDismissFork = async () => {
        const scope = sessionScope.current;
        if (!scope || scope.id !== sessionId || inheritBusy) return;
        try {
          const res = await callApi({ op: 'agyChatDismissFork', sessionId }, scope.controller.signal);
          if (sessionScope.current !== scope) return;
          if (res?.ok && res.chat) setChat(res.chat);
        } catch (e) {
          if (sessionScope.current === scope) setErr(e?.message || String(e));
        }
      };

      const handleConfigChange = async (patch) => {
        if (!sessionId) return;
        try {
          await callApi({ op: 'setSessionAgyConfig', sessionId, patch });
          await loadState();
        } catch (e) {
          setErr(e?.message || String(e));
        }
      };

      const handleDispatch = async (msgText) => {
        if (!sessionId || !msgText) return;
        try {
          const res = await callApi({ op: 'agyChatDispatch', sessionId, text: msgText });
          if (res?.ok) {
            setToast(res.note || '已派发给 DSH 执行');
            setErr('');
          } else {
            setErr(res?.error || '派发失败');
          }
        } catch (e) {
          setErr(e?.message || String(e));
        }
      };

      const handleCopy = (text) => {
        try {
          navigator.clipboard?.writeText?.(String(text || ''));
          setToast('已复制到剪贴板');
        } catch {
          // ignore
        }
      };

      const messages = chat?.messages || [];
      const hasRewindableTurn = messages.some((m) => m?.role === 'user');
      const showSettings = e => {
        const menu = settingsRef.current;
        const trigger = e.currentTarget;
        if (menu.matches(':popover-open')) {
          menu.hidePopover();
          return;
        }
        menu.showPopover({ source: trigger });
        positionPopover(menu, trigger);
        menu.querySelector('input')?.focus({ preventScroll: true });
      };

      const settings = [
        {
          id: 'sync',
          label: unsyncedCount ? `同步 DSH 上下文 (+${unsyncedCount})` : '同步 DSH 上下文',
          checked: syncDsh,
          change: setSyncDsh,
        },
        {
          id: 'tools',
          label: '附带工具详情',
          checked: Boolean(chat?.syncIncludeTools),
          disabled: !syncDsh,
          change: syncIncludeTools => handleConfigChange({ syncIncludeTools }),
        },
        {
          id: 'dispatch',
          label: '自动指挥 DSH',
          checked: chat?.autoDispatch !== false,
          change: autoDispatch => handleConfigChange({ autoDispatch }),
        },
        {
          id: 'feedback',
          label: '完工自动回传验收',
          checked: chat?.autoFeedback !== false,
          change: autoFeedback => handleConfigChange({ autoFeedback }),
        },
      ];
      const settingsMenu = h('div', {
        id: settingsId, ref: settingsRef, popover: 'auto', role: 'dialog',
        'aria-labelledby': `${settingsId}-title`, className: 'dc-settings-menu',
      },
      h('div', { id: `${settingsId}-title`, className: 'dc-settings-heading' }, '对话设置'),
      h('div', { className: 'dc-settings-grid' }, settings.map(setting => h('label', {
        key: setting.id, className: 'dc-settings-item',
      }, h('input', {
        type: 'checkbox', checked: setting.checked, disabled: setting.disabled,
        onChange: e => setting.change(e.currentTarget.checked),
      }), h('span', null, setting.label)))),
      h('div', { className: 'dc-settings-selects' },
        h('label', { className: 'dc-settings-field' }, '联动轮数上限', h('select', {
          className: 'dc-select', value: String(chat?.maxAutoRounds ?? 10),
          onChange: e => handleConfigChange({ maxAutoRounds: Number(e.currentTarget.value) }),
        }, [3, 5, 10, 20, 0].map(rounds => h('option', { key: rounds, value: String(rounds) },
          rounds ? `${rounds} 轮` : '不限')))),
        h('label', { className: 'dc-settings-field' }, '自动压缩阈值', h('select', {
          className: 'dc-select', value: String(compactThreshold),
          onChange: e => handleConfigChange({ autoCompactTokens: Number(e.currentTarget.value) }),
        }, [120000, 180000, 250000, 0].map(tokens => h('option', { key: tokens, value: String(tokens) },
          tokens ? `${fmtTokens(tokens)} tokens` : '关闭'))))));

      return h(
        'div',
        { className: 'dc-chat-page', ref: pageRef },
        h(
          'div',
          { className: 'dc-chat-head' },
          h('div', { className: 'dc-chat-head-status' },
          h('span', { className: `dc-dot ${isStreaming ? 'warn' : chat?.agyStatus?.available ? 'on' : ''}`, 'aria-hidden': true }),
          h('strong', { className: 'dc-chat-head-title' }, 'Antigravity 对话'),
          h(
            'span',
            { className: 'dc-badge' },
            isStreaming
              ? chat?.currentStep || '生成中...'
              : chat?.warmProcessAlive
              ? '热进程就绪'
              : chat?.agyStatus?.available
              ? `就绪${chat.agyStatus.version ? ` v${chat.agyStatus.version}` : ''}`
              : '检测中'
          ),
          h(
            'span',
            {
              className: 'dc-badge',
              title:
                '增量同步当前 DSH「对话」页的新增消息给 Antigravity（默认精简模式：自动略去回声与常规工具噪音，只保留对话正文与工具报错）',
            },
            `DSH 上下文：${hasDshMessageCount ? `${chat.syncedMessageCount || 0}/${chat.totalDshMessages}` : '计数中'}${
              chat?.totalSyncedChars > 0 ? ` · 累计 ${fmtChars(chat.totalSyncedChars)}` : ''
            }${unsyncedCount > 0 ? ` (+${unsyncedCount} 待同步)` : ''}`
          ),
          (contextTokens > 0 || chat?.hasPendingHandover || chat?.compactCount > 0) &&
            h(
              'span',
              {
                className: `dc-badge ${contextWarn ? 'warn' : ''}`,
                title: 'Antigravity 当前上下文用量。达到阈值时在当前会话内压缩。',
              },
              chat?.hasPendingHandover
                ? 'AGY 有待续接交接单'
                : contextTokens > 0 ? `AGY 上下文：${fmtTokens(contextTokens)} tok${
                    chat?.compactCount > 0 ? ` · 已压缩 ${chat.compactCount} 次` : ''
                  }` : `AGY 已压缩 ${chat.compactCount} 次`
            ),
          chat?.inheritedFrom &&
            h(
              'span',
              {
                className: 'dc-badge',
                title: `继承自原 DSH 会话 ${chat.inheritedFrom}`,
              },
              `继承自 ${chat.inheritedFrom.slice(-6)}`
            )
          ),
          h('div', { className: 'dc-chat-head-tools' },
          h(
            'select',
            {
              className: 'dc-select',
              'aria-label': 'Antigravity 模型',
              value: chat?.model || '',
              disabled: !chat || isStreaming,
              onChange: (e) => handleConfigChange({ model: e.target.value }),
            },
            h('option', { value: '' }, '模型：默认'),
            models.map((m) => h('option', { key: m.id, value: m.id }, m.name || m.id))
          ),
          h(
            'select',
            {
              className: 'dc-select',
              'aria-label': 'Antigravity 权限模式',
              value: chat?.mode || 'accept-edits',
              disabled: !chat || isStreaming,
              onChange: (e) => handleConfigChange({ mode: e.target.value }),
            },
            h('option', { value: 'accept-edits' }, 'accept-edits（可改文件）'),
            h('option', { value: 'plan' }, 'plan（只读讨论/审查）'),
            h('option', { value: 'auto' }, 'auto（自动）')
          ),
          h('div', { className: 'dc-chat-head-actions' }, h(
            'button',
            {
              className: 'dc-btn',
              disabled: isStreaming || !chat?.conversationId,
              title: '在当前 Antigravity 会话内压缩上下文，保留聊天记录',
              onClick: handleCompact,
            },
            '压缩续聊'
          ),
          h('button', { className: 'dc-btn', disabled: !chat, onClick: handleReset }, '新对话'),
          h(AgyLoginButton, { key: sessionId, disabled: !sessionId, onSuccess: () => loadState() })))
        ),
        h(
          'div',
          {
            className: 'dc-chat-body',
            ref: bodyRef,
            onScroll: (e) => {
              const el = e.currentTarget;
              if (el.clientHeight > 0) {
                stickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
              }
            },
          },
          h(
            'div',
            { className: 'dc-chat-inner' },
            (!chat || historyError) && h('div', { className: 'dc-chat-state', role: 'status' },
              historyError ? (chat ? `${historyError} 当前显示已加载的记录。` : historyError)
                : sessionId ? '正在加载 Antigravity 历史…' : '正在连接 DSH 会话…',
              historyError && h('button', { className: 'dc-btn', type: 'button', onClick: () => loadState() }, '立即重试')),
            chat?.transferredTo && !chat?.conversationId &&
              h(
                'div',
                { className: 'dc-transfer-banner', role: 'status' },
                `当前会话的原 Antigravity 已过继给分叉会话 ${chat.transferredTo.slice(-6)}（历史记录仍保留在下方，直接发送消息将开启全新的 Antigravity 对话）。`
              ),
            chat && !historyError && !chat.conversationId && messages.length === 0 && chat.forkContext && !chat.forkOfferDismissed &&
              h(
                'div',
                { className: 'dc-inherit-banner', role: 'region', 'aria-label': '继承原会话 Antigravity' },
                h(
                  'div',
                  { className: 'dc-row' },
                  h(
                    'strong',
                    null,
                    `检测到分叉自原会话 ${chat.forkContext.sourceSessionId.slice(-6)} · 可继承原 Antigravity`
                  ),
                  h('span', { className: 'dc-badge' }, `${chat.forkContext.messageCount || 0} 条记录`),
                  chat.forkContext.lastContextTokens > 0 &&
                    h('span', { className: 'dc-badge' }, `${fmtTokens(chat.forkContext.lastContextTokens)} tok`),
                  chat.forkContext.compactCount > 0 &&
                    h('span', { className: 'dc-badge' }, `已压缩 ${chat.forkContext.compactCount} 次`),
                  chat.forkContext.model && h('span', { className: 'dc-badge' }, chat.forkContext.model)
                ),
                chat.forkContext.lastSummary &&
                  h('div', { className: 'dc-muted' }, `最近摘要：${chat.forkContext.lastSummary}`),
                h(
                  'div',
                  { className: 'dc-row' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dc-btn primary',
                      disabled: inheritBusy,
                      title: '直接继承原 Antigravity 对话与聊天记录，同步游标自动对齐到分叉点，并解绑原会话以防串台',
                      onClick: () => handleInherit(chat.forkContext.sourceSessionId, 'adopt'),
                    },
                    inheritBusy ? '处理中…' : '接管原 Antigravity（推荐）'
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dc-btn',
                      disabled: inheritBusy,
                      title: '保留原会话继续使用原 Antigravity，本分叉携带交接摘要开启全新独立对话（互不串台）',
                      onClick: () => handleInherit(chat.forkContext.sourceSessionId, 'branch'),
                    },
                    '带摘要独立新开'
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dc-btn',
                      disabled: inheritBusy,
                      onClick: handleDismissFork,
                    },
                    '忽略'
                  )
                )
              ),
            chat && !historyError && messages.length === 0 &&
              h(
                'div',
                { className: 'dc-card', style: { padding: '20px 22px', gap: 12 } },
                h('strong', { style: { fontSize: 15 } }, '开始 Antigravity 对话'),
                h(
                  'div',
                  { className: 'dc-row', style: { paddingTop: 4 } },
                  h(
                    'button',
                    { className: 'dc-chip-btn', onClick: () => handleSend('看看当前 DSH 之前的对话记录，帮我找找问题和隐患，有不合理的地方直接反驳我。') },
                    '看看当前 DSH 之前的对话，找找问题'
                  ),
                  h(
                    'button',
                    { className: 'dc-chip-btn', onClick: () => handleSend('先别改代码，结合当前工作区和我讨论一下最佳实现方案，有不清楚的直接问我。') },
                    '先只读讨论方案，鼓励挑刺和提问'
                  )
                ),
                !chat.conversationId && inheritCandidates.length > 0 &&
                  h(
                    'div',
                    { className: 'dc-inherit-manual' },
                    h('span', { className: 'dc-muted' }, '或从同工作区已有 Antigravity 会话继承：'),
                    h(
                      'div',
                      { className: 'dc-row' },
                      h(
                        'select',
                        {
                          className: 'dc-select',
                          style: { flex: '1 1 240px', maxWidth: '100%' },
                          'aria-label': '选择要继承的原 Antigravity 会话',
                          value: selectedManualSourceId,
                          disabled: inheritBusy,
                          onChange: (e) => setManualSourceId(e.target.value),
                        },
                        inheritCandidates.map((cand) =>
                          h(
                            'option',
                            { key: cand.sessionId, value: cand.sessionId },
                            `会话 ${cand.sessionId.slice(-6)} · ${cand.messageCount || 0} 条记录${
                              cand.compactCount > 0 ? ` · 压缩 ${cand.compactCount} 次` : ''
                            }${cand.lastSummary ? ` · ${cand.lastSummary.slice(0, 36)}` : ''}`
                          )
                        )
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dc-btn',
                          disabled: inheritBusy || !selectedManualSourceId,
                          onClick: () => handleInherit(selectedManualSourceId, 'adopt'),
                        },
                        '接管'
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dc-btn',
                          disabled: inheritBusy || !selectedManualSourceId,
                          onClick: () => handleInherit(selectedManualSourceId, 'branch'),
                        },
                        '带摘要独立新开'
                      )
                    )
                  )
              ),
            messages.map((m) =>
              m.role === 'user'
                ? h(
                    'div',
                    { key: m.id, className: 'dc-msg-user' },
                    (m.isAutoFeedback || m.syncedDshCount > 0) &&
                      h(
                        'div',
                        { className: 'dc-muted', style: { fontSize: 11, marginBottom: 4 } },
                        m.isAutoFeedback
                          ? `DSH 自动回传验收${
                              m.syncedDshCount > 0
                                ? ` · 新增 ${m.syncedDshCount} 段${m.syncedDshChars > 0 ? `（${fmtChars(m.syncedDshChars)}）` : ''}`
                                : ''
                            }`
                          : `已附带 ${m.syncedDshCount} 段 DSH 上下文${m.syncedDshChars > 0 ? `（${fmtChars(m.syncedDshChars)}）` : ''}`
                      ),
                    m.text,
                    h(
                      'div',
                      { className: 'dc-msg-user-actions' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dc-mini-link',
                          disabled: isStreaming || rewindBusy,
                          title: '无痕回退到这一轮：撤回本轮及之后的消息，并用此前摘要新开干净会话',
                          onClick: () => handleRewind({ toMessageId: m.id }),
                        },
                        '↩ 回退到此'
                      )
                    )
                  )
                : h(
                    'div',
                    {
                      key: m.id,
                      className: `dc-msg-agy ${m.status === 'error' ? 'err' : ''} ${m.kind === 'compact' ? 'compact' : ''} ${m.kind === 'inherit' ? 'inherit' : ''}`,
                    },
                    h(
                      'div',
                      { className: 'dc-msg-meta' },
                      h(
                        'strong',
                        { style: { color: 'var(--dsw-alias-label-primary,inherit)' } },
                        m.kind === 'compact'
                          ? '上下文压缩'
                          : m.kind === 'inherit'
                          ? m.inheritMode === 'branch'
                            ? '分叉交接摘要'
                            : '继承 Antigravity 上下文'
                          : 'Antigravity'
                      ),
                      m.kind === 'inherit' &&
                        h(
                          'span',
                          { className: 'dc-badge' },
                          m.inheritMode === 'branch' ? '独立分支 · 下轮自动注入' : '已接管原上下文'
                        ),
                      m.kind === 'compact' && m.status === 'done' &&
                        h(
                          'span',
                          { className: 'dc-badge warn' },
                          m.beforeTokens > 0 ? `已压缩 · 原上下文 ${fmtTokens(m.beforeTokens)} tok` : '已压缩'
                        ),
                      m.model && h('span', { className: 'dc-badge' }, m.model),
                      m.mode && m.kind !== 'compact' && m.kind !== 'inherit' && h('span', { className: 'dc-badge' }, m.mode),
                      m.contextTokens > 0 &&
                        m.kind !== 'compact' &&
                        m.kind !== 'inherit' &&
                        h('span', { className: 'dc-badge' }, `${fmtTokens(m.contextTokens)} tok`),
                      m.status === 'streaming' &&
                        h('span', { className: 'dc-badge' }, chat?.currentStep || '生成中...'),
                      m.status === 'aborted' && h('span', { className: 'dc-badge' }, '已停止'),
                      h(AgyElapsedTime, { message: m })
                    ),
                    m.kind === 'compact' && m.status !== 'streaming' && m.status !== 'error' && m.text?.trim()
                      ? h(LegacyAgyHandover, { text: m.text })
                      : renderRichMessage(m.text, m.status === 'streaming'),
                    m.dispatchedToDsh &&
                      h(
                        'div',
                        {
                          className: 'dc-row',
                          style: {
                            padding: '6px 10px',
                            borderRadius: 8,
                            fontSize: 12,
                            border:
                              m.dispatchedToDsh.target === 'error'
                                ? '1px solid rgba(239,68,68,.4)'
                                : m.dispatchedToDsh.target === 'guard'
                                ? '1px solid rgba(245,158,11,.45)'
                                : '1px solid rgba(16,185,129,.4)',
                            background:
                              m.dispatchedToDsh.target === 'error'
                                ? 'rgba(239,68,68,.07)'
                                : m.dispatchedToDsh.target === 'guard'
                                ? 'rgba(245,158,11,.08)'
                                : 'rgba(16,185,129,.08)',
                          },
                        },
                        h(
                          'span',
                          null,
                          `${
                            m.dispatchedToDsh.target === 'error' || m.dispatchedToDsh.target === 'guard' ? '⚠ ' : '✓ '
                          }${m.dispatchedToDsh.note || '已自动下发给 DSH 执行'}`
                        )
                      ),
                    m.status !== 'streaming' &&
                      m.text &&
                      m.kind !== 'compact' &&
                      m.kind !== 'inherit' &&
                      h(
                        'div',
                        { className: 'dc-row', style: { paddingTop: 4 } },
                        h(
                          'button',
                          {
                            className: `dc-btn ${m.dispatchedToDsh ? '' : 'primary'}`,
                            onClick: () => handleDispatch(m.text),
                          },
                          m.dispatchedToDsh ? '再次派给 DSH / 集群' : '派给 DSH / 集群执行'
                        ),
                        h(
                          'button',
                          {
                            className: 'dc-btn',
                            onClick: () => handleCopy(m.text),
                          },
                          '复制'
                        )
                      )
                  )
            )
          )
        ),
        h(
          'div',
          { className: 'dc-chat-foot' },
          (err || toast) && h('div', { className: `dc-command-feedback${err ? ' err' : ''}` },
            h('span', { role: err ? 'alert' : 'status' }, err || toast),
            h('button', { type: 'button', className: 'dc-btn', onClick: () => { setErr(''); setToast(''); } }, '关闭')),
          h(
            'div',
            { className: 'dc-composer-wrap' },
          commandSuggestions.length > 0 && h('div', { id: commandMenuId, className: 'dc-command-menu', role: 'listbox', 'aria-label': '可用命令' },
            commandSuggestions.map((command, index) => h('button', {
              id: `${commandMenuId}-${index}`,
              key: command.name,
              type: 'button',
              tabIndex: -1,
              className: 'dc-command-option',
              role: 'option',
              'aria-selected': index === commandIndex,
              onMouseEnter: () => setCommandIndex(index),
              onMouseDown: (e) => e.preventDefault(),
              onClick: () => { runCommand(command); textareaRef.current?.focus(); },
            }, h('span', { className: 'dc-command-name' }, command.name), h('span', { className: 'dc-command-desc' }, command.description)))
          ),
          h('div', { className: 'dc-composer' },
            h('textarea', {
              ref: textareaRef,
              className: 'dc-textarea',
              placeholder: sessionId
                ? '给 Antigravity 发送消息，输入 / 查看命令…'
                : '请先打开或创建一个 DSH 会话…',
              'aria-label': 'Antigravity 消息（Enter 发送，Shift+Enter 换行）',
              'aria-autocomplete': 'list',
              'aria-controls': commandSuggestions.length ? commandMenuId : undefined,
              'aria-activedescendant': commandSuggestions.length ? `${commandMenuId}-${commandIndex}` : undefined,
              value: draft,
              disabled: !sessionId,
              onCompositionStart: () => {
                composingRef.current = true;
              },
              onCompositionEnd: () => {
                composingRef.current = false;
              },
              onBlur: () => setCommandIndex(-1),
              onChange: (e) => {
                setDraft(e.target.value);
                setCommandIndex(0);
                e.target.style.height = '44px';
                e.target.style.height = `${Math.min(180, e.target.scrollHeight)}px`;
              },
              onKeyDown: (e) => {
                if (composingRef.current || e.nativeEvent?.isComposing) return;
                if (commandSuggestions.length && e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setCommandIndex(-1);
                  return;
                }
                if (commandSuggestions.length && e.key === 'ArrowDown') {
                  e.preventDefault();
                  setCommandIndex((index) => (index + 1) % commandSuggestions.length);
                  return;
                }
                if (commandSuggestions.length && e.key === 'ArrowUp') {
                  e.preventDefault();
                  setCommandIndex((index) => (index - 1 + commandSuggestions.length) % commandSuggestions.length);
                  return;
                }
                if (commandSuggestions.length && e.key === 'Tab') {
                  if (e.shiftKey) {
                    setCommandIndex(-1);
                    return;
                  }
                  e.preventDefault();
                  const command = commandSuggestions[commandIndex] || commandSuggestions[0];
                  setDraft(`${command.name} `);
                  return;
                }
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  if (commandSuggestions.length) {
                    runCommand(commandSuggestions[commandIndex] || commandSuggestions[0]);
                  } else handleSend();
                }
              },
            }),
            h('div', { className: 'dc-composer-tools' },
              h('button', {
                type: 'button', className: 'dc-composer-tool-btn', ref: settingsButtonRef,
                'aria-haspopup': 'dialog', 'aria-expanded': settingsOpen, 'aria-controls': settingsId,
                disabled: !chat, onClick: showSettings,
              }, '对话设置', h('span', { className: 'dc-hero-chevron', 'aria-hidden': true })),
              h('button', {
                type: 'button', className: 'dc-composer-tool-btn',
                disabled: !chat || isStreaming || rewindBusy || !hasRewindableTurn,
                title: '无痕回退上一轮：撤回上一轮对话并放回输入框，用前文摘要新开干净 Antigravity 会话',
                onClick: () => handleRewind(),
              }, rewindBusy ? '回退中…' : '↩ 回退'),
              isStreaming
                ? h('button', { type: 'button', className: 'dc-btn dc-composer-send danger', onClick: handleAbort }, '停止')
                : h('button', {
                  type: 'button', className: 'dc-btn dc-composer-send primary',
                  disabled: !draft.trim() || !chat, onClick: () => handleSend(),
                }, '发送')
            ),
            settingsMenu
            )
          )
        )
      );
    }

    function SupervisorHubTabPage(props) {
      ensureStyle();
      const propSid = props?.sessionId || props?.session?.id || props?.agent?.session?.id || '';
      const [busSid, setBusSid] = useState(sessionBus.sessionId);
      const [viewSid, setViewSid] = useState(null);
      const pageRef = useRef(null);
      useEffect(() => sessionBus.subscribe(setBusSid), []);
      useEffect(() => {
        const container = pageRef.current?.closest('[data-conversation-content]');
        if (!container) {
          setViewSid(undefined);
          return;
        }
        const syncSession = () => setViewSid(container.getAttribute('data-conversation-session') || '');
        syncSession();
        const observer = new MutationObserver(syncSession);
        observer.observe(container, { attributes: true, attributeFilter: ['data-conversation-session'] });
        return () => observer.disconnect();
      }, []);
      const sessionId = String(propSid || (viewSid === undefined ? busSid : viewSid) || '');

      const [supState, setSup] = useState(null);
      const sup = supState?.sessionId === sessionId ? supState : supervisorCache.get(sessionId) || null;
      const [loadErr, setLoadErr] = useState('');
      const [draft, setDraft] = useState('');
      const [commandIndex, setCommandIndex] = useState(0);
      const commandMenuId = useId();
      const settingsId = useId();
      const settingsRef = useRef(null);
      const settingsButtonRef = useRef(null);
      const [settingsOpen, setSettingsOpen] = useState(false);
      const [syncDsh, setSyncDsh] = useState(true);
      const [toast, setToast] = useState('');
      const [err, setErr] = useState('');
      const [rewindBusy, setRewindBusy] = useState(false);
      const [mcpBusy, setMcpBusy] = useState(false);
      const [legacyOpen, setLegacyOpen] = useState(false);
      const [legacyData, setLegacyData] = useState(null);
      const bodyRef = useRef(null);
      const stickBottomRef = useRef(true);
      const sessionScope = useRef(null);
      const composingRef = useRef(false);
      const textareaRef = useRef(null);

      useEffect(() => {
        const menu = settingsRef.current;
        if (!menu) return;
        const syncOpen = () => setSettingsOpen(menu.matches(':popover-open'));
        const reposition = () => {
          if (menu.matches(':popover-open') && settingsButtonRef.current) {
            positionPopover(menu, settingsButtonRef.current);
          }
        };
        menu.addEventListener('toggle', syncOpen);
        window.addEventListener('resize', reposition);
        return () => {
          menu.removeEventListener('toggle', syncOpen);
          window.removeEventListener('resize', reposition);
        };
      }, []);

      useEffect(() => {
        const menu = settingsRef.current;
        if (menu?.matches(':popover-open')) menu.hidePopover();
        setLegacyOpen(false);
        setLegacyData(null);
      }, [sessionId]);

      const applyStreamEvent = useCallback((ev) => {
        if (sessionScope.current?.id !== sessionId || !ev || typeof ev !== 'object') return;
        if (ev.type === 'state' && ev.chat) {
          setSup((previous) => ({
            ...ev.chat,
            totalDshMessages: ev.chat.totalDshMessages ?? (previous?.sessionId === sessionId ? previous.totalDshMessages : undefined),
          }));
          return;
        }
        if (ev.type === 'start') {
          setErr('');
          setSup((prev) => {
            const base = prev || { sessionId, messages: [] };
            const existingIds = new Set((base.messages || []).map((m) => m.id));
            const nextMsgs = [...(base.messages || [])];
            if (ev.userMessage && !existingIds.has(ev.userMessage.id)) nextMsgs.push(ev.userMessage);
            if (ev.assistantMessage && !existingIds.has(ev.assistantMessage.id)) nextMsgs.push(ev.assistantMessage);
            return { ...base, status: 'streaming', currentStep: ev.step || '思考中...', messages: nextMsgs };
          });
          return;
        }
        if (ev.type === 'step') {
          setSup((prev) =>
            prev
              ? {
                  ...prev,
                  currentStep: ev.step || prev.currentStep,
                  ...(ev.childSessionId ? { childSessionId: ev.childSessionId } : {}),
                }
              : prev
          );
          return;
        }
        if (ev.type === 'delta') {
          setSup((prev) => {
            if (!prev) return prev;
            const msgs = (prev.messages || []).map((m) =>
              m.id === ev.messageId ? { ...m, text: (m.text || '') + (ev.delta || ''), status: 'streaming' } : m
            );
            return { ...prev, status: 'streaming', currentStep: ev.step || '生成中...', messages: msgs };
          });
          return;
        }
        if (ev.type === 'done' || ev.type === 'aborted' || ev.type === 'error') {
          setSup((prev) => {
            if (!prev) return prev;
            const msgs = ev.message
              ? (prev.messages || []).map((m) => (m.id === ev.message.id ? ev.message : m))
              : prev.messages || [];
            return {
              ...prev,
              status: ev.type === 'error' ? 'error' : 'idle',
              currentStep: '',
              ...(ev.childSessionId !== undefined ? { childSessionId: ev.childSessionId } : {}),
              ...(typeof ev.syncedMessageCount === 'number' ? { syncedMessageCount: ev.syncedMessageCount } : {}),
              ...(typeof ev.totalSyncedChars === 'number' ? { totalSyncedChars: ev.totalSyncedChars } : {}),
              ...(typeof ev.compactCount === 'number' ? { compactCount: ev.compactCount } : {}),
              ...(typeof ev.hasPendingHandover === 'boolean' ? { hasPendingHandover: ev.hasPendingHandover } : {}),
              messages: msgs,
            };
          });
          if (ev.type === 'error' && ev.error) setErr(ev.error);
          return;
        }
        if (ev.type === 'reset') {
          setSup((prev) =>
            prev
              ? {
                  ...prev,
                  status: 'idle',
                  currentStep: '',
                  childSessionId: '',
                  syncedMessageCount: 0,
                  totalSyncedChars: 0,
                  compactCount: 0,
                  hasPendingHandover: false,
                  messages: [],
                }
              : prev
          );
        }
      }, [sessionId]);

      const scrollToBottom = useCallback(() => {
        const doScroll = () => {
          const el = bodyRef.current;
          if (!el) return;
          if (el.scrollHeight > el.clientHeight + 2) {
            el.scrollTop = el.scrollHeight;
          }
        };
        doScroll();
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => {
            doScroll();
            requestAnimationFrame(doScroll);
          });
        }
      }, []);

      const runStream = useCallback(async (payload) => {
        const scope = sessionScope.current;
        if (!scope || scope.id !== sessionId) return;
        scope.stream?.abort();
        const controller = new AbortController();
        scope.stream = controller;
        scope.streamRevision += 1;
        try {
          await streamSupervisorChat({ ...payload, sessionId }, (event) => {
            if (sessionScope.current === scope && scope.stream === controller) applyStreamEvent(event);
          }, controller.signal);
        } finally {
          if (scope.stream === controller) scope.stream = null;
        }
      }, [sessionId, applyStreamEvent]);

      const loadState = useCallback((includeDshMessageCount = false) => {
        const scope = sessionScope.current;
        if (!scope || scope.id !== sessionId) return;
        if (scope.request) return scope.request;
        const streamRevision = scope.streamRevision;
        const signal = AbortSignal.any([scope.controller.signal, AbortSignal.timeout(5000)]);
        scope.request = callApi({ op: 'supervisorState', sessionId, includeDshMessageCount }, signal)
          .then((data) => {
            if (sessionScope.current !== scope || scope.streamRevision !== streamRevision) return;
            if (!data?.ok || data.supervisor?.sessionId !== sessionId) throw new Error(data?.error || '无法读取监工状态');
            scope.loaded = true;
            scope.failures = 0;
            if (Number.isFinite(data.supervisor.totalDshMessages)) scope.countAt = Date.now();
            setLoadErr('');
            setSup((previous) => {
              const prior = previous?.sessionId === sessionId ? previous : null;
              return {
                ...data.supervisor,
                totalDshMessages: data.supervisor.totalDshMessages ?? prior?.totalDshMessages,
              };
            });
            if (data.supervisor.status === 'streaming' && !scope.stream) {
              runStream({ op: 'attach', includeDshMessageCount: false }).catch(() => {});
            }
          })
          .catch(() => {
            if (sessionScope.current === scope && !scope.controller.signal.aborted) {
              scope.failures += 1;
              setLoadErr('监工服务连接暂时不可用，正在重连。');
            }
          })
          .finally(() => {
            scope.request = null;
          });
        return scope.request;
      }, [sessionId, runStream]);

      useEffect(() => {
        setSup(supervisorCache.get(sessionId) || null);
        setLoadErr('');
        setErr('');
        stickBottomRef.current = true;
        if (!sessionId) return;
        const scope = {
          id: sessionId,
          controller: new AbortController(),
          stream: null,
          request: null,
          loaded: false,
          countAt: 0,
          streamRevision: 0,
          failures: 0,
        };
        sessionScope.current = scope;
        let timer;
        const refresh = async () => {
          if (scope.controller.signal.aborted) return;
          if (!scope.stream) await loadState(!scope.loaded || Date.now() - scope.countAt >= 12000);
          if (scope.controller.signal.aborted) return;
          const delay = scope.failures ? Math.min(8000, 1000 * 2 ** Math.min(scope.failures, 3)) : 2500;
          timer = setTimeout(refresh, delay);
        };
        refresh();
        return () => {
          scope.controller.abort();
          scope.stream?.abort();
          clearTimeout(timer);
          if (sessionScope.current === scope) sessionScope.current = null;
        };
      }, [sessionId, loadState]);

      useEffect(() => {
        if (supState?.sessionId !== sessionId || supState.status === 'streaming') return;
        supervisorCache.delete(sessionId);
        supervisorCache.set(sessionId, supState);
        if (supervisorCache.size > 6) supervisorCache.delete(supervisorCache.keys().next().value);
      }, [supState, sessionId]);

      useEffect(() => {
        const el = bodyRef.current;
        if (!el || typeof ResizeObserver === 'undefined') return;
        let wasHidden = el.clientHeight === 0;
        const ro = new ResizeObserver(() => {
          const isHidden = el.clientHeight === 0;
          if (wasHidden && !isHidden) {
            stickBottomRef.current = true;
            scrollToBottom();
          } else if (!isHidden && stickBottomRef.current) {
            scrollToBottom();
          }
          wasHidden = isHidden;
        });
        ro.observe(el);
        return () => ro.disconnect();
      }, [scrollToBottom]);

      const tabMode = sup?.activeTabMode === 'dsh' ? 'dsh' : 'mcp';
      useEffect(() => {
        if (tabMode === 'dsh' && stickBottomRef.current) scrollToBottom();
      }, [tabMode, sup?.messages, sup?.currentStep, scrollToBottom]);

      const isStreaming = sup?.status === 'streaming';
      const catalog = sup?.modelCatalog || [];
      const curProviderObj =
        catalog.find((p) => p.id === sup?.provider) || catalog[0] || null;
      const effectiveProvider = sup?.provider || '';
      const modelsOfProvider = curProviderObj?.models || [];
      const curModelMeta = modelsOfProvider.find((m) => m.id === sup?.model) || null;
      const supportedEfforts =
        curModelMeta?.reasoningEfforts?.length > 0 ? curModelMeta.reasoningEfforts : EFFORTS;

      const hasDshMessageCount = Number.isFinite(sup?.totalDshMessages);
      const unsyncedCount = Math.max(0, Number(sup?.totalDshMessages || 0) - Number(sup?.syncedMessageCount || 0));
      const messages = sup?.messages || [];
      const hasRewindableTurn = messages.some((m) => m?.role === 'user');
      const fmtChars = (n) => {
        const v = Number(n || 0);
        if (v <= 0) return '0 字';
        return v >= 1000 ? `${(v / 1000).toFixed(1)}K 字` : `${v} 字`;
      };

      const handleConfigChange = async (patch) => {
        if (!sessionId) return;
        try {
          const res = await callApi({ op: 'setSupervisorConfig', sessionId, patch });
          if (res?.ok && res.supervisor) {
            setSup((prev) => ({
              ...res.supervisor,
              totalDshMessages: res.supervisor.totalDshMessages ?? prev?.totalDshMessages,
            }));
          } else {
            await loadState();
          }
        } catch (e) {
          setErr(e?.message || String(e));
        }
      };

      const handleCopy = (text, label = '已复制到剪贴板') => {
        try {
          navigator.clipboard?.writeText?.(String(text || ''));
          setToast(label);
          setErr('');
        } catch {
          setErr('复制失败，请手动选中复制');
        }
      };

      const handleMcpBindToggle = async (bind) => {
        if (!sessionId || mcpBusy) return;
        setMcpBusy(true);
        setErr('');
        try {
          const cwd = sup?.mcpInfo?.cwd || '';
          const res = await callApi({ op: bind ? 'mcpBind' : 'mcpUnbind', sessionId, cwd });
          if (!res?.ok) throw new Error(res?.error || '操作失败');
          setToast(bind ? '已将当前会话设为本工作区 MCP 绑定目标' : '已取消当前会话的 MCP 绑定');
          await loadState();
        } catch (e) {
          setErr(e?.message || String(e));
        } finally {
          setMcpBusy(false);
        }
      };

      const handleToggleLegacy = async () => {
        if (legacyOpen) {
          setLegacyOpen(false);
          return;
        }
        setLegacyOpen(true);
        if (legacyData || !sessionId) return;
        try {
          const res = await callApi({ op: 'legacyAgyHistory', sessionId });
          if (res?.ok) setLegacyData(res);
        } catch (e) {
          setErr(e?.message || String(e));
        }
      };

      const handleSend = async (overrideText) => {
        const text = String(overrideText !== undefined ? overrideText : draft).trim();
        if (!text || !sessionId) return;
        if (overrideText === undefined) {
          const cmd = commands.find((item) => item.name === text.toLowerCase());
          if (cmd) {
            setDraft('');
            setCommandIndex(0);
            if (textareaRef.current) textareaRef.current.style.height = '44px';
            cmd.run();
            return;
          }
        }
        const scope = sessionScope.current;
        if (!sup || isStreaming || scope?.stream) return;
        if (overrideText === undefined) {
          setDraft('');
          if (textareaRef.current) textareaRef.current.style.height = '44px';
        }
        setErr('');
        setToast('');
        stickBottomRef.current = true;
        try {
          await runStream({
            op: 'send',
            text,
            provider: sup.provider || '',
            model: sup.model || '',
            reasoningEffort: sup.reasoningEffort || '',
            mode: sup.mode || 'plan',
            syncDshHistory: syncDsh,
            includeTools: Boolean(sup.syncIncludeTools),
          });
        } catch (e) {
          if (sessionScope.current === scope && e?.name !== 'AbortError') {
            setErr(e?.message || String(e));
            loadState();
          }
        }
      };

      const handleAbort = async () => {
        if (!sessionId) return;
        try {
          const res = await callApi({ op: 'supervisorAbort', sessionId });
          if (!res?.ok) throw new Error(res?.error || '无法停止回复');
          setErr('');
          setToast(res.aborted ? '已停止内置监工本轮生成' : '当前没有正在生成的回复');
          await loadState();
        } catch (e) {
          setErr(e?.message || String(e));
        }
      };

      const handleCompact = async () => {
        if (!sessionId || isStreaming) return;
        setErr('');
        try {
          const res = await callApi({ op: 'supervisorCompact', sessionId });
          if (!res?.ok || !res.supervisor) throw new Error(res?.error || '压缩失败');
          setSup(res.supervisor);
          setToast('已生成上下文交接单并重置底层监工会话');
        } catch (e) {
          setErr(e?.message || String(e));
        }
      };

      const handleRewind = async ({ turns = 1, toMessageId = '' } = {}) => {
        const scope = sessionScope.current;
        if (!scope || scope.id !== sessionId || rewindBusy) return;
        setErr('');
        if (!sup || isStreaming || scope.stream) {
          setToast(isStreaming || scope.stream ? '请先点击「停止」后再回退。' : '正在加载会话，请稍后再试。');
          return;
        }
        if (!hasRewindableTurn) {
          setToast('没有可回退的上一轮对话。');
          return;
        }
        setRewindBusy(true);
        setToast('');
        try {
          const res = await callApi({ op: 'supervisorRewind', sessionId, turns, toMessageId }, scope.controller.signal);
          if (sessionScope.current !== scope) return;
          if (!res?.ok || !res.supervisor) throw new Error(res?.error || '回退失败');
          stickBottomRef.current = true;
          setSup(res.supervisor);
          if (res.restoredDraft) {
            setDraft(res.restoredDraft);
            requestAnimationFrame(() => {
              const ta = textareaRef.current;
              if (ta) {
                ta.style.height = '44px';
                ta.style.height = `${Math.min(180, ta.scrollHeight)}px`;
                ta.focus();
              }
            });
          }
          setToast(
            res.restoredDraft
              ? '已无痕回退，原消息已放回输入框（下一轮将用干净内置会话续聊）'
              : '已无痕回退上一轮对话'
          );
        } catch (e) {
          if (sessionScope.current === scope && e?.name !== 'AbortError') setErr(e?.message || String(e));
        } finally {
          if (sessionScope.current === scope) setRewindBusy(false);
        }
      };

      const handleReset = async () => {
        const scope = sessionScope.current;
        if (!scope || scope.id !== sessionId) return;
        try {
          scope.stream?.abort();
          scope.streamRevision += 1;
          const res = await callApi({ op: 'supervisorReset', sessionId }, scope.controller.signal);
          if (sessionScope.current !== scope) return;
          if (!res?.ok || !res.supervisor) throw new Error(res?.error || '重置失败');
          setSup(res.supervisor);
          setErr('');
          setToast('已开启全新的内置监工对话');
        } catch (e) {
          if (sessionScope.current === scope) setErr(e?.message || String(e));
        }
      };

      const handleDispatch = async (msgText) => {
        if (!sessionId || !msgText) return;
        try {
          const res = await callApi({ op: 'supervisorDispatch', sessionId, text: msgText });
          if (res?.ok) {
            setToast(res.note || '已派发给 DSH 执行');
            setErr('');
          } else {
            setErr(res?.error || '派发失败');
          }
        } catch (e) {
          setErr(e?.message || String(e));
        }
      };

      const commands = [
        { name: '/rewind', description: '无痕回退上一轮（撤回并放回输入框，新开干净会话）', run: () => handleRewind() },
        { name: '/compact', description: '生成监工交接单并重置底层上下文窗口', run: () => handleCompact() },
        { name: '/stop', description: '停止当前内置监工回复', run: () => handleAbort() },
        { name: '/help', description: '显示可用的本地命令', run: () => {
          setErr('');
          setToast('可用命令：/rewind 无痕回退 · /compact 压缩续聊 · /stop 停止回复 · /help 显示帮助');
        } },
      ];
      const commandPrefix = draft.match(/^\s*(\/[^\s]*)$/)?.[1]?.toLowerCase();
      const commandSuggestions = commandPrefix && commandIndex >= 0
        ? commands.filter((command) => command.name.startsWith(commandPrefix))
        : [];

      const showSettings = (e) => {
        const menu = settingsRef.current;
        const trigger = e.currentTarget;
        if (menu.matches(':popover-open')) {
          menu.hidePopover();
          return;
        }
        menu.showPopover({ source: trigger });
        positionPopover(menu, trigger);
        menu.querySelector('input')?.focus({ preventScroll: true });
      };

      const mcpInfo = sup?.mcpInfo || null;
      const bridge = mcpInfo?.bridge || null;
      const boundHere = Boolean(mcpInfo?.isCurrentSessionBound);
      const otherBound =
        mcpInfo?.workspaceBinding && mcpInfo.workspaceBinding.sessionId !== sessionId
          ? mcpInfo.workspaceBinding
          : null;
      const legacyInfo = sup?.legacyAgyInfo || null;
      const mcpActivity = sup?.mcpActivity || [];

      const bindPhrase = mcpInfo?.cwd
        ? `请用 dsh-mcp 绑定并监督这个 DSH 会话：sessionId=${sessionId}，cwd=${mcpInfo.cwd}`
        : `请用 dsh-mcp 绑定并监督这个 DSH 会话：sessionId=${sessionId}`;
      const inheritPhrase = `${bindPhrase}。先调用 dsh_read_agy_history 继承之前的监工记录，再增量读取 DSH 最新进展。`;

      const settings = [
        {
          id: 'sync',
          label: unsyncedCount ? `同步 DSH 上下文 (+${unsyncedCount})` : '同步 DSH 上下文',
          checked: syncDsh,
          change: setSyncDsh,
        },
        {
          id: 'tools',
          label: '附带工具详情',
          checked: Boolean(sup?.syncIncludeTools),
          disabled: !syncDsh,
          change: (syncIncludeTools) => handleConfigChange({ syncIncludeTools }),
        },
        {
          id: 'dispatch',
          label: '自动指挥 DSH',
          checked: sup?.autoDispatch !== false,
          change: (autoDispatch) => handleConfigChange({ autoDispatch }),
        },
        {
          id: 'feedback',
          label: '完工自动回传验收',
          checked: sup?.autoFeedback !== false,
          change: (autoFeedback) => handleConfigChange({ autoFeedback }),
        },
      ];
      const settingsMenu = h('div', {
        id: settingsId, ref: settingsRef, popover: 'auto', role: 'dialog',
        'aria-labelledby': `${settingsId}-title`, className: 'dc-settings-menu',
      },
      h('div', { id: `${settingsId}-title`, className: 'dc-settings-heading' }, '内置监工设置'),
      h('div', { className: 'dc-settings-grid' }, settings.map((setting) => h('label', {
        key: setting.id, className: 'dc-settings-item',
      }, h('input', {
        type: 'checkbox', checked: setting.checked, disabled: setting.disabled,
        onChange: (e) => setting.change(e.currentTarget.checked),
      }), h('span', null, setting.label)))),
      h('div', { className: 'dc-settings-selects' },
        h('label', { className: 'dc-settings-field' }, '联动轮数上限', h('select', {
          className: 'dc-select', value: String(sup?.maxAutoRounds ?? 10),
          onChange: (e) => handleConfigChange({ maxAutoRounds: Number(e.currentTarget.value) }),
        }, [3, 5, 10, 20, 0].map((rounds) => h('option', { key: rounds, value: String(rounds) },
          rounds ? `${rounds} 轮` : '不限'))))));

      return h(
        'div',
        { className: 'dc-chat-page', ref: pageRef },
        h(
          'div',
          { className: 'dc-chat-head' },
          h(
            'div',
            { className: 'dc-chat-head-status' },
            h('span', {
              className: `dc-dot ${tabMode === 'mcp' ? (boundHere ? 'on' : bridge?.running ? 'warn' : '') : isStreaming ? 'warn' : 'on'}`,
              'aria-hidden': true,
            }),
            h(
              'div',
              { className: 'dc-mode-switch', role: 'tablist', 'aria-label': '监工模式切换' },
              h(
                'button',
                {
                  type: 'button',
                  role: 'tab',
                  'aria-selected': tabMode === 'mcp',
                  className: `dc-mode-btn ${tabMode === 'mcp' ? 'on' : ''}`,
                  onClick: () => handleConfigChange({ activeTabMode: 'mcp' }),
                },
                '外部 Antigravity (MCP)'
              ),
              h(
                'button',
                {
                  type: 'button',
                  role: 'tab',
                  'aria-selected': tabMode === 'dsh',
                  className: `dc-mode-btn ${tabMode === 'dsh' ? 'on' : ''}`,
                  onClick: () => handleConfigChange({ activeTabMode: 'dsh' }),
                },
                '内置模型监工 (DSH)'
              )
            ),
            tabMode === 'mcp'
              ? h(
                  'span',
                  { className: 'dc-badge' },
                  bridge?.running
                    ? `MCP 就绪 127.0.0.1:${bridge.port}${bridge.activeWatchers > 0 ? ` · 监听中(${bridge.activeWatchers})` : ''}`
                    : 'MCP 桥接未启动'
                )
              : h(
                  React.Fragment,
                  null,
                  h('span', { className: 'dc-badge' }, isStreaming ? sup?.currentStep || '生成中...' : 'DSH 原生引擎'),
                  h(
                    'span',
                    { className: 'dc-badge' },
                    `DSH 上下文：${hasDshMessageCount ? `${sup.syncedMessageCount || 0}/${sup.totalDshMessages}` : '计数中'}${
                      sup?.totalSyncedChars > 0 ? ` · 累计 ${fmtChars(sup.totalSyncedChars)}` : ''
                    }${unsyncedCount > 0 ? ` (+${unsyncedCount} 待同步)` : ''}`
                  ),
                  sup?.compactCount > 0 && h('span', { className: 'dc-badge' }, `已压缩 ${sup.compactCount} 次`)
                )
          ),
          tabMode === 'dsh' &&
            h(
              'div',
              { className: 'dc-chat-head-tools' },
              h(
                'select',
                {
                  className: 'dc-select',
                  'aria-label': '内置监工模型源',
                  value: effectiveProvider,
                  disabled: !sup || isStreaming,
                  onChange: (e) => {
                    const nextProv = e.target.value;
                    const provObj = catalog.find((p) => p.id === nextProv);
                    const firstModel = provObj?.models?.[0]?.id || '';
                    handleConfigChange({ provider: nextProv, model: firstModel });
                  },
                },
                h('option', { value: '' }, '引擎：跟随会话默认'),
                catalog.map((p) => h('option', { key: p.id, value: p.id }, p.displayName || p.id))
              ),
              effectiveProvider &&
                h(
                  'select',
                  {
                    className: 'dc-select',
                    'aria-label': '内置监工模型',
                    value: sup?.model || '',
                    disabled: !sup || isStreaming,
                    onChange: (e) => handleConfigChange({ model: e.target.value }),
                  },
                  h('option', { value: '' }, '默认模型'),
                  modelsOfProvider.map((m) => h('option', { key: m.id, value: m.id }, m.name || m.id))
                ),
              effectiveProvider &&
                h(
                  'select',
                  {
                    className: 'dc-select',
                    'aria-label': '思考强度',
                    value: sup?.reasoningEffort || '',
                    disabled: !sup || isStreaming,
                    onChange: (e) => handleConfigChange({ reasoningEffort: e.target.value }),
                  },
                  h('option', { value: '' }, '思考：默认'),
                  supportedEfforts.map((ef) => h('option', { key: ef, value: ef }, ef))
                ),
              h(
                'select',
                {
                  className: 'dc-select',
                  'aria-label': '内置监工权限模式',
                  value: sup?.mode || 'plan',
                  disabled: !sup || isStreaming,
                  onChange: (e) => handleConfigChange({ mode: e.target.value }),
                },
                h('option', { value: 'plan' }, 'plan（只读讨论/审查）'),
                h('option', { value: 'accept-edits' }, 'accept-edits（可改文件）')
              ),
              h(
                'div',
                { className: 'dc-chat-head-actions' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dc-btn',
                    disabled: !sup || isStreaming || messages.length === 0,
                    onClick: handleCompact,
                  },
                  '压缩续聊'
                ),
                h('button', { type: 'button', className: 'dc-btn', disabled: !sup, onClick: handleReset }, '新对话')
              )
            )
        ),
        tabMode === 'mcp'
          ? h(
              'div',
              { className: 'dc-chat-body' },
              h(
                'div',
                { className: 'dc-chat-inner' },
                (err || toast || loadErr) &&
                  h(
                    'div',
                    { className: `dc-command-feedback${err || loadErr ? ' err' : ''}` },
                    h('span', { role: err || loadErr ? 'alert' : 'status' }, err || loadErr || toast),
                    h('button', { type: 'button', className: 'dc-btn', onClick: () => { setErr(''); setToast(''); setLoadErr(''); } }, '关闭')
                  ),
                h(
                  'div',
                  { className: 'dc-card', style: { padding: '16px 18px', gap: 10 } },
                  h(
                    'div',
                    { className: 'dc-row' },
                    h('span', { className: `dc-dot ${boundHere ? 'on' : bridge?.running ? 'warn' : ''}` }),
                    h('strong', { style: { fontSize: 15 } }, '官方 Antigravity / 外部 MCP 监工联调台'),
                    boundHere && h('span', { className: 'dc-badge' }, '★ 当前为本工作区绑定目标'),
                    bridge?.activeWatchers > 0 && h('span', { className: 'dc-badge warn' }, `后台唤醒监听中 (${bridge.activeWatchers})`)
                  ),
                  h(
                    'div',
                    { className: 'dc-muted' },
                    boundHere
                      ? `本会话（${sessionId}）已绑定为工作区 ${mcpInfo?.cwd || ''} 的默认 MCP 靶标。在官方 Antigravity 对话中可直接读取增量、派发指令，并挂起 dsh-watch 自动唤醒验收。`
                      : otherBound
                      ? `当前工作区已绑定到其他会话（${otherBound.sessionId.slice(-8)}）。如果你刚分叉出本会话，点下方按钮即可一键切换过来。`
                      : '仅在明确绑定后才对外生效（零外部 CLI 风险）。在下方一键绑定或复制口令贴给官方 Antigravity 即可开始监工。'
                  ),
                  h(
                    'div',
                    { className: 'dc-row', style: { paddingTop: 2 } },
                    boundHere
                      ? h(
                          'button',
                          { type: 'button', className: 'dc-btn', disabled: mcpBusy || !sessionId, onClick: () => handleMcpBindToggle(false) },
                          '取消 MCP 绑定'
                        )
                      : h(
                          'button',
                          { type: 'button', className: 'dc-btn primary', disabled: mcpBusy || !sessionId, onClick: () => handleMcpBindToggle(true) },
                          '设为本工作区 MCP 绑定目标'
                        ),
                    h(
                      'button',
                      { type: 'button', className: 'dc-btn', disabled: !sessionId, onClick: () => handleCopy(bindPhrase, '已复制绑定口令，直接粘贴到官方 Antigravity 对话发送即可') },
                      '复制绑定口令'
                    ),
                    legacyInfo &&
                      h(
                        'button',
                        { type: 'button', className: 'dc-btn', disabled: !sessionId, onClick: () => handleCopy(inheritPhrase, '已复制「绑定 + 继承原监工历史」口令') },
                        `复制继承历史口令 (${legacyInfo.messageCount} 条)`
                      ),
                    h(
                      'button',
                      { type: 'button', className: 'dc-btn', onClick: () => loadState(true) },
                      '刷新状态'
                    )
                  ),
                  sessionId &&
                    h(
                      'pre',
                      {
                        style: {
                          margin: '2px 0 0',
                          padding: '8px 10px',
                          borderRadius: 8,
                          fontSize: 12,
                          overflow: 'auto',
                          background: 'var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08))',
                        },
                      },
                      bindPhrase
                    )
                ),
                h(
                  'div',
                  { className: 'dc-card', style: { padding: '14px 16px', gap: 10 } },
                  h(
                    'div',
                    { className: 'dc-row' },
                    h('strong', null, `MCP 实时指令与唤醒动态（${mcpActivity.length}）`),
                    h('span', { className: 'dc-muted' }, '显示外部 Antigravity / Codex 通过 dsh-mcp 发来的绑定、派发与自动唤醒记录')
                  ),
                  mcpActivity.length === 0
                    ? h('div', { className: 'dc-muted' }, '暂无外部 MCP 交互记录。在官方 Antigravity 中发送上面的绑定口令即可看到实时动态。')
                    : h(
                        'div',
                        { className: 'dc-mcp-feed' },
                        [...mcpActivity].reverse().map((item) =>
                          h(
                            'div',
                            { key: item.id, className: 'dc-mcp-item' },
                            h(
                              'div',
                              { className: 'dc-row' },
                              h('span', { className: 'dc-badge' }, item.kind),
                              h('strong', { style: { fontSize: 12.5 } }, item.title),
                              h('span', { className: 'dc-spacer' }),
                              h('span', { className: 'dc-muted', style: { fontSize: 11 } }, item.at ? new Date(item.at).toLocaleTimeString() : '')
                            ),
                            item.detail && h('div', { className: 'dc-mcp-item-detail' }, item.detail)
                          )
                        )
                      )
                ),
                legacyInfo &&
                  h(
                    'div',
                    { className: 'dc-card', style: { padding: '14px 16px', gap: 10 } },
                    h(
                      'div',
                      { className: 'dc-row' },
                      h('strong', null, `本地留存的原 Antigravity 监工记录（${legacyInfo.messageCount} 条）`),
                      h('span', { className: 'dc-badge' }, `DSH 会话 ${legacyInfo.sourceSessionId.slice(-8)}`),
                      h('span', { className: 'dc-spacer' }),
                      h(
                        'button',
                        { type: 'button', className: 'dc-btn', onClick: handleToggleLegacy },
                        legacyOpen ? '收起记录' : '查看本地存档'
                      )
                    ),
                    legacyOpen &&
                      (legacyData?.messages?.length > 0
                        ? h(
                            'div',
                            { className: 'dc-mcp-feed' },
                            legacyData.messages.slice(-16).map((m) =>
                              h(
                                'div',
                                { key: m.id, className: 'dc-mcp-item' },
                                h(
                                  'div',
                                  { className: 'dc-row' },
                                  h('span', { className: 'dc-badge' }, m.role === 'user' ? '用户/回传' : m.kind || '原 Antigravity'),
                                  h('span', { className: 'dc-muted', style: { fontSize: 11 } }, m.createdAt ? new Date(m.createdAt).toLocaleString() : ''),
                                  h('span', { className: 'dc-spacer' }),
                                  h('button', { type: 'button', className: 'dc-btn', onClick: () => handleCopy(m.text, '已复制该条存档') }, '复制')
                                ),
                                h('div', { className: 'dc-mcp-item-detail' }, m.text)
                              )
                            )
                          )
                        : h('div', { className: 'dc-muted' }, '正在加载本地存档…'))
                  )
              )
            )
          : h(
              React.Fragment,
              null,
              h(
                'div',
                {
                  className: 'dc-chat-body',
                  ref: bodyRef,
                  onScroll: (e) => {
                    const el = e.currentTarget;
                    if (el.clientHeight > 0) {
                      stickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
                    }
                  },
                },
                h(
                  'div',
                  { className: 'dc-chat-inner' },
                  (!sup || loadErr) &&
                    h(
                      'div',
                      { className: 'dc-chat-state', role: 'status' },
                      loadErr || (sessionId ? '正在加载内置监工…' : '正在连接 DSH 会话…'),
                      loadErr && h('button', { className: 'dc-btn', type: 'button', onClick: () => loadState() }, '立即重试')
                    ),
                  sup && !loadErr && messages.length === 0 &&
                    h(
                      'div',
                      { className: 'dc-card', style: { padding: '20px 22px', gap: 12 } },
                      h('strong', { style: { fontSize: 15 } }, '内置模型监工（直连 DSH 已配置模型 · 零外部 CLI）'),
                      h('div', { className: 'dc-muted' }, '可在上方任选 GLM / Hy4 / DeepSeek 等已配置模型担任独立监工，支持增量同步主会话、自动下发指令、完工回传验收和无痕回退。'),
                      h(
                        'div',
                        { className: 'dc-row', style: { paddingTop: 4 } },
                        h(
                          'button',
                          { className: 'dc-chip-btn', onClick: () => handleSend('看看当前 DSH 主会话之前的对话记录，帮我找找问题和隐患，有不合理的地方直接反驳我。') },
                          '看看主会话记录，找找问题'
                        ),
                        h(
                          'button',
                          { className: 'dc-chip-btn', onClick: () => handleSend('先别改代码，结合当前工作区和我讨论一下最佳方案，有不清楚的直接追问我。') },
                          '先只读讨论方案，鼓励挑刺和提问'
                        )
                      )
                    ),
                  messages.map((m) =>
                    m.role === 'user'
                      ? h(
                          'div',
                          { key: m.id, className: 'dc-msg-user' },
                          (m.isAutoFeedback || m.syncedDshCount > 0) &&
                            h(
                              'div',
                              { className: 'dc-muted', style: { fontSize: 11, marginBottom: 4 } },
                              m.isAutoFeedback
                                ? `DSH 自动回传验收${m.syncedDshCount > 0 ? ` · 新增 ${m.syncedDshCount} 段${m.syncedDshChars > 0 ? `（${fmtChars(m.syncedDshChars)}）` : ''}` : ''}`
                                : `已附带 ${m.syncedDshCount} 段 DSH 上下文${m.syncedDshChars > 0 ? `（${fmtChars(m.syncedDshChars)}）` : ''}`
                            ),
                          m.text,
                          h(
                            'div',
                            { className: 'dc-msg-user-actions' },
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'dc-mini-link',
                                disabled: isStreaming || rewindBusy,
                                title: '无痕回退到这一轮：撤回本轮及之后的消息，并用此前摘要新开干净内置会话',
                                onClick: () => handleRewind({ toMessageId: m.id }),
                              },
                              '↩ 回退到此'
                            )
                          )
                        )
                      : h(
                          'div',
                          { key: m.id, className: `dc-msg-agy ${m.status === 'error' ? 'err' : ''} ${m.kind === 'compact' ? 'compact' : ''}` },
                          h(
                            'div',
                            { className: 'dc-msg-meta' },
                            h('strong', { style: { color: 'var(--dsw-alias-label-primary,inherit)' } }, m.kind === 'compact' ? '上下文压缩交接单' : '内置监工'),
                            m.model && h('span', { className: 'dc-badge' }, m.provider ? `${m.provider}/${m.model}` : m.model),
                            m.mode && m.kind !== 'compact' && h('span', { className: 'dc-badge' }, m.mode),
                            m.status === 'streaming' && h('span', { className: 'dc-badge' }, sup?.currentStep || '生成中...'),
                            m.status === 'aborted' && h('span', { className: 'dc-badge' }, '已停止'),
                            h(AgyElapsedTime, { message: m })
                          ),
                          renderRichMessage(m.text, m.status === 'streaming'),
                          m.dispatchedToDsh &&
                            h(
                              'div',
                              {
                                className: 'dc-row',
                                style: {
                                  padding: '6px 10px',
                                  borderRadius: 8,
                                  fontSize: 12,
                                  border:
                                    m.dispatchedToDsh.target === 'error'
                                      ? '1px solid rgba(239,68,68,.4)'
                                      : m.dispatchedToDsh.target === 'guard'
                                      ? '1px solid rgba(245,158,11,.45)'
                                      : '1px solid rgba(16,185,129,.4)',
                                  background:
                                    m.dispatchedToDsh.target === 'error'
                                      ? 'rgba(239,68,68,.07)'
                                      : m.dispatchedToDsh.target === 'guard'
                                      ? 'rgba(245,158,11,.08)'
                                      : 'rgba(16,185,129,.08)',
                                },
                              },
                              h('span', null, `${m.dispatchedToDsh.target === 'error' || m.dispatchedToDsh.target === 'guard' ? '⚠ ' : '✓ '}${m.dispatchedToDsh.note || '已下发给 DSH 执行'}`)
                            ),
                          m.status !== 'streaming' &&
                            m.text &&
                            m.kind !== 'compact' &&
                            h(
                              'div',
                              { className: 'dc-row', style: { paddingTop: 4 } },
                              h(
                                'button',
                                { className: `dc-btn ${m.dispatchedToDsh ? '' : 'primary'}`, onClick: () => handleDispatch(m.text) },
                                m.dispatchedToDsh ? '再次派给 DSH / 集群' : '派给 DSH / 集群执行'
                              ),
                              h('button', { className: 'dc-btn', onClick: () => handleCopy(m.text) }, '复制')
                            )
                        )
                  )
                )
              ),
              h(
                'div',
                { className: 'dc-chat-foot' },
                (err || toast) &&
                  h(
                    'div',
                    { className: `dc-command-feedback${err ? ' err' : ''}` },
                    h('span', { role: err ? 'alert' : 'status' }, err || toast),
                    h('button', { type: 'button', className: 'dc-btn', onClick: () => { setErr(''); setToast(''); } }, '关闭')
                  ),
                h(
                  'div',
                  { className: 'dc-composer-wrap' },
                  commandSuggestions.length > 0 &&
                    h(
                      'div',
                      { id: commandMenuId, className: 'dc-command-menu', role: 'listbox', 'aria-label': '可用命令' },
                      commandSuggestions.map((command, index) =>
                        h(
                          'button',
                          {
                            id: `${commandMenuId}-${index}`,
                            key: command.name,
                            type: 'button',
                            tabIndex: -1,
                            className: 'dc-command-option',
                            role: 'option',
                            'aria-selected': index === commandIndex,
                            onMouseEnter: () => setCommandIndex(index),
                            onMouseDown: (e) => e.preventDefault(),
                            onClick: () => {
                              setDraft('');
                              setCommandIndex(0);
                              command.run();
                              textareaRef.current?.focus();
                            },
                          },
                          h('span', { className: 'dc-command-name' }, command.name),
                          h('span', { className: 'dc-command-desc' }, command.description)
                        )
                      )
                    ),
                  h(
                    'div',
                    { className: 'dc-composer' },
                    h('textarea', {
                      ref: textareaRef,
                      className: 'dc-textarea',
                      placeholder: sessionId ? '给内置监工发消息，输入 / 查看命令…' : '请先打开或创建一个 DSH 会话…',
                      value: draft,
                      disabled: !sessionId,
                      onCompositionStart: () => { composingRef.current = true; },
                      onCompositionEnd: () => { composingRef.current = false; },
                      onBlur: () => setCommandIndex(-1),
                      onChange: (e) => {
                        setDraft(e.target.value);
                        setCommandIndex(0);
                        e.target.style.height = '44px';
                        e.target.style.height = `${Math.min(180, e.target.scrollHeight)}px`;
                      },
                      onKeyDown: (e) => {
                        if (composingRef.current || e.nativeEvent?.isComposing) return;
                        if (commandSuggestions.length && e.key === 'Escape') {
                          e.preventDefault();
                          setCommandIndex(-1);
                          return;
                        }
                        if (commandSuggestions.length && e.key === 'ArrowDown') {
                          e.preventDefault();
                          setCommandIndex((idx) => (idx + 1) % commandSuggestions.length);
                          return;
                        }
                        if (commandSuggestions.length && e.key === 'ArrowUp') {
                          e.preventDefault();
                          setCommandIndex((idx) => (idx - 1 + commandSuggestions.length) % commandSuggestions.length);
                          return;
                        }
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          if (commandSuggestions.length) {
                            const cmd = commandSuggestions[commandIndex] || commandSuggestions[0];
                            setDraft('');
                            setCommandIndex(0);
                            cmd.run();
                          } else {
                            handleSend();
                          }
                        }
                      },
                    }),
                    h(
                      'div',
                      { className: 'dc-composer-tools' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dc-composer-tool-btn',
                          ref: settingsButtonRef,
                          'aria-haspopup': 'dialog',
                          'aria-expanded': settingsOpen,
                          'aria-controls': settingsId,
                          disabled: !sup,
                          onClick: showSettings,
                        },
                        '对话设置',
                        h('span', { className: 'dc-hero-chevron', 'aria-hidden': true })
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dc-composer-tool-btn',
                          disabled: !sup || isStreaming || rewindBusy || !hasRewindableTurn,
                          title: '无痕回退上一轮：撤回上一轮并放回输入框，用前文摘要新开干净内置会话',
                          onClick: () => handleRewind(),
                        },
                        rewindBusy ? '回退中…' : '↩ 回退'
                      ),
                      isStreaming
                        ? h('button', { type: 'button', className: 'dc-btn dc-composer-send danger', onClick: handleAbort }, '停止')
                        : h(
                            'button',
                            {
                              type: 'button',
                              className: 'dc-btn dc-composer-send primary',
                              disabled: !draft.trim() || !sup,
                              onClick: () => handleSend(),
                            },
                            '发送'
                          )
                    ),
                    settingsMenu
                  )
                )
              )
            )
      );
    }

    function apply(ctx) {
      const slots = ctx?.get?.('slots') || ctx?.slots;
      if (!slots) return;
      ensureStyle();
      // 2-in-1 Supervisor Hub tab: External Antigravity (MCP) + Built-in DSH Model Supervisor
      slots.inject('conversation.view', () =>
        slots.register(
          { name: 'conversation.view', id: 'dsh-cluster-agy', order: 34, label: () => '监工' },
          (props) => h(SupervisorHubTabPage, props)
        )
      );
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
