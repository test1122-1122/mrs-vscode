'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

function fileType(file) {
  const name = path.basename(file).toLowerCase();
  if (['.project', '.cproject', '.template'].includes(name)) return name;
  return path.extname(name);
}

async function read(file) {
  try {
    return (await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

function decodeXml(text) {
  return text.replace(/&(amp|lt|gt|quot|apos);/g, (_, key) =>
    ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[key]);
}

function architectureFor(chip, toolchain, cproject) {
  if (/risc[ -]?v/i.test(toolchain)) return 'riscv';
  if (/\barm\b/i.test(toolchain)) return 'arm';
  if (/cross\.riscv|RISC-V Cross GCC/i.test(cproject)) return 'riscv';
  if (/cross\.arm|ARM Cross GCC|arm-none-eabi/i.test(cproject)) return 'arm';
  if (/^CH(?:32F|56|57[89])/i.test(chip)) return 'arm';
  if (/^CH(?:32V|32L|5[789]|6)/i.test(chip)) return 'riscv';
  return undefined;
}

async function readProject(projectFile) {
  const root = path.dirname(projectFile);
  const templatePath = path.join(root, '.template');
  const [template, eclipse, cproject, native] = await Promise.all([
    read(templatePath), read(path.join(root, '.project')), read(path.join(root, '.cproject')),
    fileType(projectFile) === '.wvproj' ? read(projectFile) : Promise.resolve('')
  ]);
  const metadata = Object.fromEntries(template.split(/\r?\n/)
    .map(line => line.match(/^\s*([^=]+?)\s*=\s*(.*?)\s*$/))
    .filter(Boolean).map(([, key, value]) => [key.toLowerCase(), value]));
  const document = fileType(projectFile) === '.wvproj' ? JSON.parse(native) : {};
  const basic = document.basic || {};
  const chipInfo = basic.chipInfo || {};
  const eclipseName = eclipse.match(/<projectDescription\b[^>]*>\s*<name>([^<]*)<\/name>/)?.[1];
  const name = basic.projectName || (eclipseName && decodeXml(eclipseName)) || path.basename(root);
  const chip = chipInfo.mcu || metadata.mcu ||
    name.match(/\bCH\d+[A-Z0-9]+/i)?.[0] || metadata['mcu type'];
  const architecture = architectureFor(chip || '', basic.architecture || chipInfo.toolchain || metadata.toolchain || '', cproject);
  if (!chip || !architecture) throw new Error(`Missing chip or toolchain metadata in ${projectFile}`);
  const nativeConfigurations = document.buildConfig?.configurations;
  const configurations = Array.isArray(nativeConfigurations)
    ? nativeConfigurations.map(item => item.name).filter(value => typeof value === 'string' && value.trim())
    : [...cproject.matchAll(/<configuration\b[^>]*\bname=(?:"([^"]+)"|'([^']+)')/g)]
      .map(match => decodeXml(match[1] || match[2]));
  if (!configurations.length) configurations.push(metadata['target path']?.split(/[\\/]/)[0] || 'obj');
  const linkedFolders = (Array.isArray(basic.linkedFolders) ? basic.linkedFolders : [])
    .filter(folder => typeof folder?.name === 'string' && typeof folder.location === 'string')
    .map(folder => ({ name: folder.name, file: path.resolve(projectFile, folder.location) }));
  return { root, name, chip, architecture, projectFile, templatePath: template ? templatePath : undefined,
    configurations: [...new Set(configurations)], linkedFolders };
}

async function projectFiles(directory) {
  const files = (await fs.readdir(directory, { withFileTypes: true }))
    .filter(entry => entry.isFile()).map(entry => entry.name).sort();
  const native = files.filter(name => fileType(name) === '.wvproj');
  const eclipse = ['.project', '.cproject', '.template'].find(name => files.includes(name));
  const solutions = files.filter(name => fileType(name) === '.wvsln');
  return [...(native.length ? native : eclipse ? [eclipse] : []), ...solutions].map(name => path.join(directory, name));
}

async function solutionReferences(file) {
  const lines = (await read(file)).split(/\r?\n/).map(line => line.trim()).filter(line =>
    line && !line.startsWith('-') && !/\.wvsln:\s*$/i.test(line) && !/^BuildOrder=/i.test(line));
  const references = [];
  for (const line of lines) {
    const reference = line.replace(/\\/g, '/');
    const candidates = path.isAbsolute(reference) ? [reference]
      : [path.resolve(file, reference), path.resolve(path.dirname(file), reference)];
    for (const candidate of candidates) {
      try {
        await fs.access(candidate);
        references.push(candidate);
        break;
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      }
    }
  }
  return references;
}

async function solutionBuildOrder(file) {
  return ((await read(file)).match(/^\s*BuildOrder=(.*)$/m)?.[1] || '')
    .split(',').map(name => name.trim()).filter(Boolean);
}

function key(file) {
  const normalized = path.normalize(file);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

async function loadProjects(sources) {
  const seen = new Set();
  const projects = new Map();
  const errors = [];
  const orders = [];
  async function load(source) {
    try {
      const real = await fs.realpath(source);
      if (seen.has(key(real))) return;
      seen.add(key(real));
      const stat = await fs.stat(real);
      if (stat.isDirectory()) {
        for (const file of await projectFiles(real)) await load(file);
        const multicore = await read(path.join(real, 'multiKernel.json'));
        if (multicore) {
          for (const kernel of JSON.parse(multicore).kernels || []) {
            if (typeof kernel.name === 'string' && /^[\w-]+$/.test(kernel.name)) {
              await load(path.join(real, kernel.name));
            }
          }
        }
      } else if (fileType(real) === '.wvsln') {
        const references = await solutionReferences(real);
        const order = await solutionBuildOrder(real);
        const members = await Promise.all(references.map(async reference => {
          const resolved = await fs.realpath(reference);
          return { path: key(resolved), directory: (await fs.stat(resolved)).isDirectory() };
        }));
        orders.push({ order, members });
        if (!references.length) errors.push(`No accessible projects in ${real}`);
        for (const reference of references) await load(reference);
      } else {
        const type = fileType(real);
        if (!['.wvproj', '.project', '.cproject', '.template'].includes(type)) {
          throw new Error('Select a project folder, .wvproj, .wvsln, .project, .cproject, or .template file.');
        }
        if (type !== '.wvproj') {
          const companions = (await projectFiles(path.dirname(real))).filter(file => fileType(file) !== '.wvsln');
          if (companions.some(file => fileType(file) === '.wvproj')) {
            for (const file of companions) await load(file);
            return;
          }
          if (companions[0] && key(companions[0]) !== key(real)) {
            await load(companions[0]);
            return;
          }
        }
        const project = await readProject(real);
        const id = key(project.projectFile);
        if (fileType(real) === '.wvproj' || ![...projects.values()].some(item => key(item.root) === key(project.root))) {
          for (const [previousId, previous] of projects) {
            if (key(previous.root) === key(project.root) && fileType(previous.projectFile) !== '.wvproj') projects.delete(previousId);
          }
          projects.set(id, project);
        }
      }
    } catch (error) {
      errors.push(`${source}: ${error.message}`);
    }
  }
  for (const source of sources) await load(source);
  const ordered = new Set();
  const solutionGroups = [];
  for (const { order, members } of orders) {
    const matching = [...projects.values()].filter(project => members.some(member => member.directory
      ? key(project.root) === member.path || key(project.root).startsWith(member.path + path.sep)
      : key(project.projectFile) === member.path));
    const group = new Set();
    for (const name of order) {
      for (const project of matching) if (project.name === name) group.add(project);
    }
    for (const project of matching) group.add(project);
    for (const project of group) ordered.add(project);
    if (group.size) solutionGroups.push([...group]);
  }
  for (const project of projects.values()) ordered.add(project);
  return { projects: [...ordered], workspaceProjects: [...projects.values()], solutionGroups, errors };
}

function solutionProjects(projects, solutionGroups, activeId) {
  return solutionGroups.find(group => group.some(project => key(project.projectFile) === activeId)) || projects;
}

module.exports = { fileType, key, loadProjects, projectFiles, readProject, solutionProjects, solutionReferences };
