/**
 * auditPath: the request path recorded in an audit row, without the query
 * string.
 */
import { auditPath } from '../src/utils/audit-path';

describe('auditPath', () => {
  it('drops the query string', () => {
    expect(auditPath('/a/b?x=1')).toBe('/a/b');
  });

  it('leaves a path without a query string unchanged', () => {
    expect(auditPath('/a/b')).toBe('/a/b');
  });

  it('cuts at the first question mark', () => {
    expect(auditPath('/a?b?c')).toBe('/a');
  });

  it('returns an empty string for an empty string', () => {
    expect(auditPath('')).toBe('');
  });

  it('drops an empty query string', () => {
    expect(auditPath('/a/b?')).toBe('/a/b');
  });

  it('cuts at a semicolon, where the router also starts the query string', () => {
    expect(auditPath('/a/b;x=1')).toBe('/a/b');
  });

  it('cuts at a hash', () => {
    expect(auditPath('/a/b#x')).toBe('/a/b');
  });

  it('cuts at whichever of ?, ; and # comes first', () => {
    expect(auditPath('/a;b?c')).toBe('/a');
  });

  it('keeps the concrete path segments, ids included', () => {
    expect(auditPath('/api/v1/projects/7d0c5f1e-2b1a-4c55-9a51-3f0e0b8a1c2d/drawings?search=Zebrawood42&status=draft'))
      .toBe('/api/v1/projects/7d0c5f1e-2b1a-4c55-9a51-3f0e0b8a1c2d/drawings');
  });
});
