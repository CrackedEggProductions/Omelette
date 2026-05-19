const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');

const {
  assertArchiveDirectoryContentsSafe,
  hasSuspiciousArchiveEntryName
} = require('../src/backend/archive-safety');

test('archive safety flags project and system-looking folder markers', () => {
  assert.equal(hasSuspiciousArchiveEntryName('.git'), true);
  assert.equal(hasSuspiciousArchiveEntryName('package.json'), true);
  assert.equal(hasSuspiciousArchiveEntryName('Windows'), true);
  assert.equal(hasSuspiciousArchiveEntryName('holiday-photo.jpg'), false);
});

test('archive safety refuses to clear folders containing project markers', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'omelette-archive-safety-'));
  try {
    const archiveDir = path.join(tempRoot, 'Archive');
    await fs.mkdir(path.join(archiveDir, '.git'), { recursive: true });

    await assert.rejects(
      assertArchiveDirectoryContentsSafe(archiveDir),
      /contains \.git/
    );
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test('archive safety allows ordinary archive media folders', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'omelette-archive-safety-'));
  try {
    const archiveDir = path.join(tempRoot, 'Archive');
    await fs.mkdir(archiveDir, { recursive: true });
    await fs.writeFile(path.join(archiveDir, 'post-image.jpg'), '');

    assert.equal(await assertArchiveDirectoryContentsSafe(archiveDir), true);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});
