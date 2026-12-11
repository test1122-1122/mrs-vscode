'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { nativeBuild } = require('./native');

function unescapeXml(value) {
  return value.replace(/&(#x[0-9a-f]+|#\d+|quot|apos|lt|gt|amp);/gi, (_, entity) => {
    if (entity.startsWith('#x')) return String.fromCodePoint(parseInt(entity.slice(2), 16));
    if (entity.startsWith('#')) return String.fromCodePoint(Number(entity.slice(1)));
    return { quot: '"', apos: "'", lt: '<', gt: '>', amp: '&' }[entity];
  });
}

// Read the attribute-based Eclipse CDT elements used by the managed build.
function elements(xml, tag) {
  const pattern = new RegExp('<' + tag + '(?=\\s|/?>)((?:"[^"]*"|\'[^\']*\'|[^>])*?)(?:\\s*/>|>([\\s\\S]*?)</' + tag + '\\s*>)', 'g');
  return Array.from(xml.matchAll(pattern), ([, attrs, body = '']) => ({
    attrs: Object.fromEntries(Array.from(attrs.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g),
      ([, key, quoted, single]) => [key, unescapeXml(quoted ?? single)])),
    body,
  }));
}

function optionSet(xml) {
  const options = new Map();
  for (const { attrs, body } of elements(xml, 'option')) {
    const id = (attrs.superClass || attrs.id || '').split('.option.').pop();
    if (!id) continue;
    options.set(id, attrs.value ?? elements(body, 'listOptionValue').map(item => item.attrs.value));
  }
  return asOptions(options);
}

function asOptions(options) {
  if (!(options instanceof Map)) {
    options = new Map(Object.entries(options).map(([key, value]) => [key,
      typeof value === 'boolean' || typeof value === 'number' ? String(value) : value]));
  }
  return {
    value: key => options.get(key),
    on: key => options.get(key) === 'true',
    enum: key => typeof options.get(key) === 'string' ? options.get(key).split('.').pop() : '',
    list: key => Array.isArray(options.get(key)) ? options.get(key) : [],
    flags: key => splitFlags(options.get(key)),
  };
}

function splitFlags(value) {
  if (typeof value !== 'string') return [];
  return Array.from(value.matchAll(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g), match => match[0].replace(/["']/g, ''));
}

function loadProject(project) {
  const root = path.resolve(project.root);
  const native = project.projectFile && path.extname(project.projectFile).toLowerCase() === '.wvproj'
    ? path.resolve(root, project.projectFile) : undefined;
  const model = native ? nativeBuild(project, root, native, asOptions) : loadCdt(project, root);
  if (![model.artifact, model.artifactExtension, model.configuration].every(value =>
    typeof value === 'string' && value && value !== '.' && value !== '..' && !/[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(value))) {
    throw new Error('The MRS artifact or configuration name cannot be used as a Windows path.');
  }
  return { ...model, root, output: path.join(root, '.mrs-build', model.configuration) };
}

function loadCdt(project, root) {
  const metadata = project.projectFile && path.basename(project.projectFile) === '.cproject'
    ? path.resolve(root, project.projectFile) : path.join(root, '.cproject');
  const xml = fs.readFileSync(metadata, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const configurations = elements(xml, 'configuration');
  const config = project.configuration
    ? configurations.find(({ attrs }) => attrs.name === project.configuration || attrs.id === project.configuration)
    : configurations[0];
  if (!config) throw new Error('No matching CDT build configuration for ' + (project.configuration || project.name));
  const toolchain = elements(config.body, 'toolChain')[0];
  if (!toolchain) throw new Error('The selected configuration has no managed GCC toolchain.');
  const builder = elements(toolchain.body, 'builder')[0];
  const buildPath = builder?.attrs.buildPath;
  const recordedBuilderFolder = buildPath?.match(/^\$\{workspace_loc:\/[^$}/]+\/([^}]+)\}?$/)?.[1];
  const metadataBuildDir = recordedBuilderFolder ? path.resolve(root, recordedBuilderFolder) :
    buildPath ? resolveValue(buildPath, root, root, project.name) : path.join(root, config.attrs.name);
  const type = config.attrs.buildArtefactType || '';
  const isLibrary = type.endsWith('.staticLib') || (!type && config.attrs.artifactExtension === 'a');
  if (type && !isLibrary && !type.endsWith('.exe')) {
    throw new Error('Unsupported CDT build artifact type: ' + type);
  }
  const toolElements = elements(toolchain.body, 'tool');
  const archiver = toolElements.find(tool => (tool.attrs.superClass || tool.attrs.id).includes('.tool.archiver'));
  const outputType = elements(archiver?.body || '', 'outputType')[0];
  const prefix = isLibrary ? (outputType?.attrs.outputPrefix ?? archiver?.attrs.outputPrefix ?? 'lib') : '';
  const artifact = prefix + (config.attrs.artifactName || project.name).replace(/\$\{ProjName\}/g, project.name);
  const artifactExtension = config.attrs.artifactExtension || (isLibrary ? 'a' : 'elf');
  const tools = new Map(toolElements.map(tool =>
    [(tool.attrs.superClass || tool.attrs.id).split('.tool.').pop(), optionSet(tool.body)]));
  // Global options precede the independent per-tool setting blocks in Eclipse CDT.
  const global = optionSet(toolchain.body.split(/<tool(?=\s)/, 1)[0]);
  return {
    configuration: config.attrs.name, artifact, artifactExtension, metadataBuildDir, tools, global, isLibrary,
    archiveFlags: optionSet(archiver?.body || '').flags('flags'), archiveCommand: archiver?.attrs.command,
    sources: elements(elements(config.body, 'sourceEntries')[0]?.body || '', 'entry')
      .filter(entry => entry.attrs.kind === 'sourcePath').map(entry => entry.attrs),
  };
}

function resolveValue(value, root, base, name) {
  const expanded = value.replace(/^"(.*)"$/, '$1')
    .replace(/\$\{workspace_loc:\/\$\{ProjName\}(?=\/|\})\/?([^}]*)\}/g, (_, suffix) => path.join(root, suffix))
    .replace(/\$\{workspace_loc:\/([^}]+)\}/g, (_, suffix) => {
      const [first, ...rest] = suffix.split('/');
      if (first !== name) throw new Error('Cross-project CDT path is unsupported: ' + value);
      return path.join(root, ...rest);
    })
    .replace(/\$\{(?:ProjDirPath|project_loc|project)\}/g, () => root)
    .replace(/\$\{ProjName\}/g, () => name);
  if (expanded.includes('${')) throw new Error('Unsupported CDT path variable in ' + value);
  return path.resolve(base, expanded);
}

const toolchains = {
  'riscv-none-embed-': 'RISC-V Embedded GCC',
  'riscv-wch-elf-': 'RISC-V Embedded GCC12',
  'riscv32-wch-elf-': 'RISC-V Embedded GCC15',
  'arm-none-eabi-': 'arm-none-eabi-gcc',
};

function compilerPath(installPath, prefix, command) {
  if (!Object.hasOwn(toolchains, prefix) || !/^[\w+-]+$/.test(command)) {
    throw new Error('Unsupported MRS toolchain command: ' + prefix + command);
  }
  const exe = path.join(installPath, 'resources', 'app', 'resources', 'win32', 'components', 'WCH',
    'Toolchain', toolchains[prefix], 'bin', prefix + command + '.exe');
  if (!fs.existsSync(exe)) throw new Error('MRS tool not found at ' + exe + '. Check mrs.installPath.');
  return exe;
}

function targetFlags(o, prefix) {
  const args = [];
  if (prefix.startsWith('riscv')) {
    const base = o.enum('target.isa.base');
    const abi = o.enum('target.abi.integer');
    const float = o.enum('target.abi.float');
    if (!/^rv(?:32|64)[ieg]$/.test(base) || !/^(?:ilp32|lp64)(?:e|f|d)?$/.test(abi)) {
      throw new Error('Set an explicit supported RISC-V architecture and ABI in .cproject.');
    }
    const ext = [['multiply','m'], ['atomic','a'], ['float','f'], ['double','d'], ['compressed','c']]
      .filter(([key]) => o.on('target.isa.' + key)).map(([, letter]) => letter).join('');
    const custom = o.on('target.isa.xw') ? (prefix === 'riscv-none-embed-' ? 'xw' : '_xw') : '';
    args.push('-march=' + base + ext + custom, '-mabi=' + abi + (/^[fd]$/.test(float) ? float : ''));
    if (o.on('target.saverestore')) args.push('-msave-restore');
    if (typeof o.value('target.smalldatalimit') === 'string') args.push('-msmall-data-limit=' + o.value('target.smalldatalimit'));
  } else {
    const cpu = o.enum('arm.target.family') || o.enum('target.mcpu') || o.enum('target.cpu');
    if (!cpu) throw new Error('Set an explicit ARM CPU in .cproject.');
    args.push('-mcpu=' + cpu);
    const mode = o.enum('arm.target.instructionset') || o.enum('target.instructionset');
    if (mode === 'thumb' || o.on('target.thumb')) args.push('-mthumb');
    if (o.on('arm.target.thumbinterwork')) args.push('-mthumb-interwork');
    const fpu = o.enum('arm.target.fpu') || o.enum('target.fpu');
    const abi = o.enum('arm.target.floatabi') || o.enum('target.floatabi');
    if (fpu && fpu !== 'none') args.push('-mfpu=' + fpu);
    if (abi && abi !== 'none') args.push('-mfloat-abi=' + abi);
  }
  return args.concat(o.flags('target.other'));
}

function buildFlags(o) {
  const flags = [];
  const levels = { none: '-O0', optimize: '-O1', more: '-O2', most: '-O3', size: '-Os', debug: '-Og', fast: '-Ofast' };
  const level = levels[o.enum('optimization.level')];
  if (level) flags.push(level);
  const debug = { none: '-g0', minimal: '-g1', default: '-g', normal: '-g', maximum: '-g3', max: '-g3' };
  if (debug[o.enum('debugging.level')]) flags.push(debug[o.enum('debugging.level')]);
  const booleans = {
    'optimization.messagelength': '-fmessage-length=0', 'optimization.signedchar': '-fsigned-char',
    'optimization.functionsections': '-ffunction-sections', 'optimization.datasections': '-fdata-sections',
    'optimization.nocommon': '-fno-common', 'optimization.lto': '-flto', 'warnings.unused': '-Wunused',
    'warnings.uninitialized': '-Wuninitialized', 'warnings.all': '-Wall', 'warnings.extra': '-Wextra',
    'warnings.pedantic': '-pedantic', 'warnings.toerrors': '-Werror',
  };
  for (const [key, flag] of Object.entries(booleans)) if (o.on(key)) flags.push(flag);
  return flags.concat(o.flags('optimization.other'), o.flags('warnings.other'), o.flags('debugging.other'));
}

function sourceFiles(model) {
  const found = new Map();
  const entries = model.sources.length ? model.sources : [{ name: '' }];
  for (const entry of entries) {
    const base = path.resolve(model.root, entry.name || '');
    const fromRoot = path.relative(model.root, base);
    if (fromRoot === '..' || fromRoot.startsWith('..' + path.sep) || path.isAbsolute(fromRoot)) {
      throw new Error('CDT source entries must be within the project: ' + base);
    }
    const excludes = (entry.excluding || '').split('|').filter(Boolean).map(value => {
      const pattern = value.replace(/\\/g, '/').split('**').map(part =>
        part.split('*').map(piece => piece.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*');
      return new RegExp('^' + pattern + '(?:/|$)', process.platform === 'win32' ? 'i' : '');
    });
    function visit(dir, logicalBase = '') {
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
        if (item.name === '.mrs-build' || item.name === '.git' || item.name === '.vscode' || item.name === '.mrs') continue;
        const file = path.join(dir, item.name);
        if (file === model.metadataBuildDir) continue;
        if (dir === model.root && model.linkedFolders?.has(item.name)) continue;
        const relative = logicalBase + item.name;
        if (excludes.some(regex => regex.test(relative))) continue;
        if (item.isDirectory()) visit(file, relative + '/');
        else if (item.isFile() && /\.(?:c|cpp|cxx|cc|C|s|S|asm)$/.test(item.name)) {
          found.set(file, [entry.name, relative].filter(Boolean).join('/'));
        }
      }
    }
    visit(base);
    for (const [name, folder] of model.linkedFolders || []) {
      if (!excludes.some(regex => regex.test(name))) visit(folder, name + '/');
    }
  }
  if (model.linkedFolders) {
    // MRS includes per-directory object lists from the generated makefile in reverse directory order.
    const compare = (first, second) => first === second ? 0 : first < second ? -1 : 1;
    return [...found].sort(([, first], [, second]) =>
      compare(path.posix.dirname(second), path.posix.dirname(first)) || compare(first, second)).map(([file]) => file);
  }
  return [...found.keys()].sort();
}

function requireOutputDirectory(model, create) {
  for (const dir of [path.dirname(model.output), model.output]) {
    try {
      const info = fs.lstatSync(dir);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Unsafe build output directory: ' + dir);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (create) fs.mkdirSync(dir);
      else return false;
    }
  }
  return true;
}

function outputFile(model, ext = model.artifactExtension) {
  return path.join(model.output, model.artifact + '.' + ext);
}

function getArtifact(project) {
  const model = loadProject(project);
  if (model.isLibrary || model.artifactExtension.toLowerCase() !== 'elf' || !requireOutputDirectory(model, false) ||
      !fs.existsSync(path.join(model.output, '.complete'))) return undefined;
  const artifact = outputFile(model);
  return fs.existsSync(artifact) ? artifact : undefined;
}

function clean(model) {
  if (!requireOutputDirectory(model, false)) return;
  // Clean only artifacts produced by this extension, even if the output directory already existed.
  const reports = fs.readdirSync(model.output).filter(file => /^\.mrs-stack-\d+\.su$/.test(file));
  const artifacts = model.isLibrary ? [outputFile(model)] : [outputFile(model), outputFile(model, 'hex'), outputFile(model, 'map')];
  for (const file of ['.complete', ...artifacts, ...reports]) {
    fs.rmSync(path.resolve(model.output, file), { force: true });
  }
}

function createPlan(model, project, installPath) {
  const command = (prefix, kind, fallback) => compilerPath(installPath, prefix, model.global.value('command.' + kind) || fallback);
  const configuredPrefix = model.global.value('command.prefix');
  const prefix = configuredPrefix === 'riscv-none-elf-' ? 'riscv-wch-elf-' : configuredPrefix ||
    (project.architecture === 'arm' ? 'arm-none-eabi-' : 'riscv-none-embed-');
  const arch = targetFlags(model.global, prefix);
  const common = buildFlags(model.global);
  const gcc = command(prefix, 'c', 'gcc');
  const files = sourceFiles(model);
  if (!files.length) throw new Error('No C, C++ or assembly sources were found in this configuration.');
  const cpp = /\.(?:cpp|cxx|cc|C)$/;
  const hasCpp = files.some(file => cpp.test(file));
  const gxx = hasCpp ? command(prefix, 'cpp', 'g++') : undefined;
  const units = [];
  const resolve = value => {
    const resolved = resolveValue(value, model.root, model.metadataBuildDir, project.name);
    const [first, ...rest] = path.relative(model.root, resolved).split(path.sep);
    return model.linkedFolders?.has(first) ? path.join(model.linkedFolders.get(first), ...rest) : resolved;
  };
  const paths = (o, key, flag) => o.list(key).flatMap(value => [flag, resolve(value)]);
  const settings = tool => model.tools.get(tool) || optionSet('');
  for (const file of files) {
    const isCpp = cpp.test(file);
    const isAsm = /\.(?:s|S|asm)$/.test(file);
    const tool = isAsm ? 'assembler' : isCpp ? 'cpp.compiler' : 'c.compiler';
    const o = settings(tool);
    const args = [...arch, ...common, '-fdiagnostics-color=never'];
    const std = o.enum(tool + '.std');
    if (std && std !== 'default') args.push('-std=' + std);
    if (isAsm) args.push('-x', o.on('assembler.usepreprocessor') || file.endsWith('.S') ? 'assembler-with-cpp' : 'assembler');
    if (!isAsm) args.push('-fstack-usage');
    args.push(...paths(o, tool + '.include.paths', '-I'),
      ...paths(o, tool + '.include.systempaths', '-isystem'), ...paths(o, tool + '.include.files', '-include'),
      ...o.list(tool + '.defs').map(value => '-D' + value), ...o.list(tool + '.undef').map(value => '-U' + value),
      ...o.flags(tool + '.other'));
    units.push({ file, executable: isCpp ? gxx : gcc, args, language: isAsm ? 'ASM' : isCpp ? 'CXX' : 'C' });
  }

  if (model.isLibrary) {
    const archiver = model.archiveCommand?.replace(/^\$\{cross_prefix\}/, '').replace(new RegExp('^' + prefix), '');
    const ar = archiver ? compilerPath(installPath, prefix, archiver) : command(prefix, 'ar', 'ar');
    return { units, gcc, gxx, ar, archiveFlags: model.archiveFlags?.length ? model.archiveFlags : ['-r'] };
  }

  const linker = hasCpp ? 'cpp.linker' : 'c.linker';
  const o = settings(linker);
  const scripts = o.list(linker + '.scriptfile').map(value => {
    const candidate = resolve(value);
    if (fs.existsSync(candidate)) return candidate;
    const search = o.list(linker + '.paths').map(dir => path.join(resolve(dir), value))
      .find(file => fs.existsSync(file));
    if (!search) throw new Error('Linker script not found: ' + candidate);
    return search;
  });
  const flags = { gcsections: '-Wl,--gc-sections', nostart: '-nostartfiles', nodeflibs: '-nodefaultlibs',
    nostdlibs: '-nostdlib', usenewlibnano: '--specs=nano.specs', usenewlibnosys: '--specs=nosys.specs' };
  const linkOptions = [...arch, ...common.filter(flag => flag === '-flto' || flag.startsWith('-g')),
    ...scripts.flatMap(file => ['-T', file]), ...paths(o, linker + '.paths', '-L'),
    ...Object.entries(flags).filter(([key]) => o.on(linker + '.' + key)).map(([, flag]) => flag),
    ...o.list(linker + '.flags').flatMap(flag => ['-Xlinker', flag]), ...o.flags(linker + '.other')];
  const linkLibraries = [
    ...o.list(linker + '.otherobjs').map(resolve),
    ...[['printf', '-lprintf'], ['iqmath', '-lIQmath_RV32']]
      .filter(([key]) => o.on(linker + '.' + key)).map(([, flag]) => flag),
    ...o.list(linker + '.libs').map(lib => '-l' + lib),
  ];
  return { units, scripts, linkOptions, linkLibraries, gcc, gxx, linker: hasCpp ? gxx : gcc,
    objcopy: command(prefix, 'objcopy', 'objcopy'),
    size: model.global.on('addtools.printsize') ? command(prefix, 'size', 'size') : undefined };
}

function writeGeneratedFile(directory, name, content) {
  const stage = fs.mkdtempSync(path.join(directory, '.write-'));
  try {
    const file = path.join(stage, name);
    fs.writeFileSync(file, content);
    fs.renameSync(file, path.join(directory, name));
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

function writeCompilationDatabase(model, plan) {
  const entries = plan.units.map(({ file, executable, args }, index) => {
    const output = path.join(model.output, index + '.o');
    return { directory: model.root, file, output, arguments: [executable, ...args, '-c', file, '-o', output] };
  });
  writeGeneratedFile(model.output, 'compile_commands.json', JSON.stringify(entries, null, 2) + '\n');
}

function cmakeLiteral(value) {
  let equals = '';
  while (value.includes(']' + equals + ']')) equals += '=';
  return '[' + equals + '[' + value + ']' + equals + ']';
}

function exportCmake(project, installPath) {
  const model = loadProject(project);
  const plan = createPlan(model, project, installPath);
  requireOutputDirectory(model, true);
  const source = path.join(model.output, 'cmake');
  if (!fs.existsSync(source)) fs.mkdirSync(source);
  const info = fs.lstatSync(source);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Unsafe CMake export directory: ' + source);
  const forward = value => value.replace(/\\/g, '/');
  const literalPath = value => cmakeLiteral(forward(value));
  const languages = [...new Set(plan.units.map(unit => unit.language))];
  const linkLanguage = plan.gxx ? 'CXX' : languages.includes('C') ? 'C' : 'ASM';
  const quoteShell = value => '"' + value.replace(/["\\]/g, '\\$&') + '"';
  const sections = [
    '# Generated by MRS Build. Export again after changing project settings or sources.',
    'cmake_minimum_required(VERSION 3.20)',
    'set(CMAKE_SYSTEM_NAME Generic)',
    'set(CMAKE_TRY_COMPILE_TARGET_TYPE STATIC_LIBRARY)',
    'set(CMAKE_C_COMPILER ' + literalPath(plan.gcc) + ')',
    'set(CMAKE_ASM_COMPILER ' + literalPath(plan.gcc) + ')',
    ...(plan.gxx ? ['set(CMAKE_CXX_COMPILER ' + literalPath(plan.gxx) + ')'] : []),
    ...(plan.ar ? ['set(CMAKE_AR ' + literalPath(plan.ar) + ')'] : []),
    'project(MRSFirmware LANGUAGES ' + languages.join(' ') + ')',
    'set(CMAKE_EXPORT_COMPILE_COMMANDS ON)',
    (model.isLibrary ? 'add_library(firmware STATIC' : 'add_executable(firmware') +
      '\n  ' + plan.units.map(unit => literalPath(unit.file)).join('\n  ') + '\n)',
    'set_target_properties(firmware PROPERTIES OUTPUT_NAME ' + cmakeLiteral(model.artifact) +
      ' PREFIX "" SUFFIX ' + cmakeLiteral('.' + model.artifactExtension) + ' LINKER_LANGUAGE ' + linkLanguage + ')',
  ];
  for (const unit of plan.units) {
    sections.push('set_source_files_properties(' + literalPath(unit.file) + ' PROPERTIES LANGUAGE ' + unit.language + ')');
    sections.push('set_property(SOURCE ' + literalPath(unit.file) + ' APPEND PROPERTY COMPILE_OPTIONS\n  ' +
      unit.args.map(cmakeLiteral).join('\n  ') + '\n)');
  }
  if (model.isLibrary) {
    const archiveRule = '<CMAKE_AR> ' + plan.archiveFlags.map(quoteShell).join(' ') + ' <TARGET> <OBJECTS>';
    sections.push('set(CMAKE_' + linkLanguage + '_ARCHIVE_CREATE ' + cmakeLiteral(archiveRule) + ')',
      'set(CMAKE_' + linkLanguage + '_ARCHIVE_APPEND ' + cmakeLiteral(archiveRule) + ')',
      'set(CMAKE_' + linkLanguage + '_ARCHIVE_FINISH "")');
  } else {
    // Keep link argument order and retain repeated introducers such as -Xlinker.
    sections.push('set_property(TARGET firmware PROPERTY LINK_FLAGS ' +
      cmakeLiteral(plan.linkOptions.map(quoteShell).join(' ')) + ')');
    sections.push('target_link_options(firmware PRIVATE "-Wl,-Map=$<TARGET_FILE_DIR:firmware>/$<TARGET_FILE_BASE_NAME:firmware>.map")');
    if (plan.linkLibraries.length) {
      sections.push('target_link_libraries(firmware PRIVATE ' + plan.linkLibraries.map(lib =>
        path.isAbsolute(lib) ? literalPath(lib) : cmakeLiteral(lib)).join(' ') + ')');
    }
    if (plan.scripts.length) {
      sections.push('set_property(TARGET firmware APPEND PROPERTY LINK_DEPENDS ' + plan.scripts.map(literalPath).join(' ') + ')');
    }
    sections.push('add_custom_command(TARGET firmware POST_BUILD COMMAND ' + literalPath(plan.objcopy) +
      ' -O ihex "$<TARGET_FILE:firmware>" "$<TARGET_FILE_DIR:firmware>/$<TARGET_FILE_BASE_NAME:firmware>.hex" VERBATIM)');
  }
  writeGeneratedFile(source, 'CMakeLists.txt', sections.join('\n\n') + '\n');
  writeCompilationDatabase(model, plan);
  return path.join(source, 'CMakeLists.txt');
}

const activeProjects = new Set();

async function run(action, project, installPath, write, signal) {
  const model = loadProject(project);
  const lock = process.platform === 'win32' ? model.output.toLowerCase() : model.output;
  if (activeProjects.has(lock)) throw new Error('A build or clean is already running for this configuration.');
  activeProjects.add(lock);
  let stage;
  try {
    clean(model);
    if (action === 'clean') return write('Cleaned ' + model.output + '\n');
    requireOutputDirectory(model, true);
    stage = fs.mkdtempSync(path.join(model.output, '.build-'));
    const plan = createPlan(model, project, installPath);
    writeCompilationDatabase(model, plan);
    const objects = [];
    for (const { file, executable, args } of plan.units) {
      const object = path.join(stage, objects.length + '.o');
      write('Compiling ' + path.relative(model.root, file) + '\n');
      await processTool(executable, [...args, '-c', file, '-o', object], model.root, write, signal);
      objects.push(object);
    }
    const artifact = path.join(stage, model.artifact + '.' + model.artifactExtension);
    if (model.isLibrary) {
      write('Archiving ' + path.basename(artifact) + '\n');
      await processResponseTool(plan.ar, [...plan.archiveFlags, artifact, ...objects], stage, model.root, write, signal);
    } else {
      const hex = path.join(stage, model.artifact + '.hex');
      const map = path.join(stage, model.artifact + '.map');
      const linkArgs = ['-o', artifact, '-Xlinker', '-Map=' + map, ...plan.linkOptions, ...objects, ...plan.linkLibraries];
      write('Linking ' + path.basename(artifact) + '\n');
      await processResponseTool(plan.linker, linkArgs, stage, model.root, write, signal);
      await processTool(plan.objcopy, ['-O', 'ihex', artifact, hex], model.root, write, signal);
      if (plan.size) {
        await processTool(plan.size, [artifact], model.root, write, signal);
      }
      for (const file of [hex, map]) fs.renameSync(file, path.join(model.output, path.basename(file)));
    }
    fs.renameSync(artifact, outputFile(model));
    for (const file of fs.readdirSync(stage).filter(file => /^\d+\.su$/.test(file))) {
      fs.renameSync(path.join(stage, file), path.join(model.output, '.mrs-stack-' + file));
    }
    fs.writeFileSync(path.join(model.output, '.complete'), '');
    write('Built ' + outputFile(model) + '\n');
  } finally {
    try {
      if (stage) fs.rmSync(stage, { recursive: true, force: true });
    } finally {
      activeProjects.delete(lock);
    }
  }
}

function processResponseTool(executable, args, stage, cwd, write, signal) {
  const response = path.join(stage, 'arguments.rsp');
  fs.writeFileSync(response, args.map(arg => '"' + arg.replace(/["\\]/g, '\\$&') + '"').join('\n'));
  return processTool(executable, ['@' + response], cwd, write, signal);
}

function processTool(executable, args, cwd, write, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, windowsHide: true, signal });
    child.stdout.setEncoding('utf8').on('data', write);
    child.stderr.setEncoding('utf8').on('data', write);
    child.once('error', reject);
    child.once('close', (code, exitSignal) => {
      if (code === 0) resolve();
      else reject(new Error(path.basename(executable) + ' exited with ' + (exitSignal || code)));
    });
  });
}

module.exports = { run, getArtifact, exportCmake };
