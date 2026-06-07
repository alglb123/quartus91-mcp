#!/usr/bin/env node

import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PACKAGE_ROOT = path.resolve(__dirname, "..");
const DEFAULT_WORKSPACE_ROOT = path.resolve(PACKAGE_ROOT, "..");
const DEFAULT_QUARTUS_ROOT = path.resolve(DEFAULT_WORKSPACE_ROOT, "quartus");
const SERVER_VERSION = "0.1.0";

const FLOW_NAMES = [
  "compile",
  "compile_and_simulate",
  "signalprobe",
  "hardcopy_full_compile",
  "migrate_to_hardcopy",
  "functional_simulation_netlist_generation",
  "export_database",
  "import_database",
  "early_timing_estimate",
  "early_timing_estimate_with_synthesis"
];

const STAGE_TO_EXE = {
  map: "quartus_map",
  fit: "quartus_fit",
  asm: "quartus_asm",
  sta: "quartus_sta",
  tan: "quartus_tan",
  eda: "quartus_eda",
  sim: "quartus_sim",
  cdb: "quartus_cdb",
  cpf: "quartus_cpf",
  drc: "quartus_drc",
  pow: "quartus_pow",
  si: "quartus_si"
};

const SOURCE_ASSIGNMENTS = new Map([
  [".v", "VERILOG_FILE"],
  [".vh", "VERILOG_INCLUDE_FILE"],
  [".sv", "SYSTEMVERILOG_FILE"],
  [".svh", "SYSTEMVERILOG_FILE"],
  [".vhd", "VHDL_FILE"],
  [".vhdl", "VHDL_FILE"],
  [".bdf", "BDF_FILE"],
  [".bsf", "BSF_FILE"],
  [".edf", "EDIF_FILE"],
  [".edif", "EDIF_FILE"],
  [".qip", "QIP_FILE"],
  [".sdc", "SDC_FILE"],
  [".vwf", "VECTOR_WAVEFORM_FILE"]
]);

function asTextResult(summary, structuredContent, options = {}) {
  const text = `${summary}\n\n${JSON.stringify(structuredContent, null, 2)}`;
  return {
    content: [{ type: "text", text }],
    structuredContent,
    ...(options.isError ? { isError: true } : {})
  };
}

function boolDefault(value, fallback) {
  return typeof value === "boolean" ? value : fallback;
}

function isWin() {
  return process.platform === "win32";
}

function withExeSuffix(name) {
  if (!isWin()) {
    return name;
  }
  return name.toLowerCase().endsWith(".exe") ? name : `${name}.exe`;
}

function existsSync(filePath) {
  try {
    fs.accessSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function normalizeQuartusRoot(inputRoot) {
  const candidates = [];

  if (inputRoot) {
    candidates.push(inputRoot);
  } else {
    candidates.push(process.env.QUARTUS91_ROOT);
    candidates.push(DEFAULT_QUARTUS_ROOT);
    candidates.push(process.env.QUARTUS_ROOTDIR);
  }

  for (const candidate of candidates.filter(Boolean)) {
    const resolved = path.resolve(candidate);
    if (hasQuartusShell(resolved)) {
      return resolved;
    }
    const nested = path.join(resolved, "quartus");
    if (hasQuartusShell(nested)) {
      return nested;
    }
  }

  throw new Error(
    `Could not find Quartus II under ${inputRoot || DEFAULT_QUARTUS_ROOT}. ` +
      "Set QUARTUS91_ROOT or pass installRoot."
  );
}

function hasQuartusShell(root) {
  return (
    existsSync(path.join(root, "bin64", withExeSuffix("quartus_sh"))) ||
    existsSync(path.join(root, "bin", withExeSuffix("quartus_sh")))
  );
}

function getBinDir(installRoot, use64bit = true) {
  const preferred = path.join(installRoot, use64bit ? "bin64" : "bin");
  if (existsSync(preferred)) {
    return preferred;
  }

  const fallback = path.join(installRoot, use64bit ? "bin" : "bin64");
  if (existsSync(fallback)) {
    return fallback;
  }

  throw new Error(`No Quartus bin directory found under ${installRoot}`);
}

function findExecutable(installRoot, name, use64bit = true) {
  const exeName = withExeSuffix(name);
  const first = path.join(getBinDir(installRoot, use64bit), exeName);
  if (existsSync(first)) {
    return first;
  }

  const second = path.join(getBinDir(installRoot, !use64bit), exeName);
  if (existsSync(second)) {
    return second;
  }

  throw new Error(`Could not find ${exeName} under ${installRoot}`);
}

function buildQuartusEnv(installRoot, use64bit = true) {
  const env = { ...process.env };
  const bin64 = path.join(installRoot, "bin64");
  const bin = path.join(installRoot, "bin");
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") || "PATH";
  const prepend = [use64bit ? bin64 : bin, use64bit ? bin : bin64].filter(existsSync);

  env.QUARTUS_ROOTDIR = installRoot;
  if (use64bit) {
    env.QUARTUS_64BIT = "1";
  }
  env[pathKey] = [...prepend, env[pathKey] || ""].filter(Boolean).join(path.delimiter);
  return env;
}

function resolveUserPath(inputPath, baseDir = DEFAULT_WORKSPACE_ROOT) {
  if (!inputPath) {
    return undefined;
  }
  return path.normalize(path.isAbsolute(inputPath) ? inputPath : path.resolve(baseDir, inputPath));
}

function toTclPath(filePath) {
  return filePath.replace(/\\/g, "/");
}

function tclQuote(value) {
  const text = String(value ?? "");
  return `"${text
    .replace(/\\/g, "/")
    .replace(/"/g, '\\"')
    .replace(/\$/g, "\\$")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")}"`;
}

function quoteArg(arg) {
  const text = String(arg);
  if (!/[\s"]/u.test(text)) {
    return text;
  }
  return `"${text.replace(/"/g, '\\"')}"`;
}

function displayCommand(file, args) {
  return [quoteArg(file), ...args.map(quoteArg)].join(" ");
}

function appendLimited(current, chunk, limit) {
  const next = current.value + chunk.toString();
  if (next.length <= limit) {
    current.value = next;
    return;
  }
  current.truncated = true;
  current.value = next.slice(-limit);
}

function runCommand(file, args, options = {}) {
  const cwd = options.cwd || DEFAULT_WORKSPACE_ROOT;
  const timeoutSeconds = Math.max(1, Number(options.timeoutSeconds || 60));
  const maxOutputBytes = Math.max(4096, Number(options.maxOutputBytes || 256 * 1024));
  const started = Date.now();

  return new Promise((resolve) => {
    const stdout = { value: "", truncated: false };
    const stderr = { value: "", truncated: false };
    let settled = false;
    let timedOut = false;
    let child;

    const finish = (payload) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      const result = {
        command: displayCommand(file, args),
        executable: file,
        args,
        cwd,
        exitCode: payload.exitCode ?? null,
        signal: payload.signal ?? null,
        timedOut,
        durationMs: Date.now() - started,
        stdout: stdout.truncated
          ? `[stdout truncated to last ${maxOutputBytes} chars]\n${stdout.value}`
          : stdout.value,
        stderr: stderr.truncated
          ? `[stderr truncated to last ${maxOutputBytes} chars]\n${stderr.value}`
          : stderr.value
      };
      result.ok = result.exitCode === 0 && !result.timedOut && !payload.spawnError;
      if (payload.spawnError) {
        result.spawnError = payload.spawnError.message;
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      if (child) {
        child.kill();
      }
    }, timeoutSeconds * 1000);

    try {
      child = spawn(file, args, {
        cwd,
        env: options.env || process.env,
        shell: false,
        windowsHide: options.windowsHide !== false
      });
    } catch (error) {
      finish({ spawnError: error });
      return;
    }

    child.stdout.on("data", (chunk) => appendLimited(stdout, chunk, maxOutputBytes));
    child.stderr.on("data", (chunk) => appendLimited(stderr, chunk, maxOutputBytes));
    child.on("error", (error) => finish({ spawnError: error }));
    child.on("close", (exitCode, signal) => finish({ exitCode, signal }));
  });
}

async function readTextFile(filePath) {
  return fsp.readFile(filePath, "utf8");
}

async function writeTempScript(prefix, body) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const scriptPath = path.join(dir, "script.tcl");
  await fsp.writeFile(scriptPath, body, "utf8");
  return scriptPath;
}

function trimLongText(text, maxChars) {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }

  const half = Math.floor(maxChars / 2);
  return {
    text: `${text.slice(0, half)}\n\n[... truncated ${text.length - maxChars} chars ...]\n\n${text.slice(-half)}`,
    truncated: true
  };
}

function splitTclWords(line) {
  const words = [];
  let token = "";
  let active = false;
  let inQuote = false;
  let braceDepth = 0;
  let escaped = false;

  for (let index = 0; index < line.length; index += 1) {
    const ch = line[index];

    if (escaped) {
      token += ch;
      active = true;
      escaped = false;
      continue;
    }

    if (ch === "\\") {
      escaped = true;
      active = true;
      continue;
    }

    if (inQuote) {
      if (ch === '"') {
        inQuote = false;
      } else {
        token += ch;
      }
      active = true;
      continue;
    }

    if (braceDepth > 0) {
      if (ch === "{") {
        braceDepth += 1;
        token += ch;
      } else if (ch === "}") {
        braceDepth -= 1;
        if (braceDepth > 0) {
          token += ch;
        }
      } else {
        token += ch;
      }
      active = true;
      continue;
    }

    if (ch === "#") {
      if (!active) {
        break;
      }
      token += ch;
      active = true;
      continue;
    }

    if (/\s/u.test(ch)) {
      if (active) {
        words.push(token);
        token = "";
        active = false;
      }
      continue;
    }

    if (ch === '"') {
      inQuote = true;
      active = true;
      continue;
    }

    if (ch === "{") {
      braceDepth = 1;
      active = true;
      continue;
    }

    token += ch;
    active = true;
  }

  if (escaped) {
    token += "\\";
  }
  if (active) {
    words.push(token);
  }
  return words;
}

function parseCommandTokens(tokens) {
  const result = {
    command: tokens[0],
    options: {},
    positional: []
  };

  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    const next = tokens[index + 1];

    if (token.startsWith("-")) {
      if (typeof next !== "undefined" && !next.startsWith("-")) {
        result.options[token] = next;
        index += 1;
      } else {
        result.options[token] = true;
      }
    } else {
      result.positional.push(token);
    }
  }
  return result;
}

function assignmentValue(parsed) {
  if (parsed.positional.length === 0) {
    return true;
  }
  if (parsed.positional.length === 1) {
    return parsed.positional[0];
  }
  return parsed.positional;
}

function parseQpf(text) {
  const metadata = {};
  const revisions = [];

  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const match = trimmed.match(/^([A-Z0-9_]+)\s*=\s*(?:"([^"]*)"|(.*))$/u);
    if (!match) {
      continue;
    }

    const key = match[1];
    const value = (match[2] ?? match[3] ?? "").trim();
    if (key === "PROJECT_REVISION") {
      revisions.push(value);
    } else {
      metadata[key] = value;
    }
  }

  return {
    metadata,
    revisions,
    activeRevision: revisions.at(-1)
  };
}

function parseQsf(text) {
  const globalAssignments = [];
  const instanceAssignments = [];
  const locationAssignments = [];
  const sourceFiles = [];
  const timingFiles = [];
  const keyAssignments = {};

  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }

    const tokens = splitTclWords(line);
    if (tokens.length === 0) {
      continue;
    }

    const parsed = parseCommandTokens(tokens);

    if (parsed.command === "set_global_assignment") {
      const name = parsed.options["-name"];
      const value = assignmentValue(parsed);
      const item = {
        type: "global",
        name,
        value,
        sectionId: parsed.options["-section_id"],
        raw: rawLine
      };
      globalAssignments.push(item);

      if (name === "FAMILY") {
        keyAssignments.family = value;
      } else if (name === "DEVICE") {
        keyAssignments.device = value;
      } else if (name === "TOP_LEVEL_ENTITY") {
        keyAssignments.topLevelEntity = value;
      } else if (name && name.endsWith("_FILE")) {
        const fileItem = {
          assignment: name,
          path: value,
          sectionId: parsed.options["-section_id"]
        };
        if (name === "SDC_FILE") {
          timingFiles.push(fileItem);
        } else {
          sourceFiles.push(fileItem);
        }
      }
    } else if (parsed.command === "set_instance_assignment") {
      instanceAssignments.push({
        type: "instance",
        name: parsed.options["-name"],
        value: assignmentValue(parsed),
        to: parsed.options["-to"],
        from: parsed.options["-from"],
        sectionId: parsed.options["-section_id"],
        raw: rawLine
      });
    } else if (parsed.command === "set_location_assignment") {
      locationAssignments.push({
        type: "location",
        location: parsed.positional[0],
        to: parsed.options["-to"],
        raw: rawLine
      });
    }
  }

  return {
    keyAssignments,
    sourceFiles,
    timingFiles,
    globalAssignments,
    instanceAssignments,
    locationAssignments,
    counts: {
      global: globalAssignments.length,
      instance: instanceAssignments.length,
      location: locationAssignments.length,
      sourceFiles: sourceFiles.length,
      timingFiles: timingFiles.length
    }
  };
}

function parseQuartusMessages(text) {
  const counts = {
    error: 0,
    warning: 0,
    criticalWarning: 0,
    info: 0
  };
  const examples = {
    errors: [],
    warnings: [],
    criticalWarnings: []
  };

  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (/^(Error|\*Error):/iu.test(trimmed)) {
      counts.error += 1;
      if (examples.errors.length < 25) {
        examples.errors.push(trimmed);
      }
    } else if (/^Critical Warning:/iu.test(trimmed)) {
      counts.criticalWarning += 1;
      if (examples.criticalWarnings.length < 25) {
        examples.criticalWarnings.push(trimmed);
      }
    } else if (/^Warning:/iu.test(trimmed)) {
      counts.warning += 1;
      if (examples.warnings.length < 25) {
        examples.warnings.push(trimmed);
      }
    } else if (/^Info:/iu.test(trimmed)) {
      counts.info += 1;
    }
  }

  return { counts, examples };
}

function extractReportMetrics(text) {
  const metricPatterns = [
    /Fmax/i,
    /Total logic elements/i,
    /Total combinational functions/i,
    /Dedicated logic registers/i,
    /Total registers/i,
    /Total pins/i,
    /Total memory bits/i,
    /Embedded Multiplier/i,
    /Total PLLs/i,
    /Slack/i,
    /Worst-case setup slack/i,
    /Worst-case hold slack/i,
    /Slow .* Model/i,
    /Fast .* Model/i
  ];

  const metrics = [];
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    if (metricPatterns.some((pattern) => pattern.test(trimmed))) {
      metrics.push(trimmed);
      if (metrics.length >= 80) {
        break;
      }
    }
  }
  return metrics;
}

async function resolveProject(input = {}) {
  let projectDir;
  let projectName;

  if (input.projectPath) {
    const resolvedProjectPath = resolveUserPath(input.projectPath);
    const stat = existsSync(resolvedProjectPath) ? await fsp.stat(resolvedProjectPath) : null;
    if (stat?.isDirectory()) {
      projectDir = resolvedProjectPath;
    } else {
      projectDir = path.dirname(resolvedProjectPath);
      projectName = path.basename(resolvedProjectPath, path.extname(resolvedProjectPath));
    }
  }

  if (input.projectDir) {
    projectDir = resolveUserPath(input.projectDir);
  }

  if (!projectDir) {
    projectDir = DEFAULT_WORKSPACE_ROOT;
  }

  projectName = input.projectName || projectName;

  if (!projectName) {
    const qpfFiles = (await fsp.readdir(projectDir)).filter((name) => name.toLowerCase().endsWith(".qpf"));
    if (qpfFiles.length === 1) {
      projectName = path.basename(qpfFiles[0], ".qpf");
    } else if (qpfFiles.length > 1) {
      throw new Error(`Multiple .qpf files found in ${projectDir}; pass projectName.`);
    } else {
      throw new Error(`No .qpf file found in ${projectDir}; pass projectName or projectPath.`);
    }
  }

  const qpfPath = path.join(projectDir, `${projectName}.qpf`);
  let qpf = null;
  let revision = input.revision;
  if (existsSync(qpfPath)) {
    qpf = parseQpf(await readTextFile(qpfPath));
    revision ||= qpf.activeRevision || projectName;
  } else {
    revision ||= projectName;
  }

  let qsfPath = path.join(projectDir, `${revision}.qsf`);
  if (!existsSync(qsfPath)) {
    const qsfFiles = existsSync(projectDir)
      ? (await fsp.readdir(projectDir)).filter((name) => name.toLowerCase().endsWith(".qsf"))
      : [];
    if (qsfFiles.length === 1) {
      qsfPath = path.join(projectDir, qsfFiles[0]);
      revision = path.basename(qsfFiles[0], ".qsf");
    }
  }

  return {
    projectDir,
    projectName,
    revision,
    qpfPath,
    qsfPath,
    qpf
  };
}

async function inspectProject(input = {}) {
  const project = await resolveProject(input);
  const qpfExists = existsSync(project.qpfPath);
  const qsfExists = existsSync(project.qsfPath);
  const result = {
    projectDir: project.projectDir,
    projectName: project.projectName,
    revision: project.revision,
    qpfPath: project.qpfPath,
    qsfPath: project.qsfPath,
    qpfExists,
    qsfExists,
    qpf: project.qpf,
    qsf: null
  };

  if (qsfExists) {
    const parsed = parseQsf(await readTextFile(project.qsfPath));
    result.qsf = {
      keyAssignments: parsed.keyAssignments,
      sourceFiles: parsed.sourceFiles,
      timingFiles: parsed.timingFiles,
      counts: parsed.counts
    };

    if (input.includeAssignments) {
      result.qsf.assignments = {
        global: parsed.globalAssignments,
        instance: parsed.instanceAssignments,
        location: parsed.locationAssignments
      };
    } else {
      result.qsf.locationAssignmentsPreview = parsed.locationAssignments.slice(0, 30);
    }
  }

  return result;
}

async function listReportFiles(projectDir) {
  if (!existsSync(projectDir)) {
    return [];
  }

  const entries = await fsp.readdir(projectDir, { withFileTypes: true });
  const reports = [];
  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    const lower = entry.name.toLowerCase();
    if (!lower.endsWith(".rpt") && !lower.endsWith(".summary") && !lower.endsWith(".smsg")) {
      continue;
    }
    const fullPath = path.join(projectDir, entry.name);
    const stat = await fsp.stat(fullPath);
    reports.push({
      name: entry.name,
      path: fullPath,
      size: stat.size,
      mtime: stat.mtime.toISOString()
    });
  }

  reports.sort((a, b) => Date.parse(b.mtime) - Date.parse(a.mtime));
  return reports;
}

function pickReportFile(reports, kind, revision) {
  if (reports.length === 0) {
    return null;
  }

  if (!kind || kind === "latest") {
    return reports[0];
  }

  const lowerKind = kind.toLowerCase();
  const scored = reports
    .map((report) => {
      const lowerName = report.name.toLowerCase();
      let score = 0;
      if (revision && lowerName.startsWith(`${revision.toLowerCase()}.`)) {
        score += 10;
      }
      if (lowerName.includes(`.${lowerKind}.`) || lowerName.includes(`_${lowerKind}.`)) {
        score += 8;
      }
      if (lowerName.includes(lowerKind)) {
        score += 3;
      }
      return { report, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || Date.parse(b.report.mtime) - Date.parse(a.report.mtime));

  return scored[0]?.report || reports[0];
}

async function collectRunSummary(projectDir, revision, commandResult) {
  const messageSummary = parseQuartusMessages(`${commandResult.stdout}\n${commandResult.stderr}`);
  const reports = await listReportFiles(projectDir);
  return {
    command: commandResult.command,
    ok: commandResult.ok,
    exitCode: commandResult.exitCode,
    timedOut: commandResult.timedOut,
    durationMs: commandResult.durationMs,
    messages: messageSummary,
    reportFiles: reports.slice(0, 25),
    likelyPrimaryReport: pickReportFile(reports, "flow", revision) || reports[0] || null,
    stdout: commandResult.stdout,
    stderr: commandResult.stderr
  };
}

async function findProjectVectorSource(project) {
  if (!existsSync(project.qsfPath)) {
    return null;
  }

  const parsed = parseQsf(await readTextFile(project.qsfPath));
  const vectorInput = parsed.globalAssignments
    .filter((assignment) => assignment.name === "VECTOR_INPUT_SOURCE" || assignment.name === "VECTOR_WAVEFORM_FILE")
    .at(-1);
  return typeof vectorInput?.value === "string" ? vectorInput.value : null;
}

function sourceAssignmentFor(filePath, explicitAssignment) {
  if (explicitAssignment) {
    return explicitAssignment;
  }
  return SOURCE_ASSIGNMENTS.get(path.extname(filePath).toLowerCase()) || "SOURCE_FILE";
}

function scalarTclValue(value) {
  if (typeof value === "boolean") {
    return value ? "ON" : "OFF";
  }
  return String(value);
}

function addGlobalAssignment(lines, name, value, sectionId) {
  let line = `set_global_assignment -name ${name}`;
  if (typeof value !== "undefined" && value !== null) {
    line += ` ${tclQuote(scalarTclValue(value))}`;
  }
  if (sectionId) {
    line += ` -section_id ${tclQuote(sectionId)}`;
  }
  lines.push(line);
}

function addInstanceAssignment(lines, item) {
  let line = `set_instance_assignment -name ${item.name}`;
  if (typeof item.value !== "undefined" && item.value !== null) {
    line += ` ${tclQuote(scalarTclValue(item.value))}`;
  }
  if (item.from) {
    line += ` -from ${tclQuote(item.from)}`;
  }
  if (item.to) {
    line += ` -to ${tclQuote(item.to)}`;
  }
  if (item.sectionId) {
    line += ` -section_id ${tclQuote(item.sectionId)}`;
  }
  lines.push(line);
}

function getBoardPreset(id) {
  const presetId = id || "maxii_epm1270t144c5_lab";
  const preset = BOARD_PRESETS[presetId];
  if (!preset) {
    throw new Error(`Unknown boardPreset ${presetId}. Available presets: ${Object.keys(BOARD_PRESETS).join(", ")}`);
  }
  return preset;
}

function boardPresetSummary(preset) {
  const resources = {};
  for (const [name, resource] of Object.entries(preset.resources)) {
    resources[name] = {
      title: resource.title,
      pins: resource.pins.map((pin) => ({ ...pin }))
    };
  }

  return {
    id: preset.id,
    title: preset.title,
    sourceRoot: preset.sourceRoot,
    sourceProjects: preset.sourceProjects,
    sourceDocuments: preset.sourceDocuments || [],
    defaults: preset.defaults,
    resources
  };
}

function signalNameForResourceBinding(binding, pin, offset) {
  const index = Number.isInteger(binding.signalStartIndex)
    ? binding.signalStartIndex + offset
    : pin.index;

  if (binding.signalPattern) {
    return binding.signalPattern
      .replaceAll("{index}", String(index))
      .replaceAll("{resourceIndex}", String(pin.index ?? offset))
      .replaceAll("{label}", pin.label || "");
  }

  if (binding.signal.includes("{index}") || binding.signal.includes("{resourceIndex}") || binding.signal.includes("{label}")) {
    return binding.signal
      .replaceAll("{index}", String(index))
      .replaceAll("{resourceIndex}", String(pin.index ?? offset))
      .replaceAll("{label}", pin.label || "");
  }

  if (pin.suffix) {
    return `${binding.signal}${pin.suffix}`;
  }

  if (Number.isInteger(index)) {
    return `${binding.signal}[${index}]`;
  }
  return binding.signal;
}

function expandResourceBinding(preset, binding) {
  const resource = preset.resources[binding.resource];
  if (!resource) {
    throw new Error(
      `Unknown resource ${binding.resource} for boardPreset ${preset.id}. ` +
        `Available resources: ${Object.keys(preset.resources).join(", ")}`
    );
  }

  const resourceStartIndex = Number.isInteger(binding.resourceStartIndex) ? binding.resourceStartIndex : null;
  let pins = resource.pins;
  if (resourceStartIndex !== null) {
    pins = pins.filter((pin) => Number.isInteger(pin.index) && pin.index >= resourceStartIndex);
  }
  if (Number.isInteger(binding.count)) {
    pins = pins.slice(0, binding.count);
  }
  if (binding.reverse) {
    pins = [...pins].reverse();
  }

  if (!pins.length) {
    throw new Error(`Resource binding ${binding.resource} selected no pins.`);
  }

  if (pins.length === 1 && !pins[0].suffix && !binding.signalPattern && !binding.signal.includes("{")) {
    return [{ to: binding.signal, location: pins[0].location, resource: binding.resource, label: pins[0].label }];
  }

  return pins.map((pin, offset) => ({
    to: signalNameForResourceBinding(binding, pin, offset),
    location: pin.location,
    resource: binding.resource,
    label: pin.label
  }));
}

function normalizePinAssignments(assignments = []) {
  const seen = new Map();
  for (const assignment of assignments) {
    const to = assignment.to || assignment.signal;
    const location = assignment.location || assignment.pin;
    if (!to || !location) {
      throw new Error("Each pin assignment must include to/signal and location/pin.");
    }
    seen.set(to, { to, location });
  }
  return [...seen.values()];
}

function templateGlobalAssignmentsFromQsf(parsed, options = {}) {
  const includeSources = boolDefault(options.includeSources, false);
  const includeSimulation = boolDefault(options.includeSimulation, false);
  const ignored = new Set(VOLATILE_TEMPLATE_ASSIGNMENTS);
  if (includeSimulation) {
    ignored.delete("VECTOR_WAVEFORM_FILE");
    ignored.delete("VECTOR_INPUT_SOURCE");
  }

  return parsed.globalAssignments
    .filter((assignment) => {
      if (!assignment.name || ignored.has(assignment.name)) {
        return false;
      }
      if (!includeSources && SOURCE_ASSIGNMENTS.has(`.${String(assignment.value).split(".").pop()?.toLowerCase()}`)) {
        return false;
      }
      if (!includeSources && assignment.name.endsWith("_FILE")) {
        return false;
      }
      return true;
    })
    .map((assignment) => ({
      name: assignment.name,
      value: assignment.value,
      sectionId: assignment.sectionId
    }));
}

const VWF_TIME_UNITS = ["fs", "ps", "ns", "us", "ms", "s"];
const VWF_DIRECTIONS = ["INPUT", "OUTPUT", "INOUT"];
const VWF_RADICES = ["Binary", "Octal", "Decimal", "Hexadecimal", "Unsigned", "Signed"];
const VWF_LEVELS = new Set(["0", "1", "X", "Z", "H", "L", "U", "W", "-"]);
const EPSILON_TIME = 1e-9;

const BOARD_PRESETS = {
  maxii_epm1270t144c5_lab: {
    id: "maxii_epm1270t144c5_lab",
    title: "MAX II EPM1270T144C5 TQFP144 lab board",
    sourceRoot: "fpga",
    sourceProjects: ["counter8421", "div10", "HA", "pwm_dimmer", "pwm_seg", "FA", "mux4", "seg7"],
    sourceDocuments: ["MAXII数字实验板（LCM12864液晶版）.pdf"],
    defaults: {
      family: "MAX II",
      device: "EPM1270T144C5",
      globalAssignments: [
        { name: "USE_GENERATED_PHYSICAL_CONSTRAINTS", value: "OFF", sectionId: "eda_blast_fpga" },
        { name: "DEVICE_FILTER_PACKAGE", value: "TQFP" },
        { name: "DEVICE_FILTER_PIN_COUNT", value: 144 },
        { name: "DEVICE_FILTER_SPEED_GRADE", value: 5 },
        { name: "MIN_CORE_JUNCTION_TEMP", value: 0 },
        { name: "MAX_CORE_JUNCTION_TEMP", value: 85 },
        { name: "POWER_EXT_SUPPLY_VOLTAGE_TO_REGULATOR", value: "3.3V" },
        { name: "LL_ROOT_REGION", value: "ON", sectionId: "Root Region" },
        { name: "LL_MEMBER_STATE", value: "LOCKED", sectionId: "Root Region" },
        { name: "STRATIX_DEVICE_IO_STANDARD", value: "3.3-V LVTTL" }
      ]
    },
    resources: {
      clock: {
        title: "Clock input observed as clk",
        pins: [{ location: "PIN_18", label: "clk" }]
      },
      reset: {
        title: "Reset input observed as reset/areset",
        pins: [{ location: "PIN_61", label: "reset" }]
      },
      button: {
        title: "Push button observed as btn",
        pins: [{ location: "PIN_20", label: "btn" }]
      },
      pwm_output: {
        title: "Single output observed as pwm/q[0]/a",
        pins: [{ location: "PIN_80", label: "pwm/q0" }]
      },
      leds: {
        title: "16 active-high LEDs LD0..LD15 from the board manual",
        pins: [
          { index: 0, location: "PIN_80", label: "LD0" },
          { index: 1, location: "PIN_79", label: "LD1" },
          { index: 2, location: "PIN_78", label: "LD2" },
          { index: 3, location: "PIN_77", label: "LD3" },
          { index: 4, location: "PIN_76", label: "LD4" },
          { index: 5, location: "PIN_75", label: "LD5" },
          { index: 6, location: "PIN_74", label: "LD6" },
          { index: 7, location: "PIN_73", label: "LD7" },
          { index: 8, location: "PIN_144", label: "LD8" },
          { index: 9, location: "PIN_143", label: "LD9" },
          { index: 10, location: "PIN_142", label: "LD10" },
          { index: 11, location: "PIN_141", label: "LD11" },
          { index: 12, location: "PIN_140", label: "LD12" },
          { index: 13, location: "PIN_139", label: "LD13" },
          { index: 14, location: "PIN_138", label: "LD14" },
          { index: 15, location: "PIN_137", label: "LD15" }
        ]
      },
      switches: {
        title: "8 slide switches SW0..SW7 from the board manual",
        pins: [
          { index: 0, location: "PIN_134", label: "SW0" },
          { index: 1, location: "PIN_133", label: "SW1" },
          { index: 2, location: "PIN_132", label: "SW2" },
          { index: 3, location: "PIN_131", label: "SW3" },
          { index: 4, location: "PIN_130", label: "SW4" },
          { index: 5, location: "PIN_129", label: "SW5" },
          { index: 6, location: "PIN_127", label: "SW6" },
          { index: 7, location: "PIN_125", label: "SW7" }
        ]
      },
      buttons: {
        title: "8 push buttons BTN0..BTN7 from the board manual",
        pins: [
          { index: 0, location: "PIN_61", label: "BTN0" },
          { index: 1, location: "PIN_20", label: "BTN1" },
          { index: 2, location: "PIN_89", label: "BTN2" },
          { index: 3, location: "PIN_91", label: "BTN3" },
          { index: 4, location: "PIN_121", label: "BTN4" },
          { index: 5, location: "PIN_122", label: "BTN5" },
          { index: 6, location: "PIN_123", label: "BTN6" },
          { index: 7, location: "PIN_124", label: "BTN7" }
        ]
      },
      buzzer: {
        title: "Buzzer control pin from the board manual",
        pins: [{ location: "PIN_60", label: "BUZZER" }]
      },
      logic_input_8: {
        title: "Eight logic inputs observed as A[0..7]",
        pins: [
          { index: 0, location: "PIN_134", label: "A[0]" },
          { index: 1, location: "PIN_133", label: "A[1]" },
          { index: 2, location: "PIN_132", label: "A[2]" },
          { index: 3, location: "PIN_131", label: "A[3]" },
          { index: 4, location: "PIN_130", label: "A[4]" },
          { index: 5, location: "PIN_129", label: "A[5]" },
          { index: 6, location: "PIN_127", label: "A[6]" },
          { index: 7, location: "PIN_125", label: "A[7]" }
        ]
      },
      logic_output_5: {
        title: "Logic outputs observed as q[0..3] and cout",
        pins: [
          { index: 0, location: "PIN_80", label: "q[0]" },
          { index: 1, location: "PIN_79", label: "q[1]" },
          { index: 2, location: "PIN_78", label: "q[2]" },
          { index: 3, location: "PIN_77", label: "q[3]" },
          { index: 4, location: "PIN_76", label: "cout" }
        ]
      },
      seven_segment_segments: {
        title: "Seven-segment segment pins observed as seg/Y [0..6]",
        pins: [
          { index: 0, location: "PIN_52", label: "seg[0]" },
          { index: 1, location: "PIN_53", label: "seg[1]" },
          { index: 2, location: "PIN_55", label: "seg[2]" },
          { index: 3, location: "PIN_57", label: "seg[3]" },
          { index: 4, location: "PIN_58", label: "seg[4]" },
          { index: 5, location: "PIN_59", label: "seg[5]" },
          { index: 6, location: "PIN_62", label: "seg[6]" }
        ]
      },
      seven_segment_decimal_point: {
        title: "Seven-segment decimal point AP from the board manual",
        pins: [{ location: "PIN_51", label: "AP" }]
      },
      seven_segment_pdf_segments: {
        title: "Seven-segment manual labels AA..AP",
        pins: [
          { suffix: "_aa", location: "PIN_62", label: "AA" },
          { suffix: "_ab", location: "PIN_59", label: "AB" },
          { suffix: "_ac", location: "PIN_58", label: "AC" },
          { suffix: "_ad", location: "PIN_57", label: "AD" },
          { suffix: "_ae", location: "PIN_55", label: "AE" },
          { suffix: "_af", location: "PIN_53", label: "AF" },
          { suffix: "_ag", location: "PIN_52", label: "AG" },
          { suffix: "_ap", location: "PIN_51", label: "AP" }
        ]
      },
      seven_segment_digits: {
        title: "Seven-segment digit select pins observed as cat/CAT [0..7]",
        pins: [
          { index: 0, location: "PIN_63", label: "cat[0]" },
          { index: 1, location: "PIN_66", label: "cat[1]" },
          { index: 2, location: "PIN_67", label: "cat[2]" },
          { index: 3, location: "PIN_68", label: "cat[3]" },
          { index: 4, location: "PIN_69", label: "cat[4]" },
          { index: 5, location: "PIN_70", label: "cat[5]" },
          { index: 6, location: "PIN_30", label: "cat[6]" },
          { index: 7, location: "PIN_31", label: "cat[7]" }
        ]
      },
      dot_matrix_rows: {
        title: "8x8 bi-color dot matrix rows ROW0..ROW7 from the board manual",
        pins: [
          { index: 0, location: "PIN_8", label: "ROW0" },
          { index: 1, location: "PIN_7", label: "ROW1" },
          { index: 2, location: "PIN_6", label: "ROW2" },
          { index: 3, location: "PIN_5", label: "ROW3" },
          { index: 4, location: "PIN_4", label: "ROW4" },
          { index: 5, location: "PIN_3", label: "ROW5" },
          { index: 6, location: "PIN_2", label: "ROW6" },
          { index: 7, location: "PIN_1", label: "ROW7" }
        ]
      },
      dot_matrix_red_cols: {
        title: "8x8 bi-color dot matrix red columns COLR0..COLR7 from the board manual",
        pins: [
          { index: 0, location: "PIN_22", label: "COLR0" },
          { index: 1, location: "PIN_21", label: "COLR1" },
          { index: 2, location: "PIN_16", label: "COLR2" },
          { index: 3, location: "PIN_15", label: "COLR3" },
          { index: 4, location: "PIN_14", label: "COLR4" },
          { index: 5, location: "PIN_13", label: "COLR5" },
          { index: 6, location: "PIN_12", label: "COLR6" },
          { index: 7, location: "PIN_11", label: "COLR7" }
        ]
      },
      dot_matrix_green_cols: {
        title: "8x8 bi-color dot matrix green columns COLG0..COLG7 from the board manual",
        pins: [
          { index: 0, location: "PIN_45", label: "COLG0" },
          { index: 1, location: "PIN_44", label: "COLG1" },
          { index: 2, location: "PIN_43", label: "COLG2" },
          { index: 3, location: "PIN_42", label: "COLG3" },
          { index: 4, location: "PIN_41", label: "COLG4" },
          { index: 5, location: "PIN_40", label: "COLG5" },
          { index: 6, location: "PIN_39", label: "COLG6" },
          { index: 7, location: "PIN_38", label: "COLG7" }
        ]
      },
      ps2: {
        title: "PS/2 interface PSCLK/PSDA from the board manual",
        pins: [
          { suffix: "_clk", location: "PIN_71", label: "PSCLK" },
          { suffix: "_data", location: "PIN_72", label: "PSDA" }
        ]
      },
      uart1: {
        title: "RS232 serial port 1 RX1/TX1 from the board manual",
        pins: [
          { suffix: "_rx", location: "PIN_86", label: "RX1" },
          { suffix: "_tx", location: "PIN_85", label: "TX1" }
        ]
      },
      uart2: {
        title: "RS232 serial port 2 RX2/TX2 from the board manual",
        pins: [
          { suffix: "_rx", location: "PIN_84", label: "RX2" },
          { suffix: "_tx", location: "PIN_81", label: "TX2" }
        ]
      },
      vga: {
        title: "VGA interface from the board manual, shared with LD15..LD8",
        pins: [
          { suffix: "_red1", location: "PIN_137", label: "RED1" },
          { suffix: "_red0", location: "PIN_138", label: "RED0" },
          { suffix: "_green1", location: "PIN_139", label: "GREEN1" },
          { suffix: "_green0", location: "PIN_140", label: "GREEN0" },
          { suffix: "_blue1", location: "PIN_141", label: "BLUE1" },
          { suffix: "_blue0", location: "PIN_142", label: "BLUE0" },
          { suffix: "_hsync", location: "PIN_143", label: "HSYNC" },
          { suffix: "_vsync", location: "PIN_144", label: "VSYNC" }
        ]
      },
      fram: {
        title: "FM25L16 serial FRAM/RAM interface from the board manual",
        pins: [
          { suffix: "_si", location: "PIN_23", label: "SI" },
          { suffix: "_sck", location: "PIN_24", label: "SCK" },
          { suffix: "_cs", location: "PIN_27", label: "CS" },
          { suffix: "_so", location: "PIN_28", label: "SO" }
        ]
      },
      adc_ads7816: {
        title: "ADS7816 serial ADC interface from the board manual",
        pins: [
          { suffix: "_cs", location: "PIN_96", label: "CS" },
          { suffix: "_clk", location: "PIN_97", label: "CLK" },
          { suffix: "_dat", location: "PIN_98", label: "DAT" }
        ]
      },
      dac_tlv5638: {
        title: "TLV5638 serial DAC interface from the board manual",
        pins: [
          { suffix: "_clk", location: "PIN_87", label: "CLK" },
          { suffix: "_dat", location: "PIN_88", label: "DAT" },
          { suffix: "_cs", location: "PIN_93", label: "CS" }
        ]
      },
      keypad_rows: {
        title: "4x4 keypad row pins observed as row[0..3]",
        pins: [
          { index: 0, location: "PIN_111", label: "row[0]" },
          { index: 1, location: "PIN_112", label: "row[1]" },
          { index: 2, location: "PIN_113", label: "row[2]" },
          { index: 3, location: "PIN_114", label: "row[3]" }
        ]
      },
      keypad_cols: {
        title: "4x4 keypad column pins observed as col[0..3]",
        pins: [
          { index: 0, location: "PIN_117", label: "col[0]" },
          { index: 1, location: "PIN_118", label: "col[1]" },
          { index: 2, location: "PIN_119", label: "col[2]" },
          { index: 3, location: "PIN_120", label: "col[3]" }
        ]
      },
      i2c_shared: {
        title: "Shared I2C pins for DS1775 temperature sensor and 24LC02 EEPROM",
        pins: [
          { suffix: "_scl", location: "PIN_49", label: "SCL" },
          { suffix: "_sda", location: "PIN_50", label: "SDA" }
        ]
      },
      temperature_sensor: {
        title: "DS1775 temperature sensor I2C pins, address 0x90",
        pins: [
          { suffix: "_scl", location: "PIN_49", label: "SCL" },
          { suffix: "_sda", location: "PIN_50", label: "SDA" }
        ]
      },
      eeprom_24lc02: {
        title: "24LC02 EEPROM I2C pins, address 0xA4",
        pins: [
          { suffix: "_scl", location: "PIN_49", label: "SCL" },
          { suffix: "_sda", location: "PIN_50", label: "SDA" }
        ]
      },
      lcd12864_control: {
        title: "LCM12864 LCD control pins from the board manual",
        pins: [
          { suffix: "_rd", location: "PIN_32", label: "LCD_RD" },
          { suffix: "_wr", location: "PIN_37", label: "LCD_WR" },
          { suffix: "_a0", location: "PIN_48", label: "A0" },
          { suffix: "_rst", location: "PIN_109", label: "RST" },
          { suffix: "_cs", location: "PIN_108", label: "CS" }
        ]
      },
      lcd12864_data: {
        title: "LCM12864 LCD data bus D7..D0 from the board manual",
        pins: [
          { index: 7, location: "PIN_107", label: "D7" },
          { index: 6, location: "PIN_106", label: "D6" },
          { index: 5, location: "PIN_105", label: "D5" },
          { index: 4, location: "PIN_104", label: "D4" },
          { index: 3, location: "PIN_103", label: "D3" },
          { index: 2, location: "PIN_102", label: "D2" },
          { index: 1, location: "PIN_110", label: "D1" },
          { index: 0, location: "PIN_101", label: "D0" }
        ]
      },
      lcd12864: {
        title: "LCM12864 LCD named pins from the board manual",
        pins: [
          { suffix: "_rd", location: "PIN_32", label: "LCD_RD" },
          { suffix: "_wr", location: "PIN_37", label: "LCD_WR" },
          { suffix: "_a0", location: "PIN_48", label: "A0" },
          { suffix: "_rst", location: "PIN_109", label: "RST" },
          { suffix: "_cs", location: "PIN_108", label: "CS" },
          { suffix: "_d7", location: "PIN_107", label: "D7" },
          { suffix: "_d6", location: "PIN_106", label: "D6" },
          { suffix: "_d5", location: "PIN_105", label: "D5" },
          { suffix: "_d4", location: "PIN_104", label: "D4" },
          { suffix: "_d3", location: "PIN_103", label: "D3" },
          { suffix: "_d2", location: "PIN_102", label: "D2" },
          { suffix: "_d1", location: "PIN_110", label: "D1" },
          { suffix: "_d0", location: "PIN_101", label: "D0" }
        ]
      }
    }
  }
};

const VOLATILE_TEMPLATE_ASSIGNMENTS = new Set([
  "TOP_LEVEL_ENTITY",
  "PROJECT_CREATION_TIME_DATE",
  "ORIGINAL_QUARTUS_VERSION",
  "LAST_QUARTUS_VERSION",
  "MISC_FILE",
  "VECTOR_WAVEFORM_FILE",
  "VECTOR_INPUT_SOURCE"
]);

function normalizeDirection(direction) {
  const normalized = String(direction || "INPUT").toUpperCase();
  return VWF_DIRECTIONS.includes(normalized) ? normalized : "INPUT";
}

function normalizeRadix(radix, width = 1) {
  if (radix && VWF_RADICES.includes(radix)) {
    return radix;
  }
  return width > 1 ? "Binary" : "Binary";
}

function parseSignalRange(name) {
  const match = String(name).match(/^(.+)\[(\d+)(?::(\d+))\]$/u);
  if (!match) {
    return null;
  }

  const msb = Number(match[2]);
  const lsb = Number(match[3] ?? match[2]);
  return {
    baseName: match[1],
    msb,
    lsb,
    width: Math.abs(msb - lsb) + 1,
    lsbIndex: Math.min(msb, lsb)
  };
}

function normalizeSignalSpec(input) {
  const range = parseSignalRange(input.name);
  const name = range?.baseName || input.name;
  const width = Math.max(1, Number(input.width || range?.width || 1));
  const lsbIndex = Number.isInteger(input.lsbIndex) ? input.lsbIndex : range?.lsbIndex ?? 0;
  return {
    name,
    width,
    lsbIndex,
    direction: normalizeDirection(input.direction),
    radix: normalizeRadix(input.radix, width),
    defaultValue: input.defaultValue,
    expand: boolDefault(input.expand, false)
  };
}

function inferWidthFromValue(value) {
  if (typeof value === "number") {
    if (value <= 1) {
      return 1;
    }
    return Math.max(1, Math.ceil(Math.log2(value + 1)));
  }

  const text = String(value ?? "").trim().replace(/_/g, "");
  const verilog = text.match(/^(?:\d+)?'([bhd])([0-9a-fxz-]+)$/iu);
  if (verilog) {
    const radix = verilog[1].toLowerCase();
    const digits = verilog[2];
    if (radix === "b") {
      return digits.length;
    }
    if (radix === "h") {
      return digits.length * 4;
    }
    return Math.max(1, Math.ceil(Math.log2(Number.parseInt(digits, 10) + 1)));
  }

  if (/^0b[01xz-]+$/iu.test(text)) {
    return text.length - 2;
  }
  if (/^[01xz-]+$/iu.test(text) && text.length > 1) {
    return text.length;
  }
  if (/^0x[0-9a-f]+$/iu.test(text)) {
    return (text.length - 2) * 4;
  }
  return 1;
}

function normalizeSingleLevel(value) {
  if (typeof value === "number") {
    return value === 0 ? "0" : "1";
  }

  const text = String(value ?? "X").trim().toUpperCase();
  if (text === "TRUE") {
    return "1";
  }
  if (text === "FALSE") {
    return "0";
  }
  if (VWF_LEVELS.has(text)) {
    return text;
  }
  if (text === "0B0" || text === "1'B0") {
    return "0";
  }
  if (text === "0B1" || text === "1'B1") {
    return "1";
  }
  return text === "0" ? "0" : "1";
}

function bigIntToBits(value, width) {
  const bits = [];
  for (let index = 0; index < width; index += 1) {
    bits.push(((value >> BigInt(index)) & 1n) === 1n ? "1" : "0");
  }
  return bits;
}

function binaryStringToBits(text, width) {
  const clean = text.replace(/_/g, "").toUpperCase();
  const padded = clean.padStart(width, "0").slice(-width);
  return [...padded].reverse().map((char) => (VWF_LEVELS.has(char) ? char : char === "1" ? "1" : "0"));
}

function valueToBits(value, width) {
  if (width === 1) {
    return [normalizeSingleLevel(value)];
  }

  if (typeof value === "number") {
    return bigIntToBits(BigInt(Math.max(0, Math.trunc(value))), width);
  }

  const raw = String(value ?? "X").trim();
  const text = raw.replace(/_/g, "");
  const upper = text.toUpperCase();

  if (VWF_LEVELS.has(upper)) {
    return Array.from({ length: width }, () => upper);
  }

  const verilog = upper.match(/^(?:\d+)?'([BHD])([0-9A-FXZ-]+)$/u);
  if (verilog) {
    const radix = verilog[1];
    const digits = verilog[2];
    if (radix === "B") {
      return binaryStringToBits(digits, width);
    }
    if (/[XZ-]/u.test(digits)) {
      return Array.from({ length: width }, () => "X");
    }
    const base = radix === "H" ? 16 : 10;
    return bigIntToBits(BigInt(Number.parseInt(digits, base)), width);
  }

  if (/^0B[01XZ-]+$/u.test(upper)) {
    return binaryStringToBits(upper.slice(2), width);
  }
  if (/^[01XZ-]+$/u.test(upper)) {
    return binaryStringToBits(upper, width);
  }
  if (/^0X[0-9A-F]+$/u.test(upper)) {
    return bigIntToBits(BigInt(`0x${upper.slice(2)}`), width);
  }
  if (/^\d+$/u.test(upper)) {
    return bigIntToBits(BigInt(upper), width);
  }

  return Array.from({ length: width }, () => "X");
}

function formatVwfTime(value) {
  const rounded = Number(Number(value).toFixed(12));
  if (Number.isInteger(rounded)) {
    return `${rounded}.0`;
  }
  return String(rounded);
}

function normalizeTime(value, label) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw new Error(`${label} must be a non-negative finite number.`);
  }
  return number;
}

function collapseSegments(segments) {
  const collapsed = [];
  for (const segment of segments) {
    if (segment.duration <= EPSILON_TIME) {
      continue;
    }
    const last = collapsed.at(-1);
    if (last && last.level === segment.level) {
      last.duration += segment.duration;
    } else {
      collapsed.push({ ...segment });
    }
  }
  return collapsed;
}

function buildPiecewiseSegments(defaultValue, changes, simulationTime, width, bitOffset = null) {
  const sorted = [...changes]
    .map((change) => ({
      time: normalizeTime(change.time, `change time for ${change.signal || "signal"}`),
      value: change.value
    }))
    .filter((change) => change.time <= simulationTime + EPSILON_TIME)
    .sort((a, b) => a.time - b.time);

  let current = bitOffset === null ? normalizeSingleLevel(defaultValue) : valueToBits(defaultValue, width)[bitOffset];
  let cursor = 0;
  const segments = [];

  for (const change of sorted) {
    const clampedTime = Math.min(change.time, simulationTime);
    if (clampedTime > cursor + EPSILON_TIME) {
      segments.push({ level: current, duration: clampedTime - cursor });
      cursor = clampedTime;
    }

    current = bitOffset === null ? normalizeSingleLevel(change.value) : valueToBits(change.value, width)[bitOffset];
  }

  if (simulationTime > cursor + EPSILON_TIME) {
    segments.push({ level: current, duration: simulationTime - cursor });
  }

  return collapseSegments(segments);
}

function buildClockSegments(clock, simulationTime) {
  const period = normalizeTime(clock.period, `clock period for ${clock.signal}`);
  if (period <= EPSILON_TIME) {
    throw new Error(`clock period for ${clock.signal} must be greater than zero.`);
  }

  const dutyCycle = Number(clock.dutyCycle ?? 50);
  if (!Number.isFinite(dutyCycle) || dutyCycle <= 0 || dutyCycle >= 100) {
    throw new Error(`clock dutyCycle for ${clock.signal} must be between 0 and 100.`);
  }

  const startValue = normalizeSingleLevel(clock.startValue ?? 0);
  if (startValue !== "0" && startValue !== "1") {
    throw new Error(`clock startValue for ${clock.signal} must be 0 or 1.`);
  }

  const highDuration = period * (dutyCycle / 100);
  const lowDuration = period - highDuration;
  const firstDuration = clock.phase !== undefined
    ? normalizeTime(clock.phase, `clock phase for ${clock.signal}`)
    : startValue === "1"
      ? highDuration
      : lowDuration;

  const endTime = Math.min(simulationTime, normalizeTime(clock.endTime ?? simulationTime, `clock endTime for ${clock.signal}`));
  const segments = [];
  let cursor = 0;
  let level = startValue;

  if (clock.startTime) {
    const startTime = Math.min(normalizeTime(clock.startTime, `clock startTime for ${clock.signal}`), endTime);
    if (startTime > EPSILON_TIME) {
      segments.push({ level: startValue, duration: startTime });
      cursor = startTime;
    }
  }

  if (cursor < endTime - EPSILON_TIME) {
    const duration = Math.min(firstDuration, endTime - cursor);
    if (duration > EPSILON_TIME) {
      segments.push({ level, duration });
      cursor += duration;
      level = level === "1" ? "0" : "1";
    }
  }

  while (cursor < endTime - EPSILON_TIME) {
    const nominal = level === "1" ? highDuration : lowDuration;
    const duration = Math.min(nominal, endTime - cursor);
    segments.push({ level, duration });
    cursor += duration;
    level = level === "1" ? "0" : "1";
  }

  if (simulationTime > endTime + EPSILON_TIME) {
    segments.push({ level: normalizeSingleLevel(clock.afterEndValue ?? startValue), duration: simulationTime - endTime });
  }

  return collapseSegments(segments);
}

function escapeVwfString(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function transitionListBlock(signalName, segments) {
  const lines = [
    `TRANSITION_LIST("${escapeVwfString(signalName)}")`,
    "{",
    "\tNODE",
    "\t{",
    "\t\tREPEAT = 1;"
  ];

  if (segments.length === 0) {
    lines.push("\t\tLEVEL X FOR 0.0;");
  } else {
    for (const segment of segments) {
      lines.push(`\t\tLEVEL ${segment.level} FOR ${formatVwfTime(segment.duration)};`);
    }
  }

  lines.push("\t}", "}", "");
  return lines;
}

function signalBlock(signal) {
  return [
    `SIGNAL("${escapeVwfString(signal.name)}")`,
    "{",
    "\tVALUE_TYPE = NINE_LEVEL_BIT;",
    `\tSIGNAL_TYPE = ${signal.width > 1 ? "BUS" : "SINGLE_BIT"};`,
    `\tWIDTH = ${signal.width};`,
    `\tLSB_INDEX = ${signal.width > 1 ? signal.lsbIndex : -1};`,
    `\tDIRECTION = ${signal.direction};`,
    "\tPARENT = \"\";",
    "}",
    ""
  ];
}

function signalChildBlock(parent, bitIndex) {
  const name = `${parent.name}[${bitIndex}]`;
  return [
    `SIGNAL("${escapeVwfString(name)}")`,
    "{",
    "\tVALUE_TYPE = NINE_LEVEL_BIT;",
    "\tSIGNAL_TYPE = SINGLE_BIT;",
    "\tWIDTH = 1;",
    "\tLSB_INDEX = -1;",
    `\tDIRECTION = ${parent.direction};`,
    `\tPARENT = "${escapeVwfString(parent.name)}";`,
    "}",
    ""
  ];
}

function buildDisplayLines(signals) {
  const entries = [];
  for (const signal of signals) {
    const parentIndex = entries.length;
    if (signal.width === 1) {
      entries.push({
        channel: signal.name,
        radix: signal.radix,
        treeIndex: parentIndex,
        treeLevel: 0
      });
      continue;
    }

    const children = [];
    entries.push({
      channel: signal.name,
      radix: signal.radix,
      treeIndex: parentIndex,
      treeLevel: 0,
      children
    });

    for (let bit = signal.lsbIndex + signal.width - 1; bit >= signal.lsbIndex; bit -= 1) {
      const childIndex = entries.length;
      children.push(childIndex);
      entries.push({
        channel: `${signal.name}[${bit}]`,
        radix: "Binary",
        treeIndex: childIndex,
        treeLevel: 1,
        parent: parentIndex
      });
    }
  }

  const lines = [];
  for (const entry of entries) {
    lines.push("DISPLAY_LINE", "{");
    lines.push(`\tCHANNEL = "${escapeVwfString(entry.channel)}";`);
    lines.push("\tEXPAND_STATUS = COLLAPSED;");
    lines.push(`\tRADIX = ${entry.radix};`);
    lines.push(`\tTREE_INDEX = ${entry.treeIndex};`);
    lines.push(`\tTREE_LEVEL = ${entry.treeLevel};`);
    if (entry.children) {
      lines.push(`\tCHILDREN = ${entry.children.join(", ")};`);
    }
    if (typeof entry.parent === "number") {
      lines.push(`\tPARENT = ${entry.parent};`);
    }
    lines.push("}", "");
  }
  return lines;
}

function defaultSignalValue(signal) {
  if (signal.defaultValue !== undefined) {
    return signal.defaultValue;
  }
  return signal.direction === "INPUT" ? "0" : "X";
}

function buildVwfContent(spec) {
  const simulationTime = normalizeTime(spec.simulationTime, "simulationTime");
  if (simulationTime <= EPSILON_TIME) {
    throw new Error("simulationTime must be greater than zero.");
  }

  const timeUnit = spec.timeUnit || "ns";
  if (!VWF_TIME_UNITS.includes(timeUnit)) {
    throw new Error(`timeUnit must be one of: ${VWF_TIME_UNITS.join(", ")}`);
  }

  const warnings = [];
  const signalMap = new Map();
  const signalOrder = [];

  function ensureSignal(input) {
    const normalized = normalizeSignalSpec(input);
    const existing = signalMap.get(normalized.name);
    if (existing) {
      if (normalized.width > existing.width) {
        existing.width = normalized.width;
        existing.lsbIndex = normalized.lsbIndex;
        existing.radix = normalizeRadix(existing.radix, normalized.width);
      }
      if (input.direction) {
        existing.direction = normalized.direction;
      }
      if (input.radix) {
        existing.radix = normalized.radix;
      }
      if (input.defaultValue !== undefined) {
        existing.defaultValue = input.defaultValue;
      }
      return existing;
    }

    signalMap.set(normalized.name, normalized);
    signalOrder.push(normalized.name);
    return normalized;
  }

  for (const signal of spec.signals || []) {
    ensureSignal(signal);
  }

  for (const clock of spec.clocks || []) {
    ensureSignal({ name: clock.signal, width: 1, direction: clock.direction || "INPUT", defaultValue: clock.startValue ?? 0 });
  }

  const eventMap = new Map();
  function addEvent(signalName, time, value, extra = {}) {
    const inferredWidth = extra.width || inferWidthFromValue(value);
    ensureSignal({
      name: signalName,
      width: inferredWidth,
      direction: extra.direction || "INPUT",
      defaultValue: extra.defaultValue
    });
    if (!eventMap.has(signalName)) {
      eventMap.set(signalName, []);
    }
    eventMap.get(signalName).push({ signal: signalName, time, value });
  }

  for (const waveform of spec.waveforms || []) {
    ensureSignal({
      name: waveform.signal,
      width: waveform.width || inferWidthFromValue(waveform.defaultValue ?? waveform.changes?.[0]?.value ?? 0),
      direction: waveform.direction || "INPUT",
      defaultValue: waveform.defaultValue
    });
    if (waveform.defaultValue !== undefined) {
      const signal = signalMap.get(normalizeSignalSpec({ name: waveform.signal }).name);
      signal.defaultValue = waveform.defaultValue;
    }
    for (const change of waveform.changes || []) {
      addEvent(waveform.signal, change.time, change.value, {
        width: waveform.width,
        direction: waveform.direction,
        defaultValue: waveform.defaultValue
      });
    }
  }

  for (const event of spec.events || []) {
    addEvent(event.signal, event.time, event.value, {
      width: event.width,
      direction: event.direction,
      defaultValue: event.defaultValue
    });
  }

  for (const pulse of spec.pulses || []) {
    const inactiveValue = pulse.inactiveValue ?? 0;
    const activeValue = pulse.activeValue ?? 1;
    ensureSignal({
      name: pulse.signal,
      width: 1,
      direction: pulse.direction || "INPUT",
      defaultValue: inactiveValue
    });
    const repeatCount = Math.max(1, Number(pulse.repeatCount || 1));
    const repeatEvery = pulse.repeatEvery !== undefined ? normalizeTime(pulse.repeatEvery, `pulse repeatEvery for ${pulse.signal}`) : null;
    const start = normalizeTime(pulse.start, `pulse start for ${pulse.signal}`);
    const width = normalizeTime(pulse.width, `pulse width for ${pulse.signal}`);

    for (let index = 0; index < repeatCount; index += 1) {
      const offset = repeatEvery === null ? 0 : repeatEvery * index;
      addEvent(pulse.signal, start + offset, activeValue, { width: 1, direction: pulse.direction, defaultValue: inactiveValue });
      addEvent(pulse.signal, start + offset + width, inactiveValue, { width: 1, direction: pulse.direction, defaultValue: inactiveValue });
    }
  }

  for (const sequence of spec.sequences || []) {
    ensureSignal({
      name: sequence.signal,
      width: sequence.width || Math.max(1, ...sequence.values.map(inferWidthFromValue)),
      direction: sequence.direction || "INPUT",
      defaultValue: sequence.defaultValue ?? 0
    });
    const start = normalizeTime(sequence.start ?? 0, `sequence start for ${sequence.signal}`);
    const step = normalizeTime(sequence.step, `sequence step for ${sequence.signal}`);
    if (step <= EPSILON_TIME) {
      throw new Error(`sequence step for ${sequence.signal} must be greater than zero.`);
    }
    sequence.values.forEach((value, index) => {
      addEvent(sequence.signal, start + step * index, value, {
        width: sequence.width,
        direction: sequence.direction,
        defaultValue: sequence.defaultValue ?? 0
      });
    });
  }

  const clockMap = new Map();
  for (const clock of spec.clocks || []) {
    const existing = clockMap.get(clock.signal);
    if (existing) {
      warnings.push(`Multiple clock definitions for ${clock.signal}; the last one is used.`);
    }
    clockMap.set(clock.signal, clock);
  }

  for (const signalName of eventMap.keys()) {
    if (clockMap.has(signalName)) {
      warnings.push(`Signal ${signalName} has both clock and event stimuli; clock definition is used.`);
    }
  }

  const signals = signalOrder.map((name) => signalMap.get(name));
  const transitionLines = [];
  let transitionCount = 0;

  for (const signal of signals) {
    if (signal.width === 1) {
      const clock = clockMap.get(signal.name);
      const segments = clock
        ? buildClockSegments(clock, simulationTime)
        : buildPiecewiseSegments(defaultSignalValue(signal), eventMap.get(signal.name) || [], simulationTime, 1, null);
      transitionCount += segments.length;
      transitionLines.push(...transitionListBlock(signal.name, segments));
      continue;
    }

    const changes = eventMap.get(signal.name) || [];
    for (let bit = signal.lsbIndex + signal.width - 1; bit >= signal.lsbIndex; bit -= 1) {
      const bitOffset = bit - signal.lsbIndex;
      const segments = buildPiecewiseSegments(defaultSignalValue(signal), changes, simulationTime, signal.width, bitOffset);
      transitionCount += segments.length;
      transitionLines.push(...transitionListBlock(`${signal.name}[${bit}]`, segments));
    }
  }

  if (transitionCount > 10000) {
    warnings.push(`Generated ${transitionCount} transition segments; long simulations with fast clocks may create large VWF files.`);
  }

  const lines = [
    "/*",
    "Generated by quartus91-mcp.",
    "Do not hand-edit signal names in this file while it is open in the Quartus waveform editor.",
    spec.requirementsText ? "Original requirements:" : null,
    spec.requirementsText ? spec.requirementsText : null,
    "*/",
    "",
    "HEADER",
    "{",
    "\tVERSION = 1;",
    `\tTIME_UNIT = ${timeUnit};`,
    "\tSIMULATION_TIME = 0.0;",
    `\tGRID_PHASE = ${formatVwfTime(spec.gridPhase ?? 0)};`,
    `\tGRID_PERIOD = ${formatVwfTime(spec.gridPeriod ?? 10)};`,
    `\tGRID_DUTY_CYCLE = ${Number(spec.gridDutyCycle ?? 50)};`,
    "}",
    ""
  ].filter((line) => line !== null);

  for (const signal of signals) {
    lines.push(...signalBlock(signal));
    if (signal.width > 1) {
      for (let bit = signal.lsbIndex + signal.width - 1; bit >= signal.lsbIndex; bit -= 1) {
        lines.push(...signalChildBlock(signal, bit));
      }
    }
  }

  lines.push(...transitionLines);
  lines.push(...buildDisplayLines(signals));
  lines.push("TIME_BAR", "{", "\tTIME = 0;", "\tMASTER = TRUE;", "}", ";", "");

  return {
    content: lines.join("\r\n"),
    warnings,
    signals: signals.map((signal) => ({
      name: signal.name,
      width: signal.width,
      lsbIndex: signal.lsbIndex,
      direction: signal.direction,
      radix: signal.radix,
      defaultValue: defaultSignalValue(signal)
    })),
    transitionCount,
    simulationTime,
    timeUnit
  };
}

function installInputShape() {
  return {
    installRoot: z
      .string()
      .optional()
      .describe("Quartus root. Accepts either the Quartus install directory or its parent."),
    use64bit: z.boolean().optional().describe("Use quartus/bin64 when available. Defaults to true.")
  };
}

const projectInputShape = {
  projectPath: z.string().optional().describe("Path to a .qpf file or project directory."),
  projectDir: z.string().optional().describe("Project directory. Relative paths are resolved from the workspace root."),
  projectName: z.string().optional().describe("Quartus project name without .qpf."),
  revision: z.string().optional().describe("Quartus revision name. Defaults to the active revision in the .qpf.")
};

function registerTools(server) {
  server.registerTool(
    "quartus_info",
    {
      title: "Quartus installation info",
      description: "Detect the Quartus II 9.1 installation, executable paths, version output, and license-related environment.",
      inputSchema: {
        ...installInputShape()
      }
    },
    async ({ installRoot, use64bit }) => {
      const root = normalizeQuartusRoot(installRoot);
      const use64 = boolDefault(use64bit, true);
      const sh = findExecutable(root, "quartus_sh", use64);
      const version = await runCommand(sh, ["--version"], {
        cwd: DEFAULT_WORKSPACE_ROOT,
        env: buildQuartusEnv(root, use64),
        timeoutSeconds: 20
      });
      const toolNames = [
        "quartus",
        "quartus_sh",
        "quartus_map",
        "quartus_fit",
        "quartus_asm",
        "quartus_sta",
        "quartus_tan",
        "quartus_pgm",
        "jtagconfig",
        "system-console"
      ];
      const executables = {};
      for (const tool of toolNames) {
        try {
          executables[tool] = findExecutable(root, tool, use64);
        } catch {
          executables[tool] = null;
        }
      }

      const structured = {
        installRoot: root,
        defaultWorkspaceRoot: DEFAULT_WORKSPACE_ROOT,
        binDir: getBinDir(root, use64),
        use64bit: use64,
        versionText: version.stdout.trim(),
        versionCommand: version.command,
        executables,
        environment: {
          QUARTUS_ROOTDIR: root,
          QUARTUS_64BIT: use64 ? "1" : process.env.QUARTUS_64BIT || null,
          LM_LICENSE_FILE: process.env.LM_LICENSE_FILE || null,
          ALTERAD_LICENSE_FILE: process.env.ALTERAD_LICENSE_FILE || null,
          process_QUARTUS_ROOTDIR: process.env.QUARTUS_ROOTDIR || null,
          process_QUARTUS91_ROOT: process.env.QUARTUS91_ROOT || null
        }
      };
      return asTextResult("Quartus installation detected.", structured, { isError: !version.ok });
    }
  );

  server.registerTool(
    "quartus_list_projects",
    {
      title: "List Quartus projects",
      description: "Find .qpf projects under a directory and parse their revisions.",
      inputSchema: {
        root: z.string().optional().describe("Directory to scan. Defaults to the QuartusII91 workspace root."),
        maxDepth: z.number().int().min(0).max(20).optional().describe("Recursive scan depth. Defaults to 6."),
        maxProjects: z.number().int().min(1).max(1000).optional().describe("Maximum projects to return. Defaults to 200."),
        includeInstallTree: z
          .boolean()
          .optional()
          .describe("Also scan the Quartus install tree. Defaults to false because it is large.")
      }
    },
    async ({ root, maxDepth, maxProjects, includeInstallTree }) => {
      const scanRoot = resolveUserPath(root || DEFAULT_WORKSPACE_ROOT);
      const limitDepth = typeof maxDepth === "number" ? maxDepth : 6;
      const limitProjects = typeof maxProjects === "number" ? maxProjects : 200;
      const includeInstall = boolDefault(includeInstallTree, false);
      const skipNames = new Set(["node_modules", ".git", "db", "incremental_db", "simulation"]);
      const projects = [];

      async function visit(dir, depth) {
        if (projects.length >= limitProjects || depth > limitDepth) {
          return;
        }

        let entries;
        try {
          entries = await fsp.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }

        for (const entry of entries) {
          if (projects.length >= limitProjects) {
            return;
          }
          const fullPath = path.join(dir, entry.name);
          if (entry.isFile() && entry.name.toLowerCase().endsWith(".qpf")) {
            let qpf = null;
            try {
              qpf = parseQpf(await readTextFile(fullPath));
            } catch {
              qpf = null;
            }
            projects.push({
              projectName: path.basename(entry.name, ".qpf"),
              projectDir: dir,
              qpfPath: fullPath,
              revisions: qpf?.revisions || [],
              activeRevision: qpf?.activeRevision || null,
              quartusVersion: qpf?.metadata?.QUARTUS_VERSION || null
            });
          }
        }

        for (const entry of entries) {
          if (!entry.isDirectory()) {
            continue;
          }
          if (skipNames.has(entry.name)) {
            continue;
          }
          if (!includeInstall && path.resolve(dir, entry.name) === DEFAULT_QUARTUS_ROOT) {
            continue;
          }
          await visit(path.join(dir, entry.name), depth + 1);
        }
      }

      await visit(scanRoot, 0);
      const structured = {
        root: scanRoot,
        maxDepth: limitDepth,
        count: projects.length,
        projects
      };
      return asTextResult(`Found ${projects.length} Quartus project(s).`, structured);
    }
  );

  server.registerTool(
    "quartus_inspect_project",
    {
      title: "Inspect Quartus project",
      description: "Parse a Quartus .qpf/.qsf project and summarize revisions, device, top entity, source files, SDCs, and assignments.",
      inputSchema: {
        ...projectInputShape,
        includeAssignments: z.boolean().optional().describe("Include full parsed QSF assignments. Defaults to false.")
      }
    },
    async (input) => {
      const structured = await inspectProject(input);
      const summary = structured.qsfExists
        ? `Project ${structured.projectName} (${structured.revision}) inspected.`
        : `Project ${structured.projectName} inspected, but QSF was not found.`;
      return asTextResult(summary, structured, { isError: !structured.qpfExists || !structured.qsfExists });
    }
  );

  server.registerTool(
    "quartus_list_board_presets",
    {
      title: "List board presets",
      description: "List built-in board presets derived from existing Quartus projects, including default device settings and named pin resources.",
      inputSchema: {
        presetId: z.string().optional().describe("Optional preset id to return only one preset.")
      }
    },
    async ({ presetId }) => {
      const presets = presetId
        ? [boardPresetSummary(getBoardPreset(presetId))]
        : Object.values(BOARD_PRESETS).map(boardPresetSummary);
      return asTextResult(`Found ${presets.length} board preset(s).`, {
        count: presets.length,
        presets
      });
    }
  );

  server.registerTool(
    "quartus_extract_project_template",
    {
      title: "Extract project template",
      description:
        "Extract reusable project defaults, source assignments, simulation settings, and pin assignments from an existing Quartus .qpf/.qsf project.",
      inputSchema: {
        ...projectInputShape,
        includeSources: z.boolean().optional().describe("Include source file assignments in the template. Defaults to true."),
        includePins: z.boolean().optional().describe("Include location assignments in the template. Defaults to true."),
        includeSimulation: z.boolean().optional().describe("Include VWF/vector source assignments. Defaults to true."),
        includeVolatile: z.boolean().optional().describe("Include creation/version/MISC assignments. Defaults to false.")
      }
    },
    async (input) => {
      const project = await resolveProject(input);
      if (!existsSync(project.qsfPath)) {
        throw new Error(`QSF not found: ${project.qsfPath}`);
      }

      const parsed = parseQsf(await readTextFile(project.qsfPath));
      const includeSources = boolDefault(input.includeSources, true);
      const includePins = boolDefault(input.includePins, true);
      const includeSimulation = boolDefault(input.includeSimulation, true);
      const includeVolatile = boolDefault(input.includeVolatile, false);
      const detectedPreset = Object.values(BOARD_PRESETS).find(
        (preset) =>
          preset.defaults.family === parsed.keyAssignments.family &&
          preset.defaults.device === parsed.keyAssignments.device
      );

      const volatile = includeVolatile ? new Set() : VOLATILE_TEMPLATE_ASSIGNMENTS;
      const globalAssignments = parsed.globalAssignments
        .filter((assignment) => assignment.name)
        .filter((assignment) => includeVolatile || !volatile.has(assignment.name))
        .filter((assignment) => includeSources || !assignment.name.endsWith("_FILE"))
        .filter((assignment) => includeSimulation || !["VECTOR_WAVEFORM_FILE", "VECTOR_INPUT_SOURCE"].includes(assignment.name))
        .filter((assignment) => !["FAMILY", "DEVICE", "TOP_LEVEL_ENTITY"].includes(assignment.name))
        .map((assignment) => ({
          name: assignment.name,
          value: assignment.value,
          sectionId: assignment.sectionId
        }));

      const sourceFiles = includeSources
        ? parsed.sourceFiles.map((file) => ({
            path: file.path,
            assignmentName: file.assignment
          }))
        : [];

      const sdcFiles = includeSources
        ? parsed.timingFiles.map((file) => file.path)
        : [];

      const simulationAssignments = includeSimulation
        ? parsed.globalAssignments
            .filter((assignment) => ["VECTOR_WAVEFORM_FILE", "VECTOR_INPUT_SOURCE"].includes(assignment.name))
            .map((assignment) => ({
              name: assignment.name,
              value: assignment.value,
              sectionId: assignment.sectionId
            }))
        : [];

      const locationAssignments = includePins
        ? parsed.locationAssignments.map((assignment) => ({
            to: assignment.to,
            location: assignment.location
          }))
        : [];

      const createProjectArguments = {
        projectDir: project.projectDir,
        projectName: project.projectName,
        revision: project.revision,
        boardPreset: detectedPreset?.id,
        family: parsed.keyAssignments.family,
        device: parsed.keyAssignments.device,
        topLevelEntity: parsed.keyAssignments.topLevelEntity,
        sourceFiles,
        sdcFiles,
        globalAssignments: [...globalAssignments, ...simulationAssignments],
        locationAssignments
      };

      return asTextResult("Project template extracted.", {
        project,
        detectedBoardPreset: detectedPreset ? boardPresetSummary(detectedPreset) : null,
        createProjectArguments,
        counts: {
          globalAssignments: globalAssignments.length,
          simulationAssignments: simulationAssignments.length,
          sourceFiles: sourceFiles.length,
          sdcFiles: sdcFiles.length,
          locationAssignments: locationAssignments.length
        }
      });
    }
  );

  server.registerTool(
    "quartus_create_project",
    {
      title: "Create or update Quartus project",
      description: "Create a Quartus project/revision with device, top entity, HDL/SDC files, pin assignments, and generic assignments using Quartus Tcl.",
      inputSchema: {
        ...installInputShape(),
        projectDir: z.string().describe("Directory to create/open the project in."),
        projectName: z.string().describe("Quartus project name without .qpf."),
        revision: z.string().optional().describe("Revision name. Defaults to projectName."),
        overwrite: z.boolean().optional().describe("Overwrite an existing project/revision. Defaults to false."),
        boardPreset: z
          .string()
          .optional()
          .describe("Board preset id. Use quartus_list_board_presets to inspect available presets."),
        applyBoardDefaults: z
          .boolean()
          .optional()
          .describe("Apply board preset family/device/common assignments. Defaults to true when boardPreset is provided."),
        family: z.string().optional().describe("FPGA family, for example Cyclone."),
        device: z.string().optional().describe("Exact device, for example EP1C6F256C6."),
        topLevelEntity: z.string().optional().describe("Top-level entity/module name."),
        sourceFiles: z
          .array(
            z.union([
              z.string(),
              z.object({
                path: z.string(),
                assignmentName: z.string().optional()
              })
            ])
          )
          .optional()
          .describe("HDL, BDF, QIP, SDC, VWF, or other project files."),
        sdcFiles: z.array(z.string()).optional().describe("Timing constraint files. Added as SDC_FILE."),
        globalAssignments: z
          .array(
            z.object({
              name: z.string(),
              value: z.union([z.string(), z.number(), z.boolean()]).optional(),
              sectionId: z.string().optional()
            })
          )
          .optional()
          .describe("Additional set_global_assignment items."),
        locationAssignments: z
          .array(
            z.object({
              to: z.string(),
              location: z.string()
            })
          )
          .optional()
          .describe("Pin/location assignments such as {to:'clk', location:'PIN_G1'}."),
        resourceBindings: z
          .array(
            z.object({
              resource: z.string().describe("Board resource name, for example clock, reset, seven_segment_segments."),
              signal: z.string().describe("Signal base name or pattern. seg maps to seg[index]; clk maps to clk for scalar resources."),
              signalPattern: z.string().optional().describe("Optional pattern, for example HEX0[{index}] or bus[{resourceIndex}]."),
              resourceStartIndex: z.number().int().optional(),
              signalStartIndex: z.number().int().optional(),
              count: z.number().int().min(1).optional(),
              reverse: z.boolean().optional()
            })
          )
          .optional()
          .describe("Pin assignments derived from a board preset resource library."),
        instanceAssignments: z
          .array(
            z.object({
              name: z.string(),
              value: z.union([z.string(), z.number(), z.boolean()]).optional(),
              from: z.string().optional(),
              to: z.string().optional(),
              sectionId: z.string().optional()
            })
          )
          .optional()
          .describe("Additional set_instance_assignment items."),
        timeoutSeconds: z.number().int().min(1).max(600).optional()
      }
    },
    async (input) => {
      const root = normalizeQuartusRoot(input.installRoot);
      const use64 = boolDefault(input.use64bit, true);
      const projectDir = resolveUserPath(input.projectDir);
      const revision = input.revision || input.projectName;
      const boardPreset = input.boardPreset ? getBoardPreset(input.boardPreset) : null;
      const applyBoardDefaults = boolDefault(input.applyBoardDefaults, Boolean(boardPreset));
      await fsp.mkdir(projectDir, { recursive: true });

      const lines = [
        `set project_dir ${tclQuote(toTclPath(projectDir))}`,
        "file mkdir $project_dir",
        "cd $project_dir"
      ];

      if (input.overwrite) {
        lines.push(`project_new ${tclQuote(input.projectName)} -overwrite -revision ${tclQuote(revision)}`);
      } else {
        lines.push(
          `if {[file exists ${tclQuote(`${input.projectName}.qpf`)}]} {`,
          `    project_open ${tclQuote(input.projectName)} -revision ${tclQuote(revision)}`,
          "} else {",
          `    project_new ${tclQuote(input.projectName)} -revision ${tclQuote(revision)}`,
          "}"
        );
      }

      const effectiveFamily = input.family || (applyBoardDefaults ? boardPreset?.defaults.family : null);
      const effectiveDevice = input.device || (applyBoardDefaults ? boardPreset?.defaults.device : null);

      if (effectiveFamily) {
        addGlobalAssignment(lines, "FAMILY", effectiveFamily);
      }
      if (effectiveDevice) {
        addGlobalAssignment(lines, "DEVICE", effectiveDevice);
      }
      if (input.topLevelEntity) {
        addGlobalAssignment(lines, "TOP_LEVEL_ENTITY", input.topLevelEntity);
      }

      if (applyBoardDefaults && boardPreset) {
        for (const item of boardPreset.defaults.globalAssignments) {
          addGlobalAssignment(lines, item.name, item.value, item.sectionId);
        }
      }

      for (const item of input.sourceFiles || []) {
        const filePath = typeof item === "string" ? item : item.path;
        const assignmentName = sourceAssignmentFor(filePath, typeof item === "string" ? null : item.assignmentName);
        addGlobalAssignment(lines, assignmentName, filePath);
      }

      for (const filePath of input.sdcFiles || []) {
        addGlobalAssignment(lines, "SDC_FILE", filePath);
      }

      for (const item of input.globalAssignments || []) {
        addGlobalAssignment(lines, item.name, item.value, item.sectionId);
      }

      const boardLocationAssignments = [];
      if (boardPreset && input.resourceBindings) {
        for (const binding of input.resourceBindings) {
          boardLocationAssignments.push(...expandResourceBinding(boardPreset, binding));
        }
      } else if (!boardPreset && input.resourceBindings?.length) {
        throw new Error("resourceBindings require boardPreset.");
      }

      for (const item of [...(input.locationAssignments || []), ...boardLocationAssignments]) {
        lines.push(`set_location_assignment ${tclQuote(item.location)} -to ${tclQuote(item.to)}`);
      }

      for (const item of input.instanceAssignments || []) {
        addInstanceAssignment(lines, item);
      }

      lines.push("project_close");

      const scriptPath = await writeTempScript("quartus91-mcp-create-", `${lines.join("\n")}\n`);
      const sh = findExecutable(root, "quartus_sh", use64);
      const commandResult = await runCommand(sh, ["-t", scriptPath], {
        cwd: projectDir,
        env: buildQuartusEnv(root, use64),
        timeoutSeconds: input.timeoutSeconds || 120,
        maxOutputBytes: 512 * 1024
      });

      const inspected = existsSync(path.join(projectDir, `${input.projectName}.qpf`))
        ? await inspectProject({ projectDir, projectName: input.projectName, revision })
        : null;
      const structured = {
        ok: commandResult.ok,
        command: commandResult.command,
        scriptPath,
        projectDir,
        projectName: input.projectName,
        revision,
        stdout: commandResult.stdout,
        stderr: commandResult.stderr,
        inspected
      };
      return asTextResult(
        commandResult.ok ? "Quartus project created/updated." : "Quartus project creation failed.",
        structured,
        { isError: !commandResult.ok }
      );
    }
  );

  server.registerTool(
    "quartus_set_pins",
    {
      title: "Set pin assignments",
      description:
        "Apply direct pin assignments or board-preset resource bindings to an existing Quartus project using set_location_assignment.",
      inputSchema: {
        ...installInputShape(),
        ...projectInputShape,
        boardPreset: z
          .string()
          .optional()
          .describe("Board preset id for resourceBindings. Defaults to maxii_epm1270t144c5_lab when resourceBindings are used."),
        assignments: z
          .array(
            z.object({
              to: z.string().optional(),
              signal: z.string().optional(),
              location: z.string().optional(),
              pin: z.string().optional()
            })
          )
          .optional()
          .describe("Direct assignments. Each item must include to/signal and location/pin."),
        resourceBindings: z
          .array(
            z.object({
              resource: z.string().describe("Board resource name, for example clock, reset, seven_segment_segments."),
              signal: z.string().describe("Signal base name or pattern."),
              signalPattern: z.string().optional().describe("Optional pattern, for example HEX0[{index}] or bus[{resourceIndex}]."),
              resourceStartIndex: z.number().int().optional(),
              signalStartIndex: z.number().int().optional(),
              count: z.number().int().min(1).optional(),
              reverse: z.boolean().optional()
            })
          )
          .optional()
          .describe("Assignments derived from a board preset resource library."),
        clearExisting: z
          .boolean()
          .optional()
          .describe("Remove existing LOCATION assignments for each destination before setting the new one. Defaults to true."),
        allowLocationReuse: z
          .boolean()
          .optional()
          .describe("Allow two signals to use the same physical pin. Defaults to false."),
        ioStandard: z
          .string()
          .optional()
          .describe("Optional per-pin IO_STANDARD instance assignment, for example '3.3-V LVTTL'."),
        timeoutSeconds: z.number().int().min(1).max(600).optional(),
        dryRun: z.boolean().optional()
      }
    },
    async (input) => {
      const root = normalizeQuartusRoot(input.installRoot);
      const use64 = boolDefault(input.use64bit, true);
      const project = await resolveProject(input);
      const preset = input.resourceBindings?.length ? getBoardPreset(input.boardPreset) : input.boardPreset ? getBoardPreset(input.boardPreset) : null;
      const expanded = [];

      expanded.push(...normalizePinAssignments(input.assignments || []));
      if (input.resourceBindings?.length) {
        for (const binding of input.resourceBindings) {
          expanded.push(...expandResourceBinding(preset, binding));
        }
      }

      const assignments = normalizePinAssignments(expanded);
      if (!assignments.length) {
        throw new Error("No pin assignments were provided.");
      }

      if (!boolDefault(input.allowLocationReuse, false)) {
        const locationToSignal = new Map();
        for (const assignment of assignments) {
          const location = assignment.location.toUpperCase();
          const previous = locationToSignal.get(location);
          if (previous && previous !== assignment.to) {
            throw new Error(`Pin ${assignment.location} is assigned to both ${previous} and ${assignment.to}.`);
          }
          locationToSignal.set(location, assignment.to);
        }
      }

      const lines = [
        `cd ${tclQuote(toTclPath(project.projectDir))}`,
        `project_open ${tclQuote(project.projectName)} -revision ${tclQuote(project.revision)}`
      ];

      for (const assignment of assignments) {
        if (boolDefault(input.clearExisting, true)) {
          lines.push(`remove_all_instance_assignments -name LOCATION -to ${tclQuote(assignment.to)}`);
        }
        lines.push(`set_location_assignment ${tclQuote(assignment.location)} -to ${tclQuote(assignment.to)}`);
        if (input.ioStandard) {
          lines.push(`set_instance_assignment -name IO_STANDARD ${tclQuote(input.ioStandard)} -to ${tclQuote(assignment.to)}`);
        }
      }
      lines.push("project_close");

      const script = `${lines.join("\n")}\n`;
      const scriptPath = await writeTempScript("quartus91-mcp-pins-", script);
      const sh = findExecutable(root, "quartus_sh", use64);

      if (input.dryRun) {
        return asTextResult("Dry run only; pin assignments were not applied.", {
          dryRun: true,
          project,
          boardPreset: preset ? boardPresetSummary(preset) : null,
          assignments,
          script,
          command: displayCommand(sh, ["-t", scriptPath])
        });
      }

      const commandResult = await runCommand(sh, ["-t", scriptPath], {
        cwd: project.projectDir,
        env: buildQuartusEnv(root, use64),
        timeoutSeconds: input.timeoutSeconds || 120,
        maxOutputBytes: 512 * 1024
      });

      const inspected = existsSync(project.qsfPath)
        ? await inspectProject({
            projectDir: project.projectDir,
            projectName: project.projectName,
            revision: project.revision,
            includeAssignments: false
          })
        : null;

      return asTextResult(
        commandResult.ok ? "Pin assignments applied." : "Pin assignment update failed.",
        {
          ok: commandResult.ok,
          project,
          boardPreset: preset ? boardPresetSummary(preset) : null,
          assignments,
          scriptPath,
          command: commandResult.command,
          stdout: commandResult.stdout,
          stderr: commandResult.stderr,
          inspected
        },
        { isError: !commandResult.ok }
      );
    }
  );

  server.registerTool(
    "quartus_run_flow",
    {
      title: "Run Quartus flow",
      description: "Run quartus_sh --flow for a project, such as compile or early_timing_estimate.",
      inputSchema: {
        ...installInputShape(),
        ...projectInputShape,
        flow: z.enum(FLOW_NAMES).optional().describe("Flow name. Defaults to compile."),
        timeoutSeconds: z.number().int().min(1).max(24 * 60 * 60).optional().describe("Timeout in seconds. Defaults to 1800."),
        maxOutputBytes: z.number().int().min(4096).max(10 * 1024 * 1024).optional(),
        dryRun: z.boolean().optional().describe("Return the command without running it.")
      }
    },
    async (input) => {
      const root = normalizeQuartusRoot(input.installRoot);
      const use64 = boolDefault(input.use64bit, true);
      const project = await resolveProject(input);
      const flow = input.flow || "compile";
      const sh = findExecutable(root, "quartus_sh", use64);
      const args = ["--flow", flow, project.projectName];
      if (project.revision) {
        args.push("-c", project.revision);
      }

      if (input.dryRun) {
        const structured = {
          dryRun: true,
          command: displayCommand(sh, args),
          cwd: project.projectDir,
          project
        };
        return asTextResult("Dry run only; Quartus flow was not started.", structured);
      }

      const commandResult = await runCommand(sh, args, {
        cwd: project.projectDir,
        env: buildQuartusEnv(root, use64),
        timeoutSeconds: input.timeoutSeconds || 1800,
        maxOutputBytes: input.maxOutputBytes || 1024 * 1024
      });
      const structured = await collectRunSummary(project.projectDir, project.revision, commandResult);
      structured.project = project;
      structured.flow = flow;
      return asTextResult(
        commandResult.ok ? `Quartus flow ${flow} completed.` : `Quartus flow ${flow} failed or timed out.`,
        structured,
        { isError: !commandResult.ok }
      );
    }
  );

  server.registerTool(
    "quartus_run_stage",
    {
      title: "Run Quartus stage executable",
      description: "Run one Quartus command-stage executable such as quartus_map, quartus_fit, quartus_asm, quartus_sta, or quartus_pgm-adjacent tools.",
      inputSchema: {
        ...installInputShape(),
        ...projectInputShape,
        stage: z.enum(Object.keys(STAGE_TO_EXE)).describe("Stage executable key."),
        args: z.array(z.string()).optional().describe("Extra CLI arguments appended after project/revision arguments."),
        timeoutSeconds: z.number().int().min(1).max(24 * 60 * 60).optional().describe("Timeout in seconds. Defaults to 900."),
        maxOutputBytes: z.number().int().min(4096).max(10 * 1024 * 1024).optional(),
        dryRun: z.boolean().optional()
      }
    },
    async (input) => {
      const root = normalizeQuartusRoot(input.installRoot);
      const use64 = boolDefault(input.use64bit, true);
      const project = input.projectPath || input.projectDir || input.projectName ? await resolveProject(input) : null;
      const exe = findExecutable(root, STAGE_TO_EXE[input.stage], use64);
      const args = [];

      if (project && input.stage !== "cpf") {
        args.push(project.projectName);
        if (project.revision) {
          args.push("-c", project.revision);
        }
      }
      args.push(...(input.args || []));

      const cwd = project?.projectDir || DEFAULT_WORKSPACE_ROOT;
      if (input.dryRun) {
        return asTextResult("Dry run only; Quartus stage was not started.", {
          dryRun: true,
          command: displayCommand(exe, args),
          cwd,
          project,
          stage: input.stage
        });
      }

      const commandResult = await runCommand(exe, args, {
        cwd,
        env: buildQuartusEnv(root, use64),
        timeoutSeconds: input.timeoutSeconds || 900,
        maxOutputBytes: input.maxOutputBytes || 1024 * 1024
      });
      const structured = project
        ? await collectRunSummary(project.projectDir, project.revision, commandResult)
        : {
            command: commandResult.command,
            ok: commandResult.ok,
            exitCode: commandResult.exitCode,
            timedOut: commandResult.timedOut,
            durationMs: commandResult.durationMs,
            messages: parseQuartusMessages(`${commandResult.stdout}\n${commandResult.stderr}`),
            stdout: commandResult.stdout,
            stderr: commandResult.stderr
          };
      structured.project = project;
      structured.stage = input.stage;
      return asTextResult(
        commandResult.ok ? `Quartus stage ${input.stage} completed.` : `Quartus stage ${input.stage} failed or timed out.`,
        structured,
        { isError: !commandResult.ok }
      );
    }
  );

  server.registerTool(
    "quartus_run_tcl",
    {
      title: "Run Quartus Tcl",
      description: "Run a Quartus Tcl command, inline script, or script file through quartus_sh.",
      inputSchema: {
        ...installInputShape(),
        projectDir: z.string().optional().describe("Working directory. Relative paths are resolved from the workspace root."),
        tclCommand: z.string().optional().describe("Single Tcl command. Defaults to script mode for full Tcl compatibility."),
        script: z.string().optional().describe("Inline Tcl script body. Written to a temporary .tcl and run with -t."),
        scriptPath: z.string().optional().describe("Existing Tcl script file to run with -t."),
        scriptArgs: z.array(z.string()).optional().describe("Arguments appended after the script path."),
        useQuickEval: z
          .boolean()
          .optional()
          .describe("Use quartus_sh --tcl_eval for tclCommand. Defaults to false because Quartus 9.1 quick-eval does not support every Tcl builtin."),
        keepTempScript: z.boolean().optional().describe("Keep generated temporary script. Defaults to true for traceability."),
        timeoutSeconds: z.number().int().min(1).max(24 * 60 * 60).optional(),
        maxOutputBytes: z.number().int().min(4096).max(10 * 1024 * 1024).optional(),
        dryRun: z.boolean().optional()
      }
    },
    async (input) => {
      const modes = [input.tclCommand, input.script, input.scriptPath].filter((value) => typeof value === "string");
      if (modes.length !== 1) {
        throw new Error("Pass exactly one of tclCommand, script, or scriptPath.");
      }

      const root = normalizeQuartusRoot(input.installRoot);
      const use64 = boolDefault(input.use64bit, true);
      const cwd = resolveUserPath(input.projectDir || DEFAULT_WORKSPACE_ROOT);
      const sh = findExecutable(root, "quartus_sh", use64);
      let generatedScriptPath = null;
      let args;

      if (input.tclCommand && input.useQuickEval) {
        args = ["--tcl_eval", input.tclCommand];
      } else {
        const scriptBody = input.tclCommand || input.script;
        const scriptPath = input.scriptPath
          ? resolveUserPath(input.scriptPath, cwd)
          : await writeTempScript("quartus91-mcp-tcl-", `${scriptBody}\n`);
        generatedScriptPath = input.scriptPath ? null : scriptPath;
        args = ["-t", scriptPath, ...(input.scriptArgs || [])];
      }

      if (input.dryRun) {
        return asTextResult("Dry run only; Tcl was not executed.", {
          dryRun: true,
          command: displayCommand(sh, args),
          cwd,
          generatedScriptPath
        });
      }

      const commandResult = await runCommand(sh, args, {
        cwd,
        env: buildQuartusEnv(root, use64),
        timeoutSeconds: input.timeoutSeconds || 300,
        maxOutputBytes: input.maxOutputBytes || 1024 * 1024
      });

      if (generatedScriptPath && input.keepTempScript === false) {
        await fsp.rm(path.dirname(generatedScriptPath), { recursive: true, force: true });
        generatedScriptPath = null;
      }

      const structured = {
        ok: commandResult.ok,
        command: commandResult.command,
        cwd,
        generatedScriptPath,
        exitCode: commandResult.exitCode,
        timedOut: commandResult.timedOut,
        durationMs: commandResult.durationMs,
        messages: parseQuartusMessages(`${commandResult.stdout}\n${commandResult.stderr}`),
        stdout: commandResult.stdout,
        stderr: commandResult.stderr
      };
      return asTextResult(
        commandResult.ok ? "Quartus Tcl completed." : "Quartus Tcl failed or timed out.",
        structured,
        { isError: !commandResult.ok }
      );
    }
  );

  server.registerTool(
    "quartus_generate_vwf",
    {
      title: "Generate VWF stimulus",
      description:
        "Generate a Quartus II Vector Waveform File (.vwf) from structured simulation requirements: signals, clocks, pulses, point events, and bus sequences. Optionally attach it to a project as VECTOR_WAVEFORM_FILE/VECTOR_INPUT_SOURCE.",
      inputSchema: {
        ...installInputShape(),
        ...projectInputShape,
        outputFile: z
          .string()
          .optional()
          .describe("Output .vwf path. Relative paths use the project directory when a project is provided, otherwise the workspace root."),
        attachToProject: z
          .boolean()
          .optional()
          .describe("Update QSF VECTOR_WAVEFORM_FILE and VECTOR_INPUT_SOURCE. Defaults to true when a project is provided."),
        requirementsText: z.string().optional().describe("Original natural-language simulation requirement, kept as a comment in the generated VWF."),
        simulationTime: z.number().positive().describe("Total simulation duration in the selected timeUnit."),
        timeUnit: z.enum(VWF_TIME_UNITS).optional().describe("VWF time unit. Defaults to ns."),
        gridPeriod: z.number().positive().optional().describe("Waveform editor grid period. Defaults to 10."),
        gridPhase: z.number().min(0).optional().describe("Waveform editor grid phase. Defaults to 0."),
        gridDutyCycle: z.number().positive().max(100).optional().describe("Waveform editor grid duty cycle. Defaults to 50."),
        signals: z
          .array(
            z.object({
              name: z.string().describe("Signal name, for example clk or data. data[7:0] is also accepted."),
              width: z.number().int().min(1).max(4096).optional(),
              lsbIndex: z.number().int().optional(),
              direction: z.enum(VWF_DIRECTIONS).optional().describe("INPUT, OUTPUT, or INOUT. Defaults to INPUT."),
              radix: z.enum(VWF_RADICES).optional(),
              defaultValue: z.union([z.string(), z.number()]).optional(),
              expand: z.boolean().optional()
            })
          )
          .optional(),
        clocks: z
          .array(
            z.object({
              signal: z.string(),
              period: z.number().positive().describe("Clock period in timeUnit."),
              dutyCycle: z.number().positive().max(99.999).optional().describe("High percentage. Defaults to 50."),
              phase: z.number().min(0).optional().describe("Initial duration before the first toggle. Defaults to the first half-cycle."),
              startTime: z.number().min(0).optional(),
              endTime: z.number().min(0).optional(),
              startValue: z.union([z.string(), z.number()]).optional().describe("0 or 1. Defaults to 0."),
              afterEndValue: z.union([z.string(), z.number()]).optional(),
              direction: z.enum(VWF_DIRECTIONS).optional()
            })
          )
          .optional(),
        pulses: z
          .array(
            z.object({
              signal: z.string(),
              start: z.number().min(0),
              width: z.number().positive(),
              activeValue: z.union([z.string(), z.number()]).optional().describe("Defaults to 1."),
              inactiveValue: z.union([z.string(), z.number()]).optional().describe("Defaults to 0."),
              repeatEvery: z.number().positive().optional(),
              repeatCount: z.number().int().min(1).optional(),
              direction: z.enum(VWF_DIRECTIONS).optional()
            })
          )
          .optional(),
        events: z
          .array(
            z.object({
              signal: z.string(),
              time: z.number().min(0),
              value: z.union([z.string(), z.number()]),
              width: z.number().int().min(1).max(4096).optional(),
              direction: z.enum(VWF_DIRECTIONS).optional(),
              defaultValue: z.union([z.string(), z.number()]).optional()
            })
          )
          .optional(),
        waveforms: z
          .array(
            z.object({
              signal: z.string(),
              width: z.number().int().min(1).max(4096).optional(),
              direction: z.enum(VWF_DIRECTIONS).optional(),
              defaultValue: z.union([z.string(), z.number()]).optional(),
              changes: z.array(
                z.object({
                  time: z.number().min(0),
                  value: z.union([z.string(), z.number()])
                })
              )
            })
          )
          .optional(),
        sequences: z
          .array(
            z.object({
              signal: z.string(),
              width: z.number().int().min(1).max(4096).optional(),
              direction: z.enum(VWF_DIRECTIONS).optional(),
              defaultValue: z.union([z.string(), z.number()]).optional(),
              start: z.number().min(0).optional(),
              step: z.number().positive().describe("Time between sequence values."),
              values: z.array(z.union([z.string(), z.number()])).min(1)
            })
          )
          .optional(),
        timeoutSeconds: z.number().int().min(1).max(600).optional()
      }
    },
    async (input) => {
      const hasProjectInput = Boolean(input.projectPath || input.projectDir || input.projectName);
      const project = hasProjectInput ? await resolveProject(input) : null;
      const baseDir = project?.projectDir || DEFAULT_WORKSPACE_ROOT;
      const outputName = input.outputFile || `${project?.revision || project?.projectName || "stimulus"}.vwf`;
      const outputPath = resolveUserPath(outputName, baseDir);
      const attachToProject = boolDefault(input.attachToProject, Boolean(project));

      const generated = buildVwfContent(input);
      await fsp.mkdir(path.dirname(outputPath), { recursive: true });
      await fsp.writeFile(outputPath, generated.content, "utf8");

      let attachResult = null;
      if (attachToProject) {
        if (!project) {
          throw new Error("attachToProject requires projectPath, projectDir, or projectName.");
        }

        const root = normalizeQuartusRoot(input.installRoot);
        const use64 = boolDefault(input.use64bit, true);
        const qsfRelative = path.relative(project.projectDir, outputPath);
        const qsfPath = qsfRelative.startsWith("..") || path.isAbsolute(qsfRelative)
          ? toTclPath(outputPath)
          : toTclPath(qsfRelative);
        const script = [
          `cd ${tclQuote(toTclPath(project.projectDir))}`,
          `project_open ${tclQuote(project.projectName)} -revision ${tclQuote(project.revision)}`,
          "remove_all_global_assignments -name VECTOR_WAVEFORM_FILE",
          "remove_all_global_assignments -name VECTOR_INPUT_SOURCE",
          `set_global_assignment -name VECTOR_WAVEFORM_FILE ${tclQuote(qsfPath)}`,
          `set_global_assignment -name VECTOR_INPUT_SOURCE ${tclQuote(qsfPath)}`,
          "project_close"
        ].join("\n");
        const scriptPath = await writeTempScript("quartus91-mcp-vwf-attach-", `${script}\n`);
        const sh = findExecutable(root, "quartus_sh", use64);
        attachResult = await runCommand(sh, ["-t", scriptPath], {
          cwd: project.projectDir,
          env: buildQuartusEnv(root, use64),
          timeoutSeconds: input.timeoutSeconds || 120,
          maxOutputBytes: 512 * 1024
        });
      }

      const preview = trimLongText(generated.content, 12000);
      const structured = {
        ok: !attachResult || attachResult.ok,
        outputPath,
        outputFile: path.basename(outputPath),
        project,
        attachedToProject: Boolean(attachResult?.ok),
        attachResult,
        simulationTime: generated.simulationTime,
        timeUnit: generated.timeUnit,
        signals: generated.signals,
        transitionCount: generated.transitionCount,
        warnings: generated.warnings,
        preview: preview.text,
        previewTruncated: preview.truncated
      };

      return asTextResult(
        structured.ok
          ? `Generated VWF stimulus file ${path.basename(outputPath)}.`
          : `Generated VWF stimulus file ${path.basename(outputPath)}, but project attachment failed.`,
        structured,
        { isError: !structured.ok }
      );
    }
  );

  server.registerTool(
    "quartus_simulate_vwf",
    {
      title: "Simulate with VWF",
      description:
        "Run Quartus II simulation using a .vwf/.cvwf/.vec/.tbl/.scf/.vcd vector source. For functional simulation, it can first generate the functional simulation netlist with quartus_map.",
      inputSchema: {
        ...installInputShape(),
        ...projectInputShape,
        vwfFile: z
          .string()
          .optional()
          .describe("Vector source file. Defaults to VECTOR_INPUT_SOURCE or VECTOR_WAVEFORM_FILE from the QSF."),
        mode: z
          .enum(["functional", "timing", "timing_using_fast_timing_model"])
          .optional()
          .describe("Simulation mode. Defaults to functional."),
        generateFunctionalNetlist: z
          .boolean()
          .optional()
          .describe("Run quartus_map --generate_functional_sim_netlist before functional simulation. Defaults to true for functional mode."),
        checkOutputs: z.boolean().optional().describe("Pass --check_outputs=on/off."),
        overwriteWaveform: z.boolean().optional().describe("Pass --overwrite_waveform=on/off. Defaults to true."),
        resultsFormat: z.enum(["VWF", "CVWF", "VCD"]).optional().describe("Simulation results format."),
        simArgs: z.array(z.string()).optional().describe("Extra arguments appended to quartus_sim."),
        timeoutSeconds: z.number().int().min(1).max(24 * 60 * 60).optional(),
        maxOutputBytes: z.number().int().min(4096).max(10 * 1024 * 1024).optional(),
        dryRun: z.boolean().optional()
      }
    },
    async (input) => {
      const root = normalizeQuartusRoot(input.installRoot);
      const use64 = boolDefault(input.use64bit, true);
      const project = await resolveProject(input);
      const mode = input.mode || "functional";
      const generateFunctionalNetlist = boolDefault(input.generateFunctionalNetlist, mode === "functional");
      const mapExe = findExecutable(root, "quartus_map", use64);
      const simExe = findExecutable(root, "quartus_sim", use64);
      const vectorSource = input.vwfFile || (await findProjectVectorSource(project));

      if (!vectorSource) {
        throw new Error("No vector source provided and no VECTOR_INPUT_SOURCE/VECTOR_WAVEFORM_FILE assignment found in the QSF.");
      }

      const vectorPath = resolveUserPath(vectorSource, project.projectDir);
      const vectorArg = path.relative(project.projectDir, vectorPath);
      const vectorSourceArg = vectorArg.startsWith("..") || path.isAbsolute(vectorArg) ? vectorPath : vectorArg;

      const commands = [];
      if (generateFunctionalNetlist) {
        commands.push({
          label: "generate_functional_sim_netlist",
          executable: mapExe,
          args: [project.projectName, "-c", project.revision, "--generate_functional_sim_netlist"]
        });
      }

      const simArgs = [
        project.projectName,
        "-c",
        project.revision,
        `--mode=${mode}`,
        `--vector_source=${vectorSourceArg}`,
        `--overwrite_waveform=${boolDefault(input.overwriteWaveform, true) ? "on" : "off"}`
      ];

      if (typeof input.checkOutputs === "boolean") {
        simArgs.push(`--check_outputs=${input.checkOutputs ? "on" : "off"}`);
      }
      if (input.resultsFormat) {
        simArgs.push(`--simulation_results_format=${input.resultsFormat}`);
      }
      simArgs.push(...(input.simArgs || []));

      commands.push({
        label: "simulate",
        executable: simExe,
        args: simArgs
      });

      if (input.dryRun) {
        return asTextResult("Dry run only; VWF simulation was not started.", {
          dryRun: true,
          cwd: project.projectDir,
          project,
          vectorSource: vectorSourceArg,
          commands: commands.map((command) => ({
            label: command.label,
            command: displayCommand(command.executable, command.args)
          }))
        });
      }

      const results = [];
      let ok = true;
      for (const command of commands) {
        const commandResult = await runCommand(command.executable, command.args, {
          cwd: project.projectDir,
          env: buildQuartusEnv(root, use64),
          timeoutSeconds: input.timeoutSeconds || 1800,
          maxOutputBytes: input.maxOutputBytes || 1024 * 1024
        });
        const summary = await collectRunSummary(project.projectDir, project.revision, commandResult);
        summary.label = command.label;
        results.push(summary);
        if (!commandResult.ok) {
          ok = false;
          break;
        }
      }

      const structured = {
        ok,
        project,
        mode,
        vectorSource: vectorSourceArg,
        results,
        finalReports: await listReportFiles(project.projectDir)
      };

      return asTextResult(
        ok ? "Quartus VWF simulation completed." : "Quartus VWF simulation failed or timed out.",
        structured,
        { isError: !ok }
      );
    }
  );

  server.registerTool(
    "quartus_read_report",
    {
      title: "Read Quartus report",
      description: "Read and summarize a Quartus report/summary file from a project directory.",
      inputSchema: {
        ...projectInputShape,
        file: z.string().optional().describe("Specific report file path. Relative paths are resolved from the project directory."),
        kind: z
          .enum(["latest", "flow", "map", "fit", "asm", "sta", "tan", "eda", "sim", "pow"])
          .optional()
          .describe("Report kind to pick when file is omitted. Defaults to latest."),
        maxChars: z.number().int().min(1024).max(2 * 1024 * 1024).optional().describe("Maximum report text to return.")
      }
    },
    async (input) => {
      const project = await resolveProject(input);
      const maxChars = input.maxChars || 80 * 1024;
      let reportPath;
      let selectedReport = null;

      if (input.file) {
        reportPath = resolveUserPath(input.file, project.projectDir);
      } else {
        const reports = await listReportFiles(project.projectDir);
        selectedReport = pickReportFile(reports, input.kind || "latest", project.revision);
        if (!selectedReport) {
          throw new Error(`No report files found in ${project.projectDir}`);
        }
        reportPath = selectedReport.path;
      }

      const fullText = await readTextFile(reportPath);
      const trimmed = trimLongText(fullText, maxChars);
      const structured = {
        project,
        reportPath,
        reportName: path.basename(reportPath),
        selectedReport,
        sizeChars: fullText.length,
        truncated: trimmed.truncated,
        messages: parseQuartusMessages(fullText),
        metrics: extractReportMetrics(fullText),
        text: trimmed.text
      };
      return asTextResult(`Read report ${path.basename(reportPath)}.`, structured);
    }
  );

  server.registerTool(
    "quartus_list_hardware",
    {
      title: "List JTAG hardware",
      description: "List available Quartus programming hardware and JTAG chains using quartus_pgm and jtagconfig.",
      inputSchema: {
        ...installInputShape(),
        timeoutSeconds: z.number().int().min(1).max(120).optional()
      }
    },
    async ({ installRoot, use64bit, timeoutSeconds }) => {
      const root = normalizeQuartusRoot(installRoot);
      const use64 = boolDefault(use64bit, true);
      const env = buildQuartusEnv(root, use64);
      const pgm = findExecutable(root, "quartus_pgm", use64);
      const jtagconfig = findExecutable(root, "jtagconfig", use64);

      const [pgmList, jtagEnum] = await Promise.all([
        runCommand(pgm, ["-l"], {
          cwd: DEFAULT_WORKSPACE_ROOT,
          env,
          timeoutSeconds: timeoutSeconds || 30,
          maxOutputBytes: 256 * 1024
        }),
        runCommand(jtagconfig, ["--enum"], {
          cwd: DEFAULT_WORKSPACE_ROOT,
          env,
          timeoutSeconds: timeoutSeconds || 30,
          maxOutputBytes: 256 * 1024
        })
      ]);

      const structured = {
        ok: pgmList.ok && jtagEnum.ok,
        quartusPgm: pgmList,
        jtagconfig: jtagEnum
      };
      return asTextResult("JTAG hardware scan finished.", structured, { isError: !structured.ok });
    }
  );

  server.registerTool(
    "quartus_program_device",
    {
      title: "Program device",
      description: "Program a device through quartus_pgm using a CDF file or explicit programming operations.",
      inputSchema: {
        ...installInputShape(),
        workingDir: z.string().optional().describe("Working directory. Relative paths are resolved from the workspace root."),
        cable: z.string().describe("Cable name from quartus_pgm -l, for example 'USB-Blaster [USB-0]'."),
        cdfFile: z.string().optional().describe("CDF file to pass to quartus_pgm."),
        mode: z.string().optional().describe("Programming mode such as JTAG. Defaults to JTAG."),
        operations: z
          .array(z.string())
          .optional()
          .describe("Programming operations such as 'p;output_files/top.sof'. Ignored when cdfFile is set."),
        timeoutSeconds: z.number().int().min(1).max(24 * 60 * 60).optional(),
        maxOutputBytes: z.number().int().min(4096).max(10 * 1024 * 1024).optional(),
        dryRun: z.boolean().optional()
      }
    },
    async (input) => {
      if (!input.cdfFile && (!input.operations || input.operations.length === 0)) {
        throw new Error("Pass cdfFile or at least one programming operation.");
      }

      const root = normalizeQuartusRoot(input.installRoot);
      const use64 = boolDefault(input.use64bit, true);
      const cwd = resolveUserPath(input.workingDir || DEFAULT_WORKSPACE_ROOT);
      const pgm = findExecutable(root, "quartus_pgm", use64);
      const args = ["-c", input.cable];

      if (input.cdfFile) {
        args.push(resolveUserPath(input.cdfFile, cwd));
      } else {
        args.push("-m", input.mode || "JTAG");
        for (const operation of input.operations || []) {
          args.push("-o", operation);
        }
      }

      if (input.dryRun) {
        return asTextResult("Dry run only; programming was not started.", {
          dryRun: true,
          command: displayCommand(pgm, args),
          cwd
        });
      }

      const commandResult = await runCommand(pgm, args, {
        cwd,
        env: buildQuartusEnv(root, use64),
        timeoutSeconds: input.timeoutSeconds || 600,
        maxOutputBytes: input.maxOutputBytes || 1024 * 1024
      });
      const structured = {
        ok: commandResult.ok,
        command: commandResult.command,
        cwd,
        exitCode: commandResult.exitCode,
        timedOut: commandResult.timedOut,
        durationMs: commandResult.durationMs,
        messages: parseQuartusMessages(`${commandResult.stdout}\n${commandResult.stderr}`),
        stdout: commandResult.stdout,
        stderr: commandResult.stderr
      };
      return asTextResult(
        commandResult.ok ? "Programming command completed." : "Programming command failed or timed out.",
        structured,
        { isError: !commandResult.ok }
      );
    }
  );

  server.registerTool(
    "quartus_open_gui",
    {
      title: "Open Quartus GUI",
      description: "Launch the Quartus GUI, optionally opening a project. This starts a detached visible process.",
      inputSchema: {
        ...installInputShape(),
        ...projectInputShape
      }
    },
    async (input) => {
      const root = normalizeQuartusRoot(input.installRoot);
      const use64 = boolDefault(input.use64bit, true);
      const quartus = findExecutable(root, "quartus", use64);
      let cwd = DEFAULT_WORKSPACE_ROOT;
      const args = [];
      let project = null;

      if (input.projectPath || input.projectDir || input.projectName) {
        project = await resolveProject(input);
        cwd = project.projectDir;
        args.push(project.projectName);
      }

      const child = spawn(quartus, args, {
        cwd,
        env: buildQuartusEnv(root, use64),
        detached: true,
        stdio: "ignore",
        shell: false,
        windowsHide: false
      });
      child.unref();

      const structured = {
        pid: child.pid,
        command: displayCommand(quartus, args),
        cwd,
        project
      };
      return asTextResult("Quartus GUI launch requested.", structured);
    }
  );
}

const server = new McpServer(
  {
    name: "quartus91-mcp",
    version: SERVER_VERSION
  },
  {
    instructions:
      "Use these tools to control a local Quartus II 9.1 installation: inspect/create projects, run flows/stages/Tcl, read reports, list JTAG hardware, program devices, or launch the GUI."
  }
);

registerTools(server);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`quartus91-mcp ${SERVER_VERSION} running on stdio`);
