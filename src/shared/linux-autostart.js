const fs = require('fs');
const os = require('os');
const path = require('path');

function quoteDesktopExecutable(executable) {
  if (!path.posix.isAbsolute(executable) || /[\r\n\t=\0]/.test(executable)) {
    throw new Error('The autostart executable must be an absolute Linux path without control characters or an equals sign.');
  }
  const quoted = executable.replace(/["`$\\]/g, '\\$&').replace(/%/g, '%%');
  return `"${quoted.replace(/\\/g, '\\\\')}"`;
}

function configureLinuxAutostart({
  executable = process.execPath,
  configHome = process.env.XDG_CONFIG_HOME,
  homeDirectory = os.homedir(),
  fileSystem = fs
} = {}) {
  const configDirectory = configHome && path.posix.isAbsolute(configHome)
    ? configHome
    : path.posix.join(homeDirectory, '.config');
  const directory = path.posix.join(configDirectory, 'autostart');
  const filePath = path.posix.join(directory, 'com.crackedegg.omelette.desktop');
  const contents = [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Omelette',
    `Exec=${quoteDesktopExecutable(executable)} --start-hidden`,
    'Icon=omelette',
    'Terminal=false',
    ''
  ].join('\n');
  fileSystem.mkdirSync(directory, { recursive: true });
  try {
    fileSystem.writeFileSync(filePath, contents, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') {
      throw error;
    }
  }
  return filePath;
}

module.exports = { configureLinuxAutostart, quoteDesktopExecutable };
