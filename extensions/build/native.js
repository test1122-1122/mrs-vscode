'use strict';

const fs = require('node:fs');
const path = require('node:path');

function nativeBuild(project, root, file, asOptions) {
  const native = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  const configurations = native.buildConfig?.configurations || [];
  const config = project.configuration
    ? configurations.find(item => item.name === project.configuration)
    : configurations[0];
  if (!config) throw new Error('No matching native MRS build configuration for ' + project.configuration);
  if (config.pre_script || config.post_script) {
    throw new Error('Native MRS build scripts require the original MRS builder.');
  }
  const linkedFolders = new Map();
  for (const { name, location } of native.basic?.linkedFolders || []) {
    if (!name || name === '.' || name === '..' || /[/\\]/.test(name) || !location) {
      throw new Error('Invalid native MRS linked folder in ' + file);
    }
    const locationPath = path.resolve(file, location);
    if (!fs.existsSync(locationPath) || !fs.statSync(locationPath).isDirectory()) {
      throw new Error('Linked folder ' + name + ' is missing at ' + locationPath);
    }
    linkedFolders.set(name, locationPath);
  }
  const artifactInfo = config.buildArtifact || {};
  const artifactType = (artifactInfo.artifact_type || '').toLowerCase();
  const isLibrary = artifactType === 'static library' || (!artifactType && artifactInfo.artifact_extension === 'a');
  if (artifactType && !isLibrary && artifactType !== 'executable') {
    throw new Error('Unsupported native MRS build artifact type: ' + artifactInfo.artifact_type);
  }
  const prefixName = isLibrary ? (config.archiver?.libOutputPrefix ?? 'a') : (artifactInfo.output_prefix || '');
  const artifact = prefixName + (artifactInfo.artifact_name || project.name).replace(/\$\{ProjName\}/g, project.name);
  const artifactExtension = artifactInfo.artifact_extension || (isLibrary ? 'a' : 'elf');
  const archiveOptions = asOptions({ flags: config.archiver?.archiver_flags });
  const data = config.optimization || {};
  const warnings = config.warnings || {};
  const riscv = config.riscvTargetProcessor || {};
  const arm = config.armTargetProcessor || {};
  const prefix = {
    'GCC8': 'riscv-none-embed-', 'GCC12': 'riscv-wch-elf-', 'GCC15': 'riscv32-wch-elf-',
  }[/GCC\d+/.exec(config.component_toolchain || '')?.[0]];
  const processorOpts = {
    'command.prefix': project.architecture === 'arm' ? 'arm-none-eabi-' : prefix,
    'target.isa.base': riscv.architecture,
    'target.abi.integer': riscv.integer_ABI,
    'target.abi.float': ({ single: 'f', double: 'd' })[riscv.floating_point_ABI] || riscv.floating_point_ABI,
    'target.isa.multiply': riscv.multiply_extension,
    'target.isa.atomic': riscv.atomic_extension,
    'target.isa.float': ['single', 'double'].includes(riscv.floating_point),
    'target.isa.double': riscv.floating_point === 'double',
    'target.isa.compressed': riscv.compressed_extension,
    'target.isa.xw': riscv.extra_compressed_extension,
    'target.saverestore': riscv.save_restore,
    'target.smalldatalimit': riscv.small_data_limit,
    'target.cpu': arm.cpu,
    'target.instructionset': arm.instruction_set,
    'target.fpu': arm.fpu,
    'target.floatabi': arm.float_ABI,
    'target.other': riscv.other_target_flags || arm.other_target_flags,
  };
  const global = asOptions({
    ...processorOpts,
    'optimization.level': data.level,
    'optimization.messagelength': data.message_length,
    'optimization.signedchar': data.char_is_signed,
    'optimization.functionsections': data.function_sections,
    'optimization.datasections': data.data_sections,
    'optimization.nocommon': data.no_common_unitialized,
    'optimization.lto': data.link_time_optimizer,
    'optimization.other': data.other_optimization_flags,
    'warnings.unused': warnings.warn_on_various_unused_elements,
    'warnings.uninitialized': warnings.warn_on_uninitialized_variables,
    'warnings.all': warnings.enable_all_common_warnings,
    'warnings.extra': warnings.enable_extra_warnings,
    'warnings.pedantic': warnings.pedantic,
    'warnings.toerrors': warnings.generate_errors_instead_of_warnings,
    'warnings.other': warnings.other_warning_flags,
    'debugging.level': config.debugging?.debug_level,
    'debugging.other': config.debugging?.other_debugging_flags,
    'addtools.printsize': true,
  });
  const tools = new Map();
  for (const [tool, key] of [['assembler', 'assembler'], ['c.compiler', 'ccompiler'], ['cpp.compiler', 'cppcompiler']]) {
    const setting = config[key] || {};
    tools.set(tool, asOptions({
      [tool + '.usepreprocessor']: setting.preprocessor?.use_preprocessor,
      [tool + '.include.paths']: setting.includes?.include_paths,
      [tool + '.include.systempaths']: setting.includes?.include_system_paths,
      [tool + '.include.files']: setting.includes?.include_files,
      [tool + '.defs']: setting.preprocessor?.defined_symbols,
      [tool + '.undef']: setting.preprocessor?.undefined_symbols,
      [tool + '.std']: setting.optimization?.language_standard,
      [tool + '.other']: [setting.optimization?.other_optimization_flags, setting.warnings?.other_warning_flags,
        setting.miscellaneous?.other_compiler_flags || setting.miscellaneous?.other_assembler_flags].filter(Boolean).join(' '),
    }));
  }
  for (const [tool, key] of [['c.linker', 'clinker'], ['cpp.linker', 'cpplinker']]) {
    const setting = config[key] || {};
    const { general = {}, libraries = {}, miscellaneous = {} } = setting;
    tools.set(tool, asOptions({
      [tool + '.scriptfile']: general.scriptFiles,
      [tool + '.gcsections']: general.remove_unused_sections,
      [tool + '.nostart']: general.do_not_use_standard_start_files,
      [tool + '.nodeflibs']: general.do_not_use_default_libraries,
      [tool + '.nostdlibs']: general.no_startup_or_default_libs,
      [tool + '.paths']: libraries.library_search_path,
      [tool + '.libs']: libraries.libraries,
      [tool + '.usenewlibnano']: miscellaneous.use_newlib_nano,
      [tool + '.usenewlibnosys']: miscellaneous.do_not_use_syscalls,
      [tool + '.printf']: miscellaneous.use_wch_printf,
      [tool + '.iqmath']: miscellaneous.use_iqmath,
      [tool + '.flags']: miscellaneous.linker_flags,
      [tool + '.otherobjs']: miscellaneous.other_objects,
      [tool + '.other']: miscellaneous.other_linker_flags,
    }));
  }
  const exclusions = (config.excludeResources || []).map(value => value.replace(/^\$\{project\}[/\\]?/, ''));
  exclusions.push(...(native.basic?.removedResources || []).map(resource =>
    [resource.parentLogicPath, resource.name].filter(Boolean).join('/')));
  return { artifact, artifactExtension, configuration: config.name, global, tools, linkedFolders, isLibrary,
    archiveFlags: archiveOptions.flags('flags'),
    metadataBuildDir: path.join(root, config.name), sources: [{ name: '', excluding: exclusions.join('|') }] };
}

module.exports = { nativeBuild };
