'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { Service, Client, endpoint } = require('../skills/platformax-ssh-renew/scripts/platform.cjs');
const { bind } = require('../skills/platformax-ssh-renew/scripts/renewal.cjs');
const { inspectTick } = require('../skills/platformax-ssh-renew/scripts/cli.cjs');
const { Store } = require('../skills/platformax-ssh-renew/scripts/local.cjs');
const { example } = require('../skills/platformax-ssh-renew/scripts/demo.cjs');

test('origin pinning rejects credentials, unexpected paths and implicit HTTP', () => {
  assert.equal(endpoint('https://gpu.example.org:8443/index.html#/job/ai/list'),
    'https://gpu.example.org:8443');
  for (const url of ['https://u:p@example.org', 'file:///demo', 'http://example.org',
    'https://example.org/other', 'https://example.org/?pwd=example']) {
    assert.throws(() => endpoint(url));
  }
});
test('partial list, wrong owner, error response and missing server clock are never an empty list', async () => {
  const io = new Service({ origin: 'https://example.org', account: 'demo' }, {});
  io.client.serverTime = Date.now();
  for (const r of [{ success: true, total: 1, jobs: [] }, { success: false, total: 0, jobs: [] },
    { success: true, total: 1, jobs: [{ ...example(), owner: 'other' }] }]) {
    io.client.request = async () => r;
    await assert.rejects(io.list());
  }
  io.client.serverTime = NaN;
  io.client.request = async () => ({ success: true, total: 0, jobs: [] });
  await assert.rejects(io.list());
});

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return server.address().port;
}

test('loopback only: auth, session renewal, release, submit, dispatch, SSH and once shutdown', async t => {
  const sshPort = await listen(t, net.createServer(socket => socket.end('SSH-2.0-demo\r\n')));
  const old = example();
  old.labels.password = 'synthetic-terminal';
  old.jobStatus.estimatedEndTime = new Date(Date.now() - 80_000).toISOString();
  old.jobStatus.startedTime = new Date(Date.parse(old.jobStatus.estimatedEndTime) - 90 * 60_000).toISOString();
  let jobs = [old], loginCount = 0;
  const sent = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const reply = (data, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, ...data }));
    };
    if (url.pathname === '/api/auth/toLogin') return reply({ data: 'fake-session-key' });
    if (url.pathname === '/api/auth/login') {
      loginCount++;
      res.setHeader('Set-Cookie', 'mock=session' + loginCount + '; HttpOnly; Path=/');
      return reply({});
    }
    if (req.headers.cookie !== 'mock=session' + loginCount) return reply({}, 401);
    if (url.pathname === '/api/auth/system/value/maxRuntime') return reply({ data: '120' });
    if (url.pathname === '/api/job/jobs/event/saveImage') return reply({ eventInfos: {} });
    if (req.method === 'GET' && url.pathname === '/api/job/deployments' &&
        url.searchParams.get('owner') === 'demo' && url.searchParams.get('appType') === 'interactive')
      return reply({ jobs, total: jobs.length });
    if (req.method === 'DELETE') {
      sent.push([req.method, req.url]);
      jobs = [];
      return reply({});
    }
    if (req.method === 'POST' && url.pathname === '/api/job/deployments') {
      let body = '';
      for await (const part of req) body += part;
      const payload = JSON.parse(body);
      sent.push(['POST', payload]);
      jobs = [{ ...payload.jobs[0], success: true, uid: 'aaaa0000-aaaa-4000-8000-aaaaaaaaaaaa',
        jobStatus: { runningStatus: 'Waiting' } }];
      return reply({});
    }
    return reply({}, 404);
  });
  const port = await listen(t, server);
  const profile = { id: 'mock', origin: 'http://127.0.0.1:' + port, allowHttp: true,
    account: old.owner, sshUser: 'demo', password: 'synthetic-portal' };
  const client = new Client(profile);
  await client.login(profile.password);
  profile.cookies = [['mock', 'expired']];
  const state = bind(old, old.owner, 120, Date.parse(old.jobStatus.startedTime) + 1000,
    { mode: 'once', releaseExpired: true });
  Object.assign(state, { id: 'test', terminalPassword: old.labels.password, profileId: profile.id });
  const disk = { profile, state, enabled: state.id, messages: [] };
  const store = {
    load: key => structuredClone(disk[key]), save: (k, v) => { disk[k] = structuredClone(v); },
    read: k => disk[k] || '', write: (k, v) => { disk[k] = v; },
    clearSSH: () => { delete disk.ssh_config; }, status: m => disk.messages.push(m),
    disable: () => { disk.enabled = ''; }
  };
  const tick = () => inspectTick(store, state.id);
  await tick();
  assert.equal(loginCount, 2);
  assert.deepEqual(sent, [['DELETE', '/api/job/deployments/hand' + old.uid + '?zoneName=demo-zone']]);
  await tick();
  assert.equal(sent[1][0], 'POST');
  const body = sent[1][1];
  assert.equal(body.total, 1);
  assert.equal(body.jobs.length, 1);
  assert.equal(body.jobs[0].quotas.GPU.amount, 1);
  assert.equal(body.jobs[0].labels.password, old.labels.password);
  assert.deepEqual(body.jobs[0].kubeServicePorts, []);
  await tick();
  assert.equal(disk.ssh_config, undefined);
  const started = Date.now() - 2000;
  jobs[0].jobStatus = { runningStatus: 'Running', startedTime: new Date(started).toISOString(),
    estimatedEndTime: new Date(started + 90 * 60_000).toISOString() };
  jobs[0].kubeServicePorts = [{ ...old.kubeServicePorts[0], nodePort: sshPort }];
  await tick();
  assert.equal(sent.length, 2);
  assert.equal(disk.enabled, '');
  assert.match(disk.ssh_config, new RegExp('Port ' + sshPort + '\\r\\n'));
  assert.equal(disk.state.count, 1);
  assert.doesNotMatch(JSON.stringify(disk.messages), /synthetic|session/);
});

test('Windows DPAPI, state layout and process exclusion', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platformax-test-'));
  const store = new Store(dir);
  try {
    const input = { sample: 'fake fixture 文本' };
    store.save('example', input);
    assert.equal(fs.readFileSync(store.file('example.bin')).includes(input.sample), false);
    assert.deepEqual(store.load('example'), input);
    await store.locked(() => assert.rejects(store.locked(() => assert.fail('second lock')), /另一个操作/));
  } finally {
    fs.rmSync(store.file('example.bin'), { force: true });
    fs.rmdirSync(dir);
  }
});
