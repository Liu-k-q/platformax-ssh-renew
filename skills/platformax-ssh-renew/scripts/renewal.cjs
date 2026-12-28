'use strict';

const { randomInt } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

const MINUTE = 60_000;
const RELEASE_GRACE = 45_000;
const MAX_RETRIES = 6;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const OVER_QUOTA = /^js-(00007|1000[1-8]|10013|1001[89]|10020|10022|1003[23])$/;
const RELEASABLE = new Set(['Running', 'Expired', 'Completed', 'Succeeded', 'Terminated']);
const text = value => typeof value === 'string' && value.length > 0 && !/[\x00-\x1f\x7f]/.test(value);
const positive = n => Number.isSafeInteger(n) && n > 0;

class GuardError extends Error {}
function requireSafe(ok, message) {
  if (!ok) throw new GuardError(message);
}

function portOf(job) {
  const ports = job.kubeServicePorts;
  requireSafe(Array.isArray(ports) && ports.length === 1, '需要唯一的 SSH 映射。');
  const p = ports[0];
  const port = Number(p.nodePort);
  requireSafe(p.portName === 'ssh' && Number(p.targetPort) === 22 && p.inner === false &&
    (!p.protocol || p.protocol === 'TCP') && positive(port) && port <= 65535, 'SSH 端口尚未就绪。');
  return port;
}

// Reconstruct only fields in the Terminal creation form. Never replay a server object.
function template(job, owner) {
  const { labels, workItemInfo: w, quotas: q } = job;
  requireSafe(text(owner) && job.owner === owner && labels?.appType === 'interactive' &&
    w?.executor === 'terminal', '只支持本人账号的交互式 Terminal 作业。');
  requireSafe([job.projectName, job.zoneName, job.volumeName, job.imageName, job.imageTag,
    w.entryFile, labels.gputype].every(text) && w.entryFile.startsWith('/') &&
    positive(job.maxRuntime), '工作空间、镜像、GPU 型号或时限不完整。');
  requireSafe(q?.GPU?.amount === 1 && (!q.GPU.unit || q.GPU.unit === 'card') &&
    positive(q.CPU?.amount) && positive(q.MEM?.amount) && ['MB', 'GB'].includes(q.MEM.unit) &&
    positive(job.shmsize), '需要单张完整 GPU 和可识别的 CPU、内存、共享内存参数。');
  requireSafe(!job.nodelist && !job.shareData && !job.withHostNetwork &&
    !Object.keys(job.customVolume || {}).length && !Object.keys(job.hyperParameters || {}).length &&
    !job.addOn && !w.addOn && !w.workDirectory && !w.workDirectoryPath &&
    (!w.lib || typeof w.lib === 'string') && (w.jobDataType ?? 0) === 0 &&
    Array.isArray(job.kubeServicePorts) && job.kubeServicePorts.length <= 1 &&
    job.kubeServicePorts.every(p => p.portName === 'ssh' && Number(p.targetPort) === 22 && !p.inner),
    '包含额外端口、自定义挂载、节点约束或其他暂不支持的配置。');
  return {
    owner, zoneName: job.zoneName, projectName: job.projectName, volumeName: job.volumeName,
    imageName: job.imageName, imageTag: job.imageTag, maxRuntime: job.maxRuntime,
    shmsize: job.shmsize, nodelist: '', shareData: '', hyperParameters: {}, kubeServicePorts: [],
    quotas: {
      CPU: { resourceType: 'CPU', amount: q.CPU.amount },
      GPU: { resourceType: 'GPU', amount: 1 },
      MEM: { resourceType: 'MEM', amount: q.MEM.amount, unit: q.MEM.unit }
    },
    workItemInfo: { executor: 'terminal', lib: w.lib || '', entryFile: w.entryFile, jobDataType: 0 },
    labels: { appType: 'interactive', gputype: labels.gputype }
  };
}

function snapshot(job, owner) {
  const spec = template(job, owner);
  const start = Date.parse(job.jobStatus?.startedTime);
  const due = Date.parse(job.jobStatus?.estimatedEndTime);
  const scheduled = start + spec.maxRuntime * MINUTE;
  requireSafe(text(job.uid) && UUID.test(job.uid) && text(job.jobName) && /^[a-zA-Z0-9_-]{1,64}$/.test(job.jobName) &&
    positive(start) && positive(due) && Math.abs(due - scheduled) <= 2000,
    '无法交叉核实作业 UID、开始时间、到期时间与平台时限。');
  return { uid: job.uid, name: job.jobName, start, due: Math.max(due, scheduled), spec };
}

function matches(bound, job, terminalPassword) {
  if (terminalPassword && job.labels?.password !== terminalPassword) return false;
  try { return isDeepStrictEqual(bound, snapshot(job, bound.spec.owner)); }
  catch (error) {
    if (error instanceof GuardError) return false;
    throw error;
  }
}

function bind(job, owner, limit, now, { mode, releaseExpired }) {
  const bound = snapshot(job, owner);
  requireSafe(['once', 'loop'].includes(mode) && typeof releaseExpired === 'boolean', '请选择续接模式。');
  requireSafe(positive(limit) && limit >= bound.spec.maxRuntime && bound.start <= now + 2000 &&
    now < bound.due && job.jobStatus.runningStatus === 'Running', '作业未运行或时限不匹配。');
  portOf(job);
  return { bound, limit, mode, releaseExpired, count: 0, pending: null, removed: false,
    missing: null, retries: 0, retryAt: 0 };
}

const outcome = (type, message, job) => ({ type, message, job });
const stop = message => outcome('halt', message);
const wait = message => outcome('wait', message);
const disabled = () => outcome('off', '本地续接已停止。');
const changed = () => stop('作业身份、数量、时限或资源发生变化，已停止。');

async function reconcile(s, io, job, now) {
  const { spec, uid, due } = s.bound;
  if (!job) {
    return now - s.pending.at >= 15 * MINUTE
      ? stop('15 分钟仍无法确认提交结果，请在平台核对。未再次提交。')
      : wait('等待平台确认 ' + s.pending.name + '，未重复提交。');
  }
  if (job.owner !== spec.owner || job.uid === uid || job.jobName !== s.pending.name ||
      job.zoneName !== spec.zoneName || job.projectName !== spec.projectName) return changed();
  const phase = job.jobStatus?.runningStatus;
  if (['Failed', 'Invalid', 'Terminated', 'Canceled', 'Expired'].includes(phase))
    return stop('新作业未启动，请查看平台事件。');
  if (phase !== 'Running' || !job.jobStatus.estimatedEndTime) return wait('等待新作业调度。');
  const next = snapshot(job, spec.owner);
  if (!isDeepStrictEqual(spec, next.spec) || next.start < due || next.due <= now ||
      (s.terminalPassword && job.labels?.password !== s.terminalPassword)) return changed();
  if (!(await io.ready(job))) return wait('等待新作业的 SSH 服务。');
  if (!io.active()) return disabled();
  Object.assign(s, { bound: next, count: s.count + 1, pending: null, removed: false,
    missing: null, retries: 0, retryAt: 0 });
  io.persist();
  return outcome('renewed', '新 SSH 端口已就绪。', job);
}

async function release(s, io, job, now) {
  if (!s.releaseExpired || s.removed || now < s.bound.due + RELEASE_GRACE ||
      !RELEASABLE.has(job.jobStatus.runningStatus)) return wait('等待平台释放旧作业。');
  if (await io.limit() !== s.limit) return changed();
  if (await io.imageBusy(job)) return wait('正在保存镜像，暂不释放。');
  const rows = await io.list();
  if (!rows.length) return wait('已回收，稍后再次检查。');
  if (rows.length !== 1 || !matches(s.bound, rows[0], s.terminalPassword) ||
      !RELEASABLE.has(rows[0].jobStatus.runningStatus)) return changed();
  if (!(io.now() >= s.bound.due + RELEASE_GRACE)) return wait('重新核对平台时钟。');
  if (!io.active()) return disabled();
  // A lost DELETE response must not cause a second DELETE.
  s.removed = true;
  io.persist();
  if (!io.active()) return disabled();
  await io.remove(rows[0]);
  return wait('已请求释放旧作业，等待列表清空。');
}

async function submit(s, io, now) {
  if (now < s.retryAt) return wait('资源暂不可用，稍后复查。');
  if (await io.limit() !== s.limit) return changed();
  if ((await io.list()).length) return wait('列表已变化，本轮不提交。');
  if (!io.active()) return disabled();
  if (!(io.now() >= s.bound.due)) return wait('平台尚未到期。');
  let name;
  do { name = 'interactive' + randomInt(10000, 100000); } while (name === s.bound.name);

  // Persist the intent BEFORE POST. On timeout/crash only reconcile by exact name.
  s.pending = { name, at: io.now() };
  io.persist();
  if (!io.active()) return disabled();
  const result = await io.create({ ...s.bound.spec, jobName: name });
  if (result.accepted === true) return wait('已提交 ' + name + '，等待分配 SSH 端口。');
  if (result.accepted !== false) return wait('回执不明确，等待列表确认。');
  if (!OVER_QUOTA.test(result.code) || s.retries >= MAX_RETRIES)
    return stop('平台拒绝申请或已达到重试上限，请检查配额与平台事件。');
  s.pending = null;
  const delay = Math.min(10, 2 ** s.retries++);
  s.retryAt = io.now() + delay * MINUTE;
  io.persist();
  return wait('平台明确报告资源不足，' + delay + ' 分钟后再查。');
}

async function step(s, io) {
  if (!io.active()) return disabled();
  const rows = await io.list();
  const now = io.now();
  if (!io.active()) return disabled();
  const { start, due, spec } = s.bound;
  requireSafe(Number.isFinite(now) && positive(due) && positive(start) &&
    positive(spec.maxRuntime) && due >= start + spec.maxRuntime * MINUTE &&
    spec.quotas.GPU.amount === 1 && UUID.test(s.bound.uid), '时限、身份或资源记录无效。');
  if (!Array.isArray(rows) || rows.length > 1) return changed();
  const job = rows[0];
  if (s.pending) return reconcile(s, io, job, now);
  if (job && !matches(s.bound, job, s.terminalPassword)) return changed();
  if (s.mode === 'once' && s.count > 0) return stop('单次续接已完成。');
  if (now < due) {
    if (!job) {
      if (s.missing === null) { s.missing = now; io.persist(); }
      return now - s.missing >= 2 * MINUTE ? stop('原作业提前消失。') : wait('到期前作业消失，等待复核。');
    }
    if (s.missing !== null) { s.missing = null; io.persist(); }
    if (job.jobStatus.runningStatus !== 'Running') return stop('作业在到期前已停止运行。');
    return outcome('running', '监测中。', job);
  }
  if (s.missing !== null && s.missing < due - 2 * MINUTE) return stop('原作业已提前消失。');
  if (now - due >= spec.maxRuntime * MINUTE) return stop('已错过一个完整周期，请重新绑定。');
  return job ? release(s, io, job, now) : submit(s, io, now);
}

module.exports = { GuardError, requireSafe, template, portOf, snapshot, matches, bind, step };
