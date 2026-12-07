'use strict';
// Decides which backup objects may be removed. No network or disk access: easy to test.
const DAY = 86_400_000;

const DEFAULTS = {
  dailyDays: 14, weeklyDays: 35, monthlyDays: 366,
  /** Never go below this many complete backups per tier, however old they are. */
  keepNewest: 3,
  /** Objects younger than this are never removed, so a running backup is not disturbed. */
  graceDays: 7,
};

const stampDate = (stamp) => {
  const m = stamp.match(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z-[0-9a-f]{6}$/);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : NaN;
};

/**
 * File backups to keep: everything within dailyDays, then the newest of each ISO-like week
 * (7-day block) within weeklyDays, then the newest of each month within monthlyDays.
 */
function keptFileStamps(stamps, now, opt) {
  const sorted = [...stamps].sort().reverse();
  const keep = new Set(sorted.slice(0, opt.keepNewest));
  const slots = new Set();
  for (const s of sorted) {
    const t = stampDate(s);
    const age = (now - t) / DAY;
    if (age <= opt.dailyDays) keep.add(s);
    for (const [limit, slot] of [[opt.weeklyDays, `w${Math.floor(t / DAY / 7)}`], [opt.monthlyDays, `m${s.slice(0, 6)}`]]) {
      if (age <= limit && !slots.has(slot)) { slots.add(slot); keep.add(s); }
    }
  }
  return keep;
}

/**
 * @param objects   [{ key, modified }] of the whole backup storage
 * @param readList  async (key) => text of an objects.txt
 * @returns { remove: string[], keep: number, reasons: string[] }
 */
async function planRetention(objects, readList, { now = Date.now(), ...options } = {}) {
  const opt = { ...DEFAULTS, ...options };
  const remove = [];
  const notes = [];

  for (const [tier, days] of [['daily', opt.dailyDays], ['weekly', opt.weeklyDays], ['monthly', opt.monthlyDays]]) {
    const groups = new Map();
    for (const o of objects) {
      const m = o.key.match(/^db\/([a-z]+)\/(\d{8}T\d{6}Z-[0-9a-f]{6})\./);
      if (m && m[1] === tier) groups.set(m[2], [...(groups.get(m[2]) || []), o.key]);
    }
    const complete = [...groups].filter(([, keys]) => keys.some((k) => k.endsWith('.manifest.json'))).map(([s]) => s).sort().reverse();
    const always = new Set(complete.slice(0, opt.keepNewest));
    let removed = 0;
    for (const [stamp, keys] of groups) {
      if (!always.has(stamp) && (now - stampDate(stamp)) / DAY > Math.max(days, opt.graceDays)) { remove.push(...keys); removed++; }
    }
    notes.push(`db/${tier}: ${groups.size} backups, ${removed} to remove`);
  }

  const lists = objects.map((o) => o.key.match(/^files\/manifests\/(\d{8}T\d{6}Z-[0-9a-f]{6})\.objects\.txt$/)).filter(Boolean);
  const copies = objects.filter((o) => o.key.startsWith('files/objects/'));
  if (lists.length === 0) {
    notes.push(`files: no object list found, nothing is removed (${copies.length} copies)`);
    return { remove, notes };
  }
  const keep = keptFileStamps(lists.map((m) => m[1]), now, opt);
  // A backup without its list may still be running or was interrupted: the grace period decides.
  const referenced = new Set();
  for (const m of lists.filter((x) => keep.has(x[1]))) {
    const text = await readList(m[0]);
    const names = String(text || '').split('\n').filter(Boolean).map((l) => l.split('\t')[0]);
    if (!names[0] || !names[0].startsWith(`files/manifests/${m[1]}.`)) throw new Error(`${m[0]} cannot be read: nothing is removed`);
    for (const n of names) referenced.add(n);
  }
  let removedSets = 0;
  for (const o of objects.filter((x) => x.key.startsWith('files/manifests/'))) {
    const stamp = o.key.slice('files/manifests/'.length).split('.')[0];
    if (!keep.has(stamp) && (now - stampDate(stamp)) / DAY > opt.graceDays) { remove.push(o.key); if (o.key.endsWith('.objects.txt')) removedSets++; }
  }
  const stale = copies.filter((o) => !referenced.has(o.key) && (now - Date.parse(o.modified)) / DAY > opt.graceDays);
  remove.push(...stale.map((o) => o.key));
  notes.push(`files: ${lists.length} backups, ${removedSets} to remove; ${copies.length} copies, ${stale.length} no longer part of a kept backup`);
  return { remove, notes };
}

module.exports = { planRetention, keptFileStamps, stampDate, DEFAULTS };
