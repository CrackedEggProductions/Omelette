const path = require('path');

const isWindows = process.platform === 'win32';

if (isWindows) {
  const builderUtilModulePath = path.join(__dirname, '..', 'node_modules', 'builder-util', 'out', 'util.js');
  const sevenZipModulePath = path.join(__dirname, '..', 'node_modules', 'builder-util', 'out', '7za.js');
  const builderUtil = require(builderUtilModulePath);
  const sevenZipModule = require(sevenZipModulePath);
  const wrapperPath = path.join(__dirname, 'bin', '7za.cmd');
  const realGetPath7za = sevenZipModule.getPath7za;
  const originalExecuteAppBuilder = builderUtil.executeAppBuilder;

  builderUtil.executeAppBuilder = async (...args) => {
    sevenZipModule.getPath7za = async () => wrapperPath;
    try {
      return await originalExecuteAppBuilder(...args);
    } finally {
      sevenZipModule.getPath7za = realGetPath7za;
    }
  };
}

require(path.join(__dirname, '..', 'node_modules', 'electron-builder', 'cli.js'));
