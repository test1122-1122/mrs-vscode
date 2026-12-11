'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { fileType, key, loadProjects, projectFiles, solutionProjects } = require('./project');
const { createFromArchive, listTemplates, prepareMulticore, validSegment } = require('./sdk');
const { importKeil, readKeil } = require('./keil');
const { nativeSetting, validateList } = require('./settings');

const metadataPattern = '**/{*.wvproj,*.wvsln,.project,.cproject,.template}';
const skipDirectory = /^(?:\.git|\.svn|\.mrs|\.vscode|node_modules)$/;
const installDefault = 'C:\\MounRiver\\MounRiver_Studio3';

async function activate(context) {
  const state = context.workspaceState;
  const changed = new vscode.EventEmitter();
  let projects = [];
  let workspaceProjects = [];
  let solutionGroups = [];
  let activeId = state.get('activeProject');
  let configurations = state.get('configurations', {});
  let imported = state.get('imports', []);
  let pending = Promise.resolve();

  const describe = project => {
    const id = key(project.projectFile);
    const selected = configurations[id];
    return {
      root: project.root, name: project.name, chip: project.chip, architecture: project.architecture,
      configuration: project.configurations.includes(selected) ? selected : project.configurations[0],
      projectFile: project.projectFile, templatePath: project.templatePath
    };
  };

  async function refresh(showErrors = false) {
    const files = await vscode.workspace.findFiles(metadataPattern,
      '**/{.git,.svn,.mrs,node_modules}/**', 4000);
    const workspace = (vscode.workspace.workspaceFolders || []).filter(folder => folder.uri.scheme === 'file');
    const rootFiles = await Promise.all(workspace.map(folder => projectFiles(folder.uri.fsPath).catch(() => [])));
    const sources = [...imported, ...rootFiles.flat(), ...files.filter(file => file.scheme === 'file')
      .map(file => file.fsPath)];
    const loaded = await loadProjects(sources);
    projects = loaded.projects;
    workspaceProjects = loaded.workspaceProjects;
    solutionGroups = loaded.solutionGroups;
    if (!projects.some(project => key(project.projectFile) === activeId)) {
      activeId = projects[0] && key(projects[0].projectFile);
    }
    changed.fire();
    if (showErrors && loaded.errors.length) {
      void vscode.window.showWarningMessage(loaded.errors.slice(0, 3).join('\n'));
    }
  }

  function queueRefresh(showErrors) {
    pending = pending.catch(() => {}).then(() => refresh(showErrors));
    return pending;
  }

  async function getActive() {
    await pending;
    const project = projects.find(item => key(item.projectFile) === activeId);
    return project && describe(project);
  }

  async function getAll() {
    await pending;
    return solutionProjects(workspaceProjects, solutionGroups, activeId).map(describe);
  }

  async function select(project) {
    activeId = key(project.projectFile);
    await state.update('activeProject', activeId);
    changed.fire();
  }

  async function register(source) {
    const loaded = await loadProjects([source]);
    if (!loaded.projects.length) throw new Error(loaded.errors[0] || `No MounRiver project found in ${source}`);
    if (!imported.includes(source)) {
      imported = [...imported, source];
      await state.update('imports', imported);
    }
    await queueRefresh();
    const first = loaded.projects[0];
    const target = projects.find(project => key(project.projectFile) === key(first.projectFile))
      || projects.find(project => key(project.root) === key(first.root));
    await select(target);
    if (loaded.errors.length) void vscode.window.showWarningMessage(loaded.errors.slice(0, 3).join('\n'));
    return describe(target);
  }

  async function chooseProject(placeholder) {
    const items = projects.map(project => ({
      label: project.name, description: project.chip, detail: project.root, project
    }));
    return (await vscode.window.showQuickPick(items, { placeHolder: placeholder }))?.project;
  }

  const provider = {
    onDidChangeTreeData: changed.event,
    getTreeItem(element) {
      if (element.project) {
        const { project } = element;
        const item = new vscode.TreeItem(project.name, vscode.TreeItemCollapsibleState.Collapsed);
        item.id = key(project.projectFile);
        item.description = `${activeId === item.id ? 'Active · ' : ''}${project.chip} · ${describe(project).configuration}`;
        item.tooltip = project.root;
        item.iconPath = new vscode.ThemeIcon('chip');
        item.command = { command: 'mrsProject.select', title: 'Set Active Project', arguments: [element] };
        item.contextValue = 'mrsProject';
        return item;
      }
      const uri = vscode.Uri.file(element.file);
      const item = new vscode.TreeItem(uri, element.directory ?
        vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
      if (element.name) {
        item.label = element.name;
        item.description = 'Linked folder';
        item.tooltip = element.file;
      }
      item.id = `${element.parent}:${key(element.file)}`;
      item.iconPath = element.directory ? vscode.ThemeIcon.Folder : vscode.ThemeIcon.File;
      if (!element.directory) item.command = { command: 'vscode.open', title: 'Open File', arguments: [uri] };
      return item;
    },
    async getChildren(element) {
      if (!element) return projects.map(project => ({ project }));
      const directory = element.project?.root || element.file;
      if (!element.project && !element.directory) return [];
      const parent = element.parent || key(element.project.projectFile);
      const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
      const children = entries.filter(entry => (entry.isFile() || entry.isDirectory()) && !skipDirectory.test(entry.name))
        .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
        .map(entry => ({ file: path.join(directory, entry.name), directory: entry.isDirectory(), parent }));
      const linked = (element.project?.linkedFolders || []).filter(folder =>
        !children.some(child => path.basename(child.file) === folder.name));
      return [...children, ...linked.map(folder => ({ ...folder, directory: true, parent }))];
    }
  };

  function command(id, run) {
    context.subscriptions.push(vscode.commands.registerCommand(id, async (...args) => {
      try {
        return await run(...args);
      } catch (error) {
        void vscode.window.showErrorMessage(`MRS Project: ${error.message}`);
        return undefined;
      }
    }));
  }

  command('mrsProject.open', async source => {
    if (!source) {
      const choice = await vscode.window.showQuickPick(['Project or solution file', 'Project folder'],
        { placeHolder: 'Open an existing MounRiver project or solution' });
      if (!choice) return;
      const folder = choice === 'Project folder';
      [source] = (await vscode.window.showOpenDialog({
        canSelectFiles: !folder, canSelectFolders: folder, canSelectMany: false,
        openLabel: 'Open in MRS Workbench',
        filters: folder ? undefined : { 'MounRiver files': ['wvproj', 'wvsln'], 'All files': ['*'] }
      })) || [];
    }
    if (source) return register(typeof source === 'string' ? source : source.fsPath);
  });

  async function installedTemplates() {
    const installPath = vscode.workspace.getConfiguration('mrs').get('installPath', installDefault);
    const sdkPath = vscode.workspace.getConfiguration('mrsProject').get('sdkPath') ||
      path.join(installPath, 'resources', 'app', 'resources', process.platform, 'components', 'WCH', 'SDK', 'default');
    const templates = await listTemplates(sdkPath);
    if (!templates.length) throw new Error(`No SDK template archives found in ${sdkPath}`);
    return templates;
  }

  async function chooseDestination(defaultName) {
    const name = await vscode.window.showInputBox({
      title: 'Name the project folder', value: defaultName,
      validateInput: value => validSegment(value) ? undefined : 'Enter a valid folder name.'
    });
    if (!name) return;
    const [parent] = (await vscode.window.showOpenDialog({
      canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
      openLabel: 'Select Parent Folder'
    })) || [];
    if (parent) return path.join(parent.fsPath, name);
  }

  command('mrsProject.create', async () => {
    const templates = await installedTemplates();
    const template = await vscode.window.showQuickPick(templates, {
      placeHolder: 'Select a WCH chip and SDK template', matchOnDescription: true
    });
    if (!template) return;
    const destination = await chooseDestination(template.label);
    if (!destination) return;
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Creating ${path.basename(destination)}` },
      () => createFromArchive(template.file, destination, async root => {
        const { projects: created, errors } = await loadProjects([root]);
        if (!created.length) throw new Error(errors[0] || 'The archive does not contain a MounRiver project.');
        if (created.length > 1) await prepareMulticore(created);
      }));
    return register(destination);
  });

  command('mrsProject.importKeil', async () => {
    const [uri] = (await vscode.window.showOpenDialog({
      canSelectFiles: true, canSelectFolders: false, canSelectMany: false,
      openLabel: 'Select Keil Project',
      filters: { 'Keil projects': ['uvproj', 'uvprojx'] }
    })) || [];
    if (!uri) return;
    const targets = await readKeil(uri.fsPath);
    const target = targets.length === 1 ? targets[0] : await vscode.window.showQuickPick(
      targets.map(target => ({ ...target, description: target.device })), { placeHolder: 'Select a Keil target' });
    if (!target) return;
    const device = target.device.toUpperCase();
    if (!/^CH32F103[A-Z0-9]+$/.test(device)) {
      throw new Error(`Keil migration supports WCH CH32F103 C projects. Selected device: ${target.device || '(unspecified)'}.`);
    }
    const templates = (await installedTemplates()).filter(item => {
      const label = item.label.toUpperCase();
      return device === label || device.slice(0, -1) === label;
    });
    if (!templates.length) throw new Error(`No matching SDK template for ${device}.`);
    const template = templates.find(item => item.description?.split(path.sep).length === 3) || templates[0];
    const destination = await chooseDestination(path.basename(uri.fsPath, path.extname(uri.fsPath)));
    if (!destination) return;
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Importing Keil C sources' },
      () => importKeil(uri.fsPath, target, template.file, destination));
    return register(destination);
  });

  command('mrsProject.select', async element => {
    await pending;
    const project = element?.project || await chooseProject('Select the active MounRiver project');
    if (project) await select(project);
  });

  command('mrsProject.configuration', async element => {
    await pending;
    const project = element?.project || projects.find(item => key(item.projectFile) === activeId);
    if (!project) throw new Error('Open a MounRiver project first.');
    const selected = await vscode.window.showQuickPick(project.configurations, {
      placeHolder: `Select a build configuration for ${project.name}`
    });
    if (selected) {
      configurations = { ...configurations, [key(project.projectFile)]: selected };
      await state.update('configurations', configurations);
      await select(project);
    }
  });

  command('mrsProject.properties', async element => {
    await pending;
    const selected = element?.project || projects.find(item => key(item.projectFile) === activeId);
    if (!selected) throw new Error('Open a MounRiver project first.');
    const project = describe(selected);
    if (fileType(project.projectFile) !== '.wvproj') {
      const metadata = path.join(project.root, '.cproject');
      await fs.access(metadata);
      await vscode.window.showTextDocument(vscode.Uri.file(metadata));
      return;
    }
    const uri = vscode.Uri.file(project.projectFile);
    const document = await vscode.workspace.openTextDocument(uri);
    if (document.isDirty) throw new Error('Save or discard the open project metadata edits first.');
    const version = document.version;
    const raw = await fs.readFile(project.projectFile, 'utf8');
    const original = document.getText();
    if (raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n') !== original.replace(/\r\n/g, '\n')) {
      throw new Error('The metadata on disk changed. Reopen the project metadata and try again.');
    }
    const setting = await vscode.window.showQuickPick([
      { label: 'C compiler include paths', field: 'includes', compiler: 'ccompiler' },
      { label: 'C compiler preprocessor definitions', field: 'defines', compiler: 'ccompiler' },
      { label: 'C++ compiler include paths', field: 'includes', compiler: 'cppcompiler' },
      { label: 'C++ compiler preprocessor definitions', field: 'defines', compiler: 'cppcompiler' }
    ], { title: `${project.name} · ${project.configuration}` });
    if (!setting) return;
    const edit = nativeSetting(original, project.configuration, setting.compiler, setting.field);
    const proposed = await vscode.window.showInputBox({
      title: setting.label,
      prompt: setting.field === 'includes'
        ? 'JSON array of paths. Paths can use ${project}.'
        : 'JSON array of definitions. Use NAME or NAME=value.',
      value: JSON.stringify(edit.original),
      validateInput: validateList,
      ignoreFocusOut: true
    });
    if (proposed === undefined) return;
    const updated = edit.update(JSON.parse(proposed));
    if (updated === original) return;
    const apply = await vscode.window.showInformationMessage(
      `Apply ${setting.label.toLowerCase()} to ${project.name} · ${project.configuration}?`,
      { modal: true, detail: 'Review the change in the project metadata editor and save it when ready.' },
      'Apply to Editor'
    );
    if (apply !== 'Apply to Editor') return;
    const editor = await vscode.window.showTextDocument(document);
    const latest = await fs.readFile(project.projectFile, 'utf8');
    if (latest !== raw || document.version !== version || document.isDirty) {
      throw new Error('The project metadata changed while the editor was open. Restart the property edit.');
    }
    const applied = await editor.edit(builder =>
      builder.replace(new vscode.Range(document.positionAt(0), document.positionAt(original.length)), updated));
    if (!applied) throw new Error('The project metadata was changed concurrently. Restart the property edit.');
  });

  command('mrsProject.refresh', () => queueRefresh(true));
  context.subscriptions.push(vscode.commands.registerCommand('mrsProject.getActive', getActive));
  context.subscriptions.push(vscode.commands.registerCommand('mrsProject.getAll', getAll));

  const watcher = vscode.workspace.createFileSystemWatcher(metadataPattern);
  const refreshInBackground = () => void queueRefresh().catch(error => console.error('MRS Project:', error));
  context.subscriptions.push(changed, watcher,
    watcher.onDidCreate(refreshInBackground), watcher.onDidChange(refreshInBackground),
    watcher.onDidDelete(refreshInBackground), vscode.workspace.onDidChangeWorkspaceFolders(refreshInBackground),
    vscode.window.createTreeView('mrsProjects', { treeDataProvider: provider }));
  await queueRefresh();
  return { getActive, getAll, onDidChangeActive: changed.event };
}

module.exports = { activate };
