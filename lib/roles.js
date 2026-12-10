/**
 * Role definitions, permission tree validation, and per-role model & reasoningEffort policies
 * (supports inherit, pinned, model allowlist pool, and reasoningEffort min~max range).
 * Zero external dependencies.
 */
import { EFFORT_ORDER, effortRank, findModelInCatalog } from './models.js';
import { DEFAULT_AGY_MODE, normalizeAgyMode } from './agy.js';

export const HARNESS_TYPES = ['dsh', 'agy'];

export function normalizeHarness(harness, roleId = '') {
  const id = String(roleId || '').trim().toLowerCase();
  if (id === 'main' || id === 'plan') return 'dsh';
  return String(harness || '').trim().toLowerCase() === 'agy' ? 'agy' : 'dsh';
}

export const REDTEAM_CHILD_ROLES = new Set([
  'recon',
  'assess',
  'vuln-scan',
  'exploit',
  'internal',
]);

export function normalizeModelRef(route) {
  if (!route || typeof route !== 'object') return null;
  const provider = typeof route.provider === 'string' ? route.provider.trim() : '';
  const model = typeof route.model === 'string' ? route.model.trim() : '';
  const reasoningEffort =
    typeof route.reasoningEffort === 'string' ? route.reasoningEffort.trim().toLowerCase() : '';
  if (!provider && !model && !reasoningEffort) return null;
  const out = {};
  if (provider) out.provider = provider;
  if (model) out.model = model;
  if (reasoningEffort && EFFORT_ORDER.includes(reasoningEffort)) {
    out.reasoningEffort = reasoningEffort;
  }
  return out;
}

export const normalizeModelRoute = normalizeModelRef;

export function normalizeModelPolicy(policy, legacyModel = null) {
  if (policy && typeof policy === 'object') {
    const mode = ['inherit', 'pinned', 'pool'].includes(policy.mode) ? policy.mode : 'inherit';
    const defaultModel = normalizeModelRef(policy.defaultModel || legacyModel);
    const allowedModels = Array.isArray(policy.allowedModels)
      ? policy.allowedModels.map(normalizeModelRef).filter((m) => m && m.model)
      : [];
    return { mode, defaultModel, allowedModels };
  }
  const legacy = normalizeModelRef(legacyModel);
  if (legacy && legacy.model) {
    return { mode: 'pinned', defaultModel: legacy, allowedModels: [legacy] };
  }
  return { mode: 'inherit', defaultModel: null, allowedModels: [] };
}

export function normalizeEffortPolicy(policy, legacyModel = null) {
  if (policy && typeof policy === 'object') {
    const mode = ['inherit', 'pinned', 'range'].includes(policy.mode) ? policy.mode : 'inherit';
    const defaultEffort = EFFORT_ORDER.includes(String(policy.defaultEffort || '').toLowerCase())
      ? String(policy.defaultEffort).toLowerCase()
      : '';
    const minEffort = EFFORT_ORDER.includes(String(policy.minEffort || '').toLowerCase())
      ? String(policy.minEffort).toLowerCase()
      : 'off';
    const maxEffort = EFFORT_ORDER.includes(String(policy.maxEffort || '').toLowerCase())
      ? String(policy.maxEffort).toLowerCase()
      : 'max';
    const onExceed = policy.onExceed === 'reject' ? 'reject' : 'clamp';
    return { mode, defaultEffort, minEffort, maxEffort, onExceed };
  }
  const legacyEff = normalizeModelRef(legacyModel)?.reasoningEffort || '';
  if (legacyEff) {
    return { mode: 'pinned', defaultEffort: legacyEff, minEffort: legacyEff, maxEffort: legacyEff, onExceed: 'clamp' };
  }
  return { mode: 'inherit', defaultEffort: '', minEffort: 'off', maxEffort: 'max', onExceed: 'clamp' };
}

export const DEFAULT_ROLES = {
  main: {
    id: 'main',
    title: 'Main（前台对接）',
    builtin: true,
    harness: 'dsh',
    agyMode: DEFAULT_AGY_MODE,
    canSpawn: false,
    maxDepth: 0,
    allowedChildren: [],
    allowExecutionTools: false,
    allowNativeSubagent: false,
    blindReview: false,
    customPrompt: '',
    model: null,
    modelPolicy: { mode: 'inherit', defaultModel: null, allowedModels: [] },
    effortPolicy: { mode: 'inherit', defaultEffort: '', minEffort: 'off', maxEffort: 'max', onExceed: 'clamp' },
  },
  plan: {
    id: 'plan',
    title: 'Plan（后台调度）',
    builtin: true,
    harness: 'dsh',
    agyMode: DEFAULT_AGY_MODE,
    canSpawn: true,
    maxDepth: 3,
    allowedChildren: ['worker', 'reviewer', 'archivist', 'agy'],
    allowExecutionTools: false,
    allowNativeSubagent: false,
    blindReview: false,
    customPrompt: '',
    model: null,
    modelPolicy: { mode: 'inherit', defaultModel: null, allowedModels: [] },
    effortPolicy: { mode: 'inherit', defaultEffort: '', minEffort: 'medium', maxEffort: 'max', onExceed: 'clamp' },
  },
  worker: {
    id: 'worker',
    title: 'Worker（普通执行）',
    builtin: true,
    harness: 'dsh',
    agyMode: DEFAULT_AGY_MODE,
    canSpawn: false,
    maxDepth: 0,
    allowedChildren: [],
    allowExecutionTools: true,
    allowNativeSubagent: false,
    blindReview: false,
    customPrompt: '',
    model: null,
    modelPolicy: { mode: 'inherit', defaultModel: null, allowedModels: [] },
    effortPolicy: { mode: 'inherit', defaultEffort: '', minEffort: 'off', maxEffort: 'high', onExceed: 'clamp' },
  },
  reviewer: {
    id: 'reviewer',
    title: 'Reviewer（复核验证）',
    builtin: true,
    harness: 'dsh',
    agyMode: DEFAULT_AGY_MODE,
    canSpawn: true,
    maxDepth: 2,
    allowedChildren: ['worker', 'archivist', 'agy'],
    allowExecutionTools: true,
    allowNativeSubagent: false,
    blindReview: true, // Isolated from worker process lessons by default
    customPrompt: '',
    model: null,
    modelPolicy: { mode: 'inherit', defaultModel: null, allowedModels: [] },
    effortPolicy: { mode: 'inherit', defaultEffort: '', minEffort: 'medium', maxEffort: 'max', onExceed: 'clamp' },
  },
  archivist: {
    id: 'archivist',
    title: 'Archivist（整理归档）',
    builtin: true,
    harness: 'dsh',
    agyMode: DEFAULT_AGY_MODE,
    canSpawn: true,
    maxDepth: 2,
    allowedChildren: ['worker', 'agy'],
    allowExecutionTools: true,
    allowNativeSubagent: false,
    blindReview: false,
    customPrompt: '',
    model: null,
    modelPolicy: { mode: 'inherit', defaultModel: null, allowedModels: [] },
    effortPolicy: { mode: 'inherit', defaultEffort: '', minEffort: 'off', maxEffort: 'medium', onExceed: 'clamp' },
  },
  agy: {
    id: 'agy',
    title: 'Antigravity（外援专家）',
    builtin: true,
    harness: 'agy',
    agyMode: DEFAULT_AGY_MODE,
    canSpawn: false,
    maxDepth: 0,
    allowedChildren: [],
    allowExecutionTools: true,
    allowNativeSubagent: false,
    blindReview: false,
    customPrompt: '',
    model: null,
    modelPolicy: { mode: 'inherit', defaultModel: null, allowedModels: [] },
    effortPolicy: { mode: 'inherit', defaultEffort: '', minEffort: 'medium', maxEffort: 'max', onExceed: 'clamp' },
  },
};

export function cloneRoleSpec(spec) {
  const modelPolicy = normalizeModelPolicy(spec.modelPolicy, spec.model);
  const effortPolicy = normalizeEffortPolicy(spec.effortPolicy, spec.model);
  const harness = normalizeHarness(spec.harness, spec.id);
  const agyMode = normalizeAgyMode(spec.agyMode, DEFAULT_AGY_MODE);
  const canSpawn = harness === 'agy' ? false : Boolean(spec.canSpawn);
  return {
    ...spec,
    harness,
    agyMode,
    canSpawn,
    maxDepth: canSpawn ? Number(spec.maxDepth || 0) : 0,
    allowedChildren: canSpawn && Array.isArray(spec.allowedChildren) ? [...spec.allowedChildren] : [],
    model: modelPolicy.defaultModel ? { ...modelPolicy.defaultModel } : null,
    modelPolicy: {
      mode: modelPolicy.mode,
      defaultModel: modelPolicy.defaultModel ? { ...modelPolicy.defaultModel } : null,
      allowedModels: modelPolicy.allowedModels.map((m) => ({ ...m })),
    },
    effortPolicy: { ...effortPolicy },
  };
}

export function cloneDefaultRoles() {
  const out = {};
  for (const [k, v] of Object.entries(DEFAULT_ROLES)) {
    out[k] = cloneRoleSpec(v);
  }
  return out;
}

export function mergeRoleConfig(baseRoles, overrides = {}) {
  const roles = cloneDefaultRoles();
  const applyMap = (map) => {
    if (!map || typeof map !== 'object') return;
    for (const [id, patch] of Object.entries(map)) {
      if (!patch || typeof patch !== 'object') continue;
      const cur = roles[id] || {
        id,
        title: id,
        builtin: false,
        harness: 'dsh',
        agyMode: DEFAULT_AGY_MODE,
        canSpawn: false,
        maxDepth: 0,
        allowedChildren: [],
        allowExecutionTools: true,
        allowNativeSubagent: false,
        blindReview: false,
        customPrompt: '',
        model: null,
        modelPolicy: { mode: 'inherit', defaultModel: null, allowedModels: [] },
        effortPolicy: { mode: 'inherit', defaultEffort: '', minEffort: 'off', maxEffort: 'max', onExceed: 'clamp' },
      };
      const mergedModel = patch.model !== undefined ? normalizeModelRef(patch.model) : cur.model;
      const modelPolicy =
        patch.modelPolicy !== undefined
          ? normalizeModelPolicy(patch.modelPolicy, mergedModel)
          : patch.model !== undefined
          ? normalizeModelPolicy(null, mergedModel)
          : normalizeModelPolicy(cur.modelPolicy, cur.model);
      const effortPolicy =
        patch.effortPolicy !== undefined
          ? normalizeEffortPolicy(patch.effortPolicy, mergedModel)
          : patch.model !== undefined && mergedModel?.reasoningEffort
          ? normalizeEffortPolicy(null, mergedModel)
          : normalizeEffortPolicy(cur.effortPolicy, cur.model);

      roles[id] = cloneRoleSpec({
        ...cur,
        ...patch,
        id,
        allowedChildren: Array.isArray(patch.allowedChildren)
          ? [...patch.allowedChildren]
          : [...cur.allowedChildren],
        model: modelPolicy.defaultModel,
        modelPolicy,
        effortPolicy,
      });
    }
  };

  applyMap(baseRoles);
  applyMap(overrides);
  return roles;
}

function sameModel(a, b) {
  if (!a || !b) return false;
  if (a.model !== b.model) return false;
  if (a.provider && b.provider && a.provider !== b.provider) return false;
  return true;
}

/**
 * Resolve effective { provider, model, reasoningEffort } against role's modelPolicy & effortPolicy.
 * Enforces pinned locks, pool allowlists, effort min~max ranges, and model capability checks.
 */
export function resolveEffectiveModelRoute({
  roleSpec,
  modelOverride = null,
  effortOverride = '',
  modelCatalog = [],
}) {
  const mp = normalizeModelPolicy(roleSpec?.modelPolicy, roleSpec?.model);
  const ep = normalizeEffortPolicy(roleSpec?.effortPolicy, roleSpec?.model);
  const reqModel = normalizeModelRef(modelOverride);
  const reqEffort = String(effortOverride || reqModel?.reasoningEffort || '').trim().toLowerCase();

  let chosenModel = null;
  const warnings = [];

  if (mp.mode === 'pinned') {
    chosenModel = mp.defaultModel ? { ...mp.defaultModel } : null;
    if (reqModel && reqModel.model && chosenModel && !sameModel(reqModel, chosenModel)) {
      return {
        ok: false,
        reason: `角色 ${roleSpec.id} 已锁定模型 ${chosenModel.provider || ''}/${chosenModel.model}，禁止覆盖为 ${reqModel.provider || ''}/${reqModel.model}`,
      };
    }
  } else if (mp.mode === 'pool') {
    const pool = mp.allowedModels || [];
    if (reqModel && reqModel.model) {
      const matched = pool.find((m) => sameModel(m, reqModel));
      if (!matched) {
        return {
          ok: false,
          reason: `角色 ${roleSpec.id} 不允许使用模型 ${reqModel.model}（允许候选池：${pool.map((m) => m.model).join(', ') || '空'}）`,
        };
      }
      chosenModel = { ...matched };
    } else {
      chosenModel = mp.defaultModel ? { ...mp.defaultModel } : pool[0] ? { ...pool[0] } : null;
    }
  } else {
    // inherit mode: allow override or inherit session default (null)
    chosenModel = reqModel && reqModel.model ? { ...reqModel } : null;
  }

  let chosenEffort = '';
  if (ep.mode === 'pinned') {
    chosenEffort = ep.defaultEffort || '';
    if (reqEffort && chosenEffort && reqEffort !== chosenEffort) {
      if (ep.onExceed === 'reject') {
        return {
          ok: false,
          reason: `角色 ${roleSpec.id} 已锁定思考强度为 ${chosenEffort}，禁止覆盖为 ${reqEffort}`,
        };
      }
      warnings.push(`思考强度已按锁定策略保持为 ${chosenEffort}`);
    }
  } else if (ep.mode === 'range') {
    const minR = effortRank(ep.minEffort);
    const maxR = effortRank(ep.maxEffort);
    const lo = Math.min(minR >= 0 ? minR : 0, maxR >= 0 ? maxR : EFFORT_ORDER.length - 1);
    const hi = Math.max(minR >= 0 ? minR : 0, maxR >= 0 ? maxR : EFFORT_ORDER.length - 1);
    const target = reqEffort || ep.defaultEffort || EFFORT_ORDER[lo];
    const r = effortRank(target);
    if (r < 0) {
      return { ok: false, reason: `非法思考强度档位：${target}` };
    }
    if (r < lo || r > hi) {
      if (ep.onExceed === 'reject') {
        return {
          ok: false,
          reason: `角色 ${roleSpec.id} 思考强度 ${target} 超出允许范围 [${EFFORT_ORDER[lo]} ~ ${EFFORT_ORDER[hi]}]`,
        };
      }
      const clamped = EFFORT_ORDER[r < lo ? lo : hi];
      warnings.push(`思考强度 ${target} 超出范围，已自动夹逼为 ${clamped}`);
      chosenEffort = clamped;
    } else {
      chosenEffort = target;
    }
  } else {
    // inherit
    chosenEffort = EFFORT_ORDER.includes(reqEffort) ? reqEffort : '';
  }

  // Validate against model catalog capabilities if model is known in catalog
  if (chosenModel && chosenModel.model && chosenEffort && Array.isArray(modelCatalog) && modelCatalog.length > 0) {
    const meta = findModelInCatalog(modelCatalog, chosenModel.provider, chosenModel.model);
    if (meta && Array.isArray(meta.reasoningEfforts)) {
      if (meta.reasoningEfforts.length === 0) {
        warnings.push(`模型 ${chosenModel.model} 未声明支持思考强度参数，已自动忽略 ${chosenEffort}`);
        chosenEffort = '';
      } else if (!meta.reasoningEfforts.includes(chosenEffort)) {
        const nearest = meta.reasoningEfforts[meta.reasoningEfforts.length - 1];
        warnings.push(`模型 ${chosenModel.model} 不支持 ${chosenEffort}，已回退为 ${nearest}`);
        chosenEffort = nearest;
      }
    }
  }

  const route =
    chosenModel || chosenEffort
      ? {
          ...(chosenModel?.provider ? { provider: chosenModel.provider } : {}),
          ...(chosenModel?.model ? { model: chosenModel.model } : {}),
          ...(chosenEffort ? { reasoningEffort: chosenEffort } : {}),
        }
      : null;

  return { ok: true, route, warnings };
}

/**
 * Validate whether `parentRole` at `parentDepth` is allowed to spawn `childRole`.
 * In `unified` topology, `main` acts as `plan` (can spawn allowedChildren of plan).
 */
export function validateSpawnPermission({
  roles,
  parentRole,
  parentDepth,
  childRole,
  globalMaxDepth = 4,
  topology = 'split',
}) {
  const effectiveParentRole = topology === 'unified' && parentRole === 'main' ? 'plan' : parentRole;
  const parentSpec = roles?.[effectiveParentRole];
  const childSpec = roles?.[childRole];
  if (!parentSpec) {
    return { allowed: false, reason: `未知父角色：${parentRole}` };
  }
  if (!childSpec) {
    return { allowed: false, reason: `未知子角色：${childRole}` };
  }
  if (childRole === 'main' || childRole === 'plan') {
    return { allowed: false, reason: `禁止通过子代理接口派生顶层角色 ${childRole}` };
  }
  if (!parentSpec.canSpawn) {
    return { allowed: false, reason: `角色 ${parentRole} 为叶子/受限角色，禁止派生下级子代理` };
  }
  if (!Array.isArray(parentSpec.allowedChildren) || !parentSpec.allowedChildren.includes(childRole)) {
    return {
      allowed: false,
      reason: `角色 ${effectiveParentRole} 无权派生 ${childRole}（允许列表：${(parentSpec.allowedChildren || []).join(', ') || '无'}）`,
    };
  }
  const nextDepth = Number(parentDepth) + 1;
  const effectiveMaxDepth = Math.min(
    Number.isFinite(parentSpec.maxDepth) ? parentSpec.maxDepth : 1,
    Number.isFinite(globalMaxDepth) ? globalMaxDepth : 4
  );
  if (nextDepth > globalMaxDepth) {
    return {
      allowed: false,
      reason: `超过集群全局最大派生深度（${globalMaxDepth}），拒绝派生`,
    };
  }
  if (effectiveParentRole !== 'plan' && parentSpec.maxDepth <= 0) {
    return {
      allowed: false,
      reason: `角色 ${parentRole} 允许派生深度为 0`,
    };
  }
  const depthOrigin = topology === 'unified' ? 0 : 1;
  if (effectiveParentRole !== 'plan' && nextDepth - depthOrigin > effectiveMaxDepth) {
    return {
      allowed: false,
      reason: `角色 ${parentRole} 达到自身最大嵌套深度限制（maxDepth=${parentSpec.maxDepth}）`,
    };
  }
  return { allowed: true, nextDepth };
}

export function normalizeRedteamRole(code) {
  const value = String(code || '').trim().toLowerCase();
  return REDTEAM_CHILD_ROLES.has(value) ? value : '';
}
