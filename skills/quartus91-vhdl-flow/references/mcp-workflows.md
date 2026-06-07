# Quartus 9.1 MCP Workflows

Use these examples for exact argument shapes. Relative project paths are resolved from the MCP server workspace root, which defaults to the parent directory of the cloned `quartus91-mcp` repository unless the tool call provides an absolute path or a project-specific path.

## Check Installation

```json
{
  "name": "quartus_info",
  "arguments": {}
}
```

## Create A Board Project

```json
{
  "name": "quartus_create_project",
  "arguments": {
    "projectDir": "projects/counter_demo",
    "projectName": "counter_demo",
    "revision": "counter_demo",
    "boardPreset": "maxii_epm1270t144c5_lab",
    "topLevelEntity": "counter_demo",
    "sourceFiles": ["counter_demo.vhd"],
    "resourceBindings": [
      { "resource": "clock", "signal": "clk" },
      { "resource": "reset", "signal": "reset" },
      { "resource": "switches", "signal": "sw", "count": 2 },
      { "resource": "leds", "signal": "led", "count": 8 }
    ]
  }
}
```

If `boardPreset/resourceBindings` are unavailable in the active tool schema, expand the pins from `maxii-board-preset.md` and pass direct location assignments:

```json
{
  "name": "quartus_create_project",
  "arguments": {
    "projectDir": "projects/counter_demo",
    "projectName": "counter_demo",
    "revision": "counter_demo",
    "family": "MAX II",
    "device": "EPM1270T144C5",
    "topLevelEntity": "counter_demo",
    "sourceFiles": ["counter_demo.vhd"],
    "locationAssignments": [
      { "to": "clk", "location": "PIN_18" },
      { "to": "reset", "location": "PIN_61" },
      { "to": "led[0]", "location": "PIN_80" }
    ],
    "globalAssignments": [
      { "name": "STRATIX_DEVICE_IO_STANDARD", "value": "3.3-V LVTTL" }
    ]
  }
}
```

## Add Or Update Pins

```json
{
  "name": "quartus_set_pins",
  "arguments": {
    "projectPath": "projects/counter_demo/counter_demo.qpf",
    "boardPreset": "maxii_epm1270t144c5_lab",
    "resourceBindings": [
      { "resource": "clock", "signal": "clk" },
      { "resource": "button", "signal": "btn" },
      { "resource": "logic_input_8", "signal": "din", "count": 4 },
      { "resource": "logic_output_5", "signal": "q", "count": 4 }
    ]
  }
}
```

## Generate A VWF From Natural Language

For a request like: "仿真 500 ns，clk 周期 20 ns，rst_n 初始为 0，40 ns 后为 1；din 是 8 位输入，从 60 ns 开始每 20 ns 输入 0x01、0x02、0x04、0x08；start 在 80 ns 拉高一个周期；done 和 dout 是输出。"

```json
{
  "name": "quartus_generate_vwf",
  "arguments": {
    "projectPath": "projects/counter_demo/counter_demo.qpf",
    "outputFile": "counter_demo_stimulus.vwf",
    "attachToProject": true,
    "simulationTime": 500,
    "timeUnit": "ns",
    "requirementsText": "clk 20 ns period; rst_n low for 40 ns then high; din changes every 20 ns starting at 60 ns; start high for one cycle at 80 ns.",
    "signals": [
      { "name": "clk", "direction": "INPUT" },
      { "name": "rst_n", "direction": "INPUT", "defaultValue": 0 },
      { "name": "din", "width": 8, "direction": "INPUT", "defaultValue": "0x00", "radix": "Hexadecimal" },
      { "name": "start", "direction": "INPUT", "defaultValue": 0 },
      { "name": "done", "direction": "OUTPUT" },
      { "name": "dout", "width": 8, "direction": "OUTPUT", "radix": "Hexadecimal" }
    ],
    "clocks": [
      { "signal": "clk", "period": 20, "dutyCycle": 50 }
    ],
    "events": [
      { "signal": "rst_n", "time": 0, "value": 0 },
      { "signal": "rst_n", "time": 40, "value": 1 },
      { "signal": "start", "time": 80, "value": 1 },
      { "signal": "start", "time": 100, "value": 0 }
    ],
    "sequences": [
      { "signal": "din", "width": 8, "start": 60, "step": 20, "values": ["0x01", "0x02", "0x04", "0x08"] }
    ]
  }
}
```

## Simulate

Dry-run first when paths or generated VWF are uncertain:

```json
{
  "name": "quartus_simulate_vwf",
  "arguments": {
    "projectPath": "projects/counter_demo/counter_demo.qpf",
    "dryRun": true
  }
}
```

Functional simulation:

```json
{
  "name": "quartus_simulate_vwf",
  "arguments": {
    "projectPath": "projects/counter_demo/counter_demo.qpf",
    "mode": "functional",
    "timeoutSeconds": 1800
  }
}
```

## Compile And Read Reports

```json
{
  "name": "quartus_run_flow",
  "arguments": {
    "projectPath": "projects/counter_demo/counter_demo.qpf",
    "flow": "compile",
    "timeoutSeconds": 1800
  }
}
```

```json
{
  "name": "quartus_read_report",
  "arguments": {
    "projectPath": "projects/counter_demo/counter_demo.qpf",
    "kind": "latest"
  }
}
```

## Program Hardware

Only program after explicit user approval or a direct programming request.

```json
{
  "name": "quartus_list_hardware",
  "arguments": {}
}
```

```json
{
  "name": "quartus_program_device",
  "arguments": {
    "workingDir": "projects/counter_demo",
    "cable": "USB-Blaster [USB-0]",
    "mode": "JTAG",
    "operations": ["p;output_files/counter_demo.sof"],
    "dryRun": true
  }
}
```

## VHDL Compatibility Reminders

- Use `std_logic`, `std_logic_vector`, `unsigned`, and `signed` deliberately.
- Convert between `std_logic_vector` and numeric types explicitly.
- Avoid unconstrained ports in old examples unless Quartus 9.1 accepts the pattern.
- Keep entity names, architecture names, and file names ASCII and simple.
- Prefer synchronous logic with one clocked process and explicit reset handling for beginner lab projects.
