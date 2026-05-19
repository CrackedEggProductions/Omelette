const test = require('node:test');
const assert = require('node:assert/strict');

const CommentGenerator = require('../modules/comment-generator/comment-schema');

test('comment generator hydrates legacy entries and generates trimmed output', () => {
  const generator = new CommentGenerator();
  generator.hydrate({
    fields: [
      {
        id: 7,
        name: 'Bucket 1',
        alwaysInclude: true,
        entries: ['  Hello there  ', '']
      },
      {
        id: 9,
        name: 'Optional',
        alwaysInclude: false,
        includeProbability: 0,
        entries: [{ id: 4, label: 'Entry 4', text: 'This should not appear' }]
      }
    ]
  });

  const snapshot = generator.snapshot();
  assert.equal(snapshot[0].id, 7);
  assert.equal(snapshot[0].entries[0].label, 'Entry 1');
  assert.equal(snapshot[1].entries[0].id, 4);

  const originalRandom = Math.random;
  Math.random = () => 0;
  try {
    assert.equal(generator.randomComment(), 'Hello there');
  } finally {
    Math.random = originalRandom;
  }
});

test('comment generator resequences default bucket and entry names after removals', () => {
  const generator = new CommentGenerator();
  const first = generator.addBucket('');
  const second = generator.addBucket('');
  const firstEntry = generator.addEntry(second.id, {});
  generator.addEntry(second.id, {});

  assert.equal(first.name, 'Bucket 1');
  assert.equal(second.name, 'Bucket 2');
  assert.equal(firstEntry.label, 'Entry 1');

  assert.equal(generator.removeBucket(first.id), true);
  assert.equal(generator.removeEntry(second.id, firstEntry.id), true);

  const snapshot = generator.snapshot();
  assert.equal(snapshot[0].name, 'Bucket 1');
  assert.equal(snapshot[0].entries[0].label, 'Entry 1');
});

test('comment generator separates included buckets with a blank line', () => {
  const generator = new CommentGenerator();
  const intro = generator.addBucket('Intro', { alwaysInclude: true });
  const callToAction = generator.addBucket('CTA', { alwaysInclude: true });
  generator.addEntry(intro.id, { text: 'Fresh batch out now' });
  generator.addEntry(callToAction.id, { text: 'Drop a comment to claim yours' });

  assert.equal(generator.randomComment(), 'Fresh batch out now\r\n\r\nDrop a comment to claim yours');
});

test('comment generator can move buckets and preserve the new output order', () => {
  const generator = new CommentGenerator();
  const first = generator.addBucket('First', { alwaysInclude: true });
  const second = generator.addBucket('Second', { alwaysInclude: true });
  generator.addEntry(first.id, { text: 'alpha' });
  generator.addEntry(second.id, { text: 'beta' });

  const moved = generator.moveBucket(second.id, -1);

  assert.equal(moved?.id, second.id);
  assert.deepEqual(generator.snapshot().map((bucket) => bucket.name), ['Second', 'First']);
  assert.equal(generator.randomComment(), 'beta\r\n\r\nalpha');
});
