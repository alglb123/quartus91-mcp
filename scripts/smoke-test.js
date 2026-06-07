#!/usr/bin/env node

import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const packageRoot = path.resolve(__dirname, "..");
const serverPath = path.join(packageRoot, "src", "server.js");

const client = new Client(
  {
    name: "quartus91-mcp-smoke",
    version: "0.1.0"
  },
  {
    capabilities: {}
  }
);

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [serverPath],
  cwd: packageRoot,
  stderr: "pipe"
});

transport.stderr?.on("data", (chunk) => {
  process.stderr.write(`[server] ${chunk}`);
});

await client.connect(transport);
let tempProjectDir = null;

try {
  const tools = await client.listTools();
  const toolNames = tools.tools.map((tool) => tool.name).sort();
  for (const expected of [
    "quartus_info",
    "quartus_list_projects",
    "quartus_inspect_project",
    "quartus_run_flow",
    "quartus_run_tcl",
    "quartus_generate_vwf",
    "quartus_simulate_vwf",
    "quartus_list_board_presets",
    "quartus_extract_project_template",
    "quartus_set_pins"
  ]) {
    assert(toolNames.includes(expected), `missing tool ${expected}`);
  }

  const presets = await client.callTool({
    name: "quartus_list_board_presets",
    arguments: {}
  });
  assert.equal(presets.isError, undefined, "board preset listing should succeed");
  const labPreset = presets.structuredContent.presets.find((preset) => preset.id === "maxii_epm1270t144c5_lab");
  assert(labPreset, "expected maxii_epm1270t144c5_lab preset");
  assert.equal(labPreset.defaults.device, "EPM1270T144C5");
  assert.equal(labPreset.resources.clock.pins[0].location, "PIN_18");

  const extractedTemplate = await client.callTool({
    name: "quartus_extract_project_template",
    arguments: {
      projectPath: "fpga/pwm_seg/pwm_seg.qpf"
    }
  });
  assert.equal(extractedTemplate.isError, undefined, "template extraction should succeed");
  assert.equal(extractedTemplate.structuredContent.detectedBoardPreset.id, "maxii_epm1270t144c5_lab");
  assert.equal(extractedTemplate.structuredContent.createProjectArguments.device, "EPM1270T144C5");
  assert(extractedTemplate.structuredContent.createProjectArguments.locationAssignments.length >= 20);

  const info = await client.callTool({
    name: "quartus_info",
    arguments: {}
  });
  assert.equal(info.isError, undefined, "quartus_info should succeed");
  assert.match(info.structuredContent.versionText, /Version 9\.1/u);

  const inspected = await client.callTool({
    name: "quartus_inspect_project",
    arguments: {
      projectPath: "qdesigns/fir_filter/fir_filter.qpf"
    }
  });
  assert.equal(inspected.isError, undefined, "sample project inspection should succeed");
  assert.equal(inspected.structuredContent.projectName, "fir_filter");
  assert.equal(inspected.structuredContent.revision, "filtref");
  assert.equal(inspected.structuredContent.qsf.keyAssignments.device, "EP1C6F256C6");

  const dryRun = await client.callTool({
    name: "quartus_run_flow",
    arguments: {
      projectPath: "qdesigns/fir_filter/fir_filter.qpf",
      dryRun: true
    }
  });
  assert.equal(dryRun.structuredContent.dryRun, true);
  assert.match(dryRun.structuredContent.command, /quartus_sh.*--flow compile/u);

  const tcl = await client.callTool({
    name: "quartus_run_tcl",
    arguments: {
      tclCommand: "puts mcp_tcl_ok",
      timeoutSeconds: 30
    }
  });
  assert.equal(tcl.isError, undefined, "simple Tcl command should succeed");
  assert.match(tcl.structuredContent.stdout, /mcp_tcl_ok/u);

  tempProjectDir = await fsp.mkdtemp(path.join(os.tmpdir(), "quartus91-mcp-smoke-"));
  const created = await client.callTool({
    name: "quartus_create_project",
    arguments: {
      projectDir: tempProjectDir,
      projectName: "mcp_smoke",
      revision: "rev1",
      overwrite: true,
      boardPreset: "maxii_epm1270t144c5_lab",
      topLevelEntity: "top"
    }
  });
  assert.equal(created.isError, undefined, "project creation should succeed");
  assert.equal(created.structuredContent.inspected.qsf.keyAssignments.family, "MAX II");
  assert.equal(created.structuredContent.inspected.qsf.keyAssignments.device, "EPM1270T144C5");

  const pinUpdate = await client.callTool({
    name: "quartus_set_pins",
    arguments: {
      projectDir: tempProjectDir,
      projectName: "mcp_smoke",
      revision: "rev1",
      boardPreset: "maxii_epm1270t144c5_lab",
      resourceBindings: [
        { resource: "clock", signal: "clk" },
        { resource: "reset", signal: "reset" },
        { resource: "seven_segment_segments", signal: "seg", count: 3 },
        { resource: "seven_segment_digits", signal: "cat", count: 2 }
      ]
    }
  });
  assert.equal(pinUpdate.isError, undefined, "pin assignment update should succeed");
  const pinQsfText = await fsp.readFile(path.join(tempProjectDir, "rev1.qsf"), "utf8");
  assert.match(pinQsfText, /set_location_assignment PIN_18 -to clk/u);
  assert.match(pinQsfText, /set_location_assignment PIN_61 -to reset/u);
  assert.match(pinQsfText, /set_location_assignment PIN_52 -to seg\[0\]/u);
  assert.match(pinQsfText, /set_location_assignment PIN_66 -to cat\[1\]/u);

  const pdfModulePinsDryRun = await client.callTool({
    name: "quartus_set_pins",
    arguments: {
      projectDir: tempProjectDir,
      projectName: "mcp_smoke",
      revision: "rev1",
      boardPreset: "maxii_epm1270t144c5_lab",
      resourceBindings: [
        { resource: "lcd12864_control", signal: "lcd" },
        { resource: "lcd12864_data", signal: "lcd_data" },
        { resource: "uart1", signal: "uart1" },
        { resource: "vga", signal: "vga" },
        { resource: "adc_ads7816", signal: "adc" },
        { resource: "dac_tlv5638", signal: "dac" }
      ],
      dryRun: true
    }
  });
  assert.equal(pdfModulePinsDryRun.isError, undefined, "PDF-derived module pin dry-run should succeed");
  const dryAssignments = Object.fromEntries(
    pdfModulePinsDryRun.structuredContent.assignments.map((assignment) => [assignment.to, assignment.location])
  );
  assert.equal(dryAssignments.lcd_rd, "PIN_32");
  assert.equal(dryAssignments["lcd_data[7]"], "PIN_107");
  assert.equal(dryAssignments.uart1_rx, "PIN_86");
  assert.equal(dryAssignments.vga_hsync, "PIN_143");
  assert.equal(dryAssignments.adc_dat, "PIN_98");
  assert.equal(dryAssignments.dac_cs, "PIN_93");

  const vwf = await client.callTool({
    name: "quartus_generate_vwf",
    arguments: {
      projectDir: tempProjectDir,
      projectName: "mcp_smoke",
      revision: "rev1",
      outputFile: "smoke.vwf",
      simulationTime: 100,
      timeUnit: "ns",
      requirementsText: "Clock clk at 20 ns, reset high from 0 to 20 ns, drive data with four values.",
      signals: [
        { name: "clk", direction: "INPUT" },
        { name: "reset", direction: "INPUT", defaultValue: 0 },
        { name: "data", width: 8, direction: "INPUT", defaultValue: "0x00", radix: "Hexadecimal" },
        { name: "valid", direction: "INPUT", defaultValue: 0 },
        { name: "done", direction: "OUTPUT" }
      ],
      clocks: [{ signal: "clk", period: 20 }],
      pulses: [{ signal: "reset", start: 0, width: 20, activeValue: 1, inactiveValue: 0 }],
      sequences: [{ signal: "data", width: 8, start: 20, step: 20, values: ["0x12", "0x34", "0x56", "0x78"] }],
      events: [
        { signal: "valid", time: 20, value: 1 },
        { signal: "valid", time: 80, value: 0 }
      ],
      attachToProject: true
    }
  });
  assert.equal(vwf.isError, undefined, "VWF generation should succeed");
  const vwfText = await fsp.readFile(path.join(tempProjectDir, "smoke.vwf"), "utf8");
  assert.match(vwfText, /SIGNAL\("data"\)/u);
  assert.match(vwfText, /TRANSITION_LIST\("data\[7\]"\)/u);
  assert.match(vwfText, /LEVEL 1 FOR 20\.0;/u);
  const qsfText = await fsp.readFile(path.join(tempProjectDir, "rev1.qsf"), "utf8");
  assert.match(qsfText, /VECTOR_WAVEFORM_FILE smoke\.vwf/u);
  assert.match(qsfText, /VECTOR_INPUT_SOURCE smoke\.vwf/u);

  const simulateDryRun = await client.callTool({
    name: "quartus_simulate_vwf",
    arguments: {
      projectDir: tempProjectDir,
      projectName: "mcp_smoke",
      revision: "rev1",
      dryRun: true
    }
  });
  assert.equal(simulateDryRun.isError, undefined, "VWF simulation dry-run should succeed");
  assert.equal(simulateDryRun.structuredContent.dryRun, true);
  assert.equal(simulateDryRun.structuredContent.vectorSource, "smoke.vwf");
  assert.equal(simulateDryRun.structuredContent.commands.length, 2);
  assert.match(simulateDryRun.structuredContent.commands[0].command, /quartus_map.*--generate_functional_sim_netlist/u);
  assert.match(simulateDryRun.structuredContent.commands[1].command, /quartus_sim.*--vector_source=smoke\.vwf/u);

  console.log(
    JSON.stringify(
      {
        ok: true,
        tools: toolNames,
        quartusVersion: info.structuredContent.versionText.split(/\r?\n/u)[1] || info.structuredContent.versionText,
        sampleProject: {
          projectName: inspected.structuredContent.projectName,
          revision: inspected.structuredContent.revision,
          device: inspected.structuredContent.qsf.keyAssignments.device,
          topLevelEntity: inspected.structuredContent.qsf.keyAssignments.topLevelEntity
        },
        createProject: {
          projectName: created.structuredContent.projectName,
          revision: created.structuredContent.revision,
          tempProjectDir,
          boardPreset: "maxii_epm1270t144c5_lab"
        },
        boardPreset: {
          id: labPreset.id,
          device: labPreset.defaults.device,
          resources: Object.keys(labPreset.resources).length
        },
        extractedTemplate: {
          projectName: extractedTemplate.structuredContent.project.projectName,
          pins: extractedTemplate.structuredContent.counts.locationAssignments
        },
        setPins: {
          assignments: pinUpdate.structuredContent.assignments.length
        },
        pdfModulePinsDryRun: {
          assignments: pdfModulePinsDryRun.structuredContent.assignments.length,
          lcdRd: dryAssignments.lcd_rd,
          uart1Rx: dryAssignments.uart1_rx,
          vgaHsync: dryAssignments.vga_hsync
        },
        generateVwf: {
          outputFile: vwf.structuredContent.outputFile,
          signals: vwf.structuredContent.signals.length,
          transitions: vwf.structuredContent.transitionCount,
          attachedToProject: vwf.structuredContent.attachedToProject
        },
        simulateVwfDryRun: simulateDryRun.structuredContent.commands.map((command) => command.command),
        tcl: "mcp_tcl_ok",
        dryRunCommand: dryRun.structuredContent.command
      },
      null,
      2
    )
  );
} finally {
  if (tempProjectDir) {
    await fsp.rm(tempProjectDir, { recursive: true, force: true });
  }
  await client.close();
}
