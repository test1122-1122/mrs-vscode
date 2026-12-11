'use strict';

const fields = {
  includes: ['includes', 'include_paths'],
  defines: ['preprocessor', 'defined_symbols']
};

function validateList(text) {
  try {
    const list = JSON.parse(text);
    if (Array.isArray(list) && list.every(item => typeof item === 'string' && item.trim() && !/[\r\n\x00]/.test(item))) {
      return undefined;
    }
  } catch {
    // Invalid JSON receives the same input guidance as a non-array value.
  }
  return 'Enter a JSON array of nonempty strings, or [] to clear the list.';
}

function nativeSetting(text, selectedConfiguration, compiler, field) {
  const project = JSON.parse(text);
  const configuration = project.buildConfig?.configurations?.find(item => item.name === selectedConfiguration);
  if (!configuration) throw new Error(`Build configuration "${selectedConfiguration}" was not found in the .wvproj file.`);
  const [section, key] = fields[field];
  const value = configuration[compiler]?.[section]?.[key];
  if (value !== undefined && (!Array.isArray(value) || value.some(item => typeof item !== 'string'))) {
    throw new Error('The selected setting is not a native MounRiver list. Edit the project metadata directly.');
  }
  const original = value || [];
  return {
    original,
    update(list) {
      if (JSON.stringify(list) === JSON.stringify(original)) return text;
      if (configuration[compiler] !== undefined &&
          (configuration[compiler] === null || typeof configuration[compiler] !== 'object' || Array.isArray(configuration[compiler]))) {
        throw new Error('The compiler data is not a native MounRiver object.');
      }
      configuration[compiler] ||= {};
      const compilerSettings = configuration[compiler];
      if (compilerSettings[section] !== undefined &&
          (compilerSettings[section] === null || typeof compilerSettings[section] !== 'object' || Array.isArray(compilerSettings[section]))) {
        throw new Error('The compiler setting is not a native MounRiver object.');
      }
      compilerSettings[section] ||= {};
      compilerSettings[section][key] = list;
      const indent = text.match(/\r?\n([ \t]+)"/)?.[1] || '\t';
      const eol = text.includes('\r\n') ? '\r\n' : '\n';
      const trailing = text.match(/(?<=[}\]])\s*$/)?.[0] || '';
      return JSON.stringify(project, null, indent).replace(/\n/g, eol) + trailing;
    }
  };
}

module.exports = { nativeSetting, validateList };
