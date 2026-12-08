'use strict';
// Object stores used by the backup tooling: any S3-compatible service, or a local directory.
// Plain Node.js (18 or newer), no packages to install.
//
// A store is configured by environment variables with a prefix, for example BACKUP:
//   BACKUP_STORE=s3 | dir
//   dir:  BACKUP_DIR
//   s3:   BACKUP_S3_ENDPOINT, BACKUP_S3_BUCKET, BACKUP_S3_REGION, BACKUP_S3_ACCESS_KEY_ID,
//         BACKUP_S3_SECRET_ACCESS_KEY, BACKUP_S3_FORCE_PATH_STYLE (true|false, default true)
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');

const EMPTY_SHA256 = crypto.createHash('sha256').update('').digest('hex');
/** The S3 limit for a single PUT. Larger files need multipart uploads, which this tool does not do. */
const MAX_SINGLE_PUT = 5 * 1024 * 1024 * 1024;

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();

async function sha256File(file) {
  const h = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) h.update(chunk);
  return h.digest('hex');
}

/** SHA-256 (hex) and MD5 (base64, the Content-MD5 form) of a file, read once. */
async function uploadHashes(file) {
  const sha = crypto.createHash('sha256');
  const md5 = crypto.createHash('md5');
  for await (const chunk of fs.createReadStream(file)) { sha.update(chunk); md5.update(chunk); }
  return { sha256: sha.digest('hex'), md5: md5.digest('base64') };
}

/** Percent-encodes everything except RFC 3986 unreserved characters, as SigV4 requires. */
function encodeRfc3986(text) {
  return encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Refuses keys that could leave a directory store or that S3 clients disagree about. */
function assertSafeKey(key) {
  const bad = typeof key !== 'string' || key === '' || key.length > 1024 || /[\0-\x1f\x7f\\]/.test(key)
    || key.split('/').some((s) => s === '' || s === '.' || s === '..') || /^[A-Za-z]:/.test(key);
  if (bad) throw new Error(`unsafe object key ${JSON.stringify(key)}`);
}

/**
 * AWS Signature Version 4, header form. `query` is an object, `headers` must already hold every
 * header that has to be signed. Returns the headers to send.
 */
function signV4({ method, host, canonicalPath, query = {}, headers = {}, payloadHash, region, accessKeyId, secretAccessKey, now = new Date(), service = 's3' }) {
  const amzDate = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const all = { host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  for (const [k, v] of Object.entries(headers)) all[k.toLowerCase()] = String(v).trim().replace(/\s+/g, ' ');
  const names = Object.keys(all).sort();
  const canonicalQuery = Object.keys(query)
    .map((k) => [encodeRfc3986(k), encodeRfc3986(String(query[k]))])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`).join('&');
  const canonicalRequest = [method, canonicalPath, canonicalQuery, ...names.map((n) => `${n}:${all[n]}`), '', names.join(';'), payloadHash].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonicalRequest)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), service), 'aws4_request');
  const signature = crypto.createHmac('sha256', key).update(toSign).digest('hex');
  return {
    canonicalQuery,
    headers: { ...all, authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` },
  };
}

const xmlDecode = (s) => s.replace(/&(lt|gt|quot|apos|amp|#x?[0-9A-Fa-f]+);/g, (all, e) => {
  const named = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
  if (named[e]) return named[e];
  return String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
});
const xmlTag = (xml, tag) => {
  const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return m ? xmlDecode(m[1]) : null;
};

/** Streams `input` into `file` (written under a temporary name first); returns size and SHA-256. */
async function saveStream(input, file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${crypto.randomBytes(6).toString('hex')}.part`;
  const hash = crypto.createHash('sha256');
  let size = 0;
  const meter = new Transform({ transform(chunk, _enc, cb) { hash.update(chunk); size += chunk.length; cb(null, chunk); } });
  try {
    await pipeline(input, meter, fs.createWriteStream(tmp, { mode: 0o600 }));
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  return { size, sha256: hash.digest('hex') };
}

class StoreError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

class S3Store {
  constructor(cfg) {
    this.cfg = cfg;
    const u = new URL(cfg.endpoint);
    if (u.protocol !== 'https:' && !/^(127\.0\.0\.1|localhost|\[::1\])$/.test(u.hostname)) {
      throw new Error(`${cfg.prefix}_S3_ENDPOINT must use https`);
    }
    if (u.pathname !== '/' || u.search) throw new Error(`${cfg.prefix}_S3_ENDPOINT must be a host without a path`);
    this.url = u;
    this.host = cfg.pathStyle ? u.host : `${cfg.bucket}.${u.host}`;
    this.hostname = cfg.pathStyle ? u.hostname : `${cfg.bucket}.${u.hostname}`;
  }

  /** Short public identity, used in confirmations: no credentials. */
  describe() { return `s3:${this.url.host.toLowerCase()}/${this.cfg.bucket}`; }

  objectPath(key) {
    const parts = key === null ? [] : key.split('/');
    if (this.cfg.pathStyle) parts.unshift(this.cfg.bucket);
    return `/${parts.map(encodeRfc3986).join('/')}`;
  }

  async once(method, key, { query, headers, unsigned = {}, file, size, payloadHash = EMPTY_SHA256, sink } = {}) {
    const canonicalPath = this.objectPath(key);
    const signed = signV4({
      method, host: this.host, canonicalPath, query, headers, payloadHash,
      region: this.cfg.region, accessKeyId: this.cfg.accessKeyId, secretAccessKey: this.cfg.secretAccessKey,
    });
    const lib = this.url.protocol === 'https:' ? https : http;
    const requestHeaders = { ...signed.headers, ...unsigned };
    if (file) requestHeaders['content-length'] = size;
    return new Promise((resolve, reject) => {
      const req = lib.request({
        method, hostname: this.hostname.replace(/^\[|\]$/g, ''), port: this.url.port || undefined,
        path: canonicalPath + (signed.canonicalQuery ? `?${signed.canonicalQuery}` : ''), headers: requestHeaders,
      }, async (res) => {
        try {
          if (sink && res.statusCode === 200) { resolve({ status: 200, headers: res.headers, saved: await sink(res) }); return; }
          const chunks = [];
          for await (const c of res) chunks.push(c);
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') });
        } catch (err) { reject(err); }
      });
      req.setTimeout(120_000, () => req.destroy(new Error('no answer for 120 seconds')));
      req.on('error', reject);
      if (file) fs.createReadStream(file).on('error', (e) => req.destroy(e)).pipe(req);
      else req.end();
    });
  }

  /** Retries network failures, 429 and 5xx answers; every other refusal is returned at once. */
  async request(method, key, opts) {
    let last;
    for (let attempt = 1; attempt <= 4; attempt++) {
      if (attempt > 1) await new Promise((r) => setTimeout(r, this.cfg.retryDelayMs * 2 ** (attempt - 2)));
      try {
        const res = await this.once(method, key, opts);
        if (res.status < 500 && res.status !== 429) return res;
        last = new StoreError(`HTTP ${res.status}`, res.status);
      } catch (err) { last = err; }
    }
    throw new StoreError(`${method} ${key === null ? '(bucket)' : key} on ${this.describe()} failed: ${last.message}`, last.status);
  }

  fail(method, key, res) {
    const code = res.body ? xmlTag(res.body, 'Code') : null;
    return new StoreError(`${method} ${key === null ? '(bucket)' : key} on ${this.describe()} refused: HTTP ${res.status}${code ? ` ${code}` : ''}`, res.status);
  }

  async put(key, file, meta = {}) {
    assertSafeKey(key);
    const { size } = fs.statSync(file);
    if (size > MAX_SINGLE_PUT) throw new Error(`${key}: ${size} bytes is over the 5 GiB limit of a single upload`);
    // The payload hash is signed, so the service refuses an upload damaged on the way. Content-MD5
    // is signed as well: S3 requires it for an upload into a bucket with an object lock retention.
    const { sha256: payloadHash, md5 } = await uploadHashes(file);
    const headers = { 'content-type': meta.contentType || 'application/octet-stream', 'content-md5': md5 };
    // Not signed, like in the AWS SDKs: a proxy on the way may rewrite this header.
    const unsigned = meta.cacheControl ? { 'cache-control': meta.cacheControl } : {};
    const res = await this.request('PUT', key, { headers, unsigned, file, size, payloadHash });
    if (res.status !== 200) throw this.fail('PUT', key, res);
    return { size, sha256: payloadHash };
  }

  /** Downloads to `file`; returns null when the object does not exist. */
  async get(key, file) {
    assertSafeKey(key);
    const res = await this.request('GET', key, { sink: (stream) => saveStream(stream, file) });
    if (res.status === 404) return null;
    if (res.status !== 200) throw this.fail('GET', key, res);
    const announced = res.headers['content-length'];
    if (announced !== undefined && Number(announced) !== res.saved.size) throw new Error(`${key}: download is incomplete`);
    return { ...res.saved, contentType: res.headers['content-type'] || null, cacheControl: res.headers['cache-control'] || null };
  }

  async head(key) {
    assertSafeKey(key);
    const res = await this.request('HEAD', key, {});
    if (res.status === 404) return null;
    if (res.status !== 200) throw this.fail('HEAD', key, res);
    return { size: Number(res.headers['content-length']) };
  }

  /**
   * What the bucket reports about keeping earlier versions: versioning status and object lock.
   * `denied` lists the questions the key may not ask.
   */
  async protection() {
    const result = { versioning: null, objectLock: null, denied: [] };
    const v = await this.request('GET', null, { query: { versioning: '' } });
    if (v.status === 200) result.versioning = xmlTag(v.body, 'Status') || 'never enabled';
    else if (v.status === 403 && xmlTag(v.body, 'Code') === 'AccessDenied') result.denied.push('versioning');
    else throw this.fail('GET versioning of', null, v);
    const l = await this.request('GET', null, { query: { 'object-lock': '' } });
    if (l.status === 200) result.objectLock = xmlTag(l.body, 'ObjectLockEnabled') === 'Enabled';
    else if (l.status === 404) result.objectLock = false;
    else if (l.status === 403 && xmlTag(l.body, 'Code') === 'AccessDenied') result.denied.push('object lock');
    else throw this.fail('GET object lock of', null, l);
    return result;
  }

  async list(prefix = '') {
    const out = [];
    let token = null;
    do {
      const query = { 'list-type': '2', 'max-keys': '1000' };
      if (prefix) query.prefix = prefix;
      if (token) query['continuation-token'] = token;
      const res = await this.request('GET', null, { query });
      if (res.status !== 200) throw this.fail('LIST', null, res);
      for (const m of res.body.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        out.push({ key: xmlTag(m[1], 'Key'), size: Number(xmlTag(m[1], 'Size')), version: xmlTag(m[1], 'ETag') || '', modified: xmlTag(m[1], 'LastModified') });
      }
      token = xmlTag(res.body, 'IsTruncated') === 'true' ? xmlTag(res.body, 'NextContinuationToken') : null;
      if (xmlTag(res.body, 'IsTruncated') === 'true' && !token) throw new Error('the listing is incomplete: no continuation token');
    } while (token);
    return out;
  }

  async delete(key) {
    assertSafeKey(key);
    const res = await this.request('DELETE', key, {});
    if (![200, 204, 404].includes(res.status)) throw this.fail('DELETE', key, res);
  }
}

class DirStore {
  constructor(cfg) { this.root = path.resolve(cfg.dir); this.prefix = cfg.prefix; }

  describe() {
    const real = fs.existsSync(this.root) ? fs.realpathSync.native(this.root) : this.root;
    const shown = real.replace(/\\/g, '/');
    return `dir:${process.platform === 'win32' ? shown.toLowerCase() : shown}`;
  }

  file(key) {
    assertSafeKey(key);
    return path.join(this.root, ...key.split('/'));
  }

  requireRoot() { if (!fs.existsSync(this.root)) throw new Error(`${this.prefix}_DIR does not exist: ${this.root}`); }

  async put(key, file) {
    this.requireRoot();
    return saveStream(fs.createReadStream(file), this.file(key));
  }

  async get(key, file) {
    this.requireRoot();
    const from = this.file(key);
    if (!fs.existsSync(from) || !fs.statSync(from).isFile()) return null;
    return { ...(await saveStream(fs.createReadStream(from), file)), contentType: null, cacheControl: null };
  }

  async head(key) {
    this.requireRoot();
    const f = this.file(key);
    return fs.existsSync(f) && fs.statSync(f).isFile() ? { size: fs.statSync(f).size } : null;
  }

  async list(prefix = '') {
    this.requireRoot();
    const out = [];
    const walk = (dir, base) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const key = base ? `${base}/${e.name}` : e.name;
        if (e.isDirectory()) walk(path.join(dir, e.name), key);
        else if (e.isFile() && !/\.(part|tmp)$/.test(e.name) && key.startsWith(prefix)) {
          const s = fs.statSync(path.join(dir, e.name));
          out.push({ key, size: s.size, version: `${s.mtimeMs}`, modified: s.mtime.toISOString() });
        }
      }
    };
    walk(this.root, '');
    return out.sort((a, b) => (a.key < b.key ? -1 : 1));
  }

  async delete(key) { fs.rmSync(this.file(key), { force: true }); }
}

function openStore(prefix, env = process.env) {
  const value = (name, fallback) => {
    const v = env[`${prefix}_${name}`];
    if (v !== undefined && v !== '') return v;
    if (fallback !== undefined) return fallback;
    throw new Error(`${prefix}_${name} is not set`);
  };
  const kind = value('STORE');
  if (kind === 'dir') return new DirStore({ prefix, dir: value('DIR') });
  if (kind !== 's3') throw new Error(`${prefix}_STORE must be s3 or dir`);
  return new S3Store({
    prefix,
    endpoint: value('S3_ENDPOINT'),
    bucket: value('S3_BUCKET'),
    region: value('S3_REGION', 'auto'),
    accessKeyId: value('S3_ACCESS_KEY_ID'),
    secretAccessKey: value('S3_SECRET_ACCESS_KEY'),
    pathStyle: value('S3_FORCE_PATH_STYLE', 'true') === 'true',
    retryDelayMs: Number(value('S3_RETRY_DELAY_MS', '1000')),
  });
}

module.exports = { openStore, signV4, sha256File, assertSafeKey, S3Store, DirStore, StoreError };
