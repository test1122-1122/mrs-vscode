'use strict';

const fs = require('node:fs/promises');
const { COPYFILE_EXCL } = require('node:fs').constants;
const path = require('node:path');
const { createFromArchive, validSegment } = require('./sdk');

function blocks(xml, tag) {
  return [...xml.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g'))]
    .map(match => match[1]);
}

function value(xml, tag) {
  return (blocks(xml, tag)[0] || '').trim().replace(/&(amp|lt|gt|quot|apos);/g, (_, entity) =>
    ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[entity]);
}

function xmlAttribute(value) {
  return value.replace(/[&<>"']/g, character =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[character]);
}

async function readKeil(file) {
  if (!/\.uvprojx?$/i.test(file)) throw new Error('Select a Keil .uvproj or .uvprojx project.');
  const bytes = await fs.readFile(file);
  const xml = (bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.toString('utf16le') : bytes.toString('utf8'))
    .replace(/<!--[\s\S]*?-->/g, '');
  const targets = blocks(xml, 'Target');
  if (!targets.length) throw new Error('The Keil project contains no targets.');
  return targets.map((target, index) => ({
    label: value(target, 'TargetName') || `Target ${index + 1}`,
    device: value(target, 'Device'),
    target
  }));
}

function inside(root, file) {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

async function importKeil(file, selected, template, destination) {
  const root = await fs.realpath(path.dirname(file));
  const resolve = async input => {
    const candidate = input.replace(/\\/g, '/');
    if (path.isAbsolute(candidate) || /^[a-z]:/i.test(candidate) ||
        candidate.split('/').some(segment => !['.', '..'].includes(segment) && !validSegment(segment))) {
      throw new Error(`Unsupported Keil source path: ${input}`);
    }
    const item = await fs.realpath(path.resolve(root, candidate));
    if (!inside(root, item)) throw new Error(`Keil source path is outside the project folder: ${input}`);
    return item;
  };
  const xml = selected.target;
  const cSettings = blocks(xml, 'Cads')[0] || '';
  if (value(xml, 'ScatterFile') || blocks(xml, 'RunUserProg1').concat(blocks(xml, 'RunUserProg2')).includes('1')) {
    throw new Error('Keil scatter files and user build commands require manual migration.');
  }
  const files = new Set();
  for (const entry of blocks(xml, 'File')) {
    if (value(entry, 'IncludeInBuild') === '0') continue;
    const input = value(entry, 'FilePath');
    if (!input) continue;
    const basename = path.basename(input.replace(/\\/g, '/'));
    if (/^startup_[\w.-]+\.(?:s|asm)$/i.test(basename)) continue;
    if (!/\.(?:c|h)$/i.test(basename)) throw new Error(`Unsupported Keil source type: ${input}`);
    files.add(await resolve(input));
  }
  if (![...files].some(item => /^main\.c$/i.test(path.basename(item)))) {
    throw new Error('This Keil target needs an enabled GCC-compatible main.c.');
  }
  const includeDirs = new Set();
  for (const directory of value(cSettings, 'IncludePath').split(';').map(item => item.trim()).filter(Boolean)) {
    includeDirs.add(await resolve(directory));
  }
  async function headers(directory, recursive) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const name = path.join(directory, entry.name);
      if (entry.isDirectory() && recursive) await headers(name, true);
      if (entry.isFile() && /\.(?:h|inc)$/i.test(entry.name)) files.add(name);
    }
  }
  for (const file of [...files]) await headers(path.dirname(file), false);
  for (const directory of includeDirs) await headers(directory, true);
  const definitions = value(cSettings, 'Define').split(',').map(item => item.trim()).filter(Boolean);
  if (definitions.some(definition => !/^[a-zA-Z_]\w*(?:=[a-zA-Z0-9_+().-]+)?$/.test(definition))) {
    throw new Error('Keil preprocessor definitions require manual migration.');
  }

  return createFromArchive(template, destination, async output => {
    const sourceRoot = path.join(output, 'Keil');
    const replacements = new Set([...files].filter(item => /\.c$/i.test(item)).map(item => path.basename(item).toLowerCase()));
    for (const directory of ['User', 'Debug', 'Peripheral/src']) {
      const source = path.join(output, directory);
      for (const entry of await fs.readdir(source, { withFileTypes: true })) {
        if (entry.isFile() && replacements.has(entry.name.toLowerCase())) {
          await fs.unlink(path.join(source, entry.name));
        }
      }
    }
    for (const source of files) {
      const target = path.join(sourceRoot, path.relative(root, source));
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.copyFile(source, target, COPYFILE_EXCL);
    }
    const file = path.join(output, '.cproject');
    let cproject = await fs.readFile(file, 'utf8');
    const include = [...includeDirs].map(directory => '${ProjDirPath}/Keil/' +
      path.relative(root, directory).split(path.sep).join('/'));
    const options = values => values.map(item => `<listOptionValue builtIn="false" value="${xmlAttribute(item)}"/>`).join('');
    if (include.length) {
      const marker = /<option\b[^>]*superClass="[^"]*\.option\.c\.compiler\.include\.paths"[^>]*>/g;
      if (!marker.test(cproject)) throw new Error('The selected SDK has no GCC include paths.');
      cproject = cproject.replace(marker, match => match + options(include));
    }
    if (definitions.length) {
      cproject = cproject.replace(/<tool\b[^>]*superClass="([^"]*\.tool\.c\.compiler)"[^>]*>/g,
        (opening, tool) => {
          const option = tool.replace('.tool.c.compiler', '.option.c.compiler.defs');
          return opening + `<option id="${option}.mrsKeil" superClass="${option}" valueType="definedSymbols">${options(definitions)}</option>`;
        });
    }
    await fs.writeFile(file, cproject, 'utf8');
  });
}

module.exports = { importKeil, readKeil };
