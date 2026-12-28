'use strict';

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const crypto = require('node:crypto');
const { GuardError, requireSafe, portOf } = require('./renewal.cjs');
const DEPLOY = '/api/job/deployments';

function endpoint(value, allowHttp = false) {
  let url;
  try { url = new URL(value); }
  catch { throw new GuardError('请输入完整的 PlatforMAX 平台地址。'); }
  requireSafe(url.protocol === 'https:' || (allowHttp && url.protocol === 'http:'),
    '默认要求 HTTPS。只可在可信内网明确选择 HTTP。');
  requireSafe(!url.username && !url.password && !url.search &&
    ['/', '/index.html'].includes(url.pathname) && /^[a-z0-9.-]+$/i.test(url.hostname),
    '仅支持根路径下的平台域名或 IPv4 地址，不能在 URL 里携带账号、密码或查询参数。');
  return url.origin;
}

class HttpError extends GuardError {
  constructor(code) { super('平台返回 HTTP ' + code); this.code = code; }
}

class Client {
  constructor(profile) {
    this.origin = endpoint(profile.origin, profile.allowHttp === true);
    this.account = profile.account;
    this.cookies = new Map(profile.cookies || []);
  }

  async request(path, body, method = body === undefined ? 'GET' : 'POST') {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = { Accept: 'application/json', Referer: this.origin + '/index.html',
      'Cache-Control': 'no-cache' };
    if (this.cookies.size)
      headers.Cookie = Array.from(this.cookies, ([name, value]) => name + '=' + value).join('; ');
    if (payload) Object.assign(headers, {
      'Content-Type': 'application/json', 'Content-Length': payload.length, Origin: this.origin
    });
    // No redirects or externally supplied API URLs. Keep certificate verification enabled.
    const transport = this.origin.startsWith('https:') ? https : http;
    return new Promise((resolve, reject) => {
      const req = transport.request(this.origin, {
        path, method, headers, agent: false, signal: AbortSignal.timeout(20_000)
      }, res => {
        this.serverTime = Date.parse(res.headers.date);
        for (const line of res.headers['set-cookie'] || []) {
          const pair = line.split(';')[0];
          const i = pair.indexOf('=');
          if (i > 0) this.cookies.set(pair.slice(0, i), pair.slice(i + 1));
        }
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', chunk => {
          buf += chunk;
          if (buf.length > 8e6) req.destroy(new GuardError('平台响应超出限制。'));
        });
        res.on('error', reject);
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(new HttpError(res.statusCode));
          try { resolve(JSON.parse(buf)); }
          catch { reject(new GuardError('平台没有返回兼容的 JSON。')); }
        });
      });
      req.on('error', reject);
      req.end(payload);
    });
  }

  async login(password) {
    this.cookies.clear();
    const { success, data: key } = await this.request('/api/auth/toLogin');
    requireSafe(success === true && typeof key === 'string' &&
      [16, 24, 32].includes(Buffer.byteLength(key)), '不支持此登录协议。');
    // PlatforMAX web client compatibility. This encoding does not replace TLS.
    const encode = text => {
      const cipher = crypto.createCipheriv('aes-' + Buffer.byteLength(key) * 8 + '-ecb', Buffer.from(key), null);
      return Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]).toString('base64');
    };
    const reply = await this.request('/api/auth/login', {
      username: encode(this.account), password: encode(password), key
    });
    requireSafe(reply.success === true && this.cookies.size > 0,
      '账号验证失败或平台要求其他验证，请通过网页核实。');
  }
}

// Only read the greeting on the assigned port. Never send a password to the socket.
function sshReady(host, job) {
  let port;
  try { port = portOf(job); } catch { return Promise.resolve(false); }
  return new Promise(resolve => {
    const socket = net.createConnection(port, host);
    function done(ok) { clearTimeout(timer); socket.destroy(); resolve(ok); }
    const timer = setTimeout(() => done(false), 4000);
    let text = '';
    socket.on('data', bytes => {
      text += bytes.toString('ascii');
      if (text.includes('\n') || text.length > 256) done(/^SSH-(2\.0|1\.99)-/.test(text));
    });
    socket.on('error', () => done(false));
    socket.on('end', () => done(false));
  });
}

class Service {
  constructor(profile, store) {
    this.profile = profile;
    this.store = store;
    this.client = new Client(profile);
    this.host = new URL(this.client.origin).hostname;
    this.account = profile.account;
    this.loggedIn = false;
  }

  now() { return this.time + Math.floor(performance.now() - this.mark); }

  async read(url) {
    let result;
    try { result = await this.client.request(url); }
    catch (error) {
      if (!(error instanceof HttpError) || error.code !== 401 || this.loggedIn) throw error;
      requireSafe(Date.now() >= (this.profile.retryLoginAfter || 0), '登录失败后等待 15 分钟再试。');
      this.loggedIn = true;
      this.profile.retryLoginAfter = Date.now() + 15 * 60_000;
      this.store.save('profile', this.profile);
      await this.client.login(this.profile.password);
      this.profile.cookies = [...this.client.cookies];
      this.profile.retryLoginAfter = 0;
      this.store.save('profile', this.profile);
      result = await this.client.request(url);
    }
    requireSafe(result?.success === true, '平台查询失败，未将失败响应视为空列表。');
    this.mark = performance.now();
    this.time = this.client.serverTime;
    requireSafe(Number.isFinite(this.time) && Math.abs(Date.now() - this.time) < 120_000,
      '服务器时间无法核实或与本机相差超过两分钟。');
    return result;
  }

  async list() {
    const r = await this.read(DEPLOY + '?appType=interactive&owner=' + encodeURIComponent(this.account));
    requireSafe(Array.isArray(r.jobs) && r.total === r.jobs.length &&
      r.jobs.every(j => j.success === true && j.owner === this.account && j.labels?.appType === 'interactive'),
      '无法确认作业所属账号或列表完整性。');
    return r.jobs;
  }

  async limit() {
    const r = await this.read('/api/auth/system/value/maxRuntime');
    return Number(r.data);
  }

  async imageBusy(job) {
    const r = await this.read('/api/job/jobs/event/saveImage?' + new URLSearchParams({
      owner: this.account, zoneName: job.zoneName, appType: 'interactive'
    }));
    requireSafe(r.eventInfos && typeof r.eventInfos === 'object', '无法核实保存镜像状态。');
    return Object.keys(r.eventInfos).length > 0;
  }

  async remove(job) {
    const url = DEPLOY + '/hand' + encodeURIComponent(job.uid) + '?zoneName=' + encodeURIComponent(job.zoneName);
    const r = await this.client.request(url, undefined, 'DELETE');
    requireSafe(r?.success === true, '释放请求未获确认，等待平台回收。');
  }

  async create(spec) {
    requireSafe(!!this.terminalPassword && spec.owner === this.account && spec.quotas.GPU.amount === 1,
      '缺少绑定的 Terminal 信息。');
    const job = { ...spec, labels: { ...spec.labels, password: this.terminalPassword } };
    const r = await this.client.request(DEPLOY, { jobs: [job], total: 1 });
    if (r?.success === false || r?.jobs?.[0]?.success === false) {
      const code = r.message || r.jobs?.[0]?.message;
      return { accepted: false, code: /^js-\d{5}$/.test(code) ? code : '' };
    }
    return { accepted: r?.success === true ? true : null };
  }

  ready(job) { return sshReady(this.host, job); }
}

module.exports = { Client, Service, endpoint, sshReady };
