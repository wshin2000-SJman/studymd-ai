import { test } from 'node:test';
import assert from 'node:assert/strict';
import { restoreVersionFlow } from '../src/utils/historyRestore.ts';

function deps(over: Partial<Parameters<typeof restoreVersionFlow>[0]> = {}) {
  const calls: string[] = [];
  let dirty = over.hasUnsavedEdits ? undefined : false;
  const d = {
    confirm: () => {
      calls.push('confirm');
      return true;
    },
    hasUnsavedEdits: () => dirty ?? true,
    saveFirst: async () => {
      calls.push('save');
      return 'saved' as const;
    },
    restore: async () => {
      calls.push('restore');
      return 'restored' as const;
    },
    ...over,
  };
  return { d, calls, setDirty: (v: boolean) => (dirty = v) };
}

test('restore asks first and does nothing when cancelled', async () => {
  const { d, calls } = deps({ confirm: () => false });
  assert.equal(await restoreVersionFlow(d), 'cancelled');
  assert.deepEqual(calls, []);
});

test('restore without unsaved typing restores right away', async () => {
  const { d, calls } = deps();
  assert.equal(await restoreVersionFlow(d), 'restored');
  assert.deepEqual(calls, ['confirm', 'restore']);
});

test('unsaved typing is saved first; if that fails nothing is restored', async () => {
  let dirty = true;
  const calls: string[] = [];
  const res = await restoreVersionFlow({
    confirm: () => true,
    hasUnsavedEdits: () => dirty,
    saveFirst: async () => {
      calls.push('save');
      return 'failed';
    },
    restore: async () => {
      calls.push('restore');
      return 'restored';
    },
  });
  assert.equal(res, 'save_failed');
  assert.deepEqual(calls, ['save']);
  // Saved, but typing arrived meanwhile: still refused.
  const res2 = await restoreVersionFlow({
    confirm: () => true,
    hasUnsavedEdits: () => dirty,
    saveFirst: async () => 'saved',
    restore: async () => 'restored',
  });
  assert.equal(res2, 'save_failed');
  // Saved and clean: restored.
  const res3 = await restoreVersionFlow({
    confirm: () => true,
    hasUnsavedEdits: () => dirty,
    saveFirst: async () => {
      dirty = false;
      return 'saved';
    },
    restore: async () => 'restored',
  });
  assert.equal(res3, 'restored');
});
