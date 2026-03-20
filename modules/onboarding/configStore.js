const fs = require('fs');
const path = require('path');

const CONFIG_DIR = path.join(__dirname, '..', '..', 'config');
const CONFIG_FILE = path.join(CONFIG_DIR, 'omlette-config.json');

async function ensureConfigDir() {
  try {
    await fs.promises.mkdir(CONFIG_DIR, { recursive: true });
  } catch (error) {
    if (error.code !== 'EEXIST') {
      throw error;
    }
  }
}

async function readConfig() {
  await ensureConfigDir();
  try {
    const raw = await fs.promises.readFile(CONFIG_FILE, 'utf8');
    return JSON.parse(raw);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return {};
    }
    throw error;
  }
}

async function writeConfig(data) {
  await ensureConfigDir();
  await fs.promises.writeFile(CONFIG_FILE, JSON.stringify(data || {}, null, 2));
}

module.exports = {
  CONFIG_DIR,
  CONFIG_FILE,
  readConfig,
  writeConfig
};
