'use strict';
// In-memory S3-compatible service for tests: path style, bound to 127.0.0.1 on a free port.
// Every request's signature is checked with the AWS SDK's own signer (an implementation that is
// independent of lib/store.js), and each access key may only do what it was given.
const http = require('http');
const crypto = require('crypto');
const { SignatureV4 } = require('@smithy/signature-v4');

class Sha256 {
  constructor(secret) { this.h = secret ? crypto.createHmac('sha256', Buffer.from(secret)) : crypto.createHash('sha256'); }
  update(d) { this.h.update(typeof d === 'string' ? d : Buffer.from(d)); }
  async digest() { return new Uint8Array(this.h.digest()); }
}

const xmlEscape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** @param keys { [accessKeyId]: { secret, bucket, can: ['put','get','list','delete','settings'] } } */
function startS3Stub(keys, { pageSize = 3 } = {}) {
  const buckets = new Map();
  const bucketOf = (name) => { if (!buckets.has(name)) buckets.set(name, new Map()); return buckets.get(name); };
  const log = [];
  const settings = new Map();
  let failNext = 0;

  async function signatureGood(req, u, secret, accessKeyId) {
    const auth = req.headers.authorization || '';
    const signedNames = (auth.match(/SignedHeaders=([^,]+)/) || [])[1];
    const region = (auth.match(/Credential=[^/]+\/\d{8}\/([^/]+)\//) || [])[1];
    const sent = (auth.match(/Signature=([0-9a-f]{64})/) || [])[1];
    if (!signedNames || !region || !sent) return false;
    const headers = {};
    for (const n of signedNames.split(';')) headers[n] = req.headers[n];
    const query = {};
    for (const [k, v] of u.searchParams) query[k] = v;
    const signer = new SignatureV4({ credentials: { accessKeyId, secretAccessKey: secret }, region, service: 's3', sha256: Sha256, uriEscapePath: false, applyChecksum: false });
    const d = req.headers['x-amz-date'];
    const signingDate = new Date(d.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z'));
    const out = await signer.sign({ method: req.method, protocol: 'http:', hostname: '127.0.0.1', path: u.pathname, query, headers }, { signingDate });
    return (out.headers.authorization.match(/Signature=([0-9a-f]{64})/) || [])[1] === sent;
  }

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const parts = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const bucketName = parts.shift();
    const key = parts.join('/');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      const answer = (status, code, text = '', headers = {}) => {
        log.push(`${req.method}${!key && (u.searchParams.has('versioning') || u.searchParams.has('object-lock')) ? ' settings' : ''} /${bucketName}/${key} ${status}${code ? ` ${code}` : ''}`);
        const payload = code ? `<?xml version="1.0"?><Error><Code>${code}</Code></Error>` : text;
        res.writeHead(status, { 'content-length': Buffer.byteLength(payload), ...headers });
        res.end(req.method === 'HEAD' ? undefined : payload);
      };
      if (failNext > 0) { failNext--; return answer(503, 'SlowDown'); }
      const id = ((req.headers.authorization || '').match(/Credential=([^/]+)\//) || [])[1];
      const account = keys[id];
      if (!account || account.bucket !== bucketName) return answer(403, 'AccessDenied');
      if (!(await signatureGood(req, u, account.secret, id))) return answer(403, 'SignatureDoesNotMatch');
      if (crypto.createHash('sha256').update(body).digest('hex') !== req.headers['x-amz-content-sha256']) return answer(400, 'XAmzContentSHA256Mismatch');
      const setting = !key && (u.searchParams.has('versioning') || u.searchParams.has('object-lock'));
      const action = setting ? 'settings' : !key ? 'list' : { PUT: 'put', GET: 'get', HEAD: 'get', DELETE: 'delete' }[req.method];
      if (!account.can.includes(action)) return answer(403, 'AccessDenied');
      const bucket = bucketOf(bucketName);
      if (action === 'settings') {
        const s = settings.get(bucketName) || {};
        if (u.searchParams.has('versioning')) return answer(200, null, `<?xml version="1.0"?><VersioningConfiguration>${s.versioning ? `<Status>${s.versioning}</Status>` : ''}</VersioningConfiguration>`);
        if (!s.objectLock) return answer(404, 'ObjectLockConfigurationNotFoundError');
        return answer(200, null, '<?xml version="1.0"?><ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled></ObjectLockConfiguration>');
      }
      if (action === 'list') {
        const prefix = u.searchParams.get('prefix') || '';
        const all = [...bucket.keys()].filter((k) => k.startsWith(prefix)).sort();
        const from = Number(u.searchParams.get('continuation-token') || 0);
        const page = all.slice(from, from + pageSize);
        const more = from + pageSize < all.length;
        return answer(200, null, `<?xml version="1.0"?><ListBucketResult><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${from + pageSize}</NextContinuationToken>` : ''}${page.map((k) => `<Contents><Key>${xmlEscape(k)}</Key><LastModified>${bucket.get(k).modified}</LastModified><ETag>&quot;${bucket.get(k).etag}&quot;</ETag><Size>${bucket.get(k).body.length}</Size></Contents>`).join('')}</ListBucketResult>`);
      }
      if (action === 'put') {
        const md5 = crypto.createHash('md5').update(body);
        const contentMd5 = req.headers['content-md5'];
        if (contentMd5 !== undefined && contentMd5 !== md5.copy().digest('base64')) return answer(400, 'BadDigest');
        // As in S3: an upload into a bucket with object lock (default retention) needs Content-MD5.
        if ((settings.get(bucketName) || {}).objectLock && contentMd5 === undefined) return answer(400, 'InvalidRequest');
        const signedHeaders = ((req.headers.authorization || '').match(/SignedHeaders=([^,]+)/) || [])[1];
        bucket.set(key, { body, etag: md5.digest('hex'), modified: new Date().toISOString(), contentType: req.headers['content-type'], cacheControl: req.headers['cache-control'], contentMd5, signedHeaders });
        return answer(200, null);
      }
      if (action === 'delete') { bucket.delete(key); return answer(204, null); }
      const o = bucket.get(key);
      if (!o) return answer(404, 'NoSuchKey');
      log.push(`${req.method} /${bucketName}/${key} 200`);
      res.writeHead(200, { 'content-length': o.body.length, 'content-type': o.contentType || 'application/octet-stream', ...(o.cacheControl ? { 'cache-control': o.cacheControl } : {}) });
      return res.end(req.method === 'HEAD' ? undefined : o.body);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      endpoint: `http://127.0.0.1:${server.address().port}`,
      host: `127.0.0.1:${server.address().port}`,
      bucket: bucketOf,
      setBucket: (name, s) => settings.set(name, s),
      log,
      failNext: (n) => { failNext = n; },
      close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
    }));
  });
}

module.exports = { startS3Stub };
