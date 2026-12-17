/**
 * The request path recorded in an audit row: the URL up to its first '?'.
 *
 * The concrete path segments, ids included, are kept, so the audit trail shows
 * which record was asked for. The query string is dropped: it can carry what a
 * user typed into a search box, and the service does not keep searches.
 */
export function auditPath(url: string): string {
  const queryStart = url.indexOf('?');
  return queryStart === -1 ? url : url.slice(0, queryStart);
}
