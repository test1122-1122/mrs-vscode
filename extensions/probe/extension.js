'use strict';

const vscode = require('vscode');
const fs = require('node:fs/promises');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const installDefault = 'C:\\MounRiver\\MounRiver_Studio3';
const adapterId = 'marus25.cortex-debug';
const modes = {
    automatic: 'Automatic',
    riscv: 'WCH-Link in RISC-V mode (SDI)',
    arm: 'CMSIS-DAP in ARM mode (SWD)'
};

function tclArgument(file) {
    return '"' + file.replace(/\\/g, '/').replace(/["$[\]]/g, '\\$&') + '"';
}

async function elfArchitecture(file) {
    const handle = await fs.open(file);
    try {
        const header = Buffer.alloc(20);
        const { bytesRead } = await handle.read(header);
        if (bytesRead !== header.length || !header.subarray(0, 4).equals(Buffer.from([127, 69, 76, 70]))
            || ![1, 2].includes(header[5])) {
            throw new Error(`Select a valid ELF file. ${file}`);
        }
        const read = header[5] === 1 ? header.readUInt16LE.bind(header) : header.readUInt16BE.bind(header);
        const machine = read(18);
        if (read(16) !== 2 || header[4] !== 1 || ![40, 243].includes(machine)) {
            throw new Error('Firmware must be a 32-bit executable ELF for ARM or RISC-V.');
        }
        return machine === 40 ? 'arm' : 'riscv';
    } finally {
        await handle.close();
    }
}

async function optionalCommand(command) {
    const extensionId = command === 'mrsProject.getActive' ? 'mrs-local.mrs-project' : 'mrs-local.mrs-build';
    const extension = vscode.extensions.getExtension(extensionId);
    if (!extension) return undefined;
    await extension.activate();
    return vscode.commands.executeCommand(command);
}

async function requireFile(file, label) {
    if (!(await fs.stat(file).catch(() => undefined))?.isFile()) {
        throw new Error(`${label} was not found at ${file}`);
    }
}

async function findSvd(base, architecture, chip) {
    const part = chip?.trim().toUpperCase();
    if (!part) return undefined;
    const sdk = path.join(base, 'SDK', 'default', architecture === 'arm' ? 'ARM' : 'RISC-V');
    const entries = await fs.readdir(sdk, { withFileTypes: true }).catch(() => []);
    const series = entries.filter(entry => {
        const family = entry.name.toUpperCase();
        return entry.isDirectory() && /^CH[A-Z0-9]+$/.test(family) &&
            (part.startsWith(family) || new RegExp('^' + family.replace(/X(?=\d?$)/g, '\\d')).test(part));
    }).sort((a, b) => b.name.length - a.name.length || a.name.localeCompare(b.name));

    for (const entry of series) {
        const directory = path.join(sdk, entry.name, 'NoneOS');
        const files = (await fs.readdir(directory).catch(() => [])).filter(file => /\.svd$/i.test(file));
        const match = files.find(file => file.toUpperCase().startsWith(entry.name.toUpperCase()));
        if (match || files.length === 1) return path.join(directory, match || files[0]);
    }
    return undefined;
}

function remoteEndpoint(value) {
    const match = typeof value === 'string' && /^(?:([a-z\d._-]+)|\[([a-f\d:]+)\]):(\d{1,5})$/i.exec(value);
    if (!match || (match[2] && net.isIP(match[2]) !== 6) || Number(match[3]) < 1 || Number(match[3]) > 65535) {
        throw new Error('Set gdbTarget to host:port, or [IPv6 address]:port, for an external GDB server.');
    }
    return value;
}

function checkPort(port) {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once('error', error => reject(new Error(`OpenOCD GDB port ${port} is unavailable (${error.code}). Select a free port in mrsProbe.gdbPort.`)));
        server.listen({ host: '127.0.0.1', port, exclusive: true }, () => server.close(resolve));
    });
}

function openOcd(tool, commands, output, operation) {
    const args = ['-s', tool.scripts, '-c', 'bindto 127.0.0.1', '-c', 'telnet_port disabled',
        '-c', 'tcl_port disabled', '-c', `gdb_port ${tool.port}`, '-f', tool.configFile,
        '-c', `gdb_port ${tool.port}`, ...commands.flatMap(command => ['-c', command])];
    output.appendLine(`\n> ${tool.openocd} ${JSON.stringify(args)}`);
    const child = spawn(tool.openocd, args, { cwd: path.dirname(tool.openocd), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    operation.child = child;
    let ready;
    const listening = new Promise(resolve => { ready = resolve; });
    let tail = '';
    let listeningSeen = false;
    const read = chunk => {
        output.append(chunk.toString());
        tail = (tail + chunk).slice(-4096);
        if (!listeningSeen && tail.includes(`Listening on port ${tool.port} for gdb connections`)) {
            listeningSeen = true;
            ready(true);
        }
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    let spawnError;
    child.once('error', error => { spawnError = error; });
    const done = new Promise(resolve => child.once('close', (code, signal) => {
        ready(false);
        resolve({ code, signal, error: spawnError });
    }));
    operation.done = done;
    return { done, listening };
}

function activate(context) {
    const output = vscode.window.createOutputChannel('MRS OpenOCD');
    const refresh = new vscode.EventEmitter();
    let operation;
    let state = 'Idle';
    let firmware = context.workspaceState.get('mrsProbe.firmware');
    let target = context.workspaceState.get('mrsProbe.target', 'automatic');
    let mode = context.workspaceState.get('mrsProbe.mode', 'automatic');

    function update(message) {
        state = message;
        refresh.fire();
    }

    async function selectFirmware() {
        const picked = await vscode.window.showOpenDialog({
            title: 'Select firmware ELF',
            filters: { 'Executable ELF': ['elf', 'axf', 'out'] },
            canSelectMany: false
        });
        if (!picked?.length) return undefined;
        const selected = picked[0].fsPath;
        await elfArchitecture(selected);
        firmware = selected;
        await context.workspaceState.update('mrsProbe.firmware', firmware);
        refresh.fire();
        return firmware;
    }

    async function configure(folder, overrides, debug) {
        const project = await optionalCommand('mrsProject.getActive');
        const resource = project?.root ? vscode.Uri.file(project.root) : folder?.uri;
        const settings = vscode.workspace.getConfiguration('mrsProbe', resource);
        const cwd = project?.root || folder?.uri.fsPath || process.cwd();
        const absolute = file => path.resolve(cwd, file);
        const remote = debug && overrides.gdbTarget !== undefined ? remoteEndpoint(overrides.gdbTarget) : undefined;
        if (overrides.download === true && (!remote || overrides.request !== 'launch')) {
            throw new Error('Set download only for an external GDB launch configuration.');
        }
        let selected = overrides.executable || firmware;
        if (!selected) {
            selected = await optionalCommand('mrsBuild.getArtifact');
        }
        if (!selected) {
            selected = await selectFirmware();
        }
        if (!selected) return undefined;
        const executable = absolute(selected);
        await requireFile(executable, 'Firmware');
        const elf = await elfArchitecture(executable);
        const architecture = overrides.architecture || (target === 'automatic' ? (project?.architecture || elf) : target);
        if (architecture !== elf) {
            throw new Error(`Firmware architecture is ${elf}, but the selected target is ${architecture}.`);
        }
        const base = path.join(vscode.workspace.getConfiguration('mrs', resource).get('installPath') || installDefault,
            'resources', 'app', 'resources', 'win32', 'components', 'WCH');
        let server;
        if (!remote) {
            const customConfig = overrides.configFile || settings.get('configFile');
            const chip = project?.chip?.trim().toUpperCase();
            const dualCore = /^CH32(?:H417|V4[\dX]7)/.test(chip || '');
            if (!customConfig && chip && (dualCore || (architecture === 'arm' && !chip.startsWith('CH32F103')))) {
                throw new Error(`Set mrsProbe.configFile or configFile to the OpenOCD configuration for ${chip}.`);
            }
            if (dualCore && debug && overrides.gdbPort === undefined) {
                throw new Error(`Set gdbPort in launch.json to the GDB port assigned to the intended ${chip} core.`);
            }
            if (mode !== 'automatic' && mode !== architecture && !customConfig) {
                throw new Error(`Select the ${modes[architecture]} probe mode for this target.`);
            }
            const openocd = absolute(settings.get('openocdPath') || path.join(base, 'OpenOCD', 'OpenOCD', 'bin', 'openocd.exe'));
            const scripts = absolute(settings.get('scriptsPath') || path.join(path.dirname(openocd), '..', 'share', 'openocd', 'scripts'));
            const configFile = absolute(customConfig ||
                path.join(path.dirname(openocd), architecture === 'arm' ? 'wch32f103.cfg' : 'wch-riscv.cfg'));
            const port = debug ? (overrides.gdbPort ?? settings.get('gdbPort', 3333)) : 'disabled';
            if (debug && (!Number.isInteger(port) || port < 1 || port > 65535)) {
                throw new Error('Select a GDB port between 1 and 65535.');
            }
            await Promise.all([requireFile(openocd, 'OpenOCD'), requireFile(configFile, 'OpenOCD configuration')]);
            server = { openocd, scripts, configFile, port };
        }
        const toolchain = architecture === 'arm' ? ['arm-none-eabi-gcc', 'arm-none-eabi'] : ['RISC-V Embedded GCC15', 'riscv32-wch-elf'];
        const gdb = absolute(overrides.gdbPath || settings.get('gdbPath') ||
            path.join(base, 'Toolchain', toolchain[0], 'bin', `${toolchain[1]}-gdb.exe`));
        if (debug) await requireFile(gdb, 'GDB');
        let svd;
        if (debug) {
            const configuredSvd = overrides.svdFile || settings.get('svdFile');
            if (configuredSvd) {
                svd = absolute(configuredSvd);
                await requireFile(svd, 'SVD');
            } else {
                svd = await findSvd(base, architecture, project?.chip);
            }
        }
        return { executable, cwd, ...server, gdb, prefix: path.basename(gdb).replace(/-gdb(?:\.exe)?$/i, ''), svd, remote };
    }

    function take(kind) {
        if (operation) throw new Error(`MRS Flash & Debug is busy (${operation.kind}). Stop the current operation first.`);
        operation = { id: randomUUID(), kind };
        update(kind);
        return operation;
    }

    async function release(owner, message) {
        owner.releasing = true;
        clearTimeout(owner.timer);
        if (owner.child && owner.child.exitCode === null && owner.child.signalCode === null) {
            owner.child.kill();
        }
        await owner.done;
        if (operation === owner) {
            operation = undefined;
            update(message);
        }
    }

    async function cancel() {
        const owner = operation;
        if (!owner) return;
        owner.cancelled = true;
        update('Stopping');
        if (owner.session) {
            try {
                await vscode.debug.stopDebugging(owner.session);
            } finally {
                await release(owner, 'Stopped');
            }
        } else if (owner.child) {
            owner.child.kill();
        }
    }

    async function flash(verifyOnly) {
        const owner = take(verifyOnly ? 'Verifying' : 'Flashing and verifying');
        try {
            const tool = await configure(vscode.workspace.workspaceFolders?.[0], {}, false);
            if (!tool || owner.cancelled) {
                await release(owner, 'Cancelled');
                return;
            }
            output.show(true);
            const elf = tclArgument(tool.executable);
            const commands = verifyOnly
                ? ['init', 'reset halt', `verify_image ${elf}`, 'reset run', 'shutdown']
                : [`program ${elf} verify reset exit`];
            const { done } = openOcd(tool, commands, output, owner);
            owner.timer = setTimeout(() => {
                owner.timedOut = true;
                owner.child.kill();
            }, 180_000);
            const result = await done;
            if (owner.cancelled) {
                await release(owner, 'Cancelled');
                return;
            }
            if (result.code !== 0 || owner.timedOut) {
                throw new Error(owner.timedOut ? 'OpenOCD timed out. See the MRS OpenOCD log.' :
                    `OpenOCD failed (${result.error?.message || result.code || result.signal}). See the MRS OpenOCD log.`);
            }
            const status = verifyOnly ? 'Flash verified' : 'Firmware flashed and verified';
            await release(owner, status);
            vscode.window.showInformationMessage(status);
        } catch (error) {
            await release(owner, 'Failed');
            throw error;
        }
    }

    async function startLocalServer(tool, owner, token) {
        await checkPort(tool.port);
        if (owner.cancelled || token?.isCancellationRequested) return false;
        const { listening, done } = openOcd(tool, ['init'], output, owner);
        owner.timer = setTimeout(() => owner.child.kill(), 20_000);
        if (!(await listening) || owner.cancelled) {
            throw new Error('OpenOCD did not start its GDB server. See the MRS OpenOCD log.');
        }
        clearTimeout(owner.timer);
        void done.then(async () => {
            if (owner.releasing || operation !== owner) return;
            owner.cancelled = true;
            if (owner.session) {
                await vscode.debug.stopDebugging(owner.session);
                await release(owner, 'OpenOCD stopped');
            }
        }).catch(error => output.appendLine(error.message));
        return true;
    }

    async function startDebug(folder, configuration, token) {
        const adapter = vscode.extensions.getExtension(adapterId);
        if (!adapter) {
            const answer = await vscode.window.showErrorMessage('MRS launch and attach require Cortex-Debug (marus25.cortex-debug).', 'Open Extension');
            if (answer) await vscode.commands.executeCommand('extension.open', adapterId);
            return;
        }
        const owner = take(configuration.request === 'attach' ? 'Attaching' : 'Launching debugger');
        const cancellation = token?.onCancellationRequested(() => {
            if (operation === owner) void cancel().catch(error => output.appendLine(error.message));
        });
        try {
            const tool = await configure(folder, configuration, true);
            if (!tool || owner.cancelled || token?.isCancellationRequested) {
                await release(owner, 'Cancelled');
                return;
            }
            if (!tool.remote && !(await startLocalServer(tool, owner, token))) {
                await release(owner, 'Cancelled');
                return;
            }

            const launch = configuration.request === 'launch';
            const download = tool.remote && launch && configuration.download === true;
            if (tool.remote) {
                owner.remote = tool.remote;
                refresh.fire();
                output.appendLine(`Connecting to external GDB server at ${tool.remote} (${download ? 'download requested' : 'symbols only'}).`);
            }
            const debugConfig = {
                type: 'cortex-debug',
                request: configuration.request,
                name: configuration.name,
                cwd: tool.cwd,
                executable: tool.executable,
                servertype: 'external',
                gdbTarget: tool.remote || `127.0.0.1:${tool.port}`,
                gdbPath: tool.gdb,
                armToolchainPath: path.dirname(tool.gdb),
                toolchainPrefix: tool.prefix,
                overrideRestartCommands: tool.remote ? [] : [launch ? 'monitor reset halt' : 'monitor halt'],
                noDebug: configuration.noDebug,
                postDebugTask: configuration.postDebugTask,
                __mrsProbeOwner: owner.id
            };
            if (tool.remote) {
                debugConfig.debuggerArgs = ['-ex', 'set tcp connect-timeout 10'];
                debugConfig.overrideAttachCommands = [];
                debugConfig.overrideLaunchCommands = download ? ['-target-download'] : [];
                debugConfig.breakAfterReset = true;
            }
            if (tool.svd) debugConfig.svdFile = tool.svd;
            if (launch) debugConfig.runToEntryPoint = configuration.runToEntryPoint ?? (!tool.remote || download ? 'main' : '');
            if (owner.cancelled || token?.isCancellationRequested) {
                await release(owner, 'Cancelled');
                return;
            }
            const started = await vscode.debug.startDebugging(folder, debugConfig);
            if (!started || owner.cancelled) {
                if (owner.session) await vscode.debug.stopDebugging(owner.session);
                await release(owner, owner.cancelled ? 'Stopped' : 'Debug session failed');
            }
        } catch (error) {
            await release(owner, owner.cancelled ? 'Stopped' : 'Failed');
            if (!owner.cancelled) {
                if (configuration.gdbTarget === undefined) output.show(true);
                throw error;
            }
        } finally {
            cancellation?.dispose();
        }
    }

    const command = (id, handler) => vscode.commands.registerCommand(`mrsProbe.${id}`, async (...args) => {
        try {
            return await handler(...args);
        } catch (error) {
            vscode.window.showErrorMessage(error.message);
        }
    });
    const pick = async (title, choices, current) => {
        const selection = await vscode.window.showQuickPick(Object.entries(choices).map(([key, label]) =>
            ({ key, label, description: key === current ? 'Current' : undefined })), { title });
        return selection?.key || current;
    };
    function row(label, description, id, icon) {
        const item = new vscode.TreeItem(label);
        item.description = description;
        item.iconPath = new vscode.ThemeIcon(icon);
        if (id) item.command = { command: `mrsProbe.${id}`, title: label };
        return item;
    }
    const debugConfigurations = () => [
        { type: 'mrs-probe', request: 'launch', name: 'MRS: Launch' },
        { type: 'mrs-probe', request: 'attach', name: 'MRS: Attach' }
    ];

    const projectExtension = vscode.extensions.getExtension('mrs-local.mrs-project');
    if (projectExtension) {
        void projectExtension.activate().then(api => {
            if (api?.onDidChangeActive) context.subscriptions.push(api.onDidChangeActive(() => refresh.fire()));
            refresh.fire();
        }, error => output.appendLine(error.message));
    }

    context.subscriptions.push(output, refresh,
        vscode.window.registerTreeDataProvider('mrsProbe.status', {
            onDidChangeTreeData: refresh.event,
            getTreeItem: item => item,
            async getChildren() {
                const project = await optionalCommand('mrsProject.getActive').catch(() => undefined);
                const info = target === 'automatic' ? (project?.chip || 'Automatic from project or ELF') : target;
                return [
                    row('Status', state, 'showLog', 'pulse'),
                    row('Firmware', firmware ? path.basename(firmware) : (project ? 'Project artifact' : 'Select an ELF'),
                        'selectFirmware', 'file-binary'),
                    ...(firmware ? [row('Use project firmware', '', 'useProjectFirmware', 'folder')] : []),
                    row('Target', info, 'selectTarget', 'chip'),
                    row('Probe', operation?.remote ? `External GDB · ${operation.remote}` : modes[mode],
                        operation?.remote ? undefined : 'selectProbe', 'plug'),
                    ...(operation
                        ? [row('Stop', '', 'cancel', 'debug-stop')]
                        : [row('Flash and verify', '', 'flash', 'cloud-upload'),
                            row('Verify flash', '', 'verify', 'pass'),
                            row('Launch debugger', '', 'launch', 'debug-start'),
                            row('Attach debugger', '', 'attach', 'debug-alt')])
                ];
            }
        }),
        command('selectFirmware', selectFirmware),
        command('useProjectFirmware', async () => {
            firmware = undefined;
            await context.workspaceState.update('mrsProbe.firmware', undefined);
            refresh.fire();
        }),
        command('selectTarget', async () => {
            target = await pick('Target architecture', { automatic: 'Automatic', riscv: 'WCH RISC-V', arm: 'CH32F ARM Cortex-M' }, target);
            await context.workspaceState.update('mrsProbe.target', target);
            refresh.fire();
        }),
        command('selectProbe', async () => {
            mode = await pick('Probe mode', modes, mode);
            await context.workspaceState.update('mrsProbe.mode', mode);
            refresh.fire();
        }),
        command('flash', () => flash(false)),
        command('verify', () => flash(true)),
        command('launch', () => startDebug(vscode.workspace.workspaceFolders?.[0], debugConfigurations()[0])),
        command('attach', () => startDebug(vscode.workspace.workspaceFolders?.[0], debugConfigurations()[1])),
        command('cancel', cancel),
        command('showLog', () => output.show()),
        vscode.debug.registerDebugConfigurationProvider('mrs-probe', {
            provideDebugConfigurations: debugConfigurations,
            async resolveDebugConfigurationWithSubstitutedVariables(folder, config, token) {
                // VS Code runs the pre-launch task before this provider. The real session is delegated.
                await startDebug(folder, config, token);
                // End the wrapper silently. Returning null would ask VS Code to open launch.json.
                return undefined;
            }
        }),
        vscode.debug.registerDebugConfigurationProvider('mrs-probe', {
            provideDebugConfigurations: debugConfigurations
        }, vscode.DebugConfigurationProviderTriggerKind.Dynamic),
        vscode.debug.onDidStartDebugSession(session => {
            const owner = operation;
            if (owner && session.configuration.__mrsProbeOwner === owner.id) {
                owner.session = session;
                update(session.configuration.request === 'attach' ? 'Debugger attached' : 'Debugger connected');
                if (owner.cancelled) void vscode.debug.stopDebugging(session);
            }
        }),
        vscode.debug.onDidTerminateDebugSession(session => {
            const owner = operation;
            if (owner && session.configuration.__mrsProbeOwner === owner.id) {
                owner.releasing = true;
                void release(owner, 'Idle');
            }
        }),
        { dispose() {
            if (operation) {
                operation.cancelled = true;
                clearTimeout(operation.timer);
                operation.child?.kill();
            }
        } });
}

module.exports = { activate };
