'use strict';
// Decides whether a restore may write to a target. Everything here refuses by default.

const NAME_RULE = /(^|[^a-z0-9])(restore|restored|drill)([^a-z0-9]|$)/i;
const list = (text) => String(text || '').split(/[\s,]+/).filter(Boolean);

/**
 * The reasons a database target is refused (empty = allowed).
 * @param t.address          "host:port/database" as reported by the connection
 * @param t.confirmed        what the operator typed
 * @param t.identity         "<cluster id>/<database id>" of the target, or "unavailable"
 * @param t.sourceIdentity   the same for the database the backup was taken from
 * @param t.existingObjects  number of tables, types and functions already there
 * @param t.liveDatabases    LIVE_DATABASES: "host:port/database" entries never to be written to
 * @param t.anyName          --any-name: the name does not say "restore" or "drill"
 */
function refuseDatabase(t) {
  const reasons = [];
  const address = String(t.address || '').toLowerCase();
  const live = list(t.liveDatabases).map((x) => x.toLowerCase());
  const database = address.split('/').slice(1).join('/');
  const known = (v) => /^\d+\/\d+$/.test(String(v || ''));
  if (!/^.+:\d+\/.+$/.test(address)) reasons.push('the target address could not be determined');
  if (live.length === 0) reasons.push('LIVE_DATABASES is empty: list the live database (host:port/database) so that it can be refused');
  if (live.some((x) => !/^.+:\d+\/.+$/.test(x))) reasons.push('every LIVE_DATABASES entry must look like host:port/database');
  if (live.includes(address)) reasons.push('the target is listed in LIVE_DATABASES');
  if (t.confirmed !== t.address) reasons.push(`--confirm-target must be exactly ${t.address}`);
  if (!Number.isInteger(t.existingObjects) || t.existingObjects !== 0) reasons.push(`the target is not empty (${t.existingObjects} tables, types or functions)`);
  if (known(t.identity) && t.identity === t.sourceIdentity) reasons.push('the target is the database this backup was taken from');
  if (!NAME_RULE.test(database)) {
    if (!t.anyName) reasons.push('the database name does not contain "restore" or "drill" (see --any-name)');
    else if (!known(t.identity) || !known(t.sourceIdentity)) reasons.push('--any-name needs the identity of both servers, and one of them is unavailable');
    else if (t.identity.split('/')[0] === t.sourceIdentity.split('/')[0]) reasons.push('--any-name is only for another database server than the one the backup came from');
  }
  return reasons;
}

/** The reasons a file storage target is refused. Names are the describe() text of a store. */
function refuseStorage(t) {
  const reasons = [];
  const norm = (s) => s.toLowerCase().replace(/\/+$/, '');
  const live = list(t.liveStorage).map(norm);
  const target = norm(t.target);
  const inside = (a, b) => a === b || (a.startsWith('dir:') && (a.startsWith(`${b}/`) || b.startsWith(`${a}/`)));
  if (live.length === 0) reasons.push('LIVE_STORAGE is empty: list the live storage (for example s3:<endpoint host>/<bucket>) so that it can be refused');
  if (live.some((x) => !/^(s3|dir):./.test(x))) reasons.push('every LIVE_STORAGE entry must start with s3: or dir:');
  if (live.some((x) => inside(target, x))) reasons.push('the target is listed in LIVE_STORAGE');
  if (t.source && inside(target, norm(t.source))) reasons.push('the target is the storage this backup was taken from');
  if (inside(target, norm(t.backup))) reasons.push('the target is the backup storage');
  if (t.confirmed !== t.target) reasons.push(`--confirm-target must be exactly ${t.target}`);
  if (t.existingObjects !== 0) reasons.push(`the target is not empty (${t.existingObjects} objects)`);
  if (!NAME_RULE.test(target.split('/').pop()) && !t.anyName) reasons.push('the bucket or directory name does not contain "restore" or "drill" (see --any-name)');
  return reasons;
}

module.exports = { refuseDatabase, refuseStorage, NAME_RULE };
