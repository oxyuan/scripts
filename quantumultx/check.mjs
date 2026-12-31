#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CONF = path.join(os.homedir(), 'Library/Mobile Documents/iCloud~com~crossutility~quantumult-x/Documents/Profiles/Mac-jVw27JRx.conf');
const confPath = process.argv.find(a => !a.startsWith('--') && a.endsWith('.conf')) || process.env.QX_CONF || DEFAULT_CONF;
const verbose = process.argv.includes('--verbose');

const ALLOWED_FILTER_TYPES = new Set(['host', 'host-suffix', 'host-keyword', 'host-wildcard', 'user-agent', 'ip-cidr', 'ip6-cidr', 'geoip', 'ip-asn', 'final']);
const SURGE_FILTER = {
  'DOMAIN': 'host', 'DOMAIN-SUFFIX': 'host-suffix', 'DOMAIN-KEYWORD': 'host-keyword', 'DOMAIN-WILDCARD': 'host-wildcard',
  'IP-CIDR': 'ip-cidr', 'IP-CIDR6': 'ip6-cidr', 'IP-ASN': 'ip-asn', 'GEOIP': 'geoip', 'USER-AGENT': 'user-agent',
};
const ALLOWED_ACTIONS = new Set([
  'reject', 'reject-200', 'reject-img', 'reject-dict', 'reject-array', '302', '307', 'header',
  'script-request-header', 'script-request-body', 'script-response-header', 'script-response-body',
  'script-echo-response', 'script-analyze-echo-response', 'response-body', 'request-body',
  'jsonjq-response-body', 'jsonjq-request-body', 'url-and-header',
]);

const errors = [];
const warnings = [];
const infos = [];
const err = (msg) => errors.push(msg);
const warn = (msg) => warnings.push(msg);
const info = (msg) => infos.push(msg);

function redact(url) {
  try {
    const u = new URL(url);
    for (const k of [...u.searchParams.keys()]) {
      if (/token|key|password|passwd|sign|auth|secret|sid/i.test(k)) u.searchParams.set(k, '***');
    }
    u.pathname = u.pathname.replace(/\/(subscribe|sub)\/[^/]+/i, '/$1/***');
    return u.toString();
  } catch {
    return url.replace(/(token|key|password|sign)=[^,&]+/gi, '$1=***');
  }
}

function parseOptions(parts) {
  const opts = {};
  for (const raw of parts) {
    const s = raw.trim();
    if (!s) continue;
    const i = s.indexOf('=');
    if (i < 0) opts[s] = 'true';
    else opts[s.slice(0, i).trim()] = s.slice(i + 1).trim();
  }
  return opts;
}

function parseRemoteLine(line) {
  let s = line.trim();
  let commented = false;
  while (s.startsWith(';')) { commented = true; s = s.slice(1).trim(); }
  if (!/^https?:\/\//i.test(s)) return null;
  const parts = s.split(',').map(x => x.trim());
  const url = parts[0];
  const opts = parseOptions(parts.slice(1));
  const enabled = 'enabled' in opts ? opts.enabled !== 'false' : !commented;
  return { url, opts, enabled };
}

async function readConfig() {
  const text = await fs.readFile(confPath, 'utf8');
  const sections = {};
  const remote = { filter_remote: [], rewrite_remote: [] };
  let sec = '';
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const sm = line.match(/^\[([^\]]+)\]$/);
    if (sm) { sec = sm[1]; sections[sec] = sections[sec] || []; continue; }
    if (!sec) continue;
    sections[sec].push(raw);
    if (sec === 'filter_remote' || sec === 'rewrite_remote') {
      const r = parseRemoteLine(line);
      if (r) remote[sec].push(r);
    }
  }
  return { text, sections, remote };
}

function parsePolicies(lines) {
  const names = new Set(['direct', 'proxy', 'reject']);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';') || line.startsWith('//')) continue;
    const m = line.match(/^(?:static|available|round-robin|url-latency-benchmark|dest-hash|ssid)=([^,]+),/);
    if (m) names.add(m[1].trim());
  }
  return names;
}

function parseMitmHostnames(lines) {
  const out = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;
    const m = line.match(/^hostname\s*=\s*(.+)$/i);
    if (m) out.push(...m[1].split(',').map(s => s.trim()).filter(Boolean));
  }
  return out;
}

const localRulesDir = path.join(__dirname, 'rules');
function mapUrlForFetch(url) {
  const localMatch = url.match(/^https:\/\/raw\.githubusercontent\.com\/oxyuan\/scripts\/[^/]+\/quantumultx\/rules\/([^/?]+)$/);
  const rawMatch = url.match(/^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/);
  if (rawMatch) return `https://cdn.jsdelivr.net/gh/${rawMatch[1]}/${rawMatch[2]}@${rawMatch[3]}/${rawMatch[4]}`;
  const ghRaw = url.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/raw\/([^/]+)\/(.+)$/);
  if (ghRaw) return `https://cdn.jsdelivr.net/gh/${ghRaw[1]}/${ghRaw[2]}@${ghRaw[3]}/${ghRaw[4]}`;
  return url;
}

async function fetchWithTimeout(url, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { 'user-agent': 'Quantumult%20X/1.9.0' }, signal: ctl.signal, redirect: 'follow' });
    const buf = Buffer.from(await res.arrayBuffer());
    return { status: res.status, buf };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchResource(url) {
  const localMatch = url.match(/^https:\/\/raw\.githubusercontent\.com\/oxyuan\/scripts\/[^/]+\/quantumultx\/rules\/([^/?]+)$/);
  if (localMatch) {
    const p = path.join(localRulesDir, localMatch[1]);
    try {
      return { status: 200, body: await fs.readFile(p, 'utf8'), source: 'local' };
    } catch (e) {
      return { status: 0, body: '', error: String(e), source: 'local' };
    }
  }
  const attempts = [mapUrlForFetch(url), url].filter((v, i, a) => a.indexOf(v) === i);
  let last = { status: 0, error: 'no attempt' };
  for (const target of attempts) {
    for (let i = 0; i < 2; i++) {
      try {
        const r = await fetchWithTimeout(target, 30000);
        if (r.status === 200 && r.buf.length > 0) return { status: 200, body: r.buf.toString('utf8'), source: target === url ? 'origin' : 'cdn' };
        last = { status: r.status, error: `HTTP ${r.status}`, body: r.buf.toString('utf8') };
      } catch (e) {
        last = { status: 0, error: String(e && e.message ? e.message : e) };
      }
    }
  }
  return last;
}

function looksLikeHtml(body) {
  return /^\s*<!doctype html|^\s*<html/i.test(body) || /^\s*\{/.test(body) && /"message"\s*:\s*"Not Found"/.test(body);
}

function validateFilterRule(line, ctx) {
  let s = line.trim();
  s = s.replace(/\s*\/\/.*$/, '').trim();
  const surge = s.match(/^([A-Za-z0-9-]+)[,\s]+(.+)$/);
  let type, value, policy;
  const isNative = ALLOWED_FILTER_TYPES.has(s.split(/[,\s]/)[0]);
  if (surge && !isNative && SURGE_FILTER[surge[1].toUpperCase()]) {
    type = SURGE_FILTER[surge[1].toUpperCase()];
    const rest = surge[2].split(',').map(x => x.trim());
    if (rest.length === 1) {
      const sp = rest[0].split(/\s+/);
      value = sp[0];
      policy = sp[1] || '';
    } else {
      value = rest[0];
      policy = rest[1] || '';
    }
    if (ctx.opts['opt-parser'] === 'false') {
      err(`${ctx.label}: opt-parser=false 但出现 Surge 格式规则: ${line.slice(0, 80)}`);
    }
  } else {
    const parts = s.split(',').map(x => x.trim());
    type = parts[0].toLowerCase();
    if (!ALLOWED_FILTER_TYPES.has(type)) {
      err(`${ctx.label}: 未知规则类型 [${parts[0]}] :: ${line.slice(0, 80)}`);
      return null;
    }
    value = parts[1];
    policy = type === 'final' ? (parts[1] || '') : (parts[2] || '');
    if (type === 'final') {
      if (!policy) err(`${ctx.label}: final 规则缺少策略 :: ${line}`);
      return { type: 'final', value: policy, policy };
    }
    if (!value) { err(`${ctx.label}: 规则缺少匹配值 :: ${line.slice(0, 80)}`); return null; }
  }
  if (type === 'final') return { type, value: policy, policy };
  if (type === 'ip-cidr' || type === 'ip6-cidr') {
    const [ip, prefix] = value.split('/');
    if (net.isIP(ip) === 0) err(`${ctx.label}: IP 格式无效 [${value}] :: ${line.slice(0, 80)}`);
    if (prefix !== undefined && (!/^\d+$/.test(prefix) || Number(prefix) < 0 || Number(prefix) > (type === 'ip-cidr' ? 32 : 128))) {
      err(`${ctx.label}: CIDR 前缀无效 [${value}]`);
    }
  }
  if (type === 'ip-asn' && !/^\d+$/.test(value)) err(`${ctx.label}: IP-ASN 值无效 [${value}]`);
  if (type === 'user-agent' && !value) err(`${ctx.label}: user-agent 值为空`);
  const forcePolicy = ctx.opts['force-policy'];
  if (!forcePolicy) {
    if (!policy) err(`${ctx.label}: 规则缺少策略且资源未设 force-policy :: ${line.slice(0, 80)}`);
    else if (!ctx.policies.has(policy) && !['direct', 'proxy', 'reject', 'no-resolve'].includes(policy)) {
      err(`${ctx.label}: 规则引用未定义策略 [${policy}] :: ${line.slice(0, 80)}`);
    }
  }
  return { type, value: (value || '').toLowerCase(), policy: policy.toLowerCase() };
}

function validateRewriteContent(body, ctx) {
  const lines = body.split('\n');
  const hostnames = [];
  const rules = [];
  const subresources = [];
  const hasSections = lines.some(l => /^\s*\[rewrite_local\]\s*$/i.test(l));
  const isJs = ctx.opts['opt-parser'] === 'true' && !hasSections && !lines.some(l => /\surl\s+\S/.test(l)) && /function\s+\w+|\$task|\$prefs|\$httpClient|\$request|\$response|=>/.test(body);
  if (isJs) {
    try { new vm.Script(body); } catch (e) { warn(`${ctx.label}: JS 语法检查失败 (${e.message})`); }
    return { hostnames, rules, subresources };
  }
  let section = hasSections ? 'skip' : 'root';
  for (const raw of lines) {
    const line = raw.trim();
    const sm = line.match(/^\[([^\]]+)\]$/);
    if (sm) {
      section = sm[1].toLowerCase();
      if (section === 'rewrite_local' || section === 'rewrite_remote') section = 'rewrite';
      continue;
    }
    if (!line || line.startsWith('#') || line.startsWith(';') || line.startsWith('//') || line.startsWith('!')) continue;
    if (section === 'mitm') {
      const hm = line.match(/^hostname\s*=\s*(.+)$/i);
      if (hm) hostnames.push(...hm[1].split(',').map(s => s.trim()).filter(Boolean));
      continue;
    }
    if (section !== 'root' && section !== 'rewrite') continue;
    const hostMatch = line.match(/^hostname\s*=\s*(.+)$/i);
    if (hostMatch) {
      hostnames.push(...hostMatch[1].split(',').map(s => s.trim()).filter(Boolean));
      continue;
    }
    const ruleMatch = line.match(/^(.+?)\s+(url(?:-and-header)?)\s+(\S.*)$/);
    if (!ruleMatch) {
      err(`${ctx.label}: 无法解析的重写行 :: ${line.slice(0, 100)}`);
      continue;
    }
    const regex = ruleMatch[1].trim();
    const actionText = ruleMatch[3].trim();
    const action = actionText.split(/\s+/)[0];
    if (!ALLOWED_ACTIONS.has(action)) {
      err(`${ctx.label}: 未知重写动作 [${action}] :: ${line.slice(0, 100)}`);
    }
    try {
      new RegExp(regex);
    } catch (e) {
      err(`${ctx.label}: 正则非法 [${regex.slice(0, 80)}] (${e.message})`);
    }
    rules.push({ regex, action });
    if (action.startsWith('script-') || action === 'url-and-header') {
      const urls = actionText.split(/\s+/).filter(t => /^https?:\/\//.test(t));
      if (urls.length === 0) err(`${ctx.label}: ${action} 缺少脚本 URL :: ${line.slice(0, 100)}`);
      for (const u of urls) subresources.push(u);
    }
  }
  return { hostnames, rules, subresources };
}

function hostCovers(pattern, target) {
  const p = pattern.toLowerCase(), t = target.toLowerCase();
  if (p === t) return true;
  if (p.includes('{{')) return false;
  if (p.startsWith('*.')) { const suf = p.slice(1); return t.endsWith(suf) || t === p.slice(2); }
  if (p.startsWith('*')) return t.endsWith(p.slice(1)) || t.includes(p.slice(1));
  if (p.includes('*')) {
    const re = new RegExp('^' + p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
    return re.test(t);
  }
  return false;
}

async function main() {
  const { sections, remote } = await readConfig();
  const policies = parsePolicies(sections.policy || []);
  const mitmHostnames = parseMitmHostnames(sections.mitm || []);
  const filterLocal = (sections.filter_local || []).filter(l => {
    const t = l.trim();
    return t && !t.startsWith('#') && !t.startsWith(';') && !t.startsWith('//') && !t.startsWith('[');
  });
  if (!filterLocal.some(l => /^final\s*,/i.test(l.trim()))) err('[filter_local] 缺少 final 规则');
  for (const l of filterLocal) {
    validateFilterRule(l, { label: '[filter_local]', opts: {}, policies });
  }

  const enabledFilterDup = new Map();
  const enabledRewriteDup = new Map();
  const declaredHostnames = [];
  const subresourceSet = new Map();

  for (const [section, items] of Object.entries(remote)) {
    for (const item of items) {
      const label = `[${section}] ${item.opts.tag || redact(item.url)}${item.enabled ? '' : ' (disabled)'}`;
      const res = await fetchResource(item.url);
      if (res.status !== 200 || !res.body || res.body.length === 0) {
        const msg = `${label}: 抓取失败 ${res.error || res.status} ${redact(item.url)}`;
        if (item.enabled) err(msg); else warn(msg);
        continue;
      }
      if (looksLikeHtml(res.body)) {
        const msg = `${label}: 返回 HTML/错误页而非规则内容`;
        if (item.enabled) err(msg); else warn(msg);
        continue;
      }
      const ctx = { label, opts: item.opts, policies };
      if (section === 'filter_remote') {
        const seen = new Set();
        let intraDup = 0;
        for (const raw of res.body.split('\n')) {
          const line = raw.trim();
          if (!line || line.startsWith('#') || line.startsWith(';') || line.startsWith('//') || line.startsWith('!')) continue;
          const rule = validateFilterRule(line, ctx);
          if (!rule || !item.enabled) continue;
          const key = rule.type + '|' + rule.value;
          if (seen.has(key)) { intraDup++; continue; }
          seen.add(key);
          if (!enabledFilterDup.has(key)) enabledFilterDup.set(key, new Set());
          enabledFilterDup.get(key).add(item.opts.tag || item.url);
        }
        if (intraDup && verbose) info(`${label}: 资源自身包含重复规则 ${intraDup} 条`);
      } else {
        const parsed = validateRewriteContent(res.body, ctx);
        declaredHostnames.push(...parsed.hostnames);
        if (item.enabled) {
          for (const rule of parsed.rules) {
            if (!enabledRewriteDup.has(rule.regex)) enabledRewriteDup.set(rule.regex, new Set());
            enabledRewriteDup.get(rule.regex).add(item.opts.tag || item.url);
          }
          for (const u of parsed.subresources) {
            if (!subresourceSet.has(u)) subresourceSet.set(u, new Set());
            subresourceSet.get(u).add(item.opts.tag || item.url);
          }
        }
      }
    }
  }

  const checkScripts = [...subresourceSet.entries()].map(async ([url, tags]) => {
    let res;
    try {
      res = await fetchWithTimeout(url, 30000);
    } catch (e) {
      err(`子资源抓取失败 [${[...tags].join(',')}] ${redact(url)} (${e.message})`);
      return;
    }
    if (res.status !== 200 || res.buf.length === 0) {
      err(`子资源异常 [${[...tags].join(',')}] HTTP ${res.status} ${redact(url)}`);
      return;
    }
    const body = res.buf.toString('utf8');
    if (looksLikeHtml(body)) {
      err(`子资源返回 HTML [${[...tags].join(',')}] ${redact(url)}`);
      return;
    }
    try { new vm.Script(body); } catch (e) { warn(`子资源 JS 语法异常 [${[...tags].join(',')}] ${redact(url)} (${e.message})`); }
  });
  await Promise.all(checkScripts);

  const dupFilters = [...enabledFilterDup.entries()].filter(([, tags]) => tags.size > 1);
  if (dupFilters.length) {
    info(`跨资源重复 filter 规则 ${dupFilters.length} 条（首个匹配生效，后者不会命中）`);
    if (verbose) for (const [key, tags] of dupFilters.slice(0, 200)) info(`  重复 filter ${key} <- ${[...tags].join(' | ')}`);
  }
  const dupRewrites = [...enabledRewriteDup.entries()].filter(([, tags]) => tags.size > 1);
  for (const [regex, tags] of dupRewrites) {
    warn(`跨资源重复 rewrite 正则 <- ${[...tags].join(' | ')} :: ${regex.slice(0, 100)}`);
  }
  const dupScripts = [...subresourceSet.entries()].filter(([, tags]) => tags.size > 1 && [...tags].some(t => !/个人重写|清理广告域名/.test(t)));
  for (const [url, tags] of dupScripts) {
    warn(`跨资源重复子资源 URL <- ${[...tags].join(' | ')} :: ${redact(url)}`);
  }

  const redundantMitm = mitmHostnames.filter(h => declaredHostnames.some(d => hostCovers(d, h)));
  if (redundantMitm.length) {
    warn(`[mitm] hostname 中已被启用重写资源声明的条目（可移除）: ${redundantMitm.join(', ')}`);
  }

  const tagCount = remote.filter_remote.length + remote.rewrite_remote.length;
  console.log(`配置文件: ${confPath}`);
  console.log(`远程资源: ${tagCount} 条（filter_remote ${remote.filter_remote.length}，rewrite_remote ${remote.rewrite_remote.length}）`);
  console.log(`子资源脚本: ${subresourceSet.size} 个`);
  console.log(`检查结果: 错误 ${errors.length}，警告 ${warnings.length}，提示 ${infos.length}`);
  for (const m of errors) console.log(`[ERROR] ${m}`);
  for (const m of warnings) console.log(`[WARN] ${m}`);
  for (const m of infos) console.log(`[INFO] ${m}`);
  process.exitCode = errors.length ? 1 : 0;
}

main().catch(e => { console.error(e); process.exit(1); });
