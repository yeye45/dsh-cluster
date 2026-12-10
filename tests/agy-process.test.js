import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { AgyChatManager, AgyHarnessRunner, AgyLoginManager, parseReviewVerdict } from '../lib/agy.js';
import { registerClusterApi } from '../lib/api.js';
import { ClusterStore } from '../lib/store.js';

test('review verdict is taken only from the final nonempty line', () => {
  assert.equal(parseReviewVerdict('REVIEW_PASSED: true\n**REVIEW_PASSED**: false'), false);
  assert.equal(parseReviewVerdict('example: REVIEW_PASSED: true'), undefined);
  assert.equal(parseReviewVerdict('REVIEW_PASSED: true\nunclear'), undefined);
  assert.equal(parseReviewVerdict('**REVIEW_PASSED**: **true**\n'), true);
});

test('runner preserves UTF-8 characters split across stdout chunks', async () => {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill() {},
  });
  const proxy = 'http://127.0.0.1:3128';
  const runner = new AgyHarnessRunner({
    binaryPath: 'mock-agy',
    proxy,
    spawnFn: (_bin, _args, { env }) => {
      assert.equal(env.HTTP_PROXY, proxy);
      assert.equal(env.HTTPS_PROXY, proxy);
      return child;
    },
  });
  const response = '你好 🌍';
  const resultPromise = runner.runTurn({ prompt: 'test' });
  const bytes = Buffer.from(JSON.stringify({ status: 'SUCCESS', response, duration_seconds: 23162.6658097 }));
  const splitAt = bytes.indexOf(Buffer.from('你')) + 1;
  child.stdout.write(bytes.subarray(0, splitAt));
  child.stdout.write(bytes.subarray(splitAt));
  child.emit('close', 0, null);
  const result = await resultPromise;
  assert.equal(result.response, response);
  assert.ok(result.durationSeconds < 5, `expected local elapsed duration, got ${result.durationSeconds}`);
});

test('catalog processes apply configured CLI environment overrides', async () => {
  const proxy = 'http://127.0.0.1:3128';
  const calls = [];
  const runner = new AgyHarnessRunner({
    binaryPath: 'mock-agy',
    proxy,
    disableAutoUpdate: true,
    execFileFn: (_bin, args, { env }, callback) => {
      calls.push({ command: args[0], env });
      queueMicrotask(() => callback(null, '', ''));
    },
  });
  await runner.refreshCatalog();
  assert.deepEqual(calls.map(call => call.command), ['--version', 'models']);
  for (const { env } of calls) {
    assert.equal(env.HTTP_PROXY, proxy);
    assert.equal(env.HTTPS_PROXY, proxy);
    assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
    assert.equal(env.NO_PROXY, process.env.NO_PROXY);
  }
  const withoutProxy = new AgyHarnessRunner({ disableAutoUpdate: true }).getProcessEnv();
  assert.equal(withoutProxy.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.equal(withoutProxy.HTTPS_PROXY, process.env.HTTPS_PROXY);
  assert.equal(new AgyHarnessRunner().getProcessEnv(), undefined);
});

test('same-origin DSH login sends the code only to the matching native auth process', async () => {
  const children = [];
  const login = new AgyLoginManager(new AgyHarnessRunner({
    binaryPath: 'mock-agy', proxy: 'http://127.0.0.1:3128',
    spawnFn: (binary, args, options) => {
      assert.equal(binary, 'mock-agy');
      assert.deepEqual(args, ['acp', '--login']);
      assert.equal(options.env.HTTPS_PROXY, 'http://127.0.0.1:3128');
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        kill() { this.emit('close', null); },
      });
      children.push(child);
      return child;
    },
  }));
  const routes = new Map();
  let logins = 0;
  registerClusterApi({
    effect: (make) => make(),
    webServer: { register: (route) => routes.set(route.path, route.handler) },
  }, { onChange: () => () => {} }, {}, { login, onLogin: () => { logins += 1; } });

  const origin = 'http://127.0.0.1:4200';
  const attemptId = '01010101-0101-4101-8101-010101010101';
  const otherId = '02020202-0202-4202-8202-020202020202';
  const call = async (op, params = {}, headers = {}) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ op, attemptId, ...params }))]), {
      method: 'POST', socket: { remoteAddress: '127.0.0.1' },
      headers: { origin, host: '127.0.0.1:4200', 'content-type': 'application/json', ...headers },
    });
    const res = Object.assign(new EventEmitter(), {
      writeHead(status) { this.status = status; },
      end(raw) { this.writableEnded = true; this.body = JSON.parse(raw); },
    });
    await routes.get('/api/dsh-cluster/agy-login')(req, res);
    return { status: res.status, ...res.body };
  };

  assert.equal((await call('start', {}, { origin: 'http://127.0.0.1:4201' })).status, 403);
  assert.equal((await call('start', {}, { 'content-type': 'text/plain' })).status, 403);
  assert.equal(children.length, 0);

  const start = call('start');
  await new Promise(resolve => setImmediate(resolve));
  const child = children[0];
  const link = 'https://accounts.google.com/o/oauth2/auth?state=synthetic';
  child.stdout.write(link.slice(0, 30));
  child.stdout.write(`${link.slice(30)}\nThen paste the authorization code and press Enter:\n`);
  assert.deepEqual(await start, { status: 200, ok: true, url: link });
  assert.equal((await call('start', { attemptId: otherId })).status, 400);
  assert.equal((await call('verify', { attemptId: otherId, code: '4/mock-authorization' })).status, 400);
  assert.equal((await call('verify', { code: '4/mock-authorization\nsecond line' })).status, 400);
  assert.equal(child.stdin.readableLength, 0);
  const verification = call('verify', { code: '4/mock-authorization' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(child.stdin.read().toString(), '4/mock-authorization\n');
  assert.equal(logins, 0);
  child.emit('close', 0);
  assert.deepEqual(await verification, { status: 200, ok: true });
  assert.equal(logins, 1);

  const cancelled = call('start', { attemptId: otherId });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await call('cancel')).status, 200);
  assert.equal(children.length, 2);
  assert.equal((await call('cancel', { attemptId: otherId })).status, 200);
  assert.equal((await cancelled).status, 400);
  assert.equal(login.attempt, null);
});

test('rehydrated history derives successful turn duration from timestamps', () => {
  const legacy = [
    {
      id: 'old-valid', role: 'assistant', text: 'done', status: 'done',
      durationSeconds: 23162.6658097,
      createdAt: '2026-12-08T10:00:00.000Z',
      updatedAt: '2026-12-08T10:00:48.140Z',
    },
    {
      id: 'old-invalid', role: 'assistant', text: 'done', status: 'done',
      durationSeconds: 23162.6658097,
      createdAt: 'not-a-date',
      updatedAt: 'also-not-a-date',
    },
  ];
  const store = {
    getSessionAgyConfig: () => ({ chatMessages: legacy }),
  };
  const chat = new AgyChatManager({ runner: { getStatus: () => ({}) }, store });

  const messages = chat.getState('old-chat').messages;
  assert.equal(messages[0].durationSeconds, 48.14);
  assert.equal(messages[1].durationSeconds, null);
  assert.equal(legacy[0].durationSeconds, 23162.6658097, 'persisted raw history should remain unchanged');
});

test('warm chat isolates replaced processes and preserves split UTF-8', async () => {
  const children = [];
  const store = Object.assign(Object.create(ClusterStore.prototype), {
    state: { sessionAgyConfigs: {}, agySessions: [] },
    save() {},
  });
  const runner = new AgyHarnessRunner({
    binaryPath: 'mock-agy',
    proxy: 'http://127.0.0.1:3128',
    spawnFn: (_bin, _args, { env }) => {
      assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:3128');
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {},
      });
      children.push(child);
      return child;
    },
  });
  const chat = new AgyChatManager({ runner, store, idleTimeoutMs: 0 });
  const result = response => Buffer.from(`${JSON.stringify({
    event: 'result', result: { status: 'SUCCESS', response, conversation_id: 'mock-cid', duration_seconds: 23162.6658097 },
  })}\n`);

  const initial = chat.sendMessage({ sessionId: 'mock-chat', text: 'First', mode: 'plan' });
  const [original] = children;
  original.stdout.write(result('First response'));
  await initial.promise;

  const replacement = chat.sendMessage({ sessionId: 'mock-chat', text: 'Second', mode: 'accept-edits' });
  const second = children[1];
  original.stdout.write(result('Stale response'));
  original.emit('error', new Error('Stale error'));
  original.emit('close', 0);
  assert.equal(chat.getState('mock-chat').status, 'streaming');
  assert.equal(replacement.assistantMessage.text, '');
  const bytes = result('审查完成');
  const splitAt = bytes.indexOf(Buffer.from('审')) + 1;
  second.stdout.write(bytes.subarray(0, splitAt));
  second.stdout.write(bytes.subarray(splitAt));
  const finished = (await replacement.promise).message;
  assert.equal(finished.text, '审查完成');
  assert.ok(Number.isInteger(finished.elapsedMs) && finished.elapsedMs >= 0 && finished.elapsedMs < 5000);
  assert.equal(finished.durationSeconds, finished.elapsedMs / 1000);

  const stopping = chat.sendMessage({ sessionId: 'mock-chat', text: 'Third', mode: 'plan' });
  assert.equal(chat.abort('mock-chat'), true);
  second.emit('close', 0);
  assert.equal(chat.getState('mock-chat').status, 'streaming');
  children[2].emit('close', null, 'SIGTERM');
  assert.equal((await stopping.promise).aborted, true);
});
