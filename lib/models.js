/**
 * Local DSH model catalog discovery (zero external npm deps).
 * Reads active DSH runtime model registry if available, with fallback parsing of
 * $DSH_HOME/profiles/<profile>/cordis.patch.yml so the UI gets real providers,
 * models, and per-model supported reasoningEfforts.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

export const EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'max'];

export function effortRank(effort) {
  const idx = EFFORT_ORDER.indexOf(String(effort || '').trim().toLowerCase());
  return idx;
}

/**
 * Minimal indentation-based parser for the `providers:` section inside cordis.patch.yml.
 * Extracts provider id, displayName, models[{ id, name, contextWindow, reasoningEfforts }].
 */
export function parseCordisPatchModels(yamlText) {
  const lines = String(yamlText || '').split(/\r?\n/);
  const providers = [];
  let inProviders = false;
  let providersIndent = -1;
  let curProvider = null;
  let providerIndent = -1;
  let inModels = false;
  let modelsIndent = -1;
  let curModel = null;
  let inEfforts = false;
  let effortsIndent = -1;

  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue;
    const indent = rawLine.match(/^(\s*)/)[1].length;
    const trimmed = rawLine.trim();

    if (!inProviders) {
      if (trimmed === 'providers:') {
        inProviders = true;
        providersIndent = indent;
      }
      continue;
    }

    // Left providers block
    if (indent <= providersIndent) {
      inProviders = false;
      curProvider = null;
      curModel = null;
      inModels = false;
      inEfforts = false;
      continue;
    }

    if (inEfforts && indent <= effortsIndent) {
      inEfforts = false;
    }

    if (inEfforts) {
      const m = trimmed.match(/^([a-zA-Z0-9_-]+)\s*:/);
      if (m && curModel) {
        const key = m[1].toLowerCase();
        if (EFFORT_ORDER.includes(key) && !curModel.reasoningEfforts.includes(key)) {
          curModel.reasoningEfforts.push(key);
        }
      }
      continue;
    }

    // New provider key directly under providers:
    if (providerIndent === -1 || indent === providerIndent) {
      const pm = trimmed.match(/^([a-zA-Z0-9_.-]+)\s*:\s*$/);
      if (pm) {
        providerIndent = indent;
        curProvider = { id: pm[1], displayName: pm[1], models: [] };
        providers.push(curProvider);
        inModels = false;
        modelsIndent = -1;
        curModel = null;
        continue;
      }
    }

    if (!curProvider) continue;

    if (!inModels) {
      const dn = trimmed.match(/^displayName\s*:\s*(.+)$/);
      if (dn) {
        curProvider.displayName = dn[1].replace(/^['"]|['"]$/g, '').trim();
        continue;
      }
      if (trimmed === 'models:') {
        inModels = true;
        modelsIndent = indent;
        curModel = null;
      }
      continue;
    }

    if (indent <= modelsIndent) {
      inModels = false;
      curModel = null;
      continue;
    }

    const itemId = trimmed.match(/^-\s*id\s*:\s*(.+)$/);
    if (itemId) {
      const id = itemId[1].replace(/^['"]|['"]$/g, '').trim();
      curModel = { id, name: id, contextWindow: null, reasoningEfforts: [] };
      curProvider.models.push(curModel);
      continue;
    }

    if (!curModel) continue;

    const nameMatch = trimmed.match(/^name\s*:\s*(.+)$/);
    if (nameMatch) {
      curModel.name = nameMatch[1].replace(/^['"]|['"]$/g, '').trim();
      continue;
    }
    const cwMatch = trimmed.match(/^contextWindow\s*:\s*(\d+)/);
    if (cwMatch) {
      curModel.contextWindow = Number(cwMatch[1]);
      continue;
    }
    if (trimmed === 'reasoningEfforts:') {
      inEfforts = true;
      effortsIndent = indent;
    }
  }

  return providers.filter((p) => p.models.length > 0);
}

export function discoverLocalModelCatalog({ dshHome, profile = 'desktop', runtimeCatalog = null } = {}) {
  if (Array.isArray(runtimeCatalog) && runtimeCatalog.length > 0) {
    return runtimeCatalog;
  }
  const home = dshHome || process.env.DSH_HOME || join(homedir(), '.dsh');
  const candidates = [
    join(home, 'profiles', profile, 'cordis.patch.yml'),
    join(home, 'profiles', 'desktop', 'cordis.patch.yml'),
    join(home, 'profiles', 'web', 'cordis.patch.yml'),
  ];
  for (const file of candidates) {
    try {
      if (!existsSync(file)) continue;
      const parsed = parseCordisPatchModels(readFileSync(file, 'utf8'));
      if (parsed.length > 0) return parsed;
    } catch {
      // try next candidate
    }
  }
  return [];
}

export function findModelInCatalog(catalog, providerId, modelId) {
  if (!Array.isArray(catalog) || !modelId) return null;
  for (const p of catalog) {
    if (providerId && p.id !== providerId) continue;
    const found = (p.models || []).find((m) => m.id === modelId);
    if (found) return { provider: p.id, ...found };
  }
  return null;
}
