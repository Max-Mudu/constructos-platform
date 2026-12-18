/**
 * The request path recorded in an audit row: the URL up to the first '?', ';'
 * or '#'. Fastify's router starts the query string at any of the three (';'
 * because its useSemicolonDelimiter option is on by default in Fastify 4). The
 * paths of this API never contain them, so no part of the path is lost.
 *
 * The concrete path segments, ids included, are kept, so the audit trail shows
 * which record was asked for. The query string is dropped: it can carry what a
 * user typed into a search box, and the service does not keep searches.
 */
export function auditPath(url: string): string {
  const queryStart = url.search(/[?;#]/);
  return queryStart === -1 ? url : url.slice(0, queryStart);
}
