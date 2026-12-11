'use strict';

// Loaded by VS Code's --extensionTestsPath against an isolated SDK project.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');

async function executeBuild(task) {
  let endListener;
  let timeout;
  const finished = new Promise((resolve, reject) => {
    endListener = vscode.tasks.onDidEndTask(event => {
      if (event.execution.task.definition.type === 'mrs-build' && event.execution.task.definition.action === 'build') resolve();
    });
    timeout = setTimeout(() => reject(new Error('Build task timed out')), 90000);
  });
  try {
    await vscode.tasks.executeTask(task);
    await finished;
  } finally {
    endListener.dispose();
    clearTimeout(timeout);
  }
}

async function run() {
  const log = value => fs.appendFile(process.env.MRS_SMOKE_LOG, value + '\n');
  try {
    const active = await vscode.commands.executeCommand('mrsProject.getActive');
    assert.ok(active?.chip.startsWith('CH32V003'), 'The SDK project must be detected from its metadata');
    assert.equal(path.resolve(active.root), path.join(path.dirname(process.env.MRS_SMOKE_LOG), 'CH32V003'));
    assert.equal((await vscode.commands.executeCommand('mrsProject.getAll')).length, 1);
    await log('Project: ' + JSON.stringify(active));
    for (const name of ['project', 'build', 'probe', 'tools']) {
      const extension = vscode.extensions.getExtension('mrs-local.mrs-' + name);
      assert.ok(extension, name);
      await extension.activate();
    }
    const tasks = await vscode.tasks.fetchTasks({type: 'mrs-build'});
    const task = tasks.find(item => item.definition.action === 'build');
    assert.ok(task, 'Build task must be discoverable');
    await executeBuild(task);
    const elf = await vscode.commands.executeCommand('mrsBuild.getArtifact');
    assert.ok(elf, 'Build must publish the ELF for the current project');
    for (const ext of ['elf', 'hex', 'map']) assert.ok((await fs.stat(elf.replace(/\.elf$/i, '.' + ext))).size > 0);
    await log('ELF + HEX + MAP: ' + elf);
    await vscode.commands.executeCommand('mrsTools.size');
    assert.match(vscode.window.activeTextEditor.document.getText(), /\.text\s+\d+/);
    await log('Firmware sections displayed');
    await vscode.commands.executeCommand('mrsTools.disassemble');
    assert.equal(path.extname(vscode.window.activeTextEditor.document.fileName), '.asm');
    assert.match(vscode.window.activeTextEditor.document.getText(), /Disassembly of section/i);
    await log('Disassembly displayed');
    const cmake = await vscode.commands.executeCommand('mrsBuild.exportCmake');
    assert.match(await fs.readFile(cmake, 'utf8'), /cmake_minimum_required/i);
    const commands = JSON.parse(await fs.readFile(path.join(path.dirname(elf), 'compile_commands.json'), 'utf8'));
    assert.ok(commands.length > 1);
    await log('CMake exported; compilation database contains ' + commands.length + ' source files');
    const install = vscode.workspace.getConfiguration('mrs').get('installPath');
    const model = path.join(install, 'resources/app/resources/win32/components/WCH/SDK/default/RISC-V/CH32H417/EdgeAI/image_classify_model.tflite');
    if (await fs.stat(model).then(s => s.isFile()).catch(() => false)) {
      await vscode.commands.executeCommand('mrsTools.model', vscode.Uri.file(model));
      assert.match(vscode.window.activeTextEditor.document.getText(), /"isInt8": true/);
      await log('INT8 SDK model analyzed');
    }
    assert.ok((await vscode.commands.getCommands(true)).includes('mrsProbe.flash'));
    const main = path.join(active.root, 'User', 'main.c');
    const original = await fs.readFile(main);
    try {
      await fs.appendFile(main, '\n#error MRS_SMOKE_EXPECTED\n');
      await executeBuild(task);
      assert.equal(await vscode.commands.executeCommand('mrsBuild.getArtifact'), undefined);
      const uri = vscode.Uri.file(main);
      let diagnostic;
      for (let i = 0; i < 30 && !diagnostic; ++i) {
        diagnostic = vscode.languages.getDiagnostics(uri).find(item => item.message.includes('MRS_SMOKE_EXPECTED'));
        if (!diagnostic) await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.ok(diagnostic, 'The GCC diagnostic must point to User/main.c');
      await log('Failed build invalidated firmware and reported the error at main.c:' + (diagnostic.range.start.line + 1));
    } finally {
      await fs.writeFile(main, original);
    }
    await log('PASS');
  } catch (err) {
    await log('FAIL\n' + (err.stack || err.message));
    throw err;
  }
}

module.exports = {run};
