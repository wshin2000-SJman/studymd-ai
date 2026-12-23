import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canDelete, canRestore, emptyableIds } from '../src/utils/trashItems.ts';
import type { TrashItem } from '../src/types.ts';

const item = (id: string, kind: TrashItem['kind']): TrashItem => ({
  id, kind, original_path: id, known_path: kind !== 'outside', deleted_at: '', size: 0,
});

test('items made outside the app stay listed but get no actions', () => {
  const items = [item('n', 'note'), item('f', 'folder'), item('x.jpg', 'file'), item('a:b', 'outside')];
  assert.deepEqual(emptyableIds(items), ['n', 'f', 'x.jpg']);
  assert.deepEqual(items.map(canRestore), [true, true, false, false]);
  assert.deepEqual(items.map(canDelete), [true, true, true, false]);
  assert.deepEqual(emptyableIds([item('a:b', 'outside')]), []);
});
