import { describe, expect, it } from 'vitest';
import { permissionChanges } from './catalogue.js';

describe('audit record of a system-role permission change', () => {
  it('names what was added and removed', () => {
    expect(permissionChanges(['a.read', 'b.read'], ['b.read', 'c.read'])).toEqual([
      { field: 'permissions.added', before: null, after: 'c.read' },
      { field: 'permissions.removed', before: 'a.read', after: null },
    ]);
  });

  it('keeps every value within the 500 characters an audit change may hold', () => {
    const many = Array.from({ length: 80 }, (_, i) => `platform.permission-number-${i}.manage`);
    const changes = permissionChanges([], many);
    expect(changes.length).toBeGreaterThan(1);
    for (const change of changes) expect(change.after!.length).toBeLessThanOrEqual(500);
    expect(changes.flatMap((c) => c.after!.split(' '))).toEqual([...many].sort());
  });
});
