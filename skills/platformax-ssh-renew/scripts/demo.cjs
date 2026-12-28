'use strict';

// Synthetic fixtures only. No platform client, credentials, timers or file writes.
const assert = require('node:assert/strict');
const { bind, step, portOf } = require('./renewal.cjs');

function example() {
  return {
    success: true, owner: 'demo', uid: '11111111-1111-4111-8111-111111111111',
    jobName: 'interactive00001', projectName: 'example', zoneName: 'demo-zone',
    volumeName: 'home', imageName: 'example.org/demo/terminal', imageTag: 'stable',
    shmsize: 256, maxRuntime: 90, nodelist: '', customVolume: [], hyperParameters: {},
    labels: { appType: 'interactive', gputype: 'DemoGPU' },
    workItemInfo: { executor: 'terminal', entryFile: '/workspace/demo', jobDataType: 0 },
    quotas: { CPU: { amount: 4 }, GPU: { amount: 1 }, MEM: { amount: 8192, unit: 'MB' } },
    kubeServicePorts: [{ portName: 'ssh', nodePort: '22001', targetPort: '22', inner: false }],
    jobStatus: { runningStatus: 'Running', startedTime: '2030-01-01T00:00:00Z',
      estimatedEndTime: '2030-01-01T01:30:00Z' }
  };
}

async function demo(write = console.log) {
  const old = example();
  let now = Date.parse(old.jobStatus.estimatedEndTime) - 30_000;
  const state = bind(old, old.owner, 120, now, { mode: 'once', releaseExpired: false });
  let rows = [old], submitted = 0, draft;
  const io = {
    now: () => now, active: () => true, persist() {}, limit: async () => 120,
    list: async () => rows, ready: async () => true,
    async create(spec) { draft = spec; submitted++; return { accepted: true }; }
  };
  const next = () => step(state, io);
  assert.equal((await next()).type, 'running');
  write('1/4  模拟 Terminal 运行中，SSH 端口 ' + portOf(old) + '。');
  now += 31_000;
  assert.equal((await next()).type, 'wait');
  assert.equal(submitted, 0);
  write('2/4  已到期，旧作业仍在列表，等待回收。');
  rows = [];
  await next();
  assert.equal(submitted, 1);
  const replacement = { ...draft, uid: '22222222-2222-4222-8222-222222222222',
    jobStatus: { runningStatus: 'Waiting' } };
  rows = [replacement];
  assert.equal((await next()).type, 'wait');
  write('3/4  两次空列表确认后提交一次，等待调度。');
  now += 59_000;
  replacement.jobStatus = { runningStatus: 'Running', startedTime: '2030-01-01T01:31:00Z',
    estimatedEndTime: '2030-01-01T03:01:00Z' };
  replacement.kubeServicePorts = [{ ...old.kubeServicePorts[0], nodePort: '22002' }];
  const result = await next();
  assert.equal(result.type, 'renewed');
  assert.equal(submitted, 1);
  write('4/4  模拟 SSH 已就绪，端口 ' + portOf(result.job) + '。未访问真实平台。');
}

module.exports = { demo, example };
