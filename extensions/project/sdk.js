'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const inflateRaw = promisify(require('node:zlib').inflateRaw);

const maximumBytes = 256 * 1024 * 1024;
const reservedName = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i;

function validSegment(part) {
  return !!part && part !== '.' && part !== '..' && !/[<>:"/\\|?*\x00-\x1f. ]$/.test(part)
    && !/[<>:"/\\|?*\x00-\x1f]/.test(part) && !reservedName.test(part);
}

async function listTemplates(root) {
  const templates = [];
  async function walk(directory) {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(file);
      if (entry.isFile() && /\.zip$/i.test(entry.name)) {
        templates.push({ label: path.basename(entry.name, path.extname(entry.name)),
          description: path.relative(root, directory) || undefined, file });
      }
    }
  }
  await walk(root);
  return templates.sort((a, b) => a.label.localeCompare(b.label) ||
    (a.description || '').localeCompare(b.description || ''));
}

function zipEntries(zip) {
  const fail = () => { throw new Error('Unsupported or malformed SDK ZIP archive'); };
  let end = zip.length - 22;
  while (end >= Math.max(0, zip.length - 65557)) {
    if (zip.readUInt32LE(end) === 0x06054b50 && end + 22 + zip.readUInt16LE(end + 20) === zip.length) break;
    end--;
  }
  if (end < Math.max(0, zip.length - 65557)) fail();
  const entryCount = zip.readUInt16LE(end + 10);
  const centralStart = zip.readUInt32LE(end + 16);
  if (zip.readUInt32LE(end + 4) || zip.readUInt16LE(end + 8) !== entryCount ||
      !entryCount || entryCount === 65535 || centralStart + zip.readUInt32LE(end + 12) !== end) fail();
  const entries = [];
  const names = new Set();
  let offset = centralStart;
  let total = 0;
  for (let i = 0; i < entryCount; i++) {
    if (offset + 46 > end || zip.readUInt32LE(offset) !== 0x02014b50) fail();
    const flags = zip.readUInt16LE(offset + 8);
    const method = zip.readUInt16LE(offset + 10);
    const packed = zip.readUInt32LE(offset + 20);
    const size = zip.readUInt32LE(offset + 24);
    const nameSize = zip.readUInt16LE(offset + 28);
    const mode = (zip.readUInt32LE(offset + 38) >>> 16) & 0xf000;
    const local = zip.readUInt32LE(offset + 42);
    const nameOffset = offset + 46;
    offset = nameOffset + nameSize + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
    if (!nameSize || offset > end || local + 30 > centralStart || zip.readUInt32LE(local) !== 0x04034b50 ||
        flags & 1 || ![0, 8].includes(method)) fail();
    const name = zip.toString('utf8', nameOffset, nameOffset + nameSize).replace(/\\/g, '/');
    const directory = name.endsWith('/');
    const parts = (directory ? name.slice(0, -1) : name).split('/');
    const nameKey = parts.join('/').toLowerCase();
    if (parts.some(part => !validSegment(part)) || names.has(nameKey) ||
        ![0, directory ? 0x4000 : 0x8000].includes(mode)) {
      throw new Error(`Unsafe SDK archive entry: ${name}`);
    }
    names.add(nameKey);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    total += size;
    if (start + packed > centralStart || total > maximumBytes || (method === 0 && packed !== size)) fail();
    entries.push({ parts, directory, method, size, data: zip.subarray(start, start + packed) });
  }
  if (offset !== end) fail();
  return entries;
}

async function createFromArchive(archive, destination, finalize) {
  if ((await fs.stat(archive)).size > maximumBytes) throw new Error('SDK ZIP archive exceeds 256 MiB');
  const entries = zipEntries(await fs.readFile(archive));
  const wrapper = entries[0].parts[0];
  const stripWrapper = entries.every(entry => entry.parts[0] === wrapper &&
    (entry.parts.length > 1 || entry.directory));
  await fs.mkdir(destination);
  try {
    for (const entry of entries) {
      const parts = stripWrapper ? entry.parts.slice(1) : entry.parts;
      const output = path.join(destination, ...parts);
      if (entry.directory) {
        await fs.mkdir(output, { recursive: true });
      } else {
        await fs.mkdir(path.dirname(output), { recursive: true });
        const data = entry.method === 0 ? entry.data :
          await inflateRaw(entry.data, { maxOutputLength: Math.max(1, entry.size) });
        if (data.length !== entry.size) throw new Error(`Incorrect SDK archive entry size: ${parts.join('/')}`);
        await fs.writeFile(output, data, { flag: 'wx' });
      }
    }
    return await finalize(destination);
  } catch (error) {
    await fs.rm(destination, { recursive: true, force: true });
    throw error;
  }
}

async function prepareMulticore(projects) {
  for (const { root, projectFile } of projects) {
    if (path.extname(projectFile).toLowerCase() !== '.wvproj') continue;
    const document = JSON.parse((await fs.readFile(projectFile, 'utf8')).replace(/^\uFEFF/, ''));
    const folders = document.basic?.linkedFolders;
    if (!Array.isArray(folders)) continue;
    let changed = false;
    const updated = [];
    for (const folder of folders) {
      if (!/^\.\.\/\.\.\/SRC\/[^/]+$/.test(folder.location) || !validSegment(folder.name)) {
        updated.push(folder);
        continue;
      }
      const local = await fs.stat(path.join(root, folder.name)).catch(() => undefined);
      if (local?.isDirectory()) {
        changed = true;
        continue;
      }
      const common = path.join(path.dirname(root), 'Common', folder.name);
      const shared = await fs.stat(common).catch(() => undefined);
      if (shared?.isDirectory()) {
        changed = true;
        updated.push({ ...folder, location: path.relative(projectFile, common).split(path.sep).join('/') });
      } else {
        updated.push(folder);
      }
    }
    if (changed) {
      const sharedCommon = path.join(path.dirname(root), 'Common', 'Common');
      const hasSharedCommon = (await fs.stat(sharedCommon).catch(() => undefined))?.isDirectory();
      if (hasSharedCommon && !updated.some(folder => folder.name === 'Common')) {
        updated.push({ name: 'Common', location: path.relative(projectFile, sharedCommon).split(path.sep).join('/') });
      }
      document.basic.linkedFolders = updated;
      const kernel = path.basename(root);
      for (const config of document.buildConfig?.configurations || []) {
        const includes = config.ccompiler?.includes?.include_paths;
        if (hasSharedCommon && Array.isArray(includes) && !includes.includes('${project}/Common')) {
          includes.push('${project}/Common');
        }
        for (const linker of [config.clinker, config.cpplinker]) {
          const scripts = linker?.general?.scriptFiles;
          if (!Array.isArray(scripts)) continue;
          for (let index = 0; index < scripts.length; index++) {
            const script = scripts[index];
            if (typeof script !== 'string' || !script.startsWith('${project}/Ld/' + kernel + '/')) continue;
            const basename = path.posix.basename(script);
            const local = await fs.stat(path.join(root, 'Ld', basename)).catch(() => undefined);
            if (local?.isFile()) scripts[index] = '${project}/Ld/' + basename;
          }
        }
        if (kernel === 'V5F' && Array.isArray(config.excludeResources)) {
          const otherStartup = '${project}/Startup/startup_ch32h417_v3f.S';
          const sharedStartup = path.join(path.dirname(root), 'Common', 'Startup', path.posix.basename(otherStartup));
          if (!config.excludeResources.includes(otherStartup) &&
            (await fs.stat(sharedStartup).catch(() => undefined))?.isFile()) config.excludeResources.push(otherStartup);
        }
      }
      await fs.writeFile(projectFile, JSON.stringify(document, null, '\t') + '\n', 'utf8');
    }
  }
}

module.exports = { createFromArchive, listTemplates, prepareMulticore, validSegment };
