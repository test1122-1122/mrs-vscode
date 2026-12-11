'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const defaultInstall = 'C:\\MounRiver\\MounRiver_Studio3';
const vendorRoot = path.join('resources', 'app', 'resources', 'win32');
const guis = [
  ['WCH-LinkUtility', 'components/WCH/Others/SWDTool/default/WCH-LinkUtility.exe'],
  ['WCH ISP Studio', 'components/WCH/Others/WCHISPTool/default/WchIspStudio.exe'],
  ['WCH GUI Designer', 'components/WCH/Others/WCHGUIDesigner/default/WCHGUIDesigner.exe'],
  ['WCH TouchKey Tool', 'components/WCH/Others/WCHTouchKeyTool/default/WCHTouchKeyTool.exe'],
  ['WCH ToolKit', 'components/WCH/Others/WCHToolKit/default/WCHToolKit.exe'],
  ['HexBinStudio', 'others/HexBinStudio/HexBinStudio.exe']
];

async function elfArchitecture(file) {
  const handle = await fs.open(file, 'r');
  const header = Buffer.alloc(20);
  try {
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead !== header.length || !header.subarray(0, 4).equals(Buffer.from([127, 69, 76, 70]))) {
      throw new Error('文件缺少有效的 ELF 标识。');
    }
    if (![1, 2].includes(header[5])) throw new Error('ELF 字节序无效。');
    const machine = header[5] === 1 ? header.readUInt16LE(18) : header.readUInt16BE(18);
    if (machine === 40) return 'arm';
    if (machine === 243) return 'riscv';
    throw new Error('不支持此 ELF 架构 (e_machine=' + machine + ')。');
  } finally {
    await handle.close();
  }
}

async function toolPrefix(file, installRoot, overrideBin, required) {
  const arch = await elfArchitecture(file);
  const root = path.join(installRoot, vendorRoot, 'components', 'WCH', 'Toolchain');
  const bins = overrideBin ? [overrideBin] : (arch === 'arm'
    ? ['arm-none-eabi-gcc'] : ['RISC-V Embedded GCC15', 'RISC-V Embedded GCC12', 'RISC-V Embedded GCC']
  ).map(dir => path.join(root, dir, 'bin'));
  for (const bin of bins) {
    const entries = await fs.readdir(bin).catch(() => []);
    const size = entries.find(name => name.startsWith(arch) && name.endsWith('-size.exe'));
    if (!size) continue;
    const prefix = size.slice(0, -'size.exe'.length);
    if (required.every(tool => entries.includes(prefix + tool + '.exe'))) return path.join(bin, prefix);
  }
  throw new Error('找不到适用于 ' + arch + ' 的 GNU 工具。请检查 mrs.installPath 或 mrsTools.binDirectory。');
}

function largestSymbols(output, count = 25) {
  const rows = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*\d+\s+(\d+)\s+(\S)\s+(.+)$/.exec(line);
    if (match) rows.push({bytes: Number(match[1]), type: match[2], name: match[3]});
  }
  return rows.sort((a, b) => b.bytes - a.bytes).slice(0, count);
}

async function stackFrames(root) {
  const dirs = [root];
  const frames = [];
  const skipped = new Set(['.git', 'node_modules', '.svn']);
  while (dirs.length) {
    const dir = dirs.pop();
    for (const entry of await fs.readdir(dir, {withFileTypes: true})) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory() && !skipped.has(entry.name)) dirs.push(file);
      if (!entry.isFile() || !entry.name.endsWith('.su')) continue;
      const data = await fs.readFile(file, 'utf8');
      for (const line of data.split(/\r?\n/)) {
        const fields = /^(.*?)\t(\d+)\t([^\t]+)$/.exec(line);
        if (fields) frames.push({where: fields[1], bytes: Number(fields[2]), mode: fields[3], file: path.relative(root, file)});
      }
    }
  }
  return frames.sort((a, b) => b.bytes - a.bytes || a.where.localeCompare(b.where));
}

module.exports = {defaultInstall, vendorRoot, guis, elfArchitecture, toolPrefix, largestSymbols, stackFrames};
