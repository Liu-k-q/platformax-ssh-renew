'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { Store, powerShell, showError } = require('./local.cjs');
const { endpoint, Client, Service } = require('./platform.cjs');
const { GuardError, requireSafe, bind, matches, portOf, step } = require('./renewal.cjs');

const HELP = [
  'PlatforMAX SSH Renew  |  Windows + Node.js 20+',
  '  setup                         在个人终端完成首次登录',
  '  check                         查询作业和 SSH，预览绑定参数',
  '  status                        只查看本机监测记录与调度状态',
  '  connect                       重新核实端口并启动 OpenSSH',
  '  once | loop                   续接一次或持续续接，默认等待平台自行回收',
  '       --release-expired        允许释放到期 45 秒后仍残留的原作业',
  '       --foreground             在本窗口运行，不注册计划任务',
  '  stop                          关闭本机续接，保留服务器作业',
  '  demo                          离线演示，无需账号或网络'
].join('\n');

function ask(label) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => rl.question(label, answer => { rl.close(); resolve(answer.trim()); }));
}
function password() {
  const input = process.stdin;
  process.stdout.write('网站密码（输入隐藏）> ');
  return new Promise((resolve, reject) => {
    let value = '';
    readline.emitKeypressEvents(input);
    input.setRawMode(true);
    input.resume();
    function done() {
      input.off('keypress', onKey);
      input.setRawMode(false);
      input.pause();
      process.stdout.write('\n');
    }
    function onKey(str, key) {
      if (key.ctrl && key.name === 'c') { done(); reject(new GuardError('已取消。')); return; }
      if (key.name === 'return' || key.name === 'enter') { done(); resolve(value); return; }
      if (key.name === 'backspace') value = value.slice(0, -1);
      else if (str && !key.ctrl && !key.meta && str >= ' ') value += str;
    }
    input.on('keypress', onKey);
  });
}

async function setup(store) {
  requireSafe(!store.read('enabled'), '请先 stop，再切换配置。');
  requireSafe(process.stdin.isTTY && process.stdout.isTTY, '请在本人可见的交互终端中执行 setup。');
  const origin = endpoint(await ask('平台地址（如 https://gpu.example.org）> '), true);
  const allowHttp = origin.startsWith('http:');
  console.log('将登录 ' + origin + '，配置保存在 ' + store.dir);
  if (allowHttp) {
    const confirm = await ask('HTTP 无传输加密，会话和 SSH 密码可能泄露。仅在可信内网输入 HTTP 继续 > ');
    requireSafe(confirm === 'HTTP', '已取消，未发送凭据。');
  }
  const account = await ask('平台账号 > ');
  const sshUser = (await ask('Terminal SSH 用户名（默认 root）> ')) || 'root';
  requireSafe(/^[^\s\x00-\x1f]{1,128}$/.test(account) && /^[a-z_][\w.-]{0,63}$/i.test(sshUser),
    '账号或 SSH 用户名格式不受支持。');
  const profile = { origin, allowHttp, account, sshUser, id: randomUUID(), password: await password() };
  requireSafe(!!profile.password, '未输入密码。');
  const client = new Client(profile);
  await client.login(profile.password);
  profile.cookies = [...client.cookies];
  fs.mkdirSync(store.dir, { recursive: true, mode: 0o700 });
  store.save('profile', profile);
  store.clearSSH();
  for (const name of ['state.bin', 'status.json']) fs.rmSync(store.file(name), { force: true });
  console.log('已保存本机登录配置。请运行 check 核实作业，尚未启用续接。');
}

function schedule(store, mode) {
  const proc = spawnSync(powerShell(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-File',
    path.join(__dirname, 'task.ps1'), '-Mode', mode, '-DataDir', store.dir, '-NodePath', process.execPath],
    { encoding: 'utf8', windowsHide: true, timeout: 35_000 });
  requireSafe(proc.status === 0, mode === 'Install'
    ? '计划任务注册失败。请检查同名任务、执行策略和用户权限，或用 --foreground。'
    : '无法核实计划任务，请查看 Windows 任务计划程序。');
  return proc.stdout.trim();
}

function publish(store, io, state, job) {
  const port = portOf(job);
  const user = io.profile.sshUser;
  requireSafe(/^[a-z_][\w.-]{0,63}$/i.test(user), 'SSH 用户名无效。');
  const config = [
    'Host platformax', '    HostName ' + io.host, '    User ' + user, '    Port ' + port,
    '    ConnectTimeout 10', '    ServerAliveInterval 30', '    ServerAliveCountMax 3', ''
  ].join('\r\n');
  if (store.read('ssh_config') !== config) store.write('ssh_config', config);
  return state.bound.name + ' | ssh -p ' + port + ' ' + user + '@' + io.host +
    ' | 本地到期时间 ' + new Date(state.bound.due).toLocaleString();
}

async function inspect(store, mode, releaseExpired) {
  const profile = store.load('profile');
  const io = new Service(profile, store);
  const rows = await io.list();
  requireSafe(rows.length === 1, '需要一个运行中的交互式作业。当前数量为 ' + rows.length + '。');
  const job = rows[0];
  const limit = await io.limit();
  const state = bind(job, profile.account, limit, io.now(), { mode, releaseExpired });
  if (store.read('enabled')) {
    const active = store.load('state');
    requireSafe(active.profileId === profile.id && matches(active.bound, job, active.terminalPassword),
      '监测中的作业尚未核实，请查看 status。');
  }
  requireSafe(await io.ready(job) && io.now() < state.bound.due, 'SSH 服务尚未就绪或作业已到期。');
  const spec = state.bound.spec;
  console.log(publish(store, io, state, job));
  console.log([spec.zoneName, spec.projectName, '1 × ' + spec.labels.gputype,
    spec.imageName + ':' + spec.imageTag, spec.volumeName, spec.workItemInfo.entryFile,
    spec.maxRuntime + ' 分钟'].join(' | '));
  const terminal = job.labels.password;
  if (typeof terminal === 'string' && terminal && !/^(?:\*+|<redacted>|\[redacted\])$/i.test(terminal))
    state.terminalPassword = terminal;
  else console.log('平台未返回可复用的 Terminal 认证设置，仅支持查询或连接。');
  state.profileId = profile.id;
  return state;
}

async function start(store, mode, releaseExpired, foreground) {
  return store.locked(async () => {
    requireSafe(!store.read('enabled'), '已有续接任务。变更前请先 stop。');
    const state = await inspect(store, mode, releaseExpired);
    requireSafe(!!state.terminalPassword, '无法保留原 Terminal 认证设置，未启用。');
    state.id = randomUUID();
    state.foreground = foreground;
    store.save('state', state);
    if (!foreground) schedule(store, 'Install');
    try {
      store.write('enabled', state.id);
      store.status((mode === 'loop' ? '持续续接' : '单次续接') + (foreground ? '（前台）' : '（计划任务）') +
        (releaseExpired ? '。允许清理已到期的原作业。' : '。只等待平台回收。'));
    } catch (error) {
      store.disable();
      if (!foreground) schedule(store, 'Remove');
      throw error;
    }
    return state.id;
  });
}

async function inspectTick(store, id) {
  if (store.read('enabled') !== id) return null;
  const s = store.load('state');
  const profile = store.load('profile');
  requireSafe(s.id === id && s.profileId === profile.id && s.bound.spec.owner === profile.account &&
    !!s.terminalPassword, '状态与账号不匹配。');
  const io = new Service(profile, store);
  io.active = () => store.read('enabled') === id;
  io.persist = () => store.save('state', s);
  io.terminalPassword = s.terminalPassword;
  const result = await step(s, io);
  if (!io.active()) return null;
  if (result.type === 'halt') {
    store.disable();
    store.clearSSH();
    store.status('已停止。' + result.message);
    return null;
  }
  if (result.job) {
    const ready = result.type === 'renewed' || await io.ready(result.job);
    if (ready && io.now() < s.bound.due) {
      const details = publish(store, io, s, result.job);
      if (s.mode === 'once' && s.count > 0) {
        store.disable();
        store.status('单次续接已完成。' + details);
        return null;
      }
      store.status('监测中，已续接 ' + s.count + ' 次。' + details);
    } else { store.clearSSH(); store.status('等待有效的 SSH 服务。'); }
  } else { store.clearSSH(); store.status(result.message); }
  const remaining = s.bound.due - io.now();
  if (remaining > 85_000 || remaining < -240_000 || s.retryAt > io.now()) return 60_000;
  return remaining > 0 ? remaining + 1100 : 4000;
}

// Release the lock during waits so stop/check remain usable in the last minute.
async function run(store, id, foreground) {
  if (!id) return;
  const started = performance.now();
  while (store.read('enabled') === id) {
    let wait;
    try { wait = await store.locked(() => inspectTick(store, id)); }
    catch (error) {
      if (store.read('enabled') !== id) return;
      store.status('检查异常。' + showError(error));
      if (!foreground) { process.exitCode = 1; return; }
      wait = 60_000;
    }
    if (wait === null || (!foreground && (wait === 60_000 || performance.now() - started > 200_000))) return;
    const until = performance.now() + wait;
    while (store.read('enabled') === id && performance.now() < until)
      await delay(Math.min(2000, until - performance.now()));
  }
}

async function main(argv) {
  const [cmd = 'help', ...flags] = argv;
  if (['help', '--help', '-h'].includes(cmd)) return console.log(HELP);
  const starting = ['once', 'loop'].includes(cmd);
  requireSafe(flags.every(flag => starting && ['--release-expired', '--foreground'].includes(flag)),
    '无法识别参数。使用 help 查看用法。');
  if (cmd === 'demo') return require('./demo.cjs').demo();
  requireSafe(['setup', 'check', 'connect', 'status', 'stop', 'tick', 'once', 'loop'].includes(cmd),
    '命令无效，请查看 help。');
  powerShell();
  const store = new Store();
  if (cmd === 'status') {
    console.log('本地目录 ' + store.dir);
    console.log(store.read('enabled') ? '开关已启用' : '开关已关闭');
    const last = store.read('status.json');
    if (last) {
      const { time, message } = JSON.parse(last);
      console.log('最近记录 ' + new Date(time).toLocaleString() + '  ' + message);
    }
    console.log(schedule(store, 'Info'));
    return;
  }
  if (cmd === 'stop') {
    store.disable();
    console.log('本地续接已关闭，不影响服务器上的当前作业。');
    schedule(store, 'Remove');
    return;
  }
  if (cmd === 'setup') return store.locked(() => setup(store));
  if (cmd === 'tick') return run(store, store.read('enabled'), false);
  if (starting) {
    const foreground = flags.includes('--foreground');
    const id = await start(store, cmd, flags.includes('--release-expired'), foreground);
    if (!foreground) return;
    const end = () => { if (store.read('enabled') === id) store.disable(); };
    process.once('SIGINT', () => { end(); process.exitCode = 130; });
    try { await run(store, id, true); } finally { end(); }
    return;
  }
  await store.locked(() => inspect(store, 'once', false));
  if (cmd === 'connect') {
    const exe = path.join(process.env.SystemRoot, 'System32', 'OpenSSH', 'ssh.exe');
    const result = spawnSync(exe, ['-F', store.file('ssh_config'), 'platformax'], { stdio: 'inherit' });
    requireSafe(!result.error, 'Windows OpenSSH 客户端不可用。');
    process.exitCode = result.status ?? 1;
  }
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(showError(error));
  process.exitCode = 1;
});
module.exports = { publish, inspectTick };
