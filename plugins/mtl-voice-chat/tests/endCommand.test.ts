import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isEndCommand } from '../src/endCommand.ts';

test('isEndCommand', () => {
  for (const t of ['대화 끝.', ' End chat! ', '대화종료', 'stop chat', '대화끝']) assert.equal(isEndCommand(t), true, t);
  for (const t of ['대화 끝나면 뭐 하지', 'end chat later', '']) assert.equal(isEndCommand(t), false, t);
});
