const fs = require('fs');

const SUSPICIOUS_ARCHIVE_ENTRY_NAMES = new Set([
  '.git',
  '.svn',
  '.hg',
  'node_modules',
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'windows',
  'program files',
  'program files (x86)',
  'users'
]);

function hasSuspiciousArchiveEntryName(name) {
  return SUSPICIOUS_ARCHIVE_ENTRY_NAMES.has(String(name || '').trim().toLowerCase());
}

async function assertArchiveDirectoryContentsSafe(directoryPath) {
  const entries = await fs.promises.readdir(directoryPath, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') {
      return [];
    }
    throw error;
  });
  const suspicious = entries.find((entry) => hasSuspiciousArchiveEntryName(entry.name));
  if (suspicious) {
    throw new Error(`Archive cleanup refused because the selected folder contains ${suspicious.name}. Choose a dedicated Archive folder.`);
  }
  return true;
}

module.exports = {
  assertArchiveDirectoryContentsSafe,
  hasSuspiciousArchiveEntryName
};
