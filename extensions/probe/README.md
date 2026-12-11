# MRS Flash & Debug

Open **Run and Debug → MRS Flash & Debug**. Select an executable ELF or use the current project’s build artifact when MRS Build is installed. The target is inferred from the active project or ELF and checked against the ELF machine type.

- **Flash and verify** writes the ELF and verifies the image before resetting the target.
- **Verify flash** resets and halts the target, compares its flash to the ELF, and resets the target to run on success.
- **Launch debugger** resets and programs the target, then opens a GDB session.
- **Attach debugger** loads ELF symbols and halts the connected target.

Install **Cortex-Debug** (marus25.cortex-debug) for launch and attach. MRS Flash & Debug manages WCH OpenOCD and passes the installed GNU GDB and matching toolchain to Cortex-Debug. Flash and verify use OpenOCD directly.

The default MRS 3 installation is C:\MounRiver\MounRiver_Studio3. Set mrs.installPath for a different installation location. The bundled configurations use WCH-Link SDI for RISC-V and CMSIS-DAP SWD for CH32F103 ARM targets. Set the probe to the matching hardware mode first. For a different target or adapter, set mrsProbe.configFile or specify configFile in the launch configuration. For a known dual-core target, provide its matching configuration and set gdbPort in launch.json to the intended core's port. Use a configuration that selects the intended core for standalone flash or verification.

For F5, select **MRS: Launch** or **MRS: Attach** in Run and Debug. The mrs-probe launch.json type accepts an optional executable ELF path, architecture, configFile, gdbPath, and runToEntryPoint symbol. Launch defaults to main. Set runToEntryPoint to an empty string to disable that breakpoint.

For the peripheral viewer, MRS Flash & Debug selects an SVD from the MRS SDK when it can match the project chip or series. Set svdFile in launch.json or mrsProbe.svdFile in settings to use a specific SVD or supply one for a standalone ELF. Cortex-Debug provides peripheral viewing through the MCU Debug Peripheral Viewer.

Use **Show OpenOCD Log** to inspect programming, verification, and connection output. Use **Cancel Operation** to stop an active operation.

## External GDB servers

Use **MRS: External GDB attach** or **MRS: External GDB launch** from the launch.json snippets. Set the gdbTarget field to the running server's host and TCP port, for example `debug-host:3333`. Use `[2001:db8::2]:3333` for IPv6. Cortex-Debug connects with GDB extended-remote. The server operator manages the process, probe, and target configuration.

External attach and launch load the local ELF symbols and connect to the server. For an intentional firmware transfer, set `"download": true` in an external launch configuration. This sends GDB MI `-target-download` and requires server support for downloading the ELF to the target. You can instead enter the GDB `load` command in Cortex-Debug's Debug Console during a stopped session. To check an image without downloading, enter `compare-sections` while stopped. GDB compares the ELF's loadable sections with readable target memory and reports mismatches in the console. Section reads and transfers depend on the server and target memory map.
