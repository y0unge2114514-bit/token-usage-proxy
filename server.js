#!/usr/bin/env node
'use strict';
/**
 * Token Usage Center — localhost-only multi-provider API gateway.
 * Stores usage metadata only. API keys are forwarded in memory and, when saved
 * in the GUI, protected with Windows DPAPI under the current user account.
 */
const http = require('http');
const https = require('https');
const cluster = require('cluster');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');
const { spawn, spawnSync } = require('child_process');

const HOST = '127.0.0.1'; // Deliberately not configurable: never expose the gateway to LAN.
const DEFAULT_RUNTIME_SETTINGS = Object.freeze({
  requestBodyLimitMb:64,
  sseBufferLimitMb:2,
  upstreamTimeoutSeconds:600,
  activeLogLines:50000,
  balancePollSeconds:60,
  tokenGuardEnabled:1,
  tokenGuardWindowMinutes:10,
  tokenGuardMaxRequests:20,
  tokenGuardMaxUncachedTokens:750000,
  tokenGuardMaxBodyMb:8,
  tokenGuardBlockMinutes:15,
  tokenGuardNotifyCooldownMinutes:15
});
const RUNTIME_SETTING_RULES = Object.freeze({
  requestBodyLimitMb:{min:1,max:512,label:'请求体大小上限'},
  sseBufferLimitMb:{min:1,max:32,label:'SSE 未完成缓冲上限'},
  upstreamTimeoutSeconds:{min:10,max:3600,label:'上游请求超时'},
  activeLogLines:{min:100,max:200000,label:'活动日志保留条数'},
  balancePollSeconds:{min:1,max:3600,label:'余额轮询间隔'},
  tokenGuardEnabled:{min:0,max:1,label:'Token 熔断开关'},
  tokenGuardWindowMinutes:{min:1,max:60,label:'Token 熔断统计窗口'},
  tokenGuardMaxRequests:{min:2,max:500,label:'Token 熔断请求数阈值'},
  tokenGuardMaxUncachedTokens:{min:10000,max:10000000,label:'未缓存输入 Token 阈值'},
  tokenGuardMaxBodyMb:{min:1,max:128,label:'单次请求体熔断阈值'},
  tokenGuardBlockMinutes:{min:1,max:1440,label:'Token 熔断时长'},
  tokenGuardNotifyCooldownMinutes:{min:1,max:1440,label:'Windows 通知冷却'}
});
const ENV_RUNTIME_SETTINGS = Object.freeze({
  requestBodyLimitMb:'MAX_REQUEST_BODY_MB', sseBufferLimitMb:'MAX_SSE_BUFFER_MB',
  upstreamTimeoutSeconds:'UPSTREAM_TIMEOUT_SECONDS', activeLogLines:'MAX_LOG_LINES', balancePollSeconds:'BALANCE_POLL_SECONDS',
  tokenGuardEnabled:'TOKEN_GUARD_ENABLED', tokenGuardWindowMinutes:'TOKEN_GUARD_WINDOW_MINUTES',
  tokenGuardMaxRequests:'TOKEN_GUARD_MAX_REQUESTS', tokenGuardMaxUncachedTokens:'TOKEN_GUARD_MAX_UNCACHED_TOKENS',
  tokenGuardMaxBodyMb:'TOKEN_GUARD_MAX_BODY_MB', tokenGuardBlockMinutes:'TOKEN_GUARD_BLOCK_MINUTES',
  tokenGuardNotifyCooldownMinutes:'TOKEN_GUARD_NOTIFY_COOLDOWN_MINUTES'
});
const PORT = Number(process.env.PORT || 8787);
const ROOT = __dirname;
const DATA_DIR = path.resolve(process.env.TOKEN_USAGE_DATA_DIR || path.join(ROOT, 'data'));
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const LOG_FILE = path.join(DATA_DIR, 'usage.jsonl');
const PROJECT_ROOT = path.resolve(process.env.TOKEN_USAGE_PROJECT_ROOT || path.resolve(ROOT, '..'));
const ARCHIVE_FILE = path.resolve(process.env.TOKEN_USAGE_ARCHIVE_FILE || path.join(PROJECT_ROOT, 'Token用量历史保险库.jsonl'));
const PID_FILE = path.join(DATA_DIR, 'token-usage-center.pid');
const BALANCE_CACHE_FILE = path.join(DATA_DIR, 'balance-cache.json');
const TOKEN_GUARD_FILE = path.join(DATA_DIR, 'token-guard.json');
const DASHBOARD_FILE = path.resolve(process.env.TOKEN_USAGE_DASHBOARD || path.join(ROOT, 'dashboard.html'));
// --- LAN sync (multi-device statistics; OFF by default; 8787 is never exposed) ---
const SYNC_DEFAULT = Object.freeze({ listen:false, host:'0.0.0.0', port:8788, targetUrl:'', token:'', deviceName:'', intervalSeconds:30, batchSize:500, retrySeconds:60, maxQueuedRecords:100000 });
const SYNC_STATE_FILE = path.join(DATA_DIR, 'sync-state.json');
const SYNC_OUTBOX_FILE = path.join(DATA_DIR, 'sync-outbox.jsonl');
const SYNC_ARCHIVE_FILE = path.join(DATA_DIR, 'sync-archive.jsonl');
const SYNC_BATCH_LIMIT = 5000;
const SYNC_PULL_LIMIT = 2000;
const SYNC_RATE_LIMIT_PER_MIN = 60;
const SYNC_DEDUP_WINDOW = 1000000;
function syncConfig(config = loadConfig()) {
  const raw = (config && config.sync) || {};
  const num = (v, d, min, max) => { const n = Number(v); return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : d; };
  return {
    listen: Boolean(raw.listen),
    host: typeof raw.host === 'string' && /^[0-9a-fA-F:.]+$|127\.0\.0\.1|0\.0\.0\.0/.test(raw.host) && raw.host ? raw.host : SYNC_DEFAULT.host,
    port: num(raw.port, SYNC_DEFAULT.port, 1, 65535),
    targetUrl: String(raw.targetUrl || ''),
    token: String(raw.token || ''),
    deviceName: String(raw.deviceName || '').slice(0, 64),
    intervalSeconds: num(raw.intervalSeconds, SYNC_DEFAULT.intervalSeconds, 5, 86400),
    batchSize: num(raw.batchSize, SYNC_DEFAULT.batchSize, 1, SYNC_BATCH_LIMIT),
    retrySeconds: num(raw.retrySeconds, SYNC_DEFAULT.retrySeconds, 5, 86400),
    maxQueuedRecords: num(raw.maxQueuedRecords, SYNC_DEFAULT.maxQueuedRecords, 1000, 2000000)
  };
}
function publicSyncConfig(config = loadConfig()) {
  const s = syncConfig(config);
  return { listen:s.listen, host:s.host, port:s.port, targetUrl:s.targetUrl, tokenSet:Boolean(s.token), deviceName:s.deviceName, intervalSeconds:s.intervalSeconds, batchSize:s.batchSize, retrySeconds:s.retrySeconds, maxQueuedRecords:s.maxQueuedRecords };
}
function saveSyncConfig(patch) {
  const config = loadConfig();
  const next = { ...syncConfig(config), ...patch };
  if (patch.port !== undefined) next.port = Number(patch.port) || SYNC_DEFAULT.port;
  next.intervalSeconds = Number(next.intervalSeconds) || SYNC_DEFAULT.intervalSeconds;
  next.batchSize = Number(next.batchSize) || SYNC_DEFAULT.batchSize;
  next.retrySeconds = Number(next.retrySeconds) || SYNC_DEFAULT.retrySeconds;
  next.maxQueuedRecords = Number(next.maxQueuedRecords) || SYNC_DEFAULT.maxQueuedRecords;
  config.sync = next;
  saveConfig(config);
  return publicSyncConfig(config);
}
function devices(config = loadConfig()) { if (!Array.isArray(config.devices)) config.devices = []; return config.devices; }
function findDeviceById(config, deviceId) { return devices(config).find(d => d.id === deviceId) || null; }
function deviceTokenHash(token) { return crypto.createHash('sha256').update(String(token)).digest('hex'); }
function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a)); const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}
function allocateDeviceToken() { return crypto.randomBytes(32).toString('base64url'); }
function createDevice(name) {
  const config = loadConfig();
  const list = devices(config);
  const maxId = list.reduce((m, d) => Math.max(m, Number(d.id) || 0), 0);
  const id = String(maxId + 1);
  const token = allocateDeviceToken();
  const entry = { id, name: cleanName(name, '设备名称', 64), syncTokenHash: deviceTokenHash(token), createdAt: now(), updatedAt: now(), lastSeenAt: null };
  list.push(entry);
  config.devices = list;
  saveConfig(config);
  return { device: { id: entry.id, name: entry.name, createdAt: entry.createdAt, updatedAt: entry.updatedAt, lastSeenAt: entry.lastSeenAt }, token };
}
function updateDevice(deviceId, patch) {
  const config = loadConfig();
  const device = findDeviceById(config, deviceId);
  if (!device) return null;
  if (patch.name !== undefined) device.name = cleanName(patch.name, '设备名称', 64);
  if (patch.rotateToken === true) {
    const token = allocateDeviceToken();
    device.syncTokenHash = deviceTokenHash(token);
    device.updatedAt = now();
    saveConfig(config);
    return { device: device, token };
  }
  device.updatedAt = now();
  saveConfig(config);
  return { device, token: null };
}
function deleteDevice(deviceId) {
  const config = loadConfig();
  const list = devices(config);
  const index = list.findIndex(d => d.id === deviceId);
  if (index < 0) return false;
  list.splice(index, 1);
  config.devices = list;
  saveConfig(config);
  return true;
}
function publicDevice(d) { return { id: d.id, name: d.name, createdAt: d.createdAt, updatedAt: d.updatedAt, lastSeenAt: d.lastSeenAt || null }; }
// Device identity resolution: token -> device (never trusts a claimed deviceId from the body).
function deviceFromSyncToken(token) {
  if (!token) return null;
  const hash = deviceTokenHash(token);
  for (const d of devices()) if (timingSafeEqualStr(d.syncTokenHash, hash)) return d;
  return null;
}
let logWriteQueue = Promise.resolve();
let tokenGuardLoaded = false;
let tokenGuardAlerts = [];
const tokenGuardEvents = new Map();
const tokenGuardBlocks = new Map();
const tokenGuardNotifyAt = new Map();
const HOP_BY_HOP = new Set(['connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailer','transfer-encoding','upgrade','host']);
const INTERNAL_HEADERS = new Set(['x-token-ledger-source','x-token-ledger-page','x-client-name','x-app-name','origin','referer']);
const WORKER_READY_TIMEOUT_MS = 15000;
const WORKER_DRAIN_MIN_MS = 30000;
const WORKER_DRAIN_MAX_MS = 2 * 60 * 60 * 1000;
fs.mkdirSync(DATA_DIR, { recursive: true });

let workerDraining = false;
const expectedWorkerExits = new Set();
let controlStatus = {
  mode:cluster.isPrimary ? 'supervised' : (cluster.isWorker ? 'worker' : 'standalone'),
  phase:'ready',
  generation:Number(process.env.TOKEN_USAGE_GENERATION) || 0,
  workerPid:process.pid,
  supervisorPid:cluster.isPrimary ? process.pid : process.ppid,
  reloading:false,
  drainingGenerations:[],
  lastReloadAt:null,
  lastReloadError:null
};

function now() { return new Date().toISOString(); }
function number(v) { if (v === undefined || v === null || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; }
function runtimeSettingsFrom(config) {
  const saved = config && config.runtimeSettings && typeof config.runtimeSettings === 'object' ? config.runtimeSettings : {};
  const settings = {};
  for (const [key, rule] of Object.entries(RUNTIME_SETTING_RULES)) {
    const envName = ENV_RUNTIME_SETTINGS[key];
    const envValue = envName ? number(process.env[envName]) : null;
    const candidate = envValue !== null ? envValue : number(saved[key]);
    settings[key] = candidate !== null && candidate >= rule.min && candidate <= rule.max ? Math.round(candidate * 100) / 100 : DEFAULT_RUNTIME_SETTINGS[key];
  }
  return settings;
}
function publicRuntimeSettings(config = loadConfig()) {
  const settings = runtimeSettingsFrom(config);
  return {
    ...settings,
    host:HOST,
    port:PORT,
    editable: Object.fromEntries(Object.keys(RUNTIME_SETTING_RULES).map(key => [key, !ENV_RUNTIME_SETTINGS[key] || !process.env[ENV_RUNTIME_SETTINGS[key]]])),
    bounds: Object.fromEntries(Object.entries(RUNTIME_SETTING_RULES).map(([key, rule]) => [key, {min:rule.min,max:rule.max,label:rule.label}]))
  };
}
function updateRuntimeSettings(input) {
  if (!input || typeof input !== 'object') throw new Error('运行设置格式无效');
  const config = loadConfig();
  const next = runtimeSettingsFrom(config);
  for (const [key, rule] of Object.entries(RUNTIME_SETTING_RULES)) {
    if (input[key] === undefined) continue;
    if (process.env[ENV_RUNTIME_SETTINGS[key]]) throw new Error(`${rule.label}已由环境变量接管，不能在页面修改`);
    const value = number(input[key]);
    if (value === null || value < rule.min || value > rule.max) throw new Error(`${rule.label}必须在 ${rule.min}–${rule.max} 范围内`);
    next[key] = Math.round(value * 100) / 100;
  }
  config.runtimeSettings = next;
  config.version = Math.max(Number(config.version) || 0, 6);
  saveConfig(config);
  if (Number(next.tokenGuardEnabled) === 0) clearTokenGuardBlocks('disabled');
  return publicRuntimeSettings(config);
}
function runtimeSettingNumber(key) { return runtimeSettingsFrom(loadConfig())[key]; }
function runtimeSettingBytes(key) { return runtimeSettingNumber(key) * 1024 * 1024; }

function valueAt(o, p) { return p.split('.').reduce((v,k) => v == null ? undefined : v[k], o); }
function pickNumber(o, paths) { for (const p of paths) { const n = number(valueAt(o,p)); if (n !== null) return n; } return null; }
function id(value) { return typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,47}$/i.test(value); }
function cleanName(value, label, max = 100) { if (typeof value !== 'string' || !(value = value.trim()) || value.length > max) throw new Error(`${label}无效`); return value; }
function safeUrl(value) { const raw = cleanName(value, '上游地址', 500).replace(/\/$/, ''); const u = new URL(raw); if (!['https:','http:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) throw new Error('上游地址必须是干净的 http(s) Base URL'); return raw; }
function sha12(value) { return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 12); }
function jsonParse(raw, label='JSON') { try { return JSON.parse(raw); } catch { throw new Error(`${label}格式无效`); } }
function stripHeaders(headers) { const out = {}; for (const [k,v] of Object.entries(headers || {})) if (!HOP_BY_HOP.has(k.toLowerCase()) && !INTERNAL_HEADERS.has(k.toLowerCase()) && v !== undefined) out[k] = v; return out; }
function isSse(headers) { return String(headers['content-type'] || '').toLowerCase().includes('text/event-stream'); }
function sendJson(res, status, body, extraHeaders = {}) { res.writeHead(status, {'content-type':'application/json; charset=utf-8','cache-control':'no-store',...extraHeaders}); res.end(JSON.stringify(body)); }

// --- Balance adapters (read-only, server-side only; keys never leave this process) ---
const BALANCE_REFRESH_COOLDOWN_MS = 15 * 1000;
let balanceCache = null;
let balanceFetchPromise = null;
let lastManualRefreshAt = 0;
let providerBackoff = {};
function loadBalanceCache() {
  try {
    if (!fs.existsSync(BALANCE_CACHE_FILE)) return;
    const parsed = JSON.parse(fs.readFileSync(BALANCE_CACHE_FILE, 'utf8'));
    if (parsed && Array.isArray(parsed.items) && Number(parsed.generatedAt)) balanceCache = { generatedAt: parsed.generatedAt, items: parsed.items };
  } catch (e) { console.error('[balance cache]', e.message); }
}
function saveBalanceCache() {
  try { fs.writeFileSync(BALANCE_CACHE_FILE, JSON.stringify({ generatedAt: balanceCache.generatedAt, items: balanceCache.items }, null, 2), { encoding: 'utf8', mode: 0o600 }); } catch (e) { console.error('[balance cache]', e.message); }
}

function balanceJsonFetch(baseUrl, path, token, timeoutMs = 10000, extraHeaders = {}) {
  return new Promise((resolve) => {
    let target;
    try { target = new URL(String(baseUrl||'').replace(/\/$/, '') + path); }
    catch { return resolve({ error: 'INVALID_URL' }); }
    const transport = target.protocol === 'https:' ? https : http;
    const req = transport.request({
      hostname: target.hostname,
      port: target.port || undefined,
      path: target.pathname + target.search,
      method: 'GET',
      headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), accept: 'application/json', 'user-agent': 'token-usage-proxy/1.0', ...extraHeaders }
    }, (res) => {
      let body = '';
      res.on('data', (c) => { if (body.length < 1_000_000) body += c; });
      res.on('end', () => { let data = null; try { data = JSON.parse(body); } catch {} resolve({ status: res.statusCode, data, retryAfter: Number(res.headers['retry-after']) || null }); });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('TIMEOUT')));
    req.on('error', (e) => resolve({ error: e.code || e.message }));
    req.end();
  });
}
function balanceErrorReason(err) {
  const code = String((err && (err.code || err.error)) || '').toUpperCase();
  if (code.includes('TIMEOUT')) return '查询超时';
  if (code.includes('ECONNREFUSED')) return '连接被拒绝';
  if (code.includes('ENOTFOUND') || code.includes('EAI_AGAIN')) return '域名解析失败';
  if (code.includes('INVALID_URL')) return '上游地址无效';
  if (code.includes('CERT')) return '证书验证失败';
  return '查询失败';
}
function balanceAuthReason(status) { return status === 401 || status === 403 ? '鉴权失败' : '上游拒绝访问'; }
function deepSeekBalance(provider, token) {
  return balanceJsonFetch(provider.upstreamBaseUrl, '/user/balance', token).then(r => {
    if (r.status === 429) return { status: 'unavailable', reason: '上游限流', retryAfterSeconds: r.retryAfter || 60 };
    if (r.error || !r.data) return { status: 'unavailable', reason: balanceErrorReason(r) };
    if (r.status !== 200) return { status: 'unavailable', reason: balanceAuthReason(r.status) };
    const infos = Array.isArray(r.data.balance_infos) ? r.data.balance_infos : [];
    const first = infos[0] || {};
    const amount = number(first.total_balance);
    if (amount === null) return { status: 'unavailable', reason: '响应缺少余额字段' };
    const parts = [];
    const granted = number(first.granted_balance), topped = number(first.topped_up_balance);
    if (granted !== null && topped !== null) parts.push(`赠送 ${granted.toFixed(2)} · 充值 ${topped.toFixed(2)}`);
    return { status: 'ok', kind: 'money', amount, currency: first.currency || 'CNY', label: '账户余额', secondary: parts.join(' · '), queriedAt: now() };
  });
}
function newApiTokenBalance(provider, token) {
  return balanceJsonFetch(provider.upstreamBaseUrl, '/api/usage/token/', token).then(r => {
    if (r.status === 429) return { status: 'unavailable', reason: '上游限流', retryAfterSeconds: r.retryAfter || 60 };
    if (r.error || !r.data) return { status: 'unavailable', reason: balanceErrorReason(r) };
    if (r.status !== 200) return { status: 'unavailable', reason: balanceAuthReason(r.status) };
    const d = (r.data.data && typeof r.data.data === 'object') ? r.data.data : {};
    if (d.unlimited_quota === true) {
      const used = number(d.total_used), available = number(d.total_available);
      const parts = [];
      if (used !== null) parts.push(`已用 ${Math.round(used).toLocaleString('en-US')}`);
      return {
        status: 'ok', kind: 'unlimited', amount: available,
        label: available !== null && available < 0 ? '可用额度' : '不限额（令牌不受限）',
        note: '不限额（令牌不受限）',
        secondary: parts.join(' · ') || '无限额度',
        queriedAt: now()
      };
    }
    const available = number(d.total_available);
    if (available === null) return { status: 'unavailable', reason: '响应缺少额度字段' };
    const used = number(d.total_used), granted = number(d.total_granted), parts = [];
    if (used !== null) parts.push(`已用 ${Math.round(used).toLocaleString('en-US')}`);
    if (granted !== null) parts.push(`总额 ${Math.round(granted).toLocaleString('en-US')}`);
    return { status: 'ok', kind: 'quota', amount: available, label: '剩余额度', secondary: parts.join(' · ') || 'Quota', queriedAt: now() };
  });
}
function newApiSessionBalance(provider) {
  let session;
  try { session = decryptSecret(provider.sessionEncrypted); } catch { return Promise.resolve(null); }
  if (!session) return Promise.resolve(null);
  const parse = (r) => {
    if (r.error || !r.data) return { status: 'unavailable', reason: balanceErrorReason(r), sessionFailed: true };
    if (r.status === 401 || r.status === 403) return { status: 'unavailable', reason: '会话已失效，请重新登录后更新', sessionFailed: true };
    if (r.status !== 200) return { status: 'unavailable', reason: balanceAuthReason(r.status), sessionFailed: true };
    const d = (r.data.data && typeof r.data.data === 'object') ? r.data.data : {};
    const balance = number(d.balance);
    const quota = number(d.quota), usedQuota = number(d.used_quota);
    if (balance !== null) {
      const parts = [];
      if (quota !== null) parts.push(`内部额度 ${Math.round(quota).toLocaleString('en-US')}`);
      return { status: 'ok', kind: 'money', amount: balance, currency: 'CNY', label: '账户余额', note: '登录态读取', secondary: parts.join(' · '), queriedAt: now() };
    }
    if (quota !== null) {
      const parts = [];
      if (usedQuota !== null) parts.push(`已用 ${Math.round(usedQuota).toLocaleString('en-US')}`);
      return { status: 'ok', kind: 'quota', amount: quota, label: '内部额度（登录态）', note: '站点未返回人民币余额字段', secondary: parts.join(' · '), queriedAt: now() };
    }
    return { status: 'unavailable', reason: '响应缺少余额/额度字段', sessionFailed: true };
  };
  const base = provider.upstreamBaseUrl;
  return balanceJsonFetch(base, '/api/user/self', '', 10000, { authorization: 'Bearer ' + session }).then(r1 => {
    const res1 = parse(r1);
    if (res1.status === 'ok' || !res1.sessionFailed) return res1;
    return balanceJsonFetch(base, '/api/user/self', '', 10000, { cookie: 'session=' + encodeURIComponent(session) }).then(r2 => {
      const res2 = parse(r2);
      return res2.status === 'ok' ? res2 : res1;
    });
  });
}
function newApiBalance(provider, token) {
  if (provider.sessionEncrypted) {
    return newApiSessionBalance(provider).then(sb => {
      if (sb && sb.status === 'ok') return sb;
      return sb && sb.sessionFailed ? sb : newApiTokenBalance(provider, token);
    });
  }
  return newApiTokenBalance(provider, token);
}
function sub2ApiBalance(provider, token) {
  const path = '/v1/usage?days=30&timezone=Asia%2FShanghai';
  return balanceJsonFetch(provider.upstreamBaseUrl, path, token).then(r => {
    if (r.status === 429) return { status: 'unavailable', reason: '上游限流', retryAfterSeconds: r.retryAfter || 60 };
    if (r.error || !r.data) return { status: 'unavailable', reason: balanceErrorReason(r) };
    if (r.status !== 200) return { status: 'unavailable', reason: balanceAuthReason(r.status) };
    const d = r.data;
    if (d.mode === 'quota_limited' && d.quota && typeof d.quota === 'object') {
      const remaining = number(d.quota.remaining), limit = number(d.quota.limit), used = number(d.quota.used);
      if (remaining === null && limit === null) return { status: 'unavailable', reason: '响应缺少额度字段' };
      const parts = [];
      if (used !== null) parts.push(`已用 ${Math.round(used).toLocaleString('en-US')}`);
      if (limit !== null) parts.push(`上限 ${Math.round(limit).toLocaleString('en-US')}`);
      return { status: 'ok', kind: 'quota', amount: remaining ?? null, label: '剩余额度', secondary: parts.join(' · '), queriedAt: now() };
    }
    const balance = number(d.balance ?? d.remaining);
    if (balance === null) return { status: 'unavailable', reason: '响应缺少余额字段' };
    const unit = typeof d.unit === 'string' && d.unit ? d.unit.toUpperCase() : 'USD';
    const label = typeof d.planName === 'string' && d.planName ? d.planName : '钱包余额';
    const total = d.usage && typeof d.usage === 'object' ? d.usage.total : null;
    const secondary = total && number(total.requests) !== null ? `近 30 天 ${Math.round(number(total.requests))} 次请求` : '';
    return { status: 'ok', kind: 'money', amount: balance, currency: unit, label, secondary, queriedAt: now() };
  });
}
function balanceAdapterFor(provider) {
  let host = '';
  try { host = new URL(provider.upstreamBaseUrl || '').hostname; } catch {}
  if (host === 'api.deepseek.com' || host.endsWith('.deepseek.com')) return 'deepseek';
  if (provider.id === 'openai2') return 'sub2api';
  if (provider.id === 'openai' || /newapi/i.test(host)) return 'newapi';
  return 'auto';
}
async function fetchProviderBalance(provider) {
  if (!provider.defaultKeyEncrypted) return { status: 'unavailable', reason: '未配置默认 Key' };
  let token;
  try { token = decryptSecret(provider.defaultKeyEncrypted); } catch { return { status: 'unavailable', reason: '无法解密 Key' }; }
  const adapter = balanceAdapterFor(provider);
  if (adapter === 'deepseek') return deepSeekBalance(provider, token);
  if (adapter === 'newapi') return newApiBalance(provider, token);
  if (adapter === 'sub2api') return sub2ApiBalance(provider, token);
  const first = await newApiBalance(provider, token);
  if (first.status === 'ok') return first;
  const second = await sub2ApiBalance(provider, token);
  if (second.status === 'ok') return second;
  if (second.reason === '查询超时' && first.reason !== '查询超时') return first;
  if (first.reason === '查询超时' && second.reason !== '查询超时') return second;
  return first;
}
async function fetchAllBalances() {
  const list = providers();
  const prevItems = balanceCache ? balanceCache.items : [];
  const entries = await Promise.all(list.map(async (p) => {
    const prev = prevItems.find(i => i.providerId === p.id);
    const until = providerBackoff[p.id] || 0;
    if (Date.now() < until) {
      if (prev && prev.status === 'ok' && prev.amount !== undefined) {
        return { ...prev, backoff: true, stale: true, retryAfterSeconds: Math.ceil((until - Date.now()) / 1000), reason: '上游限流退避中' };
      }
      return { providerId: p.id, providerName: p.name, adapter: balanceAdapterFor(p), status: 'unavailable', reason: '上游限流退避中', backoff: true, retryAfterSeconds: Math.ceil((until - Date.now()) / 1000) };
    }
    const entry = await fetchProviderBalance(p).catch(e => ({ status: 'unavailable', reason: balanceErrorReason({ error: e.message }) }));
    if (entry.retryAfterSeconds) providerBackoff[p.id] = Date.now() + entry.retryAfterSeconds * 1000;
    if (entry.status !== 'ok') {
      if (prev && prev.status === 'ok' && prev.amount !== undefined) {
        return { ...prev, stale: true, reason: entry.reason, retryAfterSeconds: entry.retryAfterSeconds || prev.retryAfterSeconds };
      }
      return { providerId: p.id, providerName: p.name, adapter: balanceAdapterFor(p), ...entry };
    }
    return { providerId: p.id, providerName: p.name, adapter: balanceAdapterFor(p), ...entry };
  }));
  return entries;
}
function balanceSnapshot() { const ttlMs = runtimeSettingNumber('balancePollSeconds') * 1000; return balanceCache && Date.now() - balanceCache.generatedAt < ttlMs ? balanceCache : null; }
function refreshBalances(force = false) {
  if (balanceFetchPromise) return balanceFetchPromise;
  if (!force) { const snap = balanceSnapshot(); if (snap) return Promise.resolve(snap); }
  balanceFetchPromise = fetchAllBalances().then(items => { balanceCache = { generatedAt: Date.now(), items }; saveBalanceCache(); return balanceCache; }).finally(() => { balanceFetchPromise = null; });
  return balanceFetchPromise;
}
function publicBalanceSnapshot(snap) { return { generatedAt: new Date(snap.generatedAt).toISOString(), cacheAgeMs: Date.now() - snap.generatedAt, items: snap.items }; }
// Unfiltered /api/stats is polled by the tray monitor every few seconds; cache
// the assembled payload briefly so the event loop is not blocked on repeated
// full-file aggregation. Repair is a startup/explicit action, not per-poll.
let statsCache = { expiresAt: 0, payload: null };
function requestBody(req, max = runtimeSettingBytes('requestBodyLimitMb')) { return new Promise((resolve,reject) => { const chunks=[]; let size=0, settled=false, tooLarge=false; const fail=(error)=>{if(!settled){settled=true;reject(error);}}; req.on('data',c=>{if(tooLarge)return; size+=c.length; if(size>max) { tooLarge=true; req.resume(); fail(Object.assign(new Error(`请求体超过 ${Math.floor(max/1024/1024)}MB 限制`),{statusCode:413,code:'REQUEST_BODY_TOO_LARGE'})); } else chunks.push(c);}); req.on('end',()=>{if(!settled){settled=true;resolve(Buffer.concat(chunks));}}); req.on('error',fail); }); }

// --- Secret storage adapter (cross-platform). v1 = Windows DPAPI (legacy format,
// still used on win32). v2 = tagged JSON: {v:2, store:'keychain'|'plain', ...}.
// On non-win32, v1 DPAPI ciphertext cannot be decrypted (different machine/user) -
// we fail loudly instead of silently downgrading to plaintext.
const DPAPI_PROTECT = "Add-Type -AssemblyName System.Security;$s=[Console]::In.ReadToEnd();$b=[Text.Encoding]::UTF8.GetBytes($s);$p=[Security.Cryptography.ProtectedData]::Protect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);[Convert]::ToBase64String($p)";
const DPAPI_UNPROTECT = "Add-Type -AssemblyName System.Security;$s=[Console]::In.ReadToEnd();$b=[Convert]::FromBase64String($s);$p=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);[Text.Encoding]::UTF8.GetString($p)";
const KEYCHAIN_SERVICE = 'token-usage-proxy';
function runPowerShell(script, input) {
  const exe = process.env.POWERSHELL_EXE || 'powershell.exe';
  const result = spawnSync(exe, ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-Command',script], { input, encoding:'utf8', windowsHide:true, timeout:15000 });
  if (result.error || result.status !== 0) throw new Error('Windows DPAPI不可用；为避免明文保存，默认 API Key 未保存。');
  return String(result.stdout || '').trim();
}
function runSecurity(args) {
  const result = spawnSync('/usr/bin/security', args, { encoding:'utf8', timeout:15000 });
  if (result.error || result.status !== 0) throw new Error('macOS Keychain 不可用（security CLI）：' + String(result.stderr || '') + (result.error ? result.error.message : ''));
  return String(result.stdout || '');
}
function keychainSave(secret) {
  // -U overwrites; account is a fixed default so a single gateway key per user.
  runSecurity(['add-generic-password','-a','default','-s',KEYCHAIN_SERVICE,'-w',String(secret),'-U']);
  return JSON.stringify({ v:2, store:'keychain', account:'default', service:KEYCHAIN_SERVICE });
}
function keychainLoad(cipher) {
  try { return runSecurity(['find-generic-password','-a','default','-s',KEYCHAIN_SERVICE,'-w']).replace(/\r?\n$/, ''); }
  catch (e) { throw new Error('macOS Keychain 读取失败，请重新保存 API Key：' + e.message); }
}
function encryptSecret(secret) {
  if (!secret) return null;
  if (process.platform === 'darwin') return keychainSave(secret);
  if (process.platform !== 'win32') {
    // Linux/other: best-effort local file 0600 (config.json is already 0600), explicit label.
    console.warn('[secret-store] 非 Windows/macOS 平台：密钥将以可读格式保存在本机配置文件中（0o600），请自行评估风险。');
    return JSON.stringify({ v:2, store:'plain', data: Buffer.from(String(secret),'utf8').toString('base64') });
  }
  return runPowerShell(DPAPI_PROTECT, secret);
}
function decryptSecret(cipher) {
  if (!cipher) return null;
  if (String(cipher).startsWith('{')) {
    let parsed = null; try { parsed = JSON.parse(cipher); } catch {}
    if (parsed && parsed.v === 2) {
      if (parsed.store === 'keychain') return keychainLoad(cipher);
      if (parsed.store === 'plain') return Buffer.from(String(parsed.data || ''),'base64').toString('utf8');
      throw new Error('未知的密钥存储格式：' + cipher.slice(0, 40));
    }
  }
  if (process.platform !== 'win32') {
    throw new Error('检测到 Windows DPAPI 密文（v1），仅能在原电脑/用户下解密；请在当前平台重新保存 API Key。');
  }
  return runPowerShell(DPAPI_UNPROTECT, cipher);
}

function initialConfig() { return { version: 6, defaultSource: '', runtimeSettings:{...DEFAULT_RUNTIME_SETTINGS}, sourceRoutes: [], providers: [{ id:'deepseek', name:'DeepSeek 官方', upstreamBaseUrl:'https://api.deepseek.com', defaultKeyEncrypted:null, createdAt:now(), updatedAt:now() }] }; }
// Config is re-read from disk only when the file changes; this avoids repeated
// readFileSync on every stats poll (dashboard polls every few seconds).
let configCache = null;
function loadConfig() {
  if (!fs.existsSync(CONFIG_FILE)) { const c=initialConfig(); saveConfig(c); return c; }
  try {
    let st=null; try { st=fs.statSync(CONFIG_FILE); } catch {}
    if (configCache && st && configCache.mtimeMs===st.mtimeMs && configCache.size===st.size) return configCache.config;
    const c=jsonParse(fs.readFileSync(CONFIG_FILE,'utf8'),'配置');
    if (!Array.isArray(c.providers)) throw new Error();
    if (!Array.isArray(c.sourceRoutes)) c.sourceRoutes=[];
    if (typeof c.defaultSource !== 'string') c.defaultSource='';
    let migrated=false;
    for(const route of c.sourceRoutes){if(!route.providerId&&c.providers.some(p=>p.id===route.id)){route.providerId=route.id;migrated=true;}}
    const normalized=runtimeSettingsFrom(c);
    if (JSON.stringify(c.runtimeSettings||{}) !== JSON.stringify(normalized)) { c.runtimeSettings=normalized; migrated=true; }
    if (c.version < 6) {c.version=6;migrated=true;}
    configCache = { mtimeMs: st?st.mtimeMs:0, size: st?st.size:0, config: c };
    if(migrated)saveConfig(c);
    return c;
  } catch { throw new Error(`配置文件损坏：${CONFIG_FILE}`); }
}
function saveConfig(config) {
  const temp = CONFIG_FILE + '.tmp';
  const data = JSON.stringify(config,null,2);
  fs.writeFileSync(temp, data, {mode:0o600});
  let lastErr = null;
  for (let i = 0; i < 3; i++) {
    try { fs.renameSync(temp, CONFIG_FILE); return; }
    catch (e) { lastErr = e; if (i < 2) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80); }
  }
  try { fs.writeFileSync(CONFIG_FILE, data, {mode:0o600}); try { fs.unlinkSync(temp); } catch {} return; }
  catch (e) { throw lastErr || e; }
}
function publicProvider(p) { return { id:p.id, name:p.name, upstreamBaseUrl:p.upstreamBaseUrl, stripV1Prefix:Boolean(p.stripV1Prefix), hasDefaultKey:Boolean(p.defaultKeyEncrypted), hasSession:Boolean(p.sessionEncrypted), createdAt:p.createdAt, updatedAt:p.updatedAt, localBaseUrl:`http://${HOST}:${PORT}/proxy/${p.id}/v1` }; }
function providers() { return loadConfig().providers; }
function findProvider(providerId) { return providers().find(p=>p.id===providerId) || null; }
function sourceRoutes() { return loadConfig().sourceRoutes || []; }
function publicSourceRoute(route) { const provider=providers().find(p=>p.id===route.providerId); return { id:route.id, name:route.name, providerId:route.providerId||'', providerName:provider?.name||'未绑定 API', providerUpstreamUrl:provider?.upstreamBaseUrl||'', createdAt:route.createdAt, updatedAt:route.updatedAt, localBaseUrl:provider?`http://${HOST}:${PORT}/route/${route.id}/v1`:null, legacyProviderUrls:provider?[{providerId:provider.id,providerName:provider.name,localBaseUrl:`http://${HOST}:${PORT}/proxy/${provider.id}/source/${route.id}/v1` }]:[] }; }
function findSourceRoute(routeId) { return sourceRoutes().find(route=>route.id===routeId) || null; }

function normalizeSource(value) { return typeof value === 'string' ? value.trim().slice(0,100) : ''; }
function normalizePage(value) { if (typeof value !== 'string' || !value.trim()) return ''; const raw=value.trim().slice(0,500); try { const u=new URL(raw); if (!['http:','https:'].includes(u.protocol)) return ''; return `${u.origin}${u.pathname}`.slice(0,320); } catch { return raw.replace(/[?#].*$/,'').slice(0,320); } }
function detectPage(headers) { const explicit=normalizePage(headers['x-token-ledger-page']); if (explicit) return {name:explicit,mode:'explicit'}; const referer=normalizePage(headers.referer || headers.referrer); if (referer) return {name:referer,mode:'referer'}; const origin=normalizePage(headers.origin); if (origin) return {name:origin,mode:'origin'}; return {name:'（无页面来源）',mode:'none'}; }
function detectSource(headers, defaultSource = '', routeName = '') {
  const explicit = normalizeSource(headers['x-token-ledger-source']);
  if (explicit) return { name:explicit, mode:'explicit' };
  if (routeName) return { name:normalizeSource(routeName), mode:'route' };
  const userAgent = String(headers['user-agent'] || '').toLowerCase();
  const xClient = String(headers['x-client-name'] || headers['x-app-name'] || '').toLowerCase();
  const signature = `${userAgent} ${xClient}`;
  const patterns = [
    [/openai-python|openai\/python|python-httpx|python-requests|aiohttp/, 'Python SDK'],
    [/openai-node|openai\/node|node-fetch|undici/, 'Node.js SDK'],
    [/cursor/, 'Cursor'], [/windsurf|codeium/, 'Windsurf'], [/continue\.dev|continue/, 'Continue'],
    [/cline/, 'Cline'], [/roo.?code/, 'Roo Code'], [/postman/, 'Postman'], [/insomnia/, 'Insomnia'],
    [/curl\//, 'curl'], [/powershell|invoke-webrequest/, 'PowerShell'], [/chrome|edg\//, 'Browser'],
  ];
  for (const [pattern,name] of patterns) if (pattern.test(signature)) return { name, mode:'detected' };
  const configured = normalizeSource(defaultSource);
  return configured ? { name:configured, mode:'default' } : { name:'未标记应用', mode:'unmarked' };
}

// --- Per-source Token guard. No prompt, response body, API key or cookie is persisted. ---
function tokenGuardSettings() {
  const settings = runtimeSettingsFrom(loadConfig());
  return {
    enabled:Number(settings.tokenGuardEnabled) !== 0,
    windowMinutes:settings.tokenGuardWindowMinutes,
    maxRequests:settings.tokenGuardMaxRequests,
    maxUncachedTokens:settings.tokenGuardMaxUncachedTokens,
    maxBodyBytes:settings.tokenGuardMaxBodyMb * 1024 * 1024,
    maxBodyMb:settings.tokenGuardMaxBodyMb,
    blockMinutes:settings.tokenGuardBlockMinutes,
    notifyCooldownMinutes:settings.tokenGuardNotifyCooldownMinutes
  };
}
function tokenGuardUncachedTokens(usage) {
  if (!usage) return null;
  const input = number(usage.inputTokens);
  const fallbackTotal = number(usage.totalTokens);
  if (input === null && fallbackTotal === null) return null;
  const miss = number(usage.cacheMissTokens);
  return Math.max(0, miss === null ? (input ?? fallbackTotal ?? 0) : miss);
}
function loadTokenGuardState() {
  if (tokenGuardLoaded) return;
  tokenGuardLoaded = true;
  try {
    if (!fs.existsSync(TOKEN_GUARD_FILE)) return;
    const parsed = jsonParse(fs.readFileSync(TOKEN_GUARD_FILE, 'utf8'), 'Token 熔断状态');
    tokenGuardAlerts = Array.isArray(parsed.alerts) ? parsed.alerts.filter(alert => alert && typeof alert.id === 'string' && typeof alert.source === 'string').slice(-100) : [];
    for (const block of Array.isArray(parsed.blocks) ? parsed.blocks : []) {
      if (block && typeof block.source === 'string' && Number.isFinite(Date.parse(block.blockedUntil))) tokenGuardBlocks.set(block.source, block);
    }
    for (const alert of tokenGuardAlerts) {
      const notifiedAt = Date.parse(alert.notificationSentAt || '');
      if (Number.isFinite(notifiedAt)) tokenGuardNotifyAt.set(alert.source, Math.max(notifiedAt, tokenGuardNotifyAt.get(alert.source) || 0));
    }
    pruneTokenGuardBlocks(true);
  } catch (e) { console.error('[token guard state]', e.message); }
}
function saveTokenGuardState() {
  const payload = { version:1, updatedAt:now(), blocks:[...tokenGuardBlocks.values()], alerts:tokenGuardAlerts.slice(-100) };
  const temp = TOKEN_GUARD_FILE + '.tmp';
  const data = JSON.stringify(payload, null, 2);
  try {
    fs.writeFileSync(temp, data, { encoding:'utf8', mode:0o600 });
    try { fs.renameSync(temp, TOKEN_GUARD_FILE); }
    catch { fs.writeFileSync(TOKEN_GUARD_FILE, data, { encoding:'utf8', mode:0o600 }); try { fs.unlinkSync(temp); } catch {} }
  } catch (e) {
    try { fs.unlinkSync(temp); } catch {}
    console.error('[token guard state]', e.message);
  }
}
function pruneTokenGuardBlocks(persist = true) {
  const timestamp = Date.now();
  let changed = false;
  for (const [source, block] of tokenGuardBlocks) {
    if (Date.parse(block.blockedUntil) > timestamp) continue;
    tokenGuardBlocks.delete(source);
    tokenGuardEvents.delete(source);
    const alert = tokenGuardAlerts.find(item => item.id === block.alertId);
    if (alert && !alert.resolvedAt) { alert.resolvedAt=now(); alert.resolution='expired'; }
    changed = true;
  }
  if (changed && persist) saveTokenGuardState();
}
function tokenGuardMessage(reason, metrics, settings) {
  if (reason === 'request_body') return `单次请求体 ${(Number(metrics.requestBodyBytes || 0) / 1024 / 1024).toFixed(2)} MB，超过 ${settings.maxBodyMb} MB`;
  if (reason === 'request_rate') return `${settings.windowMinutes} 分钟内请求达到 ${metrics.requests} 次`;
  return `${settings.windowMinutes} 分钟内未缓存或缓存状态未知的输入达到 ${Math.round(metrics.uncachedTokens || 0).toLocaleString('zh-CN')} Token`;
}
function powershellLiteral(value) { return `'${String(value).replace(/'/g, "''")}'`; }
function notifyWindowsTokenGuard(alert) {
  if (process.platform !== 'win32' || process.env.TOKEN_GUARD_SUPPRESS_WINDOWS_NOTIFICATION === '1') return false;
  const title = 'Proma Token 熔断';
  const until = new Date(alert.blockedUntil).toLocaleTimeString('zh-CN', { hour:'2-digit', minute:'2-digit', hour12:false });
  const text = `${alert.source} 已暂停至 ${until}。${alert.message}`.slice(0, 240);
  const script = `$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Windows.Forms;Add-Type -AssemblyName System.Drawing;$n=New-Object System.Windows.Forms.NotifyIcon;try{$n.Icon=[System.Drawing.SystemIcons]::Warning;$n.BalloonTipTitle=${powershellLiteral(title)};$n.BalloonTipText=${powershellLiteral(text)};$n.BalloonTipIcon=[System.Windows.Forms.ToolTipIcon]::Warning;$n.Visible=$true;$n.ShowBalloonTip(12000);Start-Sleep -Seconds 13}finally{$n.Dispose()}`;
  try {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const child = spawn(process.env.POWERSHELL_EXE || 'powershell.exe', ['-NoProfile','-STA','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand',encoded], { stdio:'ignore', windowsHide:true, detached:true });
    child.once('error', e => console.error('[token guard notify]', e.message));
    child.unref();
    return true;
  } catch (e) { console.error('[token guard notify]', e.message); return false; }
}
function activeTokenGuardBlock(source) {
  if (!tokenGuardSettings().enabled) return null;
  loadTokenGuardState();
  pruneTokenGuardBlocks();
  return tokenGuardBlocks.get(normalizeSource(source) || '未标记应用') || null;
}
function triggerTokenGuard(source, reason, metrics = {}) {
  const settings = tokenGuardSettings();
  if (!settings.enabled) return null;
  source = normalizeSource(source) || '未标记应用';
  const existing = activeTokenGuardBlock(source);
  if (existing) return tokenGuardAlerts.find(alert => alert.id === existing.alertId) || existing;
  const timestamp = Date.now();
  const alert = {
    id:crypto.randomUUID(), at:new Date(timestamp).toISOString(), source, reason,
    message:tokenGuardMessage(reason, metrics, settings),
    blockedUntil:new Date(timestamp + settings.blockMinutes * 60000).toISOString(),
    metrics:{ requests:Number(metrics.requests) || 0, uncachedTokens:Number(metrics.uncachedTokens) || 0, requestBodyBytes:Number(metrics.requestBodyBytes) || 0, windowMinutes:settings.windowMinutes },
    acknowledgedAt:null, resolvedAt:null, notificationSentAt:null
  };
  tokenGuardAlerts.push(alert);
  tokenGuardBlocks.set(source, { source, alertId:alert.id, at:alert.at, blockedUntil:alert.blockedUntil, reason, message:alert.message, metrics:alert.metrics });
  const lastNotifyAt = tokenGuardNotifyAt.get(source) || 0;
  if (timestamp - lastNotifyAt >= settings.notifyCooldownMinutes * 60000 && notifyWindowsTokenGuard(alert)) {
    alert.notificationSentAt = new Date(timestamp).toISOString();
    tokenGuardNotifyAt.set(source, timestamp);
  }
  saveTokenGuardState();
  console.warn(`[token guard] ${source}: ${alert.message}; blocked until ${alert.blockedUntil}`);
  return alert;
}
function pruneTokenGuardEvents(source, timestamp = Date.now()) {
  const windowMs = tokenGuardSettings().windowMinutes * 60000;
  const cutoff = timestamp - windowMs;
  const entries = tokenGuardEvents.get(source) || [];
  const retained = entries.filter(event => Number(event.requestAt) >= cutoff || Number(event.tokenAt) >= cutoff);
  if (retained.length) tokenGuardEvents.set(source, retained); else tokenGuardEvents.delete(source);
  return retained;
}
function tokenGuardWindowMetrics(source, timestamp = Date.now()) {
  const cutoff = timestamp - tokenGuardSettings().windowMinutes * 60000;
  const events = pruneTokenGuardEvents(source, timestamp);
  return {
    requests:events.filter(event => Number(event.requestAt) >= cutoff).length,
    uncachedTokens:events.reduce((sum, event) => sum + (Number(event.tokenAt) >= cutoff ? Number(event.uncachedTokens) || 0 : 0), 0),
    requestBodyBytes:events.reduce((max, event) => Math.max(max, Number(event.requestBodyBytes) || 0), 0)
  };
}
function registerTokenGuardRequest(source, requestBodyBytes) {
  const settings = tokenGuardSettings();
  if (!settings.enabled) return { allowed:true, eventId:null };
  source = normalizeSource(source) || '未标记应用';
  const timestamp = Date.now();
  const event = { id:crypto.randomUUID(), requestAt:timestamp, requestBodyBytes:Number(requestBodyBytes) || 0, tokenAt:null, uncachedTokens:0 };
  const events = pruneTokenGuardEvents(source, timestamp);
  events.push(event);
  tokenGuardEvents.set(source, events);
  const metrics = tokenGuardWindowMetrics(source, timestamp);
  let reason = null;
  if (event.requestBodyBytes > settings.maxBodyBytes) reason = 'request_body';
  else if (metrics.requests >= settings.maxRequests) reason = 'request_rate';
  const alert = reason ? triggerTokenGuard(source, reason, metrics) : null;
  return { allowed:!alert, eventId:event.id, alert, metrics };
}
function applyTokenGuardUsage(source, eventId, usage) {
  const settings = tokenGuardSettings();
  if (!settings.enabled || !eventId) return null;
  const uncachedTokens = tokenGuardUncachedTokens(usage);
  if (uncachedTokens === null) return null;
  source = normalizeSource(source) || '未标记应用';
  const timestamp = Date.now();
  let events = pruneTokenGuardEvents(source, timestamp);
  let event = events.find(item => item.id === eventId);
  if (!event) { event={id:eventId,requestAt:0,requestBodyBytes:0,tokenAt:null,uncachedTokens:0}; events.push(event); tokenGuardEvents.set(source,events); }
  if (event.tokenAt) return null;
  event.tokenAt = timestamp;
  event.uncachedTokens = uncachedTokens;
  const metrics = tokenGuardWindowMetrics(source, timestamp);
  return metrics.uncachedTokens >= settings.maxUncachedTokens ? triggerTokenGuard(source, 'uncached_tokens', metrics) : null;
}
function acknowledgeTokenGuardAlert(alertId = '') {
  loadTokenGuardState();
  let updated = 0;
  for (const alert of tokenGuardAlerts) if (!alert.acknowledgedAt && (!alertId || alert.id === alertId)) { alert.acknowledgedAt=now(); updated++; }
  if (updated) saveTokenGuardState();
  return updated;
}
function unblockTokenGuardSource(source, resolution = 'manual') {
  loadTokenGuardState();
  source = normalizeSource(source);
  const block = tokenGuardBlocks.get(source);
  if (!block) return false;
  tokenGuardBlocks.delete(source);
  const alert = tokenGuardAlerts.find(item => item.id === block.alertId);
  if (alert && !alert.resolvedAt) { alert.resolvedAt=now(); alert.resolution=resolution; }
  tokenGuardEvents.delete(source);
  saveTokenGuardState();
  return true;
}
function clearTokenGuardBlocks(resolution = 'disabled') {
  loadTokenGuardState();
  let updated = 0;
  for (const source of [...tokenGuardBlocks.keys()]) if (unblockTokenGuardSource(source, resolution)) updated++;
  return updated;
}
function publicTokenGuardStatus() {
  const enabled = tokenGuardSettings().enabled;
  loadTokenGuardState();
  pruneTokenGuardBlocks();
  const alerts = tokenGuardAlerts.slice(-20).reverse();
  return {
    enabled,
    activeBlocks:enabled ? [...tokenGuardBlocks.values()].sort((a,b) => Date.parse(a.blockedUntil) - Date.parse(b.blockedUntil)) : [],
    alerts,
    unacknowledgedCount:alerts.filter(alert => !alert.acknowledgedAt).length
  };
}
function testWindowsTokenGuardNotification() {
  const timestamp = Date.now();
  return notifyWindowsTokenGuard({ source:'系统通知测试', blockedUntil:new Date(timestamp + 15 * 60000).toISOString(), message:'测试成功：实际熔断时会显示来源、原因和自动恢复时间。' });
}
function sendTokenGuardBlocked(req, res, block) {
  const retryAfterSeconds = Math.max(1, Math.ceil((Date.parse(block.blockedUntil) - Date.now()) / 1000));
  return sendJson(res, 429, {
    error:{ message:`Token 安全熔断已触发：${block.message}`, type:'token_guard_error', code:'TOKEN_GUARD_BLOCKED' },
    tokenGuard:{ source:block.source, reason:block.reason, blockedUntil:block.blockedUntil, retryAfterSeconds }
  }, { ...corsHeaders(req), 'retry-after':String(retryAfterSeconds), 'x-token-guard':'blocked' });
}
function updateDefaultSource(value) { const config=loadConfig(); config.defaultSource=normalizeSource(value); saveConfig(config); return config.defaultSource; }
function relabelUnmarkedRecords(source) {
  const label=normalizeSource(source); if (!label) throw new Error('请填写新的统一来源名称');
  synchronizeArchiveFromUsage();
  const records=readRecords(); let updated=0;
  for (const record of records) if (record.source==='未标记应用') { record.source=label; record.sourceMode='manual-relabel'; updated++; }
  if (updated) writeRecords(records);
  return { updated, source:label };
}
function isReplacementCorruption(value) { return typeof value === 'string' && value.includes('�'); }
function displayDimensionValue(value) { return isReplacementCorruption(value) ? '（乱码记录）' : (value || '(未标记)'); }
function displayPageValue(value) { return isReplacementCorruption(value) ? '（乱码页面）' : (value || '（无页面来源）'); }
function displayFieldValue(field,value) { return field === 'page' ? displayPageValue(value) : displayDimensionValue(value); }
function replaceDimensionValue(records, field, fromValue, toValue) {
  let updated=0; for (const record of records) if ((record[field] || '') === fromValue) { record[field]=toValue; updated++; }
  return updated;
}
function repairCorruptedDimensions() {
  const records=readRecords(); let updated=0;
  for (const record of records) {
    if (isReplacementCorruption(record.source)) { record.source='（乱码记录）'; record.sourceMode='encoding-repair'; updated++; }
    if (isReplacementCorruption(record.model)) { record.model='（乱码记录）'; updated++; }
    if (isReplacementCorruption(record.providerName)) { record.providerName='（乱码记录）'; updated++; }
  }
  if (updated) writeRecords(records);
  return updated;
}
function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const inputTokens = pickNumber(usage,['prompt_tokens','input_tokens','promptTokens']);
  const outputTokens = pickNumber(usage,['completion_tokens','output_tokens','completionTokens']);
  const upstreamTotal = pickNumber(usage,['total_tokens','totalTokens']);
  const cacheHitTokens = pickNumber(usage,['prompt_cache_hit_tokens','cache_hit_tokens','prompt_tokens_details.cached_tokens','input_tokens_details.cache_read_input_tokens','cache_read_input_tokens']);
  let cacheMissTokens = pickNumber(usage,['prompt_cache_miss_tokens','cache_miss_tokens','input_tokens_details.cache_creation_input_tokens','cache_creation_input_tokens']);
  if (cacheMissTokens === null && cacheHitTokens !== null && inputTokens !== null && inputTokens >= cacheHitTokens) cacheMissTokens = inputTokens - cacheHitTokens;
  const totalTokens = upstreamTotal ?? ((inputTokens ?? 0) + (outputTokens ?? 0));
  if (![inputTokens,outputTokens,upstreamTotal,cacheHitTokens,cacheMissTokens].some(v=>v !== null)) return null;
  return {inputTokens,outputTokens,totalTokens,cacheHitTokens,cacheMissTokens};
}
function modelFromRequest(body) { try { const parsed=JSON.parse(body.toString('utf8')); return typeof parsed.model==='string' ? parsed.model.slice(0,180) : null; } catch { return null; } }
function appendArchiveLines(lines) {
  if (!lines.length) return;
  fs.appendFileSync(ARCHIVE_FILE, lines.join('\n') + '\n', {encoding:'utf8',mode:0o600});
}
function rawRecordLines(filename) {
  if (!fs.existsSync(filename)) return [];
  return fs.readFileSync(filename,'utf8').split(/\r?\n/).filter(Boolean);
}
// The project-root archive is append-only. It intentionally retains records
// removed from the active view, so it can be used as an insurance copy.
function synchronizeArchiveFromUsage() {
  const archived = new Map(), sourceSeen = new Map(), missing = [];
  for (const line of rawRecordLines(ARCHIVE_FILE)) archived.set(line, (archived.get(line) || 0) + 1);
  for (const line of rawRecordLines(LOG_FILE)) {
    const occurrence = (sourceSeen.get(line) || 0) + 1;
    sourceSeen.set(line, occurrence);
    if (occurrence > (archived.get(line) || 0)) { missing.push(line); archived.set(line, (archived.get(line) || 0) + 1); }
  }
  appendArchiveLines(missing);
  return missing.length;
}
// --- Sync core state: globalSeq (central), dedup window, outbox (sender side) ---
let syncSeq = 0;
const syncSeen = new Set(); // recordId -> true (central dedup + local archive dedup)
let syncState = { cursor: 0, lastSyncAt: null, lastError: null };
function syncSeqNext() { return ++syncSeq; }
function loadSyncState() {
  try { if (fs.existsSync(SYNC_STATE_FILE)) syncState = { cursor:0, lastSyncAt:null, lastError:null, ...JSON.parse(fs.readFileSync(SYNC_STATE_FILE,'utf8')) }; } catch (e) { console.error('[sync state]', e.message); }
}
function saveSyncState() {
  try { fs.writeFileSync(SYNC_STATE_FILE, JSON.stringify(syncState, null, 2), { encoding:'utf8', mode:0o600 }); } catch (e) { console.error('[sync state]', e.message); }
}
function loadSyncIndex() {
  // Rebuild globalSeq counter and recordId window from existing logs (bounded).
  for (const line of rawRecordLines(LOG_FILE)) {
    try { const r = JSON.parse(line); if (Number(r.globalSeq) > syncSeq) syncSeq = Number(r.globalSeq); if (r.recordId) syncSeen.add(r.recordId); } catch {}
  }
  for (const line of rawRecordLines(SYNC_ARCHIVE_FILE)) {
    try { const r = JSON.parse(line); if (r.recordId) syncSeen.add(r.recordId); } catch {}
  }
  // Bound the in-memory window to keep memory sane.
  if (syncSeen.size > SYNC_DEDUP_WINDOW) {
    const keep = Array.from(syncSeen).slice(-SYNC_DEDUP_WINDOW);
    syncSeen.clear(); for (const id of keep) syncSeen.add(id);
  }
}
function outboxLineCount() {
  try { let n = 0; const fd = fs.openSync(SYNC_OUTBOX_FILE, 'r'); const buf = Buffer.alloc(1024*1024); let pos = 0; let read;
    while ((read = fs.readSync(fd, buf, 0, buf.length, pos)) > 0) { for (let i = 0; i < read; i++) if (buf[i] === 0x0A) n++; pos += read; }
    fs.closeSync(fd); return n;
  } catch { return 0; }
}
function syncOutboxAppend(entry) {
  // Only the sender instance (targetUrl configured) queues records for upload.
  const cfg = syncConfig();
  if (!cfg.targetUrl || !cfg.token) return;
  try {
    fs.appendFileSync(SYNC_OUTBOX_FILE, JSON.stringify(entry) + '\n', { encoding:'utf8', mode:0o600 });
    const n = outboxLineCount();
    if (n > cfg.maxQueuedRecords) {
      const lines = fs.readFileSync(SYNC_OUTBOX_FILE,'utf8').split(/\r?\n/).filter(Boolean);
      const trimmed = lines.slice(lines.length - cfg.maxQueuedRecords);
      fs.writeFileSync(SYNC_OUTBOX_FILE, (trimmed.length ? trimmed.join('\n') + '\n' : ''), { encoding:'utf8', mode:0o600 });
      console.warn(`[sync] outbox 超限，丢弃最旧 ${lines.length - trimmed.length} 条`);
    }
  } catch (e) { console.error('[sync outbox]', e.message); }
}
/** Minimal record shape accepted from a device (nothing sensitive). */
function sanitizeSyncRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.recordId !== 'string' || !/^[0-9a-f-]{8,64}$/i.test(raw.recordId)) return null;
  const entry = {
    at: typeof raw.at === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(raw.at) ? raw.at : now(),
    recordId: raw.recordId,
    providerId: typeof raw.providerId === 'string' ? raw.providerId.slice(0,120) : '(未知线路)',
    providerName: typeof raw.providerName === 'string' ? raw.providerName.slice(0,120) : '',
    source: typeof raw.source === 'string' ? raw.source.slice(0,120) : '未标记应用',
    model: typeof raw.model === 'string' ? raw.model.slice(0,180) : null,
    status: Number(raw.status) || 0,
    durationMs: Number(raw.durationMs) || 0,
    requestBodyBytes: Number(raw.requestBodyBytes) || 0,
    method: typeof raw.method === 'string' ? raw.method.slice(0,12) : 'POST',
    path: typeof raw.path === 'string' ? raw.path.slice(0,200) : '',
    sourceType: typeof raw.sourceType === 'string' ? raw.sourceType.slice(0,40) : 'synced',
    sourceMode: typeof raw.sourceMode === 'string' ? raw.sourceMode.slice(0,20) : 'synced',
    page: null, pageMode: null,
    deviceId: null, deviceName: null,
    usage: null
  };
  const u = raw.usage;
  if (u && typeof u === 'object') {
    const inputTokens = Number(u.inputTokens ?? u.prompt_tokens ?? 0);
    const outputTokens = Number(u.outputTokens ?? u.completion_tokens ?? 0);
    const totalTokens = Number(u.totalTokens ?? u.total_tokens ?? (inputTokens + outputTokens));
    const cacheHitTokens = Number(u.cacheHitTokens ?? u.prompt_cache_hit_tokens ?? u.cache_read_input_tokens ?? 0);
    const cacheMissTokens = Number(u.cacheMissTokens ?? u.prompt_cache_miss_tokens ?? u.cache_creation_input_tokens ?? Math.max(0, inputTokens - cacheHitTokens));
    if (totalTokens > 0 || inputTokens > 0 || outputTokens > 0) {
      entry.usage = { inputTokens, outputTokens, totalTokens, cacheHitTokens, cacheMissTokens };
    }
  }
  return entry;
}
function appendRecord(record) {
  const line = JSON.stringify(record)+'\n';
  logWriteQueue = logWriteQueue.then(async()=>{
    try { await fs.promises.appendFile(LOG_FILE,line,{encoding:'utf8',mode:0o600}); }
    catch(e) { console.error('[usage log]',e.message); return; }
    try { await fs.promises.appendFile(ARCHIVE_FILE,line,{encoding:'utf8',mode:0o600}); }
    catch(e) { console.error('[root archive]',e.message); }
    try { syncOutboxAppend(record); } catch(e) { console.error('[sync outbox append]',e.message); }
  }).catch(e=>console.error('[usage queue]',e.message));
}
// Parse-heavy callers (e.g. /api/stats polled by the monitor every few seconds)
// reuse the last parse result while the log file is unchanged.
let recordsCache = null;
function readRecords() {
  let st=null; try { st=fs.statSync(LOG_FILE); } catch {}
  if (recordsCache && st && recordsCache.mtimeMs===st.mtimeMs && recordsCache.size===st.size) return recordsCache.records;
  const records = rawRecordLines(LOG_FILE).slice(-runtimeSettingNumber('activeLogLines')).flatMap(line=>{try{return [JSON.parse(line)];}catch{return[];}});
  recordsCache = { mtimeMs: st?st.mtimeMs:0, size: st?st.size:0, records };
  return records;
}
function writeRecords(records) {
  const temp = LOG_FILE + '.tmp';
  const content = records.length ? records.map(r=>JSON.stringify(r)).join('\n')+'\n' : '';
  fs.writeFileSync(temp,content,{encoding:'utf8',mode:0o600}); fs.renameSync(temp,LOG_FILE);
}
function record(meta, usage, source) {
  const entry={at:now(),recordId:meta.recordId||crypto.randomUUID(),providerId:meta.provider.id,providerName:meta.provider.name,keyFingerprint:meta.keyFingerprint,source:meta.source,sourceMode:meta.sourceMode,page:meta.page,pageMode:meta.pageMode,model:meta.model,method:meta.method,path:meta.path,status:meta.status,durationMs:Date.now()-meta.startedAt,requestBodyBytes:Number(meta.requestBodyBytes)||0,sourceType:source,usage};
  entry.globalSeq = syncSeqNext();
  appendRecord(entry);
  applyTokenGuardUsage(meta.source, meta.guardEventId, usage);
  return entry;
}
function makeLatencyBands() { return { under1s:0, oneTo5s:0, fiveTo15s:0, fifteenTo60s:0, over60s:0 }; }
function makeBucket() {
  return {
    requests:0, requestsWithUsage:0, inputTokens:0, outputTokens:0, totalTokens:0,
    cacheHitTokens:0, cacheMissTokens:0, cacheRequests:0, cacheRate:null,
    cacheCoverage:null, errors:0, clientErrors:0, serverErrors:0, noUsage:0,
    usageCoverage:null, successRate:null, errorRate:null, tokensPerRequest:null,
    tokensPerSecond:null, avgDurationMs:null, p50DurationMs:null, p95DurationMs:null,
    minDurationMs:null, maxDurationMs:null, totalDurationMs:0, timedRequests:0,
    slowRequests:0, slowRate:null, latestAt:null, latencyBands:makeLatencyBands(), _durations:[]
  };
}
function add(bucket, record) {
  bucket.requests++;
  const status = number(record.status);
  if (status !== null && status >= 400) bucket.errors++;
  if (status !== null && status >= 500) bucket.serverErrors++;
  else if (status !== null && status >= 400) bucket.clientErrors++;
  const timestamp = new Date(record.at).getTime();
  if (Number.isFinite(timestamp) && (!bucket.latestAt || timestamp > new Date(bucket.latestAt).getTime())) bucket.latestAt = record.at;
  const duration = number(record.durationMs);
  if (duration !== null && duration >= 0) {
    bucket.timedRequests++;
    bucket.totalDurationMs += duration;
    bucket._durations.push(duration);
    if (duration >= 30000) bucket.slowRequests++;
    if (duration < 1000) bucket.latencyBands.under1s++;
    else if (duration < 5000) bucket.latencyBands.oneTo5s++;
    else if (duration < 15000) bucket.latencyBands.fiveTo15s++;
    else if (duration < 60000) bucket.latencyBands.fifteenTo60s++;
    else bucket.latencyBands.over60s++;
  }
  const u = record.usage;
  if (!u) { bucket.noUsage++; return; }
  bucket.requestsWithUsage++;
  for (const key of ['inputTokens','outputTokens','totalTokens','cacheHitTokens','cacheMissTokens']) {
    bucket[key] += number(u[key]) || 0;
  }
  if (number(u.cacheHitTokens) !== null || number(u.cacheMissTokens) !== null) bucket.cacheRequests++;
}
function finalize(bucket) {
  const durations = bucket._durations.slice().sort((a,b)=>a-b);
  const percentile = p => durations.length ? durations[Math.min(durations.length - 1, Math.max(0, Math.ceil(durations.length * p) - 1))] : null;
  const cacheTotal = bucket.cacheHitTokens + bucket.cacheMissTokens;
  bucket.cacheRate = cacheTotal > 0 ? bucket.cacheHitTokens / cacheTotal : null;
  bucket.cacheCoverage = bucket.requestsWithUsage > 0 ? bucket.cacheRequests / bucket.requestsWithUsage : null;
  bucket.usageCoverage = bucket.requests > 0 ? bucket.requestsWithUsage / bucket.requests : null;
  bucket.successRate = bucket.requests > 0 ? (bucket.requests - bucket.errors) / bucket.requests : null;
  bucket.errorRate = bucket.requests > 0 ? bucket.errors / bucket.requests : null;
  bucket.tokensPerRequest = bucket.requestsWithUsage > 0 ? bucket.totalTokens / bucket.requestsWithUsage : null;
  bucket.tokensPerSecond = bucket.totalDurationMs > 0 ? bucket.totalTokens / (bucket.totalDurationMs / 1000) : null;
  bucket.avgDurationMs = bucket.timedRequests > 0 ? bucket.totalDurationMs / bucket.timedRequests : null;
  bucket.p50DurationMs = percentile(.50);
  bucket.p95DurationMs = percentile(.95);
  bucket.minDurationMs = durations.length ? durations[0] : null;
  bucket.maxDurationMs = durations.length ? durations[durations.length - 1] : null;
  bucket.slowRate = bucket.requests > 0 ? bucket.slowRequests / bucket.requests : null;
  delete bucket._durations;
  return bucket;
}
function healthSnapshot(all, day, week) {
  const errorRate = all.errorRate || 0;
  const p95 = all.p95DurationMs || 0;
  const status = !all.requests ? 'idle' : (errorRate >= .1 || p95 >= 60000 ? 'degraded' : (errorRate >= .03 || p95 >= 30000 ? 'watch' : 'nominal'));
  const labels = { idle:'等待请求', nominal:'运行正常', watch:'需要关注', degraded:'运行异常' };
  return {
    status, label:labels[status], latestAt:all.latestAt,
    successRate:all.successRate, usageCoverage:all.usageCoverage,
    latency:{avgMs:all.avgDurationMs,p50Ms:all.p50DurationMs,p95Ms:all.p95DurationMs},
    last24h:{requests:day.requests,totalTokens:day.totalTokens,errors:day.errors},
    last7d:{requests:week.requests,totalTokens:week.totalTokens,errors:week.errors}
  };
}
function dateRange(filters) {
  function parse(value, isEnd) {
    if (!value) return null;
    // YYYY-MM-DD means a local calendar day; ISO timestamps remain exact.
    const date = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T${isEnd ? '23:59:59.999' : '00:00:00.000'}`) : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.getTime();
  }
  const from = parse(filters.from, false), to = parse(filters.to, true);
  if (from !== null && to !== null && from > to) throw new Error('开始日期不能晚于结束日期');
  return { from, to };
}
function filterRecords(records, filters = {}) {
  const { from, to } = dateRange(filters);
  const matches = (field, actual, wanted) => !wanted || wanted === 'all' || displayFieldValue(field,actual) === wanted;
  return records.filter(record => {
    if (filters.deviceId) {
      const actualDevice = record.deviceId || 'local';
      if (filters.deviceId !== 'all' && actualDevice !== filters.deviceId) return false;
    }
    const timestamp = new Date(record.at).getTime();
    return Number.isFinite(timestamp) && (from === null || timestamp >= from) && (to === null || timestamp <= to) &&
      matches('providerId',record.providerId, filters.providerId) && matches('keyFingerprint',record.keyFingerprint, filters.keyFingerprint) &&
      matches('model',record.model, filters.model) && matches('source',record.source, filters.source) && matches('page',record.page, filters.page);
  });
}
function dimensionBuckets(records, field) {
  const output = {};
  for (const record of records) { const key = displayFieldValue(field,record[field]); if (!output[key]) output[key] = makeBucket(); add(output[key], record); }
  for (const bucket of Object.values(output)) finalize(bucket);
  return output;
}
function localDay(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function buildAnalytics(records, filters = {}) {
  const selected = filterRecords(records, filters);
  const days = {};
  for (const record of selected) {
    const day = localDay(record.at); if (!day) continue;
    if (!days[day]) days[day] = makeBucket(); add(days[day], record);
  }
  const daily = Object.entries(days).sort(([a],[b]) => a.localeCompare(b)).map(([date,bucket]) => ({ date, ...finalize(bucket) }));
  const optionValues = (field) => [...new Set(records.map(r => displayFieldValue(field,r[field])).filter(Boolean))].sort((a,b) => String(a).localeCompare(String(b)));
  return {
    filters: { from: filters.from || '', to: filters.to || '', providerId: filters.providerId || '', keyFingerprint: filters.keyFingerprint || '', model: filters.model || '', source: filters.source || '', page: filters.page || '' },
    summary: aggregate(selected).all,
    daily,
    distributions: { provider: dimensionBuckets(selected,'providerId'), key: dimensionBuckets(selected,'keyFingerprint'), model: dimensionBuckets(selected,'model'), source: dimensionBuckets(selected,'source'), page: dimensionBuckets(selected,'page') },
    options: { providers: optionValues('providerId'), keys: optionValues('keyFingerprint'), models: optionValues('model'), sources: optionValues('source'), pages: optionValues('page') },
  };
}
function aggregate(records) {
  const cutoff24=Date.now()-86400000,cutoff7=Date.now()-604800000; const all=makeBucket(),day=makeBucket(),week=makeBucket(),byProvider={},byKey={},byModel={},bySource={},byPage={},byDevice={},byDeviceProvider={};
  const deviceNames={};
  function dimension(target,key,record){key=key||'(未标记)'; if(!target[key])target[key]=makeBucket();add(target[key],record);}
  for(const r of records){add(all,r);const t=new Date(r.at).getTime();if(t>=cutoff24)add(day,r);if(t>=cutoff7)add(week,r);dimension(byProvider,displayDimensionValue(r.providerId),r);dimension(byKey,displayDimensionValue(r.keyFingerprint),r);dimension(byModel,displayDimensionValue(r.model),r);dimension(bySource,displayDimensionValue(r.source),r);dimension(byPage,displayPageValue(r.page),r);
    const dev = r.deviceId || 'local';
    if (r.deviceName && !deviceNames[dev]) deviceNames[dev] = r.deviceName;
    dimension(byDevice, dev, r);
    const dpKey = dev + '\u0001' + (r.providerId || '(未标记)');
    dimension(byDeviceProvider, dpKey, r);
  }
  for (const group of [byProvider,byKey,byModel,bySource,byPage,byDevice,byDeviceProvider]) for (const b of Object.values(group)) finalize(b);
  const deviceList = Object.entries(byDevice).sort(([a],[b]) => a.localeCompare(b)).map(([dev, bucket]) => {
    const providers = {};
    for (const [key, b] of Object.entries(byDeviceProvider)) {
      const sep = key.indexOf('\u0001');
      if (sep < 0 || key.slice(0, sep) !== dev) continue;
      providers[key.slice(sep + 1)] = b;
    }
    return { deviceId: dev === 'local' ? null : dev, deviceName: dev === 'local' ? '本机' : (deviceNames[dev] || dev), byProvider: providers, ...bucket };
  });
  const result = { all:finalize(all), day:finalize(day), week:finalize(week), byProvider, byKey, byModel, bySource, byPage, devices: deviceList, recent:records.slice(-150).reverse() };
  result.health = healthSnapshot(result.all, result.day, result.week);
  return result;
}
function deleteMatchingRecords(filters = {}) {
  if (!['from','to','providerId','keyFingerprint','model','source','page'].some(key => filters[key])) throw new Error('请至少指定日期、服务商、Key、模型或应用来源中的一项');
  synchronizeArchiveFromUsage();
  const records = readRecords(), matching = new Set(filterRecords(records,filters));
  if (!matching.size) return { deleted:0, retained:records.length };
  const retained = records.filter(record => !matching.has(record));
  writeRecords(retained);
  return { deleted:matching.size, retained:retained.length };
}
function csvEscape(v){return '"'+String(v??'').replace(/"/g,'""')+'"';}
function exportCsv(records){const cols=['at','providerId','providerName','keyFingerprint','source','sourceMode','page','pageMode','model','method','path','status','durationMs','sourceType','inputTokens','outputTokens','totalTokens','cacheHitTokens','cacheMissTokens'];return [cols.join(','),...records.map(r=>cols.map(k=>csvEscape(r.usage?.[k]??r[k]??'')).join(','))].join('\r\n');}

async function handleProviders(req,res,url) {
  const route=url.pathname.match(/^\/api\/providers(?:\/([a-zA-Z0-9_-]+))?$/); const providerId=route?.[1];
  if(req.method==='GET'&&!providerId)return sendJson(res,200,{providers:providers().map(publicProvider)});
  if(req.method==='POST'&&!providerId){try{const body=jsonParse((await requestBody(req)).toString(),'服务商配置');const config=loadConfig();const provider={id:cleanName(body.id,'线路 ID',48).toLowerCase(),name:cleanName(body.name,'显示名'),upstreamBaseUrl:safeUrl(body.upstreamBaseUrl),stripV1Prefix:Boolean(body.stripV1Prefix),defaultKeyEncrypted:body.defaultKey?encryptSecret(cleanName(body.defaultKey,'API Key',1000)):null,sessionEncrypted:body.session?encryptSecret(cleanName(body.session,'登录会话',10000)):null,createdAt:now(),updatedAt:now()};if(!id(provider.id))throw new Error('线路 ID 只能使用字母、数字、- 或 _，且必须以字母/数字开头');if(config.providers.some(p=>p.id===provider.id))throw new Error('线路 ID 已存在');config.providers.push(provider);saveConfig(config);return sendJson(res,201,{provider:publicProvider(provider)});}catch(e){return sendJson(res,400,{error:e.message});}}
  if(req.method==='PUT'&&providerId){try{const body=jsonParse((await requestBody(req)).toString(),'服务商配置');const config=loadConfig();const p=config.providers.find(x=>x.id===providerId);if(!p)return sendJson(res,404,{error:'线路不存在'});if(body.name!==undefined)p.name=cleanName(body.name,'显示名');if(body.upstreamBaseUrl!==undefined)p.upstreamBaseUrl=safeUrl(body.upstreamBaseUrl);if(body.stripV1Prefix!==undefined)p.stripV1Prefix=Boolean(body.stripV1Prefix);if(body.defaultKey!==undefined)p.defaultKeyEncrypted=body.defaultKey?encryptSecret(cleanName(body.defaultKey,'API Key',1000)):null;if(body.session!==undefined)p.sessionEncrypted=body.session?encryptSecret(cleanName(body.session,'登录会话',10000)):null;p.updatedAt=now();saveConfig(config);return sendJson(res,200,{provider:publicProvider(p)});}catch(e){return sendJson(res,400,{error:e.message});}}
  if(req.method==='DELETE'&&providerId){const config=loadConfig();const index=config.providers.findIndex(p=>p.id===providerId);if(index<0)return sendJson(res,404,{error:'线路不存在'});if(config.providers.length===1)return sendJson(res,400,{error:'至少保留一条线路'});config.providers.splice(index,1);saveConfig(config);return sendJson(res,200,{ok:true});}
  sendJson(res,405,{error:'不支持的服务商管理方法'});
}
async function localApi(req,res,url) {
  if(url.pathname.startsWith('/api/providers'))return handleProviders(req,res,url);
  if(req.method==='GET'&&url.pathname==='/api/settings')return sendJson(res,200,{defaultSource:loadConfig().defaultSource||'',runtimeSettings:publicRuntimeSettings(),tokenGuard:publicTokenGuardStatus()});
  if(req.method==='PUT'&&url.pathname==='/api/settings/runtime'){try{const body=jsonParse((await requestBody(req)).toString(),'运行设置');return sendJson(res,200,{ok:true,runtimeSettings:updateRuntimeSettings(body),tokenGuard:publicTokenGuardStatus()});}catch(e){return sendJson(res,400,{error:e.message});}}
  if(req.method==='GET'&&url.pathname==='/api/token-guard')return sendJson(res,200,publicTokenGuardStatus());
  const deviceRoute=url.pathname.match(/^\/api\/devices(?:\/([a-zA-Z0-9_-]+))?$/);
  if(deviceRoute){const deviceId=deviceRoute[1];
    if(req.method==='GET'&&!deviceId)return sendJson(res,200,{devices:devices().map(publicDevice)});
    if(req.method==='POST'&&!deviceId){try{const body=jsonParse((await requestBody(req)).toString(),'设备配置');return sendJson(res,201,createDevice(body.name||'新设备'));}catch(e){return sendJson(res,400,{error:e.message});}}
    if(deviceId&&req.method==='PUT'){try{const body=jsonParse((await requestBody(req)).toString(),'设备配置');const updated=updateDevice(deviceId,body);if(!updated)return sendJson(res,404,{error:'设备不存在'});return sendJson(res,200,updated);}catch(e){return sendJson(res,400,{error:e.message});}}
    if(deviceId&&req.method==='DELETE'){if(!deleteDevice(deviceId))return sendJson(res,404,{error:'设备不存在'});return sendJson(res,200,{ok:true});}
    return sendJson(res,405,{error:'不支持的方法'});}
  if(url.pathname==='/api/sync/settings'){
    if(req.method==='GET')return sendJson(res,200,{sync:publicSyncConfig()});
    if(req.method==='PUT'){try{const body=jsonParse((await requestBody(req)).toString(),'同步设置');return sendJson(res,200,{sync:saveSyncConfig(body)});}catch(e){return sendJson(res,400,{error:e.message});}}
    return sendJson(res,405,{error:'不支持的方法'});}
  if(url.pathname==='/api/sync/status'){const cfg=syncConfig();return sendJson(res,200,{enabled:Boolean(cfg.targetUrl&&cfg.token),outboxLines:outboxLineCount(),sync:publicSyncConfig(),state:syncState});}
  if(req.method==='POST'&&url.pathname==='/api/token-guard/test-notification'){const sent=testWindowsTokenGuardNotification();return sendJson(res,sent?200:503,sent?{ok:true}:{error:'Windows 系统通知不可用'});}
  if(req.method==='POST'&&url.pathname==='/api/token-guard/ack'){try{const raw=await requestBody(req);const body=raw.length?jsonParse(raw.toString(),'告警确认'):{};return sendJson(res,200,{ok:true,acknowledged:acknowledgeTokenGuardAlert(normalizeSource(body.alertId)||''),tokenGuard:publicTokenGuardStatus()});}catch(e){return sendJson(res,400,{error:e.message});}}
  if(req.method==='POST'&&url.pathname==='/api/token-guard/unblock'){try{const body=jsonParse((await requestBody(req)).toString(),'解除熔断');if(body.confirm!==true)throw new Error('解除熔断需要明确确认');const source=cleanName(body.source,'来源名称');return sendJson(res,200,{ok:true,unblocked:unblockTokenGuardSource(source),tokenGuard:publicTokenGuardStatus()});}catch(e){return sendJson(res,400,{error:e.message});}}
  if(req.method==='PUT'&&url.pathname==='/api/settings/default-source'){try{const body=jsonParse((await requestBody(req)).toString(),'来源设置');return sendJson(res,200,{defaultSource:updateDefaultSource(body.defaultSource||'')});}catch(e){return sendJson(res,400,{error:e.message});}}
  if(req.method==='POST'&&url.pathname==='/api/records/relabel-unmarked'){try{const body=jsonParse((await requestBody(req)).toString(),'归类设置');if(body.confirm!==true)throw new Error('批量归类需要明确确认');return sendJson(res,200,{ok:true,...relabelUnmarkedRecords(body.source)});}catch(e){return sendJson(res,400,{error:e.message});}}
  if(req.method==='POST'&&url.pathname==='/api/records/repair-encoding'){try{synchronizeArchiveFromUsage();return sendJson(res,200,{ok:true,updated:repairCorruptedDimensions()});}catch(e){return sendJson(res,400,{error:e.message});}}
  if(req.method==='POST'&&url.pathname==='/api/records/delete-dimension'){try{const body=jsonParse((await requestBody(req)).toString(),'维度删除条件');const map={provider:'providerId',key:'keyFingerprint',model:'model',source:'source',page:'page'};const field=map[body.dimension];if(!field)throw new Error('不支持的维度类型');const value=String(body.value||'');if(!value)throw new Error('缺少维度条目');if(body.confirm!==true)throw new Error('删除操作需要明确确认');const records=readRecords();const matching=records.filter(record=>displayFieldValue(field,record[field])===value);if(!matching.length)return sendJson(res,200,{ok:true,deleted:0,retained:records.length});synchronizeArchiveFromUsage();writeRecords(records.filter(record=>displayDimensionValue(record[field])!==value));return sendJson(res,200,{ok:true,deleted:matching.length,retained:records.length-matching.length,archiveFile:ARCHIVE_FILE});}catch(e){return sendJson(res,400,{error:e.message});}}
  const sourceRouteMatch=url.pathname.match(/^\/api\/source-routes(?:\/([a-zA-Z0-9_-]+))?$/);
  if(sourceRouteMatch){const routeId=sourceRouteMatch[1];if(req.method==='GET'&&!routeId)return sendJson(res,200,{routes:sourceRoutes().map(publicSourceRoute)});if(req.method==='POST'&&!routeId){try{const body=jsonParse((await requestBody(req)).toString(),'来源路由');const config=loadConfig();const providerId=cleanName(body.providerId,'绑定 API',48).toLowerCase();if(!config.providers.some(p=>p.id===providerId))throw new Error('绑定 API 不存在，请先在服务商线路中添加');const route={id:cleanName(body.id,'来源路由 ID',48).toLowerCase(),name:cleanName(body.name,'来源名称'),providerId,createdAt:now(),updatedAt:now()};if(!id(route.id))throw new Error('来源路由 ID 只能使用字母、数字、- 或 _');if(config.sourceRoutes.some(x=>x.id===route.id))throw new Error('来源路由 ID 已存在');config.sourceRoutes.push(route);saveConfig(config);return sendJson(res,201,{route:publicSourceRoute(route)});}catch(e){return sendJson(res,400,{error:e.message});}}if(req.method==='DELETE'&&routeId){const config=loadConfig(),index=config.sourceRoutes.findIndex(x=>x.id===routeId);if(index<0)return sendJson(res,404,{error:'来源路由不存在'});config.sourceRoutes.splice(index,1);saveConfig(config);return sendJson(res,200,{ok:true});}return sendJson(res,405,{error:'不支持的来源路由操作'});}
  if(req.method==='GET'&&url.pathname==='/api/balances'){try{const snap=await refreshBalances(false);return sendJson(res,200,publicBalanceSnapshot(snap));}catch{return sendJson(res,500,{error:'余额查询失败'});}}
  if(req.method==='POST'&&url.pathname==='/api/balances/refresh'){const nowMs=Date.now();const remaining=Math.max(0,BALANCE_REFRESH_COOLDOWN_MS-(nowMs-lastManualRefreshAt));if(remaining>0){const snap=balanceSnapshot();return sendJson(res,200,{ok:true,cooledDown:true,cooldownMs:remaining,...(snap?publicBalanceSnapshot(snap):{})});}lastManualRefreshAt=nowMs;try{const snap=await refreshBalances(true);return sendJson(res,200,{ok:true,...publicBalanceSnapshot(snap)});}catch{return sendJson(res,500,{error:'余额刷新失败'});}}
  if(req.method==='GET'&&url.pathname==='/api/stats'){try{const filters={from:url.searchParams.get('from')||'',to:url.searchParams.get('to')||'',providerId:url.searchParams.get('providerId')||'',keyFingerprint:url.searchParams.get('keyFingerprint')||'',model:url.searchParams.get('model')||'',source:url.searchParams.get('source')||'',page:url.searchParams.get('page')||'',deviceId:url.searchParams.get('deviceId')||''};const hasFilter=Object.values(filters).some(Boolean);const nowMs=Date.now();if(!hasFilter&&statsCache.payload&&statsCache.expiresAt>nowMs)return sendJson(res,200,statsCache.payload);const records=readRecords();const selected=filterRecords(records,filters),selectedAggregate=aggregate(selected);const full=aggregate(records);const payload={generatedAt:now(),providers:providers().map(publicProvider),defaultSource:loadConfig().defaultSource||'',runtimeSettings:publicRuntimeSettings(),tokenGuard:publicTokenGuardStatus(),sourceRoutes:sourceRoutes().map(publicSourceRoute),...full,deviceStats:full.devices,devices:devices().map(publicDevice),filtered:selectedAggregate.all,filteredHealth:selectedAggregate.health,filteredDimensions:{byProvider:selectedAggregate.byProvider,byKey:selectedAggregate.byKey,byModel:selectedAggregate.byModel,bySource:selectedAggregate.bySource,byPage:selectedAggregate.byPage,recent:selectedAggregate.recent},analytics:buildAnalytics(records,filters)};if(!hasFilter)statsCache={expiresAt:nowMs+1000,payload};return sendJson(res,200,payload);}catch(e){return sendJson(res,400,{error:e.message});}}
  if(req.method==='GET'&&url.pathname==='/api/export.jsonl'){const content=fs.existsSync(LOG_FILE)?fs.readFileSync(LOG_FILE):'';res.writeHead(200,{'content-type':'application/x-ndjson; charset=utf-8','content-disposition':'attachment; filename="token-usage.jsonl"'});return res.end(content);}
  if(req.method==='GET'&&url.pathname==='/api/export.csv'){res.writeHead(200,{'content-type':'text/csv; charset=utf-8','content-disposition':'attachment; filename="token-usage.csv"'});return res.end('\ufeff'+exportCsv(readRecords()));}
  if(req.method==='POST'&&url.pathname==='/api/records/delete'){try{const body=jsonParse((await requestBody(req)).toString(),'删除条件');const filters={from:body.from||'',to:body.to||'',providerId:body.providerId||'',keyFingerprint:body.keyFingerprint||'',model:body.model||'',source:body.source||'',page:body.page||''};if(body.confirm!==true)throw new Error('删除操作需要明确确认');return sendJson(res,200,{ok:true,...deleteMatchingRecords(filters),archiveFile:ARCHIVE_FILE});}catch(e){return sendJson(res,400,{error:e.message});}}
  if(req.method==='POST'&&url.pathname==='/api/reset'){try{synchronizeArchiveFromUsage();fs.unlinkSync(LOG_FILE);}catch(e){if(e.code!=='ENOENT')return sendJson(res,500,{error:e.message});}return sendJson(res,200,{ok:true,archiveFile:ARCHIVE_FILE});}
  if(req.method==='GET'&&url.pathname==='/api/control/status')return sendJson(res,200,controlStatus);
  if(req.method==='POST'&&url.pathname==='/api/control/restart'){sendJson(res,200,{ok:true,action:'restart',mode:controlStatus.mode,message:cluster.isPrimary?'平滑重载已开始，在途请求不受影响':'正在请求主进程执行平滑重载'});setTimeout(requestSmoothReload,250);return;}
  if(req.method==='POST'&&url.pathname==='/api/control/shutdown'){sendJson(res,200,{ok:true,action:'shutdown',message:'正在排空并关闭'});setTimeout(requestShutdown,250);return;}
  return sendJson(res,404,{error:'本地 API 不存在'});
}
// Upstream compatibility normalization.
// 1) Provider-specific (2026-08-12, openai2 / SECTL): that upstream rejects requests
//    carrying `store` or `max_completion_tokens` with 502 "Upstream access forbidden".
// 2) Generic (2026-08-25): some clients (OpenAI Responses-style, e.g. Proma) emit
//    message role "developer", which OpenAI-compatible Chat Completions upstreams
//    reject with 400 unknown variant. Rewrite developer -> system for every provider.
function normalizeRequestBodyForProvider(body, provider) {
  try {
    const parsed = JSON.parse(body.toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return body;
    let changed = false;
    if (provider && provider.id === 'openai2') {
      if ('store' in parsed) { delete parsed.store; changed = true; }
      if (parsed.max_completion_tokens !== undefined) {
        parsed.max_tokens = parsed.max_completion_tokens;
        delete parsed.max_completion_tokens;
        changed = true;
      }
    }
    if (Array.isArray(parsed.messages)) {
      for (const m of parsed.messages) {
        if (m && typeof m === 'object' && m.role === 'developer') {
          m.role = 'system';
          changed = true;
        }
      }
    }
    if (!changed) return body;
    return Buffer.from(JSON.stringify(parsed), 'utf8');
  } catch { return body; }
}
function proxyRequest(req,res,providerId,upstreamPath,sourceRouteId='') {
  const provider=findProvider(providerId); if(!provider)return sendJson(res,404,{error:'未找到此服务商线路'});
  // Upstream circuit breaker: when an upstream answers 5xx repeatedly, fail fast
  // locally with a short retry-after instead of making clients wait seconds per attempt.
  if(!circuitAllowed(providerId)){
    const c=upstreamCircuit.get(providerId);
    const retryAfter=Math.max(1,Math.ceil((c.until-Date.now())/1000));
    return sendJson(res,503,{error:'上游线路暂时不可用，请稍后重试',detail:'upstream-circuit-open'},{'retry-after':String(retryAfter),'x-circuit':'open','x-circuit-retry-after':String(retryAfter)});
  }
  const sourceRoute=sourceRouteId?findSourceRoute(sourceRouteId):null; if(sourceRouteId&&!sourceRoute)return sendJson(res,404,{error:'未找到此来源路由'});
  const sourceInfo=detectSource(req.headers,loadConfig().defaultSource,sourceRoute?.name||''),pageInfo=detectPage(req.headers);
  const activeBlock=activeTokenGuardBlock(sourceInfo.name);
  if(activeBlock)return sendTokenGuardBlocked(req,res,activeBlock);
  requestBody(req).then(rawBody=>{
    const guard=registerTokenGuardRequest(sourceInfo.name,rawBody.length);
    if(!guard.allowed){
      const alert=guard.alert||activeTokenGuardBlock(sourceInfo.name);
      if(alert)return sendTokenGuardBlocked(req,res,{source:sourceInfo.name,message:alert.message,reason:alert.reason,blockedUntil:alert.blockedUntil});
    }
    const body=normalizeRequestBodyForProvider(rawBody,provider);
    // Providers whose upstream path does NOT start with /v1 (e.g. Zhipu GLM uses
    // /api/paas/v4/chat/completions) set stripV1Prefix so the client-side /v1
    // prefix is removed before joining with the upstream base URL.
    const upstreamPathEffective = provider.stripV1Prefix ? (upstreamPath.replace(/^\/v1(?=\/|$)/, '') || '/') : upstreamPath;
    let target;try{target=new URL(provider.upstreamBaseUrl+upstreamPathEffective);}catch{return sendJson(res,500,{error:'服务商上游地址无效'});}
    const incomingAuth=req.headers.authorization||req.headers['x-api-key']||null; let authValue=(incomingAuth==='Bearer astrbot-local')?null:incomingAuth; // AstrBot local bridge: internal marker replaced by default key
    if(!authValue&&provider.defaultKeyEncrypted){try{authValue='Bearer '+decryptSecret(provider.defaultKeyEncrypted);}catch(e){return sendJson(res,503,{error:e.message});}}
    const headers=stripHeaders(req.headers);headers.host=target.host;
    // SECTL upstream blocks requests whose User-Agent looks like the official OpenAI SDK
    // (e.g. OpenAI/JS …) with 502 "Upstream access forbidden". Rewrite to a neutral UA.
    if (provider.id === 'openai2') headers['user-agent'] = 'token-usage-proxy/1.0';
    if(authValue){ if(req.headers.authorization) headers.authorization=authValue; else if(req.headers['x-api-key']) headers['x-api-key']=authValue; else headers.authorization=String(authValue).startsWith('Bearer ')?authValue:'Bearer '+authValue; }
    if(body.length)headers['content-length']=String(body.length);else delete headers['content-length'];
    const startedAt=Date.now();
    const makeMeta=()=>({startedAt,provider,model:modelFromRequest(body),method:req.method,path:upstreamPath,status:502,keyFingerprint:authValue?sha12(authValue):'(无鉴权)',source:sourceInfo.name,sourceMode:sourceInfo.mode,page:pageInfo.name,pageMode:pageInfo.mode,requestBodyBytes:rawBody.length,guardEventId:guard.eventId});
    const transport=target.protocol==='https:'?https:http; let upstreamReq=null,clientGone=false,cleaned=false;
    const cleanup=()=>{if(cleaned)return;cleaned=true;req.removeListener('aborted',onClientGone);res.removeListener('close',onResponseClose);};
    const onClientGone=()=>{clientGone=true;if(upstreamReq&&!upstreamReq.destroyed)upstreamReq.destroy(new Error('客户端连接已关闭'));cleanup();};
    const onResponseClose=()=>{if(!res.writableEnded)onClientGone();};
    req.once('aborted',onClientGone);res.once('close',onResponseClose);
    const send=(attempt=0)=>{
      const meta=makeMeta(); let responseStarted=false;
      upstreamReq=transport.request({protocol:target.protocol,hostname:target.hostname,port:target.port||undefined,method:req.method,path:target.pathname+target.search,headers},upstreamRes=>{
        responseStarted=true;if(clientGone){upstreamRes.destroy();return;}
        meta.status=upstreamRes.statusCode||502;
        if(meta.status>=502)circuitFail(providerId); else if(meta.status<500)circuitOk(providerId);
        res.writeHead(meta.status,{...stripHeaders(upstreamRes.headers),...corsHeaders(req)});
        if(isSse(upstreamRes.headers))return relaySse(upstreamRes,res,meta,cleanup);
        const chunks=[];upstreamRes.on('data',c=>{chunks.push(c);if(!res.writableEnded)res.write(c);});
        upstreamRes.on('end',()=>{if(!res.writableEnded)res.end();let data=null;try{data=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{}record(meta,normalizeUsage(data?.usage),data?.usage?'response-json':'response-no-usage');cleanup();});
        upstreamRes.on('error',e=>{if(!res.writableEnded)res.end();record(meta,null,'upstream-stream-error');console.error('[upstream]',e.message);cleanup();});
      });
      upstreamReq.setTimeout(runtimeSettingNumber('upstreamTimeoutSeconds') * 1000,()=>upstreamReq.destroy(new Error(`上游超时（${runtimeSettingNumber('upstreamTimeoutSeconds')}秒）`)));
      upstreamReq.on('error',e=>{
        if(clientGone)return cleanup();
        const retryable=['GET','HEAD','OPTIONS'].includes(req.method)&&!responseStarted&&attempt===0&&['ECONNRESET','ETIMEDOUT','EPIPE'].some(code=>e.message.includes(code));
        if(retryable){console.error(`[proxy] ${provider.id} 连接失败，安全重试 2/2: ${e.message}`);return send(1);}
        meta.status=502;if(!res.headersSent)sendJson(res,502,{error:'上游请求失败',detail:e.message});else if(!res.writableEnded)res.end();record(meta,null,'upstream-connect-error');circuitFail(providerId);cleanup();
      });
      if(body.length)upstreamReq.write(body);upstreamReq.end();
    };
    send();
  }).catch(e=>{if(!res.writableEnded)sendJson(res,e.statusCode||400,{error:e.message,code:e.code||'BAD_REQUEST'});});
}
function relaySse(upstream,res,meta,cleanup=()=>{}){let buffer='',usage=null;const parse=text=>{for(const line of text.split(/\r?\n/)){if(!line.startsWith('data:'))continue;const value=line.slice(5).trim();if(!value||value==='[DONE]')continue;try{const u=normalizeUsage(JSON.parse(value).usage);if(u)usage=u;}catch{}}};upstream.on('data',chunk=>{if(!res.writableEnded)res.write(chunk);buffer+=chunk.toString('utf8');const parts=buffer.split(/\n\n/);buffer=parts.pop();parts.forEach(parse);if(Buffer.byteLength(buffer,'utf8')>runtimeSettingBytes('sseBufferLimitMb')){console.warn(`[SSE] 未收到事件分隔符，丢弃超过 ${runtimeSettingNumber('sseBufferLimitMb')}MB 的未完成缓冲`);buffer='';}});upstream.on('end',()=>{parse(buffer);if(!res.writableEnded)res.end();record(meta,usage,usage?'response-sse':'response-sse-no-usage');cleanup();});upstream.on('error',e=>{if(!res.writableEnded)res.end();record(meta,null,'upstream-sse-error');console.error('[SSE]',e.message);cleanup();});}
function corsHeaders(req){const origin=String(req.headers.origin||'');return origin?{'access-control-allow-origin':origin,'access-control-allow-credentials':'true','access-control-allow-methods':'GET,POST,PUT,DELETE,OPTIONS','access-control-allow-headers':'Authorization, Content-Type, X-API-Key, X-Token-Ledger-Source, X-Token-Ledger-Page, X-Client-Name, X-App-Name','access-control-expose-headers':'content-type, retry-after, x-token-guard','vary':'Origin'}:{}}
function sendProxyHealth(res, req, providerId, routeId='') { const provider=findProvider(providerId); if(!provider)return sendJson(res,404,{error:'未找到此服务商线路'}); return sendJson(res,200,{object:'health',status:'ok',service:'token-usage-proxy',provider:{id:provider.id,name:provider.name},routeId:routeId||undefined},{...corsHeaders(req)}); }
function normalizeUpstreamPath(method,upstreamPath,search){let p=upstreamPath;if(method==='POST'&&(p==='/v1'||p==='/v1/'))p='/v1/chat/completions';return p+(search||'');}
// --- Upstream circuit breaker (in-memory; resets on worker restart) ---
const CIRCUIT_WINDOW_MS=30000, CIRCUIT_FAIL_THRESHOLD=5, CIRCUIT_BREAK_MS=20000;
const upstreamCircuit = new Map();
function circuitAllowed(providerId) {
  const c=upstreamCircuit.get(providerId);
  if(!c||!c.until) return true;
  if(Date.now()>=c.until){upstreamCircuit.delete(providerId); return true;}
  return false;
}
function circuitFail(providerId) {
  const now=Date.now(); let c=upstreamCircuit.get(providerId);
  if(!c||now-c.firstAt>CIRCUIT_WINDOW_MS){c={firstAt:now,fails:0,until:0};}
  c.fails++;
  if(c.fails>=CIRCUIT_FAIL_THRESHOLD&&!c.until){c.until=now+CIRCUIT_BREAK_MS;console.warn(`[circuit] ${providerId} 连续 ${c.fails} 次上游故障，熔断 ${CIRCUIT_BREAK_MS/1000}s`);}
  upstreamCircuit.set(providerId,c);
}
function circuitOk(providerId) { if(upstreamCircuit.has(providerId)) upstreamCircuit.delete(providerId); }
let serverRef=null;
function requestSmoothReload(){
  if(cluster.isPrimary){ primaryReload(); return; }
  if(process.send) process.send({type:'reload-request'});
}
function requestShutdown(){
  if(cluster.isPrimary){ primaryShutdown(); return; }
  if(process.send) process.send({type:'shutdown-request'});
}
function primaryFork(generation){
  const env={...process.env,TOKEN_USAGE_GENERATION:String(generation)};
  return cluster.fork(env);
}
function primaryReload(){
  if(controlStatus.reloading) return;
  const workers=Object.values(cluster.workers||{});
  if(!workers.length){ controlStatus.lastReloadError='没有可重载的 worker'; return; }
  controlStatus.reloading=true; controlStatus.lastReloadError=null;
  const oldWorker=workers[0];
  const newGen=controlStatus.generation+1;
  const newWorker=primaryFork(newGen);
  expectedWorkerExits.add(newWorker.id);
  const readyTimer=setTimeout(()=>{
    controlStatus.reloading=false;
    controlStatus.lastReloadError=`新 worker 未在 ${Math.round(WORKER_READY_TIMEOUT_MS/1000)} 秒内就绪，已保留旧 worker`;
    try{newWorker.kill();}catch{}
    expectedWorkerExits.delete(newWorker.id);
  },WORKER_READY_TIMEOUT_MS);
  readyTimer.unref();
  newWorker.once('listening',()=>{
    clearTimeout(readyTimer);
    controlStatus.generation=newGen;
    controlStatus.reloading=false;
    controlStatus.lastReloadAt=now();
    controlStatus.drainingGenerations.push(newGen-1);
    broadcastToWorkers({type:'reload-done',generation:newGen,lastReloadAt:controlStatus.lastReloadAt,lastReloadError:null});
    try{oldWorker.send({type:'drain'});}catch{}
  });
}
function broadcastToWorkers(msg){ for(const w of Object.values(cluster.workers||{})) try{w.send(msg);}catch{} }
function primaryShutdown(){
  const workers=Object.values(cluster.workers||{});
  const forceTimer=setTimeout(()=>{
    for(const w of workers) try{w.kill();}catch{}
    try{fs.unlinkSync(PID_FILE);}catch{}
    process.exit(0);
  },Math.min(WORKER_DRAIN_MAX_MS,Math.max(WORKER_DRAIN_MIN_MS,60000)));
  forceTimer.unref();
  for(const w of workers){ expectedWorkerExits.add(w.id); try{w.send({type:'drain'});}catch{} }
}
function primaryStart(){
  controlStatus.mode='supervised';
  loadConfig(); loadBalanceCache(); loadTokenGuardState(); synchronizeArchiveFromUsage(); repairCorruptedDimensions();
  try{ fs.writeFileSync(PID_FILE,String(process.pid),'utf8'); }catch(e){ console.error('[supervisor]',e.message); }
  const worker=primaryFork(0);
  expectedWorkerExits.add(worker.id);
  cluster.on('exit',(w,code,signal)=>{
    expectedWorkerExits.delete(w.id);
    controlStatus.drainingGenerations=controlStatus.drainingGenerations.filter(g=>g!==(Number(w.process.env&&w.process.env.TOKEN_USAGE_GENERATION)||0));
    if(controlStatus.reloading||code===0||signal==='SIGTERM'||signal==='SIGKILL') return;
    console.error(`[supervisor] worker ${w.id} 异常退出 (${code||signal})，1 秒后自动重启`);
    setTimeout(()=>{ if(!Object.values(cluster.workers||{}).length && !controlStatus.reloading) primaryFork(controlStatus.generation); },1000).unref();
  });
  cluster.on('message',(worker,msg)=>{
    if(!msg||typeof msg!=='object') return;
    if(msg.type==='reload-request'){ console.log('[supervisor] 收到平滑重载请求'); primaryReload(); }
    if(msg.type==='shutdown-request'){ console.log('[supervisor] 收到关闭请求'); primaryShutdown(); }
  });
  process.on('SIGINT',()=>primaryShutdown());
  process.on('SIGTERM',()=>primaryShutdown());
  console.log(`[supervisor] 主进程 ${process.pid} 已就绪（平滑重载模式）`);
}
// --- LAN sync receive server (8788, only /api/sync/*) ---
let syncServerRef = null;
const syncRateBuckets = new Map(); // ip -> {minute,count}
function syncRateAllowed(ip) {
  const m = Math.floor(Date.now() / 60000);
  const b = syncRateBuckets.get(ip);
  if (!b || b.minute !== m) { syncRateBuckets.set(ip, { minute: m, count: 1 }); return true; }
  b.count++;
  return b.count <= SYNC_RATE_LIMIT_PER_MIN;
}
function collectPull(after) {
  return new Promise((resolve, reject) => {
    const records = [];
    try { for (const line of rawRecordLines(LOG_FILE)) { try { const r = JSON.parse(line); if (Number(r.globalSeq) && Number(r.globalSeq) > after) records.push(r); } catch {} } }
    catch (e) { return reject(e); }
    records.sort((a, b) => Number(a.globalSeq) - Number(b.globalSeq));
    const page = records.slice(0, SYNC_PULL_LIMIT);
    const cursor = page.length ? Number(page[page.length - 1].globalSeq) : after;
    resolve({ ok: true, records: page, cursor });
  });
}
function syncServerHandler(req, res) {
  const url = new URL(req.url, `http://${HOST}:${SYNC_DEFAULT.port}`);
  if (!url.pathname.startsWith('/api/sync/')) return sendJson(res, 404, { error: '未找到' });
  const token = req.headers['x-sync-token'] || '';
  const device = deviceFromSyncToken(token);
  if (!device) return sendJson(res, 401, { error: '同步令牌无效' });
  const ip = String(req.socket.remoteAddress || '');
  if (url.pathname === '/api/sync/ping') return sendJson(res, 200, { ok: true, deviceId: device.id, deviceName: device.name, time: now() });
  if (url.pathname === '/api/sync/info') return sendJson(res, 200, { ok: true, deviceId: device.id, deviceName: device.name, providers: providers().map(p => ({ id: p.id, name: p.name })), serverTime: now() });
  if (url.pathname === '/api/sync/pull' && req.method === 'GET') {
    const after = Number(url.searchParams.get('after')) || 0;
    return collectPull(after).then(r => sendJson(res, 200, r)).catch(e => sendJson(res, 500, { error: e.message }));
  }
  if (url.pathname === '/api/sync/ingest' && req.method === 'POST') {
    if (!syncRateAllowed(ip)) return sendJson(res, 429, { error: '限流：每分钟最多 ' + SYNC_RATE_LIMIT_PER_MIN + ' 次' });
    return requestBody(req).then(raw => {
      const body = jsonParse(raw.toString(), '同步数据');
      const records = Array.isArray(body.records) ? body.records : [];
      if (!records.length) return sendJson(res, 400, { error: 'records 为空' });
      if (records.length > SYNC_BATCH_LIMIT) return sendJson(res, 400, { error: '单批超过 ' + SYNC_BATCH_LIMIT + ' 条' });
      let accepted = 0, duplicates = 0;
      for (const r of records) {
        const s = sanitizeSyncRecord(r);
        if (!s) continue;
        if (syncSeen.has(s.recordId)) { duplicates++; continue; }
        syncSeen.add(s.recordId);
        s.deviceId = device.id; s.deviceName = device.name; s.globalSeq = syncSeqNext();
        appendRecord(s);
        accepted++;
      }
      device.lastSeenAt = now();
      try { const config = loadConfig(); const d = config.devices && config.devices.find(x => x.id === device.id); if (d) { d.lastSeenAt = device.lastSeenAt; } saveConfig(config); } catch {}
      return sendJson(res, 200, { ok: true, accepted, duplicates, cursor: syncSeq });
    }).catch(e => sendJson(res, 400, { error: e.message }));
  }
  return sendJson(res, 405, { error: '不支持的方法' });
}
function startSyncServer() {
  const cfg = syncConfig();
  if (syncServerRef) { try { syncServerRef.close(); } catch {} syncServerRef = null; }
  const s = http.createServer(syncServerHandler);
  syncServerRef = s;
  s.listen(cfg.port, cfg.host, () => { console.log(`[sync] 中央同步端口已启动 ${cfg.host}:${cfg.port}`); });
  s.on('error', e => { console.error('[sync server]', e.message); });
}
async function runSyncCycle() {
  const cfg = syncConfig();
  if (!cfg.targetUrl || !cfg.token) return;
  const base = cfg.targetUrl.replace(/\/$/, '');
  const headers = { 'Content-Type': 'application/json', 'X-Sync-Token': cfg.token, 'User-Agent': 'token-usage-proxy-sync/1.0' };
  try {
    const lines = fs.existsSync(SYNC_OUTBOX_FILE) ? fs.readFileSync(SYNC_OUTBOX_FILE, 'utf8').split(/\r?\n/).filter(Boolean) : [];
    if (lines.length) {
      const batch = lines.slice(0, cfg.batchSize).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      if (batch.length) {
        const res = await fetch(base + '/api/sync/ingest', { method: 'POST', headers, body: JSON.stringify({ records: batch }), signal: AbortSignal.timeout(Math.max(15000, cfg.retrySeconds * 1000)) });
        if (res.status >= 200 && res.status < 300) {
          const remaining = lines.slice(batch.length);
          fs.writeFileSync(SYNC_OUTBOX_FILE, remaining.length ? remaining.join('\n') + '\n' : '', { encoding: 'utf8', mode: 0o600 });
        } else { const txt = await res.text().catch(() => ''); throw new Error('上传失败 HTTP ' + res.status + ' ' + txt.slice(0, 120)); }
      }
    }
    const res2 = await fetch(base + '/api/sync/pull?after=' + Number(syncState.cursor || 0), { headers, signal: AbortSignal.timeout(Math.max(15000, cfg.retrySeconds * 1000)) });
    if (res2.status >= 200 && res2.status < 300) {
      const data = await res2.json();
      if (data && Array.isArray(data.records)) {
        for (const r of data.records) {
          if (!r || !r.recordId || syncSeen.has(r.recordId)) continue;
          syncSeen.add(r.recordId);
          fs.appendFileSync(SYNC_ARCHIVE_FILE, JSON.stringify({ at: r.at, recordId: r.recordId, globalSeq: Number(r.globalSeq) || null, deviceId: r.deviceId || null, deviceName: r.deviceName || null, providerId: r.providerId, providerName: r.providerName, source: r.source, model: r.model, status: r.status, durationMs: r.durationMs, requestBodyBytes: r.requestBodyBytes, sourceType: r.sourceType, sourceMode: r.sourceMode || 'synced', usage: r.usage }) + '\n', { encoding: 'utf8', mode: 0o600 });
        }
        syncState.cursor = Number(data.cursor || syncState.cursor);
      }
    } else { throw new Error('拉取失败 HTTP ' + res2.status); }
    syncState.lastError = null;
  } catch (e) {
    syncState.lastError = e.message;
    console.error('[sync]', e.message);
  }
  syncState.lastSyncAt = new Date().toISOString();
  saveSyncState();
}
let syncTimerRef = null;
function startSyncSender() {
  if (syncTimerRef) { clearInterval(syncTimerRef); syncTimerRef = null; }
  const cfg = syncConfig();
  if (!cfg.targetUrl || !cfg.token) return;
  syncTimerRef = setInterval(() => { runSyncCycle().catch(e => console.error('[sync]', e.message)); }, Math.max(5, cfg.intervalSeconds) * 1000);
  if (syncTimerRef.unref) syncTimerRef.unref();
  const first = setTimeout(() => { runSyncCycle().catch(e => console.error('[sync]', e.message)); }, 3000);
  if (first.unref) first.unref();
}
function workerStart(){
  loadConfig();loadBalanceCache();loadTokenGuardState();synchronizeArchiveFromUsage();repairCorruptedDimensions();loadSyncState();loadSyncIndex();
  const syncCfg=loadConfig().sync||{};
  if(syncCfg.listen===true)startSyncServer();
  startSyncSender();
  const server=http.createServer(serverHandler);
  serverRef=server;
  server.listen(PORT,HOST,()=>{
    console.log(`[worker ${process.pid} gen ${controlStatus.generation}] Token Usage Center 已启动（仅本机）。\nGUI: http://${HOST}:${PORT}/\n多线路: http://${HOST}:${PORT}/proxy/{providerId}/v1\n历史保险库: ${ARCHIVE_FILE}`);
  });
  process.on('message',msg=>{
    if(!msg||typeof msg!=='object') return;
    if(msg.type==='drain'){
      if(workerDraining) return;
      workerDraining=true;
      controlStatus.phase='draining';
      console.log(`[worker ${process.pid}] 收到排空指令，停止接收新连接`);
      try{ if(typeof server.closeIdleConnections==='function') server.closeIdleConnections(); }catch{}
      try{ if(syncServerRef) syncServerRef.close(); }catch{}
      server.close(()=>process.exit(0));
      const drainMs=Math.min(Math.max(WORKER_DRAIN_MIN_MS,(runtimeSettingNumber('upstreamTimeoutSeconds')*1000)+30000),WORKER_DRAIN_MAX_MS);
      setTimeout(()=>{ console.log(`[worker ${process.pid}] 排空超时，强制退出`); process.exit(0); },drainMs).unref();
    }
    if(msg.type==='reload-done'){
      controlStatus.generation=Number(msg.generation)||controlStatus.generation;
      controlStatus.lastReloadAt=msg.lastReloadAt||controlStatus.lastReloadAt;
      controlStatus.lastReloadError=msg.lastReloadError||null;
      controlStatus.reloading=false;
    }
  });
  // safety: if the supervisor dies (taskkill /F etc.), the worker exits by itself.
  setInterval(()=>{ try{ process.kill(process.ppid,0); }catch{
    try{ const pid=fs.readFileSync(PID_FILE,'utf8').trim(); if(pid!==String(process.ppid)) return; }catch{}
    try{fs.unlinkSync(PID_FILE);}catch{}
    process.exit(0);
  } },5000).unref();
}
function start(){
  if(cluster.isPrimary){ primaryStart(); return; }
  workerStart();
  return serverRef;
}
function serveDashboard(res){if(!fs.existsSync(DASHBOARD_FILE))return sendJson(res,503,{error:'仪表盘文件缺失'});res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});const stream=fs.createReadStream(DASHBOARD_FILE);stream.once('error',e=>{console.error('[dashboard]',e.message);if(!res.writableEnded)sendJson(res,500,{error:'仪表盘读取失败'});});stream.pipe(res);}
function serverHandler(req,res){const url=new URL(req.url,`http://${HOST}:${PORT}`);if(req.method==='OPTIONS'&&(url.pathname.startsWith('/proxy/')||url.pathname.startsWith('/route/')||url.pathname.startsWith('/api/'))){res.writeHead(204,corsHeaders(req));return res.end();}if(req.method==='GET'&&(url.pathname==='/'||url.pathname==='/dashboard'))return serveDashboard(res);if(url.pathname.startsWith('/api/'))return localApi(req,res,url);const routeMatch=url.pathname.match(/^\/route\/([a-zA-Z0-9_-]{1,48})(\/v1(?:\/.*)?)$/);if(routeMatch){const customRoute=findSourceRoute(routeMatch[1]);if(!customRoute)return sendJson(res,404,{error:'未找到此来源路由'});if(req.method==='GET'&&routeMatch[2]==='/v1')return sendProxyHealth(res,req,customRoute.providerId,customRoute.id);return proxyRequest(req,res,customRoute.providerId,normalizeUpstreamPath(req.method,routeMatch[2],url.search),routeMatch[1]);}const sourceMatch=url.pathname.match(/^\/proxy\/([a-zA-Z0-9_-]{1,48})\/source\/([a-zA-Z0-9_-]{1,48})(\/v1(?:\/.*)?)$/);if(sourceMatch){const legacyRoute=findSourceRoute(sourceMatch[2]);const selectedProvider=legacyRoute?.providerId||sourceMatch[1];if(req.method==='GET'&&sourceMatch[3]==='/v1')return sendProxyHealth(res,req,selectedProvider,sourceMatch[2]);return proxyRequest(req,res,selectedProvider,normalizeUpstreamPath(req.method,sourceMatch[3],url.search),sourceMatch[2]);}const match=url.pathname.match(/^\/proxy\/([a-zA-Z0-9_-]{1,48})(\/v1(?:\/.*)?)$/);if(match){if(req.method==='GET'&&match[2]==='/v1')return sendProxyHealth(res,req,match[1]);return proxyRequest(req,res,match[1],normalizeUpstreamPath(req.method,match[2],url.search));}sendJson(res,404,{error:'打开 / 使用控制台，或使用 /route/{routeId}/v1/* 调用 API'});}
function start(){
  if(cluster.isPrimary){ primaryStart(); return; }
  workerStart();
  return serverRef;
}
if(require.main===module)start();
module.exports={normalizeUsage,aggregate,filterRecords,buildAnalytics,dateRange,detectSource,detectPage,displayDimensionValue,displayPageValue,repairCorruptedDimensions,relabelUnmarkedRecords,deleteMatchingRecords,synchronizeArchiveFromUsage,encryptSecret,decryptSecret,loadConfig,publicProvider,publicRuntimeSettings,updateRuntimeSettings,runtimeSettingsFrom,balanceAdapterFor,fetchProviderBalance,fetchAllBalances,refreshBalances,balanceSnapshot,publicBalanceSnapshot,tokenGuardSettings,tokenGuardUncachedTokens,registerTokenGuardRequest,applyTokenGuardUsage,activeTokenGuardBlock,triggerTokenGuard,acknowledgeTokenGuardAlert,unblockTokenGuardSource,publicTokenGuardStatus,serverHandler,start,syncConfig,publicSyncConfig,saveSyncConfig,devices,createDevice,updateDevice,deleteDevice,publicDevice,deviceFromSyncToken,sanitizeSyncRecord,collectPull,syncSeqNext,getSyncSeq:()=>syncSeq,getSyncSeen:()=>syncSeen,getSyncState:()=>syncState,setSyncState:v=>{syncState={...syncState,...v};},loadSyncState,loadSyncIndex,syncOutboxAppend,outboxLineCount,runSyncCycle};
