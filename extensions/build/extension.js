'use strict';

const vscode = require('vscode');
const { run, getArtifact, exportCmake } = require('./build');

const defaultInstallPath = 'C:\\MounRiver\\MounRiver_Studio3';
const actions = { build: 'Build', clean: 'Clean', rebuild: 'Rebuild' };
const solutionAction = 'buildSolution';

async function activeProject() {
  const project = await vscode.commands.executeCommand('mrsProject.getActive');
  if (!project?.root) throw new Error('Open or select an MRS project first.');
  return project;
}

async function solutionProjects() {
  const projects = await vscode.commands.executeCommand('mrsProject.getAll');
  if (!Array.isArray(projects) || !projects.length) throw new Error('Open an MRS solution or project first.');
  return projects;
}

function configuredInstallPath(project) {
  return vscode.workspace.getConfiguration('mrs', vscode.Uri.file(project.root)).get('installPath') || defaultInstallPath;
}

function createTask(action, projects, existingTask) {
  const [project] = projects;
  const isSolution = action === solutionAction;
  const root = vscode.Uri.file(project.root);
  const scope = existingTask?.scope || vscode.workspace.getWorkspaceFolder(root) || vscode.TaskScope.Workspace;
  const execution = new vscode.CustomExecution(async () => {
    const output = new vscode.EventEmitter();
    const finished = new vscode.EventEmitter();
    const controller = new AbortController();
    const write = text => output.fire(text.replace(/\r?\n/g, '\r\n'));
    async function execute() {
      let status = 0;
      try {
        if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before running the MRS toolchain.');
        for (const target of projects) {
          if (controller.signal.aborted) throw new Error('Build canceled.');
          if (isSolution) write('Building ' + target.name + '\n');
          await run(isSolution ? 'build' : action, target, configuredInstallPath(target), write, controller.signal);
        }
      } catch (error) {
        write(error.message + '\n');
        status = 1;
      } finally {
        finished.fire(status);
        output.dispose();
        finished.dispose();
      }
    }
    return {
      onDidWrite: output.event,
      onDidClose: finished.event,
      open: execute,
      close: () => controller.abort(),
    };
  });
  const definition = existingTask?.definition || {
    type: 'mrs-build', action, root: project.root, configuration: project.configuration || '',
  };
  const task = new vscode.Task(definition, scope, existingTask?.name || (isSolution ? 'Build Solution' : actions[action]), 'MRS', execution, ['$mrs-gcc']);
  task.group = existingTask?.group || (action === 'clean' ? vscode.TaskGroup.Clean : vscode.TaskGroup.Build);
  return task;
}

function activate(context) {
  context.subscriptions.push(
    vscode.commands.registerCommand('mrsBuild.getArtifact', async () => {
      try {
        return getArtifact(await activeProject());
      } catch {
        return undefined;
      }
    }),
    vscode.tasks.registerTaskProvider('mrs-build', {
      async provideTasks() {
        if (!vscode.workspace.isTrusted) return [];
        try {
          const project = await activeProject();
          const tasks = Object.keys(actions).map(action => createTask(action, [project]));
          try {
            const projects = await solutionProjects();
            if (projects.length > 1) tasks.push(createTask(solutionAction, projects));
          } catch {
            // The active project's tasks remain available if no solution is open.
          }
          return tasks;
        } catch {
          return [];
        }
      },
      async resolveTask(task) {
        const { action, root, configuration } = task.definition;
        if (!vscode.workspace.isTrusted) return undefined;
        try {
          if (action === solutionAction) return createTask(action, await solutionProjects(), task);
          if (!Object.hasOwn(actions, action)) return undefined;
          const active = await activeProject();
          if (root && vscode.Uri.file(root).fsPath !== vscode.Uri.file(active.root).fsPath) return undefined;
          return createTask(action, [{ ...active, configuration: configuration || active.configuration }], task);
        } catch {
          return undefined;
        }
      },
    })
  );

  context.subscriptions.push(vscode.commands.registerCommand('mrsBuild.exportCmake', async () => {
    try {
      if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before exporting the MRS compiler settings.');
      const project = await activeProject();
      const file = exportCmake(project, configuredInstallPath(project));
      vscode.window.showInformationMessage('Exported CMake project to ' + file);
      return file;
    } catch (error) {
      vscode.window.showErrorMessage(error.message);
      return undefined;
    }
  }));

  for (const action of [...Object.keys(actions), solutionAction]) {
    context.subscriptions.push(vscode.commands.registerCommand('mrsBuild.' + action, async () => {
      try {
        if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before running the MRS toolchain.');
        const projects = action === solutionAction ? await solutionProjects() : [await activeProject()];
        return await vscode.tasks.executeTask(createTask(action, projects));
      } catch (error) {
        vscode.window.showErrorMessage(error.message);
        return undefined;
      }
    }));
  }
}

module.exports = { activate };
