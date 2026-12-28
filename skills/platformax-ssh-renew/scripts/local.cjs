'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { createHash, randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { GuardError, requireSafe } = require('./renewal.cjs');

function powerShell() {
  requireSafe(process.platform === 'win32', '此版本使用 Windows DPAPI 和任务计划程序。');
  return path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function dpapi(mode, bytes, dir) {
  requireSafe(['Protect', 'Unprotect'].includes(mode), '无效存储操作。');
  const code = '$ErrorActionPreference="Stop"; Add-Type -AssemblyName System.Security;' +
    '$v=[Convert]::FromBase64String([Console]::In.ReadToEnd());' +
    '[Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::' +
    mode + '($v,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)))';
  // Keep secrets out of argv, stdout shown to the user and temporary files.
  const proc = spawnSync(powerShell(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', code], {
    input: bytes.toString('base64'), encoding: 'ascii', timeout: 15_000,
    windowsHide: true, env: { ...process.env, TEMP: dir, TMP: dir }
  });
  requireSafe(proc.status === 0 && proc.stdout?.trim(), 'Windows 凭据操作失败，请核实当前 Windows 用户。');
  return Buffer.from(proc.stdout.trim(), 'base64');
}

class Store {
  constructor(dir = process.env.PLATFORMAX_HOME || path.join(os.homedir(), '.platformax-ssh-renew')) {
    requireSafe(path.isAbsolute(dir) && !/["\r\n]/.test(dir), 'PLATFORMAX_HOME 须为本机绝对路径。');
    this.dir = path.resolve(dir);
    const skill = path.resolve(__dirname, '..').toLowerCase();
    requireSafe(this.dir.toLowerCase() !== skill && !this.dir.toLowerCase().startsWith(skill + path.sep),
      '请将本地状态目录放在技能目录之外。');
  }
  file(name) { return path.join(this.dir, name); }
  read(name) {
    try { return fs.readFileSync(this.file(name), 'utf8'); }
    catch (e) { if (e.code !== 'ENOENT') throw e; return ''; }
  }
  write(name, data) {
    const tmp = this.file(name + '.' + randomUUID() + '.tmp');
    fs.writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, this.file(name));
  }
  save(name, value) {
    this.write(name + '.bin', dpapi('Protect', Buffer.from(JSON.stringify(value)), this.dir));
  }
  load(name) {
    const filename = this.file(name + '.bin');
    requireSafe(fs.existsSync(filename), '尚无本地配置，请先在个人终端执行 setup。');
    return JSON.parse(dpapi('Unprotect', fs.readFileSync(filename), this.dir).toString('utf8'));
  }
  disable() { fs.rmSync(this.file('enabled'), { force: true }); }
  clearSSH() { fs.rmSync(this.file('ssh_config'), { force: true }); }
  status(message) {
    const time = new Date().toISOString();
    const record = this.read('status.json');
    if (!record || JSON.parse(record).message !== message) {
      const file = this.file('events.log');
      if (fs.existsSync(file) && fs.statSync(file).size > 512_000)
        fs.renameSync(file, this.file('events.previous.log'));
      fs.appendFileSync(file, time + '  ' + message + '\r\n');
      console.log(message);
    }
    this.write('status.json', JSON.stringify({ time, message }, null, 2));
  }

  // One local writer per state directory. Windows releases the pipe on process exit.
  async locked(action) {
    const id = createHash('sha256').update(this.dir.toLowerCase()).digest('hex').slice(0, 24);
    const pipe = net.createServer(socket => socket.destroy());
    await new Promise((resolve, reject) => {
      pipe.once('error', () => reject(new GuardError('有另一个操作正在执行，请稍后重试。')));
      pipe.listen("\\\\.\\pipe\\platformax-renew-" + id, resolve);
    });
    try { return await action(); }
    finally { pipe.close(); }
  }
}

function showError(error) {
  if (error instanceof GuardError) return error.message;
  if (['ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ABORT_ERR',
    'EACCES', 'EPERM', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT'].includes(error.code))
    return '连接或文件操作失败，错误码 ' + error.code;
  return '操作未完成。请检查平台连接、作业状态和本地目录，勿公开凭据。';
}

module.exports = { Store, powerShell, showError };
