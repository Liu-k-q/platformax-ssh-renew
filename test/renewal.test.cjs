'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { bind, step, portOf, snapshot } = require('../skills/platformax-ssh-renew/scripts/renewal.cjs');
const { example, demo } = require('../skills/platformax-ssh-renew/scripts/demo.cjs');

const END = Date.parse(example().jobStatus.estimatedEndTime);

function simulate({ releaseExpired = false, mode = 'loop' } = {}) {
  let onDisk;
  const env = {
    now: END - 60_000, rows: [example()], busy: false, active: true, ready: true,
    submitted: [], deleted: [], reads: 0, limit: 120, response: { accepted: true }
  };
  env.state = bind(example(), 'demo', env.limit, env.now, { mode, releaseExpired });
  env.io = {
    now: () => env.now,
    active: () => env.active,
    list: async () => { env.reads++; return env.rows; },
    persist: () => { onDisk = structuredClone(env.state); },
    ready: async () => env.ready,
    limit: async () => env.limit,
    imageBusy: async () => env.busy,
    remove: async j => { env.deleted.push(j.uid); },
    create: async spec => { env.submitted.push(spec); return env.response; }
  };
  env.tick = () => step(env.state, env.io);
  env.restart = () => { env.state = structuredClone(onDisk); };
  env.expire = () => { env.now = END + 60_000; env.rows = []; };
  env.assign = () => {
    const j = example();
    j.uid = '33333333-3333-4333-8333-333333333333';
    j.jobName = env.state.pending.name;
    j.jobStatus.startedTime = new Date(env.now).toISOString();
    j.jobStatus.estimatedEndTime = new Date(env.now + 90 * 60_000).toISOString();
    j.kubeServicePorts[0].nodePort = '22555';
    env.rows = [j];
    return j;
  };
  return env;
}

test('demo runs offline', async () => { await demo(() => {}); });
test('bind uses the job duration and strips runtime fields and secrets', () => {
  const job = example();
  job.labels.password = 'synthetic-value';
  job.maxRuntime = 360;
  job.jobStatus.estimatedEndTime = '2030-01-01T06:00:00Z';
  const { spec, start, due } = snapshot(job, job.owner);
  assert.equal(due - start, 360 * 60_000);
  assert.equal(spec.labels.gputype, job.labels.gputype);
  assert.equal(spec.workItemInfo.entryFile, job.workItemInfo.entryFile);
  assert.equal(spec.quotas.GPU.amount, 1);
  assert.deepEqual(spec.kubeServicePorts, []);
  assert.equal('password' in spec.labels, false);
  assert.equal('uid' in spec, false);
  assert.equal('jobName' in spec, false);
});
test('unsupported mounts, ports, identity, job kind, GPU and bad dates fail closed', () => {
  for (const edit of [
    j => j.customVolume.push({}), j => j.kubeServicePorts.push({}), j => { delete j.jobName; },
    j => { j.owner = 'someone-else'; }, j => { j.workItemInfo.executor = 'desktop'; },
    j => { j.quotas.GPU.amount = 2; }, j => { j.quotas.GPU.unit = 'm'; },
    j => { j.jobStatus.startedTime = ''; }, j => { j.maxRuntime = 30; }
  ]) {
    const j = example();
    edit(j);
    assert.throws(() => snapshot(j, 'demo'));
  }
});
test('invalid or internal ports never become connections', () => {
  for (const patch of [{ nodePort: 0 }, { nodePort: 65536 }, { inner: true },
    { targetPort: '80' }, { protocol: 'UDP' }]) {
    const j = example();
    Object.assign(j.kubeServicePorts[0], patch);
    assert.throws(() => portOf(j));
  }
});
test('early disappearance is different from normal expiry', async () => {
  const m = simulate();
  m.now -= 10 * 60_000;
  m.rows = [];
  assert.equal((await m.tick()).type, 'wait');
  m.restart();
  m.expire();
  assert.equal((await m.tick()).type, 'halt');
  assert.deepEqual(m.submitted, []);
});
test('no DELETE by default even if expired', async () => {
  const m = simulate();
  m.now = END + 90_000;
  assert.equal((await m.tick()).type, 'wait');
  assert.deepEqual(m.deleted, []);
  assert.deepEqual(m.submitted, []);
});
test('changed Terminal credentials block renewal and release, even on the final read', async () => {
  const m = simulate({ releaseExpired: true });
  m.state.terminalPassword = 'demo-A';
  m.rows[0].labels.password = 'demo-A';
  m.now = END + 120_000;
  m.io.list = async () => {
    if (++m.reads === 2) m.rows[0].labels.password = 'demo-B';
    return m.rows;
  };
  assert.equal((await m.tick()).type, 'halt');
  assert.equal((await m.tick()).type, 'halt');
  assert.deepEqual(m.deleted, []);
  assert.deepEqual(m.submitted, []);
});
test('explicit release waits for grace period and image save, then targets one UID at most once', async () => {
  const m = simulate({ releaseExpired: true });
  m.now = END + 30_000;
  await m.tick();
  m.now += 30_000;
  m.busy = true;
  await m.tick();
  assert.deepEqual(m.deleted, []);
  m.busy = false;
  await m.tick();
  m.restart();
  await m.tick();
  assert.deepEqual(m.deleted, [example().uid]);
  assert.deepEqual(m.submitted, []);
  m.rows = [];
  await m.tick();
  assert.equal(m.submitted.length, 1);
});
test('recheck different UID, changed resource, clock rollback and stop while persisting', async () => {
  for (const change of ['uid', 'spec', 'rollback', 'stop', 'more', 'limit']) {
    const m = simulate({ releaseExpired: true });
    m.now = END + 120_000;
    if (change === 'more') m.rows.push(example());
    if (change === 'limit') m.limit = 60;
    m.io.persist = () => { if (change === 'stop') m.active = false; };
    m.io.list = async () => {
      if (++m.reads === 2) {
        if (change === 'uid') m.rows[0].uid = '44444444-4444-4444-8444-444444444444';
        if (change === 'spec') m.rows[0].volumeName = 'other';
        if (change === 'rollback') m.now = END - 5000;
      }
      return m.rows;
    };
    await m.tick();
    assert.deepEqual(m.deleted, []);
    assert.deepEqual(m.submitted, []);
  }
});
test('two confirmed empty lists required, no resubmission after a crash', async () => {
  const m = simulate();
  m.expire();
  await m.tick();
  assert.equal(m.reads, 2);
  assert.equal(m.submitted.length, 1);
  m.restart();
  await m.tick();
  assert.equal(m.submitted.length, 1);
  assert.equal(m.submitted[0].jobName, m.state.pending.name);
});
test('network errors and competing jobs on second read do not authorize POST', async () => {
  const m = simulate();
  m.expire();
  m.io.list = async () => { if (++m.reads === 2) throw Error('offline'); return []; };
  await assert.rejects(m.tick(), /offline/);
  m.io.list = async () => ++m.reads === 4 ? [example()] : [];
  await m.tick();
  assert.deepEqual(m.submitted, []);
});
test('ambiguous POST uses persisted intent, then stops after 15 minutes without a match', async () => {
  const m = simulate();
  m.expire();
  m.io.create = async () => { throw Error('timeout'); };
  await assert.rejects(m.tick(), /timeout/);
  m.restart();
  m.io.create = async () => assert.fail('duplicate POST');
  assert.equal((await m.tick()).type, 'wait');
  m.now += 16 * 60_000;
  assert.equal((await m.tick()).type, 'halt');
});
test('explicit quota errors back off, unknown errors halt', async () => {
  const m = simulate();
  m.expire();
  m.response = { accepted: false, code: 'js-10032' };
  await m.tick();
  m.restart();
  await m.tick();
  assert.equal(m.submitted.length, 1);
  m.now += 65_000;
  m.response = { accepted: false, code: 'unknown' };
  assert.equal((await m.tick()).type, 'halt');
  assert.equal(m.submitted.length, 2);
});
test('queue, unavailable SSH, success, restart and subsequent once/loop behavior', async () => {
  for (const mode of ['once', 'loop']) {
    const m = simulate({ mode });
    m.expire();
    await m.tick();
    const j = m.assign();
    j.jobStatus.runningStatus = 'Waiting';
    assert.equal((await m.tick()).type, 'wait');
    j.jobStatus.runningStatus = 'Running';
    m.ready = false;
    assert.equal((await m.tick()).type, 'wait');
    m.ready = true;
    const result = await m.tick();
    assert.equal(result.type, 'renewed');
    assert.equal(portOf(result.job), 22555);
    m.restart();
    assert.equal(m.state.count, 1);
    m.now = m.state.bound.due + 1000;
    m.rows = [];
    await m.tick();
    assert.equal(m.submitted.length, mode === 'loop' ? 2 : 1);
  }
});
test('interruption during intent persistence, invalid time, and stale cycles cannot submit', async () => {
  const m = simulate();
  m.expire();
  m.io.persist = () => { m.active = false; };
  assert.equal((await m.tick()).type, 'off');
  assert.equal((await m.tick()).type, 'off');
  assert.deepEqual(m.submitted, []);
  const other = simulate();
  other.expire();
  other.now = NaN;
  await assert.rejects(other.tick());
  other.now = END + 91 * 60_000;
  assert.equal((await other.tick()).type, 'halt');
  assert.deepEqual(other.submitted, []);
});
