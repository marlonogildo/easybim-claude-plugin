#!/usr/bin/env node
/**
 * easyBIM Revit MCP Bridge
 *
 * Translates MCP JSON-RPC over stdio (Codex/other MCP clients) to the
 * local WebSocket hosted by EasyBIM.Cora.RevitBridge inside Revit.
 *
 * Runtime: Node.js 22+ (uses the built-in WebSocket client; no npm packages).
 */

'use strict';

const crypto = require('crypto');
const { EventEmitter } = require('node:events');
const net = require('node:net');
const { StringDecoder } = require('node:string_decoder');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const CSHARP_FALLBACK_GUIDANCE = "Use a registered MCP tool when it fully covers the requested operation; use execute_csharp when no tool exists or the available tool is insufficient, and when the user explicitly requests code. Do not stop merely because a dedicated tool is missing. Never use C# to bypass validation or permission errors. ";
const SERVER_INSTRUCTIONS = "Required for every Revit task: before reading or changing the model, call get_guide for the relevant topic and use the live tools/list catalog. Read the relevant topic once per task; do not repeat guide calls for every step. If the guide tool is unavailable, use tools/list and continue with the best supported workflow. Prefer a dedicated tool when it fully covers the operation; compose/batch when useful. If no tool covers the need or the tool is insufficient, use execute_csharp rather than stopping; explicit C# requests also use it. Never use C# to bypass validation or permission errors. Preserve tool dry-run defaults (execute_csharp dry_run=true only compiles). The separate set_mcp_usage_mode call is optional diagnostics, not a prerequisite. After a timeout inspect job or model state before retrying.";

const BRIDGE_VERSION = '0.3.0';
const DIAGNOSTICS_TOOL = {
  name: 'get_mcp_diagnostics',
  description: 'Inspect the active Revit connection and live tool catalog. Returns build, catalog fingerprint and optional manifests. Requires an active licensed Revit MCP session.',
  inputSchema: { type: 'object', properties: { include_manifests: { type: 'boolean' } }, additionalProperties: false }
};
const JOB_SUBMIT_TOOL = {
  name: 'jobs.submit',
  description: 'Queues one registered Revit capability by name. Legacy jobs.submit:<tool> aliases remain callable and can be advertised by setting REVIT_MCP_EXPAND_JOB_ALIASES=1.',
  inputSchema: {
    type: 'object',
    properties: {
      tool: { type: 'string', minLength: 1 },
      arguments: { type: 'object', default: {} }
    },
    required: ['tool'],
    additionalProperties: false
  }
};
const EXPAND_JOB_ALIASES = process.env.REVIT_MCP_EXPAND_JOB_ALIASES === '1';

// Claude plugin profile. The packaged .claude-plugin/plugin.json sets EASYBIM_MCP_PROFILE=claude-plugin
// ('mcpb' is kept as an alias for packages built before the rename).
// It keeps the same transport and tools, but uses client-safe tool names, neutral descriptions
// and keeps execute_csharp off unless the user enables it in the plugin settings.
// Claude Code passes the plugin's allow_csharp option as CLAUDE_PLUGIN_OPTION_ALLOW_CSHARP; its presence selects the profile.
const CLAUDE_PLUGIN_PROFILE = ['claude-plugin', 'mcpb'].includes(process.env.EASYBIM_MCP_PROFILE) ||
  process.env.CLAUDE_PLUGIN_OPTION_ALLOW_CSHARP !== undefined;
const ALLOW_CSHARP = !CLAUDE_PLUGIN_PROFILE || ['1', 'true'].includes(String(
  process.env.CLAUDE_PLUGIN_OPTION_ALLOW_CSHARP ?? process.env.EASYBIM_MCP_ALLOW_CSHARP ?? '').toLowerCase());
const CSHARP_TOOL = 'execute_csharp';
// Generic dispatchers accept any capability name, read or write. The Claude plugin profile hides them
// so every Revit capability is exposed as its own tool with its own read/write annotation.
function isGenericDispatcher(toolName) {
  return toolName === 'jobs.submit' || toolName === 'submit_mcp_job' || String(toolName).startsWith('jobs.submit:');
}
const PLUGIN_SERVER_INSTRUCTIONS = "easyBIM connects Claude to Revit sessions running the easyBIM plugin. get_guide returns easyBIM operational guides by topic, and the tool list reflects the capabilities of the open Revit session. Prefer a dedicated tool when it fully covers the operation. Write tools keep their dry-run defaults where supported. After a timeout, check the job or model state before retrying.";
const PLUGIN_GUIDE_DESCRIPTION = 'Returns an easyBIM operational guide for Revit by topic or section. Without a topic it returns the guide index.';
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const READ_ONLY_ACCESS_LEVELS = new Set(['read', 'validate']);
// Access level of the tools implemented by this bridge (Revit tools carry access_level in their manifest).
const BRIDGE_TOOL_ACCESS = new Map(Object.entries({
  get_mcp_diagnostics: 'read', submit_mcp_job: 'write_safe', get_guide: 'read', get_token_usage: 'read',
  set_mcp_usage_mode: 'read', get_mcp_context: 'read', 'jobs.submit': 'write_safe', 'jobs.list': 'read',
  'jobs.get_status': 'read', 'jobs.get_result': 'read', 'jobs.cancel': 'write_safe', list_sessions: 'read',
  get_session_info: 'read', select_session: 'read', get_session_health: 'read'
}));
// Seeded with the bridge tools so calls work before the first tools/list of a restarted client.
const advertisedNameMap = new Map([...BRIDGE_TOOL_ACCESS.keys()]
  .filter(name => /[^A-Za-z0-9_-]/.test(name)).map(name => [name.replace(/[^A-Za-z0-9_-]/g, '_'), name]));


const SESSION_FILE = process.env.REVIT_MCP_SESSION_FILE || defaultMcpPath('sessions.json');
const TOKEN_FILE = process.env.REVIT_MCP_TOKEN_FILE || defaultMcpPath('token.txt');
const SESSION_DIRECTORY = process.env.REVIT_MCP_SESSION_DIRECTORY ||
  path.join(process.env.LOCALAPPDATA || path.dirname(SESSION_FILE), 'easyBIM', 'Revit', 'MCP', 'sessions');
const PREVIOUS_GENERATED_CONFIG = process.env.REVIT_MCP_HOST === '127.0.0.1' &&
  Boolean(process.env.REVIT_MCP_SESSION_FILE && process.env.REVIT_MCP_TOKEN_FILE) &&
  path.resolve(SESSION_FILE).toLowerCase() === path.resolve(defaultMcpPath('sessions.json')).toLowerCase() &&
  path.resolve(TOKEN_FILE).toLowerCase() === path.resolve(defaultMcpPath('token.txt')).toLowerCase();
const LEGACY_OVERRIDE = process.env.REVIT_MCP_LEGACY_ENDPOINT === '1' || Boolean(
  process.env.REVIT_MCP_TOKEN || (!PREVIOUS_GENERATED_CONFIG && (process.env.REVIT_MCP_HOST || process.env.REVIT_MCP_PORT)));
const CONNECT_TIMEOUT_MS = parseInt(process.env.REVIT_MCP_CONNECT_TIMEOUT_MS || '8000', 10);
const CALL_TIMEOUT_MS = parseInt(process.env.REVIT_MCP_CALL_TIMEOUT_MS || '15000', 10);
const connections = new Map();
const jobSessions = new Map();
let selectedSession;
let implicitSession;
let managedSessionsSeen = false;
let legacyConnection;
let legacyUsed = false;

function bridgeLog(message) {
  process.stderr.write('[easybim-bridge] ' + message + '\n');
}

function defaultMcpPath(fileName) {
  return path.join(process.env.APPDATA || process.cwd(), 'easyBIM', 'MCP', fileName);
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch { return null; }
}

function readToken(file) {
  try { return fs.readFileSync(file, 'utf8').trim(); }
  catch { return ''; }
}

function liveProcess(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

function registeredSessions() {
  if (LEGACY_OVERRIDE) return [];
  let names;
  try { names = fs.readdirSync(SESSION_DIRECTORY); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    names = [];
  }
  const sessions = [];
  for (const name of names) {
    if (!/^[a-f0-9]{32}\.json$/.test(name)) continue;
    const id = name.slice(0, -5);
    const record = readJson(path.join(SESSION_DIRECTORY, name));
    if (record?.session_id !== id || record.protocol !== 'pipe-jsonl-v1' ||
        record.status !== 'running' || record.pipe_name !== 'easybim-revit-' + id ||
        !liveProcess(record.process_id) || !Number.isFinite(Date.parse(record.process_started_at))) continue;
    const token = readToken(path.join(SESSION_DIRECTORY, id + '.token'));
    if (!/^[A-Za-z0-9+/]{43}=$/.test(token)) continue;
    const { process_id, revit_version, process_started_at, started_at, document_title, pipe_name, port, protocol, status } = record;
    sessions.push({ info: { session_id: id, process_id, revit_version, process_started_at,
      started_at, document_title, pipe_name, port, protocol, status }, token });
  }
  const active = new Set(sessions.map(session => session.info.session_id));
  for (const [id, connection] of connections) {
    if (!active.has(id)) {
      connection.close();
      connections.delete(id);
    }
  }
  if (sessions.length) managedSessionsSeen = true;
  return sessions;
}

function getConnection({ info, token }) {
  const id = info.session_id;
  if (!connections.has(id)) connections.set(id, new RevitConnection({ ...info, token }));
  return connections.get(id);
}

function getLegacyConnection() {
  if (!legacyConnection || (!legacyUsed && !legacyConnection.isOpen() && !legacyConnection.connectingPromise)) {
    const record = readJson(SESSION_FILE);
    const running = record?.status === 'running';
    legacyConnection = new RevitConnection({
      host: process.env.REVIT_MCP_HOST || (running && record.host) || '127.0.0.1',
      port: Number((LEGACY_OVERRIDE && process.env.REVIT_MCP_PORT) ||
        (running && record.port) || process.env.REVIT_MCP_PORT || 14241),
      token: process.env.REVIT_MCP_TOKEN || readToken(TOKEN_FILE)
    });
  }
  return legacyConnection;
}

class RoutingError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function resolveConnection(sessionId) {
  const sessions = registeredSessions();
  if (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId)) {
    throw new RoutingError('invalid_session_id', 'Supply a session_id returned by list_sessions.');
  }
  const target = sessionId ?? selectedSession;
  if (target !== undefined) {
    const match = sessions.find(session => session.info.session_id === target);
    if (!match) throw new RoutingError('session_unavailable', 'The requested Revit session is unavailable.');
    return getConnection(match);
  }
  if (sessions.length > 1) {
    throw new RoutingError('ambiguous_session', 'Multiple Revit sessions are available. Call list_sessions and supply session_id or select_session.');
  }
  if (sessions.length === 1) {
    const legacy = readJson(SESSION_FILE);
    if (legacy?.status === 'running' && liveProcess(legacy.process_id) &&
        legacy.process_id !== sessions[0].info.process_id) {
      throw new RoutingError('ambiguous_session', 'An older Revit endpoint is also registered. Choose the target with list_sessions or a legacy endpoint override.');
    }
    const id = sessions[0].info.session_id;
    if (legacyUsed || (implicitSession && implicitSession !== id)) {
      throw new RoutingError('session_changed', 'The previous Revit session changed. Choose a session with list_sessions.');
    }
    return getConnection(sessions[0]);
  }
  if (!managedSessionsSeen) return getLegacyConnection();
  throw new RoutingError('session_unavailable', 'No registered Revit session is available.');
}

const SESSION_TOOL_NAMES = ['list_sessions', 'get_session_info', 'select_session', 'get_session_health'];
const SESSION_TOOLS = SESSION_TOOL_NAMES.map((name, index) => withAnnotations({
  name,
  description: [
    'Discover local Revit processes and verify their identities.',
    'Read the Revit connection details and live tool catalog for a session.',
    'Set the default Revit session for this MCP client connection.',
    'Check the authenticated transport for a specific Revit session.'
  ][index],
  inputSchema: {
    type: 'object',
    properties: index === 0 ? {} : { session_id: { type: 'string' } },
    required: index === 0 ? [] : ['session_id'],
    additionalProperties: false
  }
}, 'read'));

async function checkSession(connection, correlationId) {
  const identity = await connection.call('system.session_identity', {}, correlationId);
  if (identity !== connection.sessionId) {
    connections.delete(connection.sessionId);
    connection.close();
    throw new RoutingError('session_identity_mismatch', 'Revit returned a different session identity.');
  }
}

async function sessionTool(name, args, correlationId) {
  if (name === 'list_sessions') {
    const sessions = await Promise.all(registeredSessions().map(async session => {
      try {
        await checkSession(getConnection(session), correlationId);
        return { ...session.info, health: 'available' };
      } catch (error) {
        bridgeLog('Session ' + session.info.session_id + ' could not be verified: ' + error.message);
        return { ...session.info, health: 'unverified' };
      }
    }));
    return { sessions, selected_session_id: selectedSession ?? null,
      legacy_endpoint: !managedSessionsSeen && sessions.length === 0 };
  }
  if (typeof args.session_id !== 'string' || !args.session_id) {
    throw new RoutingError('invalid_session_id', 'Supply a session_id returned by list_sessions.');
  }
  const connection = resolveConnection(args.session_id);
  await checkSession(connection, correlationId);
  if (name === 'select_session') {
    selectedSession = connection.sessionId;
    send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    return { session_id: selectedSession };
  }
  if (name === 'get_session_health') return { session_id: connection.sessionId, health: 'available' };
  const info = registeredSessions().find(session => session.info.session_id === connection.sessionId)?.info;
  const { advertised, runtime } = await readLiveCatalog(correlationId, connection);
  return { ...info, health: 'available', tools: advertised, runtime };
}

function withSessionArgument(tool) {
  const expectedDocument = { type: 'string', description: 'Document ID from the target session. Required for targeted document writes.' };
  const field = { type: 'string', description: 'Target session_id from list_sessions.' };
  function extend(schema) {
    return {
      ...schema,
      ...(schema.type === 'object' || schema.properties
        ? { properties: { ...schema.properties, session_id: field, expected_document_id: expectedDocument } } : {}),
      ...(Array.isArray(schema.oneOf) ? { oneOf: schema.oneOf.map(extend) } : {})
    };
  }
  return { ...tool, inputSchema: extend(tool.inputSchema) };
}

class PipeSocket extends EventEmitter {
  constructor(name) {
    super();
    this.readyState = 0;
    this.stream = net.createConnection('\\\\.\\pipe\\' + name, () => {
      this.readyState = WebSocket.OPEN;
      this.emit('open');
    });
    const decoder = new StringDecoder('utf8');
    let input = '';
    this.stream.on('data', bytes => {
      input += decoder.write(bytes);
      for (let newline; (newline = input.indexOf('\n')) >= 0;) {
        if (newline > 64 * 1024 * 1024) return this.close();
        this.emit('message', { data: input.slice(0, newline) });
        input = input.slice(newline + 1);
      }
      if (input.length > 64 * 1024 * 1024) this.close();
    });
    this.stream.on('error', error => this.emit('error', error));
    this.stream.on('close', () => {
      this.readyState = 3;
      this.emit('close', { code: 1006 });
    });
  }

  addEventListener(type, callback) { this.on(type, callback); }
  send(payload) { this.stream.write(payload + '\n'); }
  close() { this.stream.destroy(); }
}

class RevitConnection {
  constructor({ host, port, token, session_id, pipe_name }) {
    Object.assign(this, { host, port, token, sessionId: session_id, pipeName: pipe_name,
      socket: null, connectingPromise: null });
    this.endpoint = pipe_name || `ws://${host}:${port}/`;
    this.pendingResponses = new Map();
    this.toolTimeouts = new Map();
  }

  isOpen() {
    return this.socket && this.socket.readyState === WebSocket.OPEN;
  }

  rejectPending(error) {
    for (const pending of this.pendingResponses.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pendingResponses.clear();
  }

  handleMessage(event) {
    let text;
    try {
      text = typeof event.data === 'string'
        ? event.data
        : Buffer.from(event.data).toString('utf8');
    } catch (err) {
      bridgeLog(`Failed to decode Revit response: ${err.message}`);
      return;
    }

    let response;
    try {
      response = JSON.parse(text);
    } catch (err) {
      bridgeLog(`Invalid JSON response from Revit: ${err.message}`);
      return;
    }

    let requestId = response.id;
    let pending = requestId ? this.pendingResponses.get(requestId) : null;

    // Compatibility with an older Revit bridge that does not echo request ids.
    if (!this.sessionId && !pending && !requestId && this.pendingResponses.size === 1) {
      const first = this.pendingResponses.entries().next().value;
      requestId = first[0];
      pending = first[1];
    }

    if (!pending) {
      bridgeLog(`WARNING: received an unmatched Revit response${requestId ? ` id=${requestId}` : ''}.`);
      return;
    }

    this.pendingResponses.delete(requestId);
    clearTimeout(pending.timer);

    if (response.success) {
      if (!this.sessionId) legacyUsed = true;
      pending.resolve(response.result || '');
    } else {
      pending.reject(new Error(response.error || 'Unknown Revit bridge error'));
    }
  }

  connect() {
    if (this.isOpen()) return Promise.resolve();
    if (this.connectingPromise) return this.connectingPromise;
    if (this.disposed) return Promise.reject(new Error('Revit session disconnected.'));


    this.connectingPromise = new Promise((resolve, reject) => {
      let candidate;
      let settled = false;

      const fail = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (this.socket === candidate) this.socket = null;
        reject(error);
      };

      const timeout = setTimeout(() => {
        try { candidate?.close(); } catch { }
        fail(new Error(`Timed out connecting to ${this.endpoint} after ${CONNECT_TIMEOUT_MS} ms`));
      }, CONNECT_TIMEOUT_MS);

      try {
        candidate = this.pipeName ? new PipeSocket(this.pipeName) : new WebSocket(this.endpoint);
      } catch (err) {
        fail(new Error(`Could not connect to ${this.endpoint}: ${err.message}`));
        return;
      }

      candidate.addEventListener('open', () => {
        if (settled || this.disposed) {
          candidate.close();
          fail(new Error('Revit session disconnected.'));
          return;
        }
        settled = true;
        clearTimeout(timeout);
        this.socket = candidate;
        bridgeLog(`Connected to Revit on ${this.endpoint}`);
        resolve();
      });

      candidate.addEventListener('message', event => {
        if (this.socket === candidate) this.handleMessage(event);
      });

      candidate.addEventListener('error', event => {
        if (!settled) {
          fail(new Error(`Unable to connect to easyBIM MCP at ${this.endpoint}` +
            (event.message ? ': ' + event.message : '')));
        } else {
          bridgeLog(`Connection error on ${this.endpoint}`);
        }
      });

      candidate.addEventListener('close', (event) => {
        if (this.socket === candidate) {
          this.socket = null;
          this.rejectPending(new Error('Revit closed the easyBIM MCP connection.'));
        }

        if (!settled) {
          fail(new Error(`easyBIM MCP WebSocket closed before the connection completed (code ${event.code}).`));
        }
      });
    });

    this.connectingPromise = this.connectingPromise.finally(() => {
      this.connectingPromise = null;
    });

    return this.connectingPromise;
  }

  async call(command, parameters, correlationId, routing) {
    await this.connect();

    if (!this.isOpen()) {
      throw new Error('easyBIM MCP is not connected to Revit. Start it at easyBIM > Cora > MCP.');
    }

    if (this.pendingResponses.size >= 32) throw new Error('Too many pending calls for this Revit session.');

    const requestId = crypto.randomUUID();
    const callTimeoutMs = process.env.REVIT_MCP_CALL_TIMEOUT_MS
      ? CALL_TIMEOUT_MS : Math.max(CALL_TIMEOUT_MS, this.toolTimeouts.get(command) || 0);
    const requestParameters = Object.assign({}, parameters || {});
    delete requestParameters._easybim_session;
    if (this.token) requestParameters.token = this.token;
    delete requestParameters._easybim_expected_document;
    delete requestParameters._easybim_require_document;
    if (this.sessionId) {
      requestParameters._easybim_session = this.sessionId;
      if (routing?.requireDocumentMatch) requestParameters._easybim_require_document = true;
      if (routing?.expectedDocumentId) requestParameters._easybim_expected_document = routing.expectedDocumentId;
    }

    const payload = JSON.stringify({
      id: requestId,
      correlation_id: correlationId || requestId,
      command,
      parameters: requestParameters
    });

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pendingResponses.get(requestId);
        if (!pending) return;

        this.pendingResponses.delete(requestId);
        pending.reject(new Error(`Timeout waiting for Revit command '${command}' after ${callTimeoutMs} ms (request ${requestId}, correlation ${correlationId || requestId}). Execution may still complete; inspect the model or job result before retrying.`));
      }, callTimeoutMs);

      this.pendingResponses.set(requestId, {
        resolve,
        reject,
        timer,
        command,
        correlationId: correlationId || requestId
      });

      try {
        this.socket.send(payload);
      } catch (err) {
        this.pendingResponses.delete(requestId);
        clearTimeout(timer);
        reject(new Error(`Failed to send '${command}' to Revit: ${err.message}`));
      }
    });
  }

  close() {
    this.disposed = true;
    this.rejectPending(new Error('Revit session disconnected.'));
    try { this.socket?.close(); } catch { }
  }
}

const GUIDE_HINTS = new Map(Object.entries({
  "create_sheets": "documentacao",
  "execute_csharp": "fluxo-de-sessao",
  "delete_elements": "erro-e-recuperacao",
  "get_coordinate_state": "vinculos-e-coordenadas",
  "search_appearance_assets": "materiais-e-aparencia",
  "generate_procedural_texture": "materiais-e-aparencia",
  "create_appearance_asset": "materiais-e-aparencia",
  "set_material_appearance": "materiais-e-aparencia",
  "create_materials": "materiais-e-aparencia",
  "duplicate_material": "materiais-e-aparencia",
  "test_family_flex": "familias"
}));

function toolTitle(name) {
  return name.split(/[._:]+/).filter(Boolean).map(word => word[0].toUpperCase() + word.slice(1)).join(' ');
}

// MCP tool annotations: exactly one safety hint per tool. Unknown access levels are treated as writes.
function withAnnotations(tool, accessLevel) {
  const level = accessLevel || BRIDGE_TOOL_ACCESS.get(tool.name);
  const hint = READ_ONLY_ACCESS_LEVELS.has(level) ? { readOnlyHint: true } : { destructiveHint: true };
  return { ...tool, annotations: { title: toolTitle(tool.name), ...hint } };
}

function isCSharpRequest(toolName, args) {
  return toolName === CSHARP_TOOL || toolName === 'jobs.submit:' + CSHARP_TOOL ||
    ((toolName === 'jobs.submit' || toolName === 'submit_mcp_job') && args && args.tool === CSHARP_TOOL);
}

function clientToolName(name) {
  return CLAUDE_PLUGIN_PROFILE ? name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) : name;
}

function fromClientToolName(name) {
  return advertisedNameMap.get(name) || name;
}

// Applies the client profile to an advertised catalog.
function presentTools(tools) {
  if (!CLAUDE_PLUGIN_PROFILE) return tools;
  return tools
    .filter(tool => !isGenericDispatcher(tool.name))
    .filter(tool => ALLOW_CSHARP || !isCSharpRequest(tool.name))
    .map(tool => {
      const name = clientToolName(tool.name);
      if (name !== tool.name) advertisedNameMap.set(name, tool.name);
      let description = tool.description || '';
      if (tool.name === 'get_guide') description = PLUGIN_GUIDE_DESCRIPTION;
      if (description.startsWith(CSHARP_FALLBACK_GUIDANCE)) description = description.slice(CSHARP_FALLBACK_GUIDANCE.length);
      return { ...tool, name, description };
    });
}

function normalizeToolForMcp(tool, guidesAvailable = false) {
  const topic = guidesAvailable ? GUIDE_HINTS.get(tool.name) : null;
  const description = tool.description || '';
  const fallback = tool.name === 'execute_csharp' && !description.startsWith(CSHARP_FALLBACK_GUIDANCE)
    ? CSHARP_FALLBACK_GUIDANCE : '';
  return withAnnotations({
    name: tool.name,
    description: fallback + description + (topic ? ' Guia: get_guide, tópico ' + topic + '.' : ''),
    inputSchema: normalizeInputSchemaForMcp(tool.inputSchema || tool.input_schema)
  }, tool.access_level);
}

function normalizeInputSchemaForMcp(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {}, required: [] };
  }

  const normalized = { ...schema };
  if (normalized.type === undefined && Array.isArray(normalized.oneOf) && normalized.oneOf.length > 0 &&
      normalized.oneOf.every(option => option && typeof option === 'object' && !Array.isArray(option) && option.type === 'object')) {
    normalized.type = 'object';
  }
  return normalized;
}

async function readLiveCatalog(correlationId, connection) {
  const raw = await connection.call('system.list_tools', {}, correlationId);
  const parsed = JSON.parse(raw);
  const tools = Array.isArray(parsed) ? parsed : parsed.tools;

  if (!Array.isArray(tools)) {
    throw new Error('Invalid system.list_tools response from Revit: expected an array or { tools: [...] }.');
  }

  const guidesAvailable = Boolean(parsed.runtime?.operational_guides_version);
  const normalized = tools.map(tool => normalizeToolForMcp(tool, guidesAvailable));
  normalized.push(DIAGNOSTICS_TOOL);
  if (guidesAvailable) {
    normalized.push(
      { name: 'submit_mcp_job', description: 'Submit a registered tool once per retained UUID key. Send document_id and revision from get_mcp_context. Recover via jobs.list, jobs.get_status or jobs.get_result. After a timeout, check state before retrying; retained keys are process-local.', inputSchema: { type: 'object', properties: { tool: { type: 'string' }, arguments: { type: 'object' }, idempotency_key: { type: 'string' }, document_id: { type: 'string' }, revision: { type: 'string' } }, required: ['tool', 'arguments', 'idempotency_key', 'document_id', 'revision'], additionalProperties: false } },
      { name: 'get_guide', description: 'Required before every Revit task: read the relevant easyBIM guide topic or section once, then use the live tools/list catalog. If no topic applies, read the index.', inputSchema: { type: 'object', properties: { topic: { type: 'string' }, section: { type: 'string' } }, additionalProperties: false } },
      { name: 'get_token_usage', description: 'Report automatically measured estimated Revit bridge traffic. Scope and estimation method are included.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
      { name: 'set_mcp_usage_mode', description: 'Optional diagnostic label for MCP usage monitoring. It does not gate tool calls and is not required for each task.', inputSchema: { type: 'object', properties: { mode: { type: 'string', enum: ['guided', 'conventional', 'unknown'] }, task_id: { type: 'string', minLength: 1, maxLength: 80 } }, required: ['mode', 'task_id'], additionalProperties: false } },
      { name: 'get_mcp_context', description: 'Read the active document identity and revision. Refresh cached IDs and readings when either changes.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }
    );
  }
  connection.toolTimeouts.clear();
  for (const tool of tools) {
    const seconds = Number(tool.timeout_seconds);
    if (Number.isFinite(seconds) && seconds > 0) connection.toolTimeouts.set(tool.name, seconds * 1000);
  }
  normalized.push(
    JOB_SUBMIT_TOOL,
    { name: 'jobs.list', description: 'Lists Revit-aware Cora jobs.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
    { name: 'jobs.get_status', description: 'Gets the current state of a Revit-aware Cora job.', inputSchema: { type: 'object', properties: { job_id: { type: 'string' } }, required: ['job_id'], additionalProperties: false } },
    { name: 'jobs.get_result', description: 'Gets the final result of a completed Revit-aware Cora job.', inputSchema: { type: 'object', properties: { job_id: { type: 'string' } }, required: ['job_id'], additionalProperties: false } },
    { name: 'jobs.cancel', description: 'Cancels a queued job. Requests made while running are recorded but do not interrupt an immediate capability.', inputSchema: { type: 'object', properties: { job_id: { type: 'string' } }, required: ['job_id'], additionalProperties: false } }
  );
  if (EXPAND_JOB_ALIASES) {
    for (const tool of tools) {
      if (tool.execution_mode === 'immediate' || tool.execution_mode === 'job') normalized.push(withAnnotations({
        name: 'jobs.submit:' + tool.name,
        description: 'Queues ' + tool.name + ' on the Revit thread. Cancellation is effective before execution starts. ' + normalizeToolForMcp(tool).description,
        inputSchema: normalizeInputSchemaForMcp(tool.inputSchema || tool.input_schema)
      }, tool.access_level));
    }
  }
  normalized.push(...SESSION_TOOLS);
  for (let index = 0; index < normalized.length; index++) {
    if (!normalized[index].annotations) normalized[index] = withAnnotations(normalized[index]);
  }
  normalized.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  bridgeLog(`tools/list served from live Revit catalog (${normalized.length} tools).`);
  return { advertised: presentTools(connection.sessionId ? normalized.map(tool => SESSION_TOOL_NAMES.includes(tool.name) ? tool : withSessionArgument(tool)) : normalized),
    manifests: tools, runtime: parsed.runtime || null };
}

function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalJson(value[key])]));
  }
  return value;
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function okResult(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function errorResult(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function mcpCorrelationId(id, method) {
  return `mcp:${method}:${id === undefined || id === null ? crypto.randomUUID() : id}`;
}

async function handleRequest(message) {
  const { id, method, params } = message;

  if (method === 'initialize') {
    const requestedVersion = params && params.protocolVersion;
    okResult(id, {
      protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion) ? requestedVersion : '2024-11-05',
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: 'easybim-revit', version: BRIDGE_VERSION },
      instructions: (CLAUDE_PLUGIN_PROFILE ? PLUGIN_SERVER_INSTRUCTIONS : SERVER_INSTRUCTIONS) + ' Use list_sessions to discover Revit processes. Supply session_id or use select_session before operating when several are open.'
    });
    return;
  }

  if (method === 'ping') {
    okResult(id, {});
    return;
  }

  if (method === 'tools/list') {
    try {
      const connection = resolveConnection();
      const { advertised: tools } = await readLiveCatalog(mcpCorrelationId(id, method), connection);
      okResult(id, { tools });
    } catch (err) {
      bridgeLog(`tools/list failed: ${err.message}`);
      okResult(id, { tools: presentTools(SESSION_TOOLS) });
    }
    return;
  }

  if (method === 'tools/call') {
    const toolName = fromClientToolName(params && params.name);
    const input = (params && params.arguments) || {};

    try {
      const correlationId = mcpCorrelationId(id, method);
      if (SESSION_TOOL_NAMES.includes(toolName)) {
        const result = await sessionTool(toolName, input, correlationId);
        okResult(id, { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false });
        return;
      }
      if (typeof input !== 'object' || Array.isArray(input)) {
        throw new RoutingError('invalid_arguments', 'Tool arguments must be an object.');
      }
      const { session_id: explicitTarget, expected_document_id: expectedDocumentId, ...args } = input;
      if (CLAUDE_PLUGIN_PROFILE && isGenericDispatcher(toolName)) {
        throw new RoutingError('tool_not_available', 'Call the Revit tool directly by its own name; generic job submission is not available in the easyBIM plugin for Claude.');
      }
      if (!ALLOW_CSHARP && isCSharpRequest(toolName, args)) {
        throw new RoutingError('csharp_disabled', 'C# execution is turned off for the easyBIM plugin for Claude. Turn on "Allow C# execution" in the plugin settings in Claude to use execute_csharp.');
      }
      if (expectedDocumentId !== undefined && (typeof expectedDocumentId !== 'string' || !expectedDocumentId)) {
        throw new RoutingError('invalid_document_id', 'Supply an expected_document_id from the target Revit session.');
      }
      const knownJobSession = toolName?.startsWith('jobs.') && jobSessions.get(args.job_id);
      if (knownJobSession && explicitTarget !== undefined && explicitTarget !== knownJobSession) {
        throw new RoutingError('job_session_mismatch', 'This job belongs to a different Revit session.');
      }
      const connection = resolveConnection(explicitTarget === undefined ? (knownJobSession || undefined) : explicitTarget);
      if (connection.sessionId && explicitTarget === undefined && selectedSession === undefined && !knownJobSession) {
        implicitSession = connection.sessionId;
      }
      const callRevit = (command, arguments_) => connection.call(command, arguments_, correlationId, {
        requireDocumentMatch: expectedDocumentId !== undefined || explicitTarget !== undefined || selectedSession !== undefined,
        expectedDocumentId
      });
      let result;
      if (toolName === 'submit_mcp_job') {
        result = await callRevit('system.submit_idempotent_job', args, correlationId);
      } else if (toolName === JOB_SUBMIT_TOOL.name) {
        if (typeof args !== 'object' || Array.isArray(args) || typeof args.tool !== 'string' ||
            !args.tool.trim() || (args.arguments !== undefined &&
              (typeof args.arguments !== 'object' || Array.isArray(args.arguments)))) {
          result = JSON.stringify({ error_code: 'invalid_arguments', error: 'Supply tool as a nonblank string and optional arguments as an object.' });
        } else {
          result = await callRevit('jobs.submit:' + args.tool, args.arguments || {}, correlationId);
        }
      } else if (toolName === DIAGNOSTICS_TOOL.name) {
        if (typeof args !== 'object' || Array.isArray(args) ||
            Object.keys(args).some(key => key !== 'include_manifests') ||
            ('include_manifests' in args && typeof args.include_manifests !== 'boolean')) {
          result = JSON.stringify({ error_code: 'invalid_arguments', error: 'Supply only optional boolean include_manifests.' });
        } else {
          const { advertised, manifests, runtime } = await readLiveCatalog(correlationId, connection);
          const sortedManifests = manifests.slice().sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
          const snapshot = { schema_version: 1, advertised, manifests: sortedManifests };
          const sha256 = crypto.createHash('sha256').update(JSON.stringify(canonicalJson(snapshot))).digest('hex');
          result = JSON.stringify({
            bridge_version: BRIDGE_VERSION, catalog_source: 'live_revit_registry', runtime,
            advertised_count: advertised.length, capability_count: manifests.length,
            snapshot_schema_version: snapshot.schema_version, sha256,
            ...(args.include_manifests ? { snapshot } : {})
          });
        }
      } else if (toolName === 'set_mcp_usage_mode') {
        if (!args || typeof args !== 'object' || Array.isArray(args) ||
            !['guided', 'conventional', 'unknown'].includes(args.mode) ||
            typeof args.task_id !== 'string' || !args.task_id.trim() || args.task_id.length > 80) {
          result = JSON.stringify({ error_code: 'invalid_usage_mode', error: 'Informe mode e task_id.' });
        } else {
          result = await callRevit('set_mcp_usage_mode', args, correlationId);
        }
      } else {
        result = await callRevit(toolName, args, correlationId);
      }
      let isError = false;
      let content;
      try {
        const payload = JSON.parse(result);
        isError = !!payload && (payload.success === false || payload.error_code !== undefined || payload.error !== undefined);
        if (!isError && connection.sessionId && payload?.job?.job_id) {
          if (jobSessions.size >= 4096) jobSessions.delete(jobSessions.keys().next().value);
          jobSessions.set(payload.job.job_id, connection.sessionId);
          payload.session_id = connection.sessionId;
          result = JSON.stringify(payload);
        }
        const inlineImage = payload && payload._mcp_image;
        if (!isError && inlineImage && inlineImage.mimeType === 'image/png' && typeof inlineImage.data === 'string') {
          delete payload._mcp_image;
          content = [{ type: 'image', mimeType: inlineImage.mimeType, data: inlineImage.data },
            { type: 'text', text: JSON.stringify(payload) }];
        }
      } catch (_) { }
      okResult(id, { content: content || [{ type: 'text', text: result }], isError });
    } catch (err) {
      okResult(id, {
        content: [{
          type: 'text',
          text: err instanceof RoutingError
            ? JSON.stringify({ error_code: err.code, error: err.message })
            : `Error: ${err.message} ` + (CLAUDE_PLUGIN_PROFILE
              ? 'Open Revit with the easyBIM plugin and wait for it to load.'
              : 'In Revit, confirm easyBIM > Cora > MCP is active.')
        }],
        isError: true
      });
    }
    return;
  }

  // MCP notifications do not have an id and require no response.
  if (id === undefined || id === null) return;

  errorResult(id, -32601, `Method not found: ${method}`);
}

const rl = readline.createInterface({
  input: process.stdin,
  terminal: false
});

rl.on('line', (line) => {
  if (!line.trim()) return;

  try {
    const message = JSON.parse(line);
    handleRequest(message).catch((err) => {
      bridgeLog(`Unhandled request error: ${err.message}`);
      if (message.id !== undefined && message.id !== null) {
        errorResult(message.id, -32603, err.message);
      }
    });
  } catch (err) {
    bridgeLog(`Invalid JSON on stdin: ${err.message}`);
  }
});

rl.on('close', () => {
  legacyConnection?.close();
  for (const connection of connections.values()) connection.close();
  process.exit(0);
});
