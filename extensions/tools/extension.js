'use strict';

const vscode = require('vscode');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { pipeline } = require('node:stream/promises');
const { defaultInstall, vendorRoot, guis, toolPrefix, largestSymbols, stackFrames } = require('./analysis');

const exec = promisify(execFile);
const install = () => vscode.workspace.getConfiguration('mrs').get('installPath') || defaultInstall;

async function artifact() {
  if (vscode.extensions.getExtension('mrs-local.mrs-build')) {
    const built = await vscode.commands.executeCommand('mrsBuild.getArtifact');
    if (built) return built;
  }
  const selected = await vscode.window.showOpenDialog({
    title: '选择用于分析的 ELF 固件', canSelectMany: false, filters: { 'ELF / AXF': ['elf', 'axf'] }
  });
  return selected?.[0]?.fsPath;
}

async function report(content) {
  const doc = await vscode.workspace.openTextDocument({ language: 'plaintext', content });
  return vscode.window.showTextDocument(doc, { preview: true });
}

function runOptions(file) {
  return { windowsHide: true, cwd: path.dirname(file), maxBuffer: 64 * 1024 * 1024 };
}

function binDir() {
  return vscode.workspace.getConfiguration('mrsTools').get('binDirectory');
}

async function size() {
  const file = await artifact();
  if (!file) return;
  const prefix = await toolPrefix(file, install(), binDir(), ['size', 'nm']);
  const options = runOptions(file);
  const [sections, symbols] = await Promise.all([
    exec(prefix + 'size.exe', ['-A', '-d', file], options),
    exec(prefix + 'nm.exe', ['-C', '-S', '--size-sort', '--radix=d', '--defined-only', file], options)
  ]);
  const rows = largestSymbols(symbols.stdout).map(row => String(row.bytes).padStart(10) + '  ' + row.type + '  ' + row.name);
  return report([sections.stdout.trim(), '', '最大的已定义符号（字节）', ...rows].join('\n'));
}

async function disassemble() {
  const file = await artifact();
  if (!file) return;
  const prefix = await toolPrefix(file, install(), binDir(), ['objdump']);
  // Keep large disassemblies on disk. VS Code reads the finished file on demand.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mrs-disassembly-'));
  const output = path.join(dir, path.basename(file) + '.asm');
  try {
    await vscode.window.withProgress({
      title: 'MRS 正在生成反汇编', location: vscode.ProgressLocation.Notification, cancellable: true
    }, async (_, cancellation) => {
      const child = spawn(prefix + 'objdump.exe', ['-d', '-C', '-l', file], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let error = '';
      child.stderr.on('data', bytes => { error = (error + bytes.toString()).slice(-4096); });
      const closed = new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', code => code === 0 ? resolve() : reject(new Error(error || 'objdump 已终止。')));
      });
      const stop = cancellation.onCancellationRequested(() => child.kill());
      try {
        await Promise.all([closed, pipeline(child.stdout, require('node:fs').createWriteStream(output, {flags: 'wx'}))]);
      } catch (err) {
        child.kill();
        throw err;
      } finally {
        stop.dispose();
      }
    });
    return await vscode.window.showTextDocument(vscode.Uri.file(output), { preview: true });
  } catch (error) {
    await fs.rm(dir, {recursive: true, force: true});
    throw error;
  }
}

async function stack() {
  const project = await vscode.commands.executeCommand('mrsProject.getActive');
  if (!project) throw new Error('请先在 MRS 工程视图中选择工程。');
  const built = vscode.extensions.getExtension('mrs-local.mrs-build') && await vscode.commands.executeCommand('mrsBuild.getArtifact');
  const root = built ? path.dirname(built) : project.root;
  const frames = await stackFrames(root);
  if (!frames.length) return vscode.window.showInformationMessage('该工程没有 GCC 栈用量记录。请启用 -fstack-usage 后重新构建。');
  return report(['函数栈帧（按字节降序，单次调用）', root, '',
    ...frames.map(row => String(row.bytes).padStart(8) + '  ' + row.mode + '  ' + row.where + '  [' + row.file + ']')
  ].join('\n'));
}

async function model(source) {
  const selected = source || (await vscode.window.showOpenDialog({
    title: '选择 TensorFlow Lite 模型', canSelectMany: false, filters: {'TensorFlow Lite': ['tflite']}
  }))?.[0];
  if (!selected) return;
  const file = selected.fsPath;
  const analyzer = path.join(install(), 'resources', 'app', 'extensions', 'mrs-team.mrs-vscode',
    'resources', 'tools', 'tflite_whether_int8', 'windows', 'tflite_whether_int8.exe');
  const {stdout} = await vscode.window.withProgress({title: '分析 EdgeAI 模型', location: vscode.ProgressLocation.Window},
    () => exec(analyzer, ['--model-path=' + file], runOptions(file)));
  const result = JSON.parse(stdout).result;
  if (!result?.basic) throw new Error('WCH 模型分析器没有返回模型信息。');
  const {basic} = result;
  return report([file, 'INT8 量化：' + (result.isInt8 ? '是' : '否'), '模型字节：' + basic.model_size_bytes,
    '算子数量：' + basic.operators_count, '算子：' + (basic.operators_type || []).join(', '),
    '', JSON.stringify(result, null, 2)].join('\n'));
}

async function agent() {
  const project = await vscode.commands.executeCommand('mrsProject.getActive');
  const cwd = project?.root || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!cwd) throw new Error('请先打开一个工程目录。');
  const home = path.join(install(), vendorRoot, 'components', 'WCH', 'Others', 'WCHAgent', 'default');
  const executable = path.join(home, 'opencode.exe');
  const config = path.join(home, 'opencode', 'opencode.json');
  await Promise.all([fs.access(executable), fs.access(config)]);
  const terminal = vscode.window.createTerminal({
    name: 'WCH Agent', cwd, shellPath: executable, shellArgs: [cwd],
    env: {OPENCODE_CONFIG: config, OPENCODE_CONFIG_DIR: path.dirname(config)}
  });
  terminal.show();
}

async function vendor() {
  const candidates = await Promise.all(guis.map(async ([label, relative]) => {
    const file = path.join(install(), vendorRoot, relative);
    return await fs.stat(file).then(s => s.isFile()).catch(() => false) ? {label, detail: file} : undefined;
  }));
  const installed = candidates.filter(Boolean);
  if (!installed.length) throw new Error('在配置的 MRS 安装目录中没有找到 WCH 图形工具。');
  const item = await vscode.window.showQuickPick(installed, { placeHolder: '选择要启动的本机工具' });
  if (!item) return;
  await new Promise((resolve, reject) => {
    const child = spawn(item.detail, [], {cwd: path.dirname(item.detail), detached: true, stdio: 'ignore'});
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

function activate(context) {
  const actions = [
    ['mrsTools.size', '固件大小与符号', 'symbol-structure', size],
    ['mrsTools.disassemble', '反汇编', 'file-binary', disassemble],
    ['mrsTools.stack', '函数栈帧用量', 'list-ordered', stack],
    ['mrsTools.model', 'EdgeAI 模型分析', 'graph', model],
    ['mrsTools.agent', 'WCH Agent 终端', 'terminal', agent],
    ['mrsTools.vendor', 'WCH 工具', 'tools', vendor]
  ];
  const shortcuts = [
    ['mrs-local.mrs-build', 'mrsBuild.build', '构建活动工程', 'tools'],
    ['mrs-local.mrs-build', 'mrsBuild.exportCmake', '导出 CMake 工程', 'export'],
    ['mrs-local.mrs-probe', 'mrsProbe.flash', '烧录固件', 'circuit-board'],
    ['mrs-local.mrs-probe', 'mrsProbe.launch', '启动调试', 'debug-alt'],
    ['mrs-local.mrs-probe', 'mrsProbe.attach', '附加到目标', 'plug']
  ];
  for (const [id, , , run] of actions) {
    context.subscriptions.push(vscode.commands.registerCommand(id, async (...args) => {
      try { return await run(...args); }
      catch (err) { void vscode.window.showErrorMessage('MRS Tools · ' + err.message); }
    }));
  }
  const changed = new vscode.EventEmitter();
  context.subscriptions.push(changed, vscode.extensions.onDidChange(() => changed.fire()),
    vscode.window.registerTreeDataProvider('mrsTools.view', {
      onDidChangeTreeData: changed.event,
      getChildren: parent => parent ? [] : [...shortcuts.filter(([id]) => vscode.extensions.getExtension(id)).map(row => row.slice(1)), ...actions],
      getTreeItem: ([command, label, icon]) => {
        const item = new vscode.TreeItem(label);
        item.command = {command, title: label};
        item.iconPath = new vscode.ThemeIcon(icon);
        return item;
      }
    }));
}

module.exports = {activate};
