/**
 * Zero-dependency loopback HTTP client for talking to the running DSH `dsh-cluster` bridge.
 * Uses `node:http` directly on 127.0.0.1 so system proxy env vars never hijack local traffic.
 */
import { request as httpRequest } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function resolveClusterHomeDir(customHome = '') {
  if (customHome) return String(customHome);
  if (process.env.DSH_CLUSTER_HOME) return String(process.env.DSH_CLUSTER_HOME);
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh');
  return join(dshHome, 'cluster');
}

export function resolveBridgeFilePath(customHome = '') {
  return join(resolveClusterHomeDir(customHome), 'bridge.json');
}

export function loadBridgeConfig(customHome = '') {
  const filePath = resolveBridgeFilePath(customHome);
  if (!existsSync(filePath)) {
    throw new Error(
      `未检测到运行中的 DSH MCP 桥接（找不到 ${filePath}）。请先启动 DeepSeek Harness 桌面端并确保已加载 dsh-cluster 插件。`
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw new Error(`无法读取 DSH 桥接配置（${filePath}）：${err?.message || err}`);
  }
  if (!parsed || !parsed.port || !parsed.token) {
    throw new Error(`DSH 桥接配置不完整（${filePath}），请重启 DeepSeek Harness 桌面端。`);
  }
  return {
    host: '127.0.0.1',
    port: Number(parsed.port),
    token: String(parsed.token),
    pid: parsed.pid || null,
    startedAt: parsed.startedAt || null,
    filePath,
  };
}

export function callBridgeRpc(op, params = {}, { homeDir = '', timeoutMs = 30000, signal = null } = {}) {
  const cfg = loadBridgeConfig(homeDir);
  const bodyStr = JSON.stringify({ op, params });

  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      if (signal && onAbort) {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {
          // ignore
        }
      }
      if (err) reject(err);
      else resolve(val);
    };

    const req = httpRequest(
      {
        hostname: cfg.host,
        port: cfg.port,
        path: '/rpc',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(bodyStr),
          Authorization: `Bearer ${cfg.token}`,
        },
        timeout: timeoutMs > 0 ? timeoutMs : 0,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {
            // handled below
          }
          if (!json || typeof json !== 'object') {
            return done(new Error(`DSH 桥接返回了非 JSON 响应（HTTP ${res.statusCode}）：${raw.slice(0, 200)}`));
          }
          if (res.statusCode >= 400 || json.ok === false) {
            return done(new Error(json.error || `DSH 桥接请求失败（HTTP ${res.statusCode}）`));
          }
          done(null, json);
        });
      }
    );

    const onAbort = () => {
      req.destroy(new Error('Request aborted'));
    };
    if (signal) {
      if (signal.aborted) {
        req.destroy(new Error('Request aborted'));
        return done(new Error('Request aborted'));
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('timeout', () => {
      req.destroy(new Error(`等待 DSH 桥接响应超时（${Math.round(timeoutMs / 1000)}s）`));
    });
    req.on('error', (err) => {
      if (err?.code === 'ECONNREFUSED') {
        return done(
          new Error(
            `无法连接到 DSH MCP 桥接（127.0.0.1:${cfg.port}，连接被拒绝）。请确认 DeepSeek Harness 桌面端正在运行。`
          )
        );
      }
      done(err);
    });

    req.write(bodyStr);
    req.end();
  });
}
