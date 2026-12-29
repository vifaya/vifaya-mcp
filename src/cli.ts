#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import {
  type AgentInstallResult,
  defaultAgentWorkdir,
  getAgentStatus,
  installAgent,
  isSupportedVoiceRunnerForClient,
  runManagedAgent,
  stopAgent,
  uninstallAgent,
} from './agent-manager.js';
import { runBadgeCommand } from './badge-cli.js';
import {
  normalizeClientKey,
  normalizeEnv,
  profileNameFor,
} from './credentials-store.js';
import { VALID_DAEMON_RUNNERS, VifayaBotDaemon, type DaemonRunnerKind } from './daemon-runner.js';
import { DeviceRegistry } from './device-registry.js';
import { VifayaMcpServer } from './mcp-server.js';
import { connectFinish, connectStart } from './pairing-client.js';
import { VifayaRelayClient } from './relay-client.js';

function parseArgs(argv: string[]) {
  const positionals: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq >= 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        flags[a.slice(2)] = argv[++i];
      } else {
        flags[a.slice(2)] = 'true';
      }
    } else {
      positionals.push(a);
    }
  }
  const mode = positionals[0] || 'serve';
  const subcommand = positionals[1] || '';
  const extraPositionals = positionals.slice(2);
  return { mode, subcommand, extraPositionals, flags };
}

function printUsage(): void {
  process.stderr.write(
    [
      'Usage: vifaya-mcp <connect|mcp|badge|agent|print-config> [subcommand] [options]',
      '',
      'Commands:',
      '  connect start     Start local desktop approval handshake (prints 6-digit code & exits immediately)',
      '  connect finish    Complete approval, save credentials, and auto-install background voice agent if approved',
      '  mcp | serve       Run passive MCP JSON-RPC 2.0 server over stdio (for Codex, Claude Code, Gemini CLI, Cursor, and other MCP clients)',
      '  badge <cmd>       Immediate badge control CLI (list | status | show-text | show-image | notify | remind)',
      '  agent <cmd>       Manage background K1 voice agent (install | start | stop | status | uninstall | doctor | run)',
      '  print-config      Print secret-free MCP client JSON configuration using --profile',
      '',
      'Recommended Profile Mode (zero secrets in config or chat):',
      '  --profile    VIFAYA_PROFILE    Profile name in ~/.vifaya/credentials.json (e.g. production-codex, production-claude)',
      '  --env        (connect only)    production | staging | local (default: production; staging requires VIFAYA_STAGING_API_BASE)',
      '  --client     (connect only)    codex | claude | gemini | cursor | <custom>',
      '  --device                       Target badge alias (e.g. dev_1) or name (defaults to profile default badge)',
      '',
      'Badge CLI Examples (works immediately in setup chat before restarting MCP):',
      '  vifaya-mcp badge list --profile production-codex --json',
      '  vifaya-mcp badge show-text --profile production-codex --text "Focus Mode" --color "#ACFF00"',
      '  vifaya-mcp badge notify --profile production-codex --message "Build passed"',
      '  vifaya-mcp badge remind --profile production-codex --seconds 600 --label "Tea"',
      '',
      'Background Voice Agent Examples:',
      '  vifaya-mcp agent install --profile production-codex --runner codex',
      '  vifaya-mcp agent status --profile production-codex',
      '  vifaya-mcp agent stop --profile production-codex',
      '  vifaya-mcp agent uninstall --profile production-codex',
      '',
      'Token / Single-Device Mode (for headless or legacy integrations; do not mix with --profile):',
      '  --api-base   VIFAYA_API_BASE   (default: https://vifaya.app)',
      '  --device-id  VIFAYA_DEVICE_ID',
      '  --token      VIFAYA_TOKEN',
      '',
      'Additional Options:',
      '  --workspace-token  VIFAYA_WORKSPACE_TOKEN  (optional separate workspace-scoped token)',
      '  --label            VIFAYA_LABEL            (default: VIFAYA MCP)',
      '  --locale           VIFAYA_LOCALE           (default: zh-CN)',
      '  --runner           VIFAYA_RUNNER           (agent: codex | claude | gemini | demo | cmd)',
      '  --cmd              VIFAYA_BOT_CMD          (agent --runner cmd shell command)',
      '  --workdir          VIFAYA_WORKDIR          (agent working directory; defaults to ~/.vifaya/workspaces/<profile>)',
      '  --sandbox          VIFAYA_CODEX_SANDBOX    (read-only | workspace-write, default: read-only)',
      '  --codex-project    VIFAYA_CODEX_PROJECT    (optional ChatGPT/Codex desktop project name for sidebar grouping)',
      '  --codex-model      VIFAYA_CODEX_MODEL      (optional Codex model name)',
      '  --claude-model     VIFAYA_CLAUDE_MODEL     (optional Claude model name)',
      '  --gemini-model     VIFAYA_GEMINI_MODEL     (optional Gemini CLI model name)',
      '',
    ].join('\n')
  );
}

function isPackagedNpmCli(cliPath: string): boolean {
  return cliPath.includes('/node_modules/') || cliPath.includes('\\node_modules\\');
}

function buildCliInvocation(cliPath: string): string {
  return isPackagedNpmCli(cliPath)
    ? 'npx -y @vifaya/mcp-server'
    : `node ${JSON.stringify(cliPath)}`;
}

function buildRegistrationHint(cliPath: string, profileName: string, client: string): string {
  const runner = buildCliInvocation(cliPath);
  switch (client) {
    case 'codex':
      return `codex mcp add vifaya -- ${runner} mcp --profile ${profileName}`;
    case 'claude':
      return `claude mcp add vifaya -- ${runner} mcp --profile ${profileName}`;
    case 'gemini':
      return `gemini mcp add vifaya ${runner} mcp --profile ${profileName}`;
    default:
      return `${runner} mcp --profile ${profileName}`;
  }
}

async function handleConnect(
  subcommand: string,
  flags: Record<string, string>
): Promise<void> {
  const cliPath = fileURLToPath(new URL('./cli.js', import.meta.url));
  const storeDir = flags['store-dir'];
  const portOverride = flags.port ? Number(flags.port) : undefined;
  if (portOverride !== undefined && (!Number.isInteger(portOverride) || portOverride < 1 || portOverride > 65535)) {
    process.stderr.write('Error: invalid --port value.\n');
    process.exitCode = 1;
    return;
  }

  if (subcommand === 'start') {
    const env = flags.env || 'production';
    const client = flags.client;
    if (!client) {
      process.stderr.write('Error: --client is required (e.g. --client codex | claude | gemini | cursor).\n');
      process.exitCode = 1;
      return;
    }
    const res = await connectStart({
      env,
      client,
      clientName: flags['client-name'],
      storeDir,
      portOverride,
    });
    const code = res.confirmCode;
    if (flags.json === 'true') {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      process.stdout.write(
        [
          `Pairing request sent to VIFAYA Desktop (${res.env}) for "${res.deviceName}".`,
          `Confirmation code: ${code}`,
          `Profile: ${res.profileName}`,
          `Approve within ${res.expiresInSec}s, then run connect finish within ${res.ackTtlSec}s of approval.`,
          '',
          'Next step:',
          `1. Verify code ${code} in the VIFAYA Desktop dialog and click "Allow Connection".`,
          `2. After approving, run: ${buildCliInvocation(cliPath)} connect finish --env ${res.env} --client ${res.client}`,
        ].join('\n') + '\n'
      );
    }
    return;
  }

  if (subcommand === 'finish') {
    const res = await connectFinish({
      env: flags.env,
      client: flags.client,
      storeDir,
      portOverride,
    });
    if (res.status === 'pending') {
      if (flags.json === 'true') {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        process.stdout.write(`${res.message}\n`);
      }
      process.exitCode = 2;
      return;
    }
    if (res.status !== 'connected') {
      if (flags.json === 'true') {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        process.stderr.write(`${res.message}\n`);
      }
      process.exitCode = 1;
      return;
    }

    // B1: If re-pairing revoked voice authorization on this profile/device, stop & remove any existing voice agent!
    if (res.voiceRevokedOnRepair) {
      await uninstallAgent({
        profileName: res.profileName,
        deviceSelector: res.alias,
        storeDir,
      }).catch(() => {});
    }

    // Automatically install & start background K1 voice agent when user approved bidirectional voice!
    let voiceAgentResult: AgentInstallResult | null = null;
    if (
      res.voiceAgentApproved &&
      res.voiceEnabled &&
      isSupportedVoiceRunnerForClient(res.client) &&
      flags['no-agent-install'] !== 'true'
    ) {
      try {
        voiceAgentResult = await installAgent({
          profileName: res.profileName,
          deviceSelector: res.alias,
          runner: res.client,
          workdir: flags.workdir,
          sandbox: flags.sandbox === 'workspace-write' ? 'workspace-write' : 'read-only',
          cliPath,
          storeDir,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        voiceAgentResult = {
          ok: false,
          status: 'manual_required',
          instanceId: '',
          label: '',
          profileName: res.profileName,
          device: res.alias,
          deviceName: res.deviceName,
          runner: res.client,
          runnerPath: null,
          workdir: defaultAgentWorkdir(res.profileName, storeDir),
          logPath: '',
          manualCommand: `${buildCliInvocation(cliPath)} agent install --profile ${res.profileName} --device ${res.alias} --runner ${res.client}`,
          message: `Background voice agent install skipped (${msg}).`,
        };
      }
    }

    if (flags.json === 'true') {
      process.stdout.write(
        `${JSON.stringify({ ...res, ...(voiceAgentResult ? { voiceAgent: voiceAgentResult } : {}) }, null, 2)}\n`
      );
      return;
    }

    const lines = [
      `Connected "${res.deviceName}" as ${res.alias} in profile ${res.profileName}${res.isDefault ? ' (default)' : ''}.`,
      `Credentials saved securely to ~/.vifaya/credentials.json (no secrets printed).`,
    ];
    if (!res.voiceEnabled && res.voiceOwnerProfile) {
      lines.push(
        `Note: Voice wake-up on this badge remains owned by profile ${res.voiceOwnerProfile}; this client has full screen/notification/reminder control.`
      );
    } else if (voiceAgentResult) {
      if (voiceAgentResult.ok) {
        const stateLabel = voiceAgentResult.status === 'running' ? 'READY' : 'INSTALLED (starting)';
        lines.push(`Voice Agent (Badge K1 -> ${res.client}): ${stateLabel} (${voiceAgentResult.label})`);
      } else {
        lines.push(`Voice Agent (Badge K1 -> ${res.client}): ${voiceAgentResult.message}`);
        if (voiceAgentResult.manualCommand) {
          lines.push(`  Run in Terminal to enable K1 voice: ${voiceAgentResult.manualCommand}`);
        }
      }
    } else if (!res.voiceAgentApproved) {
      lines.push(
        'Voice Agent (Badge K1 -> AI): Disabled during pairing (badge control from AI chat is ready).'
      );
    }
    lines.push('');
    lines.push('Register MCP server (zero secrets in config):');
    lines.push(`  ${buildRegistrationHint(cliPath, res.profileName, res.client)}`);
    lines.push('Control this badge immediately in this chat before restarting MCP:');
    lines.push(`  ${buildCliInvocation(cliPath)} badge show-text --profile ${res.profileName} --device ${res.alias} --text "Hello"`);
    process.stdout.write(`${lines.join('\n')}\n`);
    return;
  }

  process.stderr.write('Usage: vifaya-mcp connect <start|finish> --env <production|staging|local> --client <codex|claude|gemini|cursor>\n');
  process.exitCode = 1;
}

async function handleBadge(
  subcommand: string,
  extraPositionals: string[],
  flags: Record<string, string>
): Promise<void> {
  const res = await runBadgeCommand(subcommand, flags, extraPositionals);
  process.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
}

function resolveProfileFlagOrEnv(flags: Record<string, string>): string {
  const explicit = (flags.profile || process.env.VIFAYA_PROFILE || '').trim();
  if (explicit) return explicit;
  if (flags.env && flags.client) {
    return profileNameFor(normalizeEnv(flags.env), normalizeClientKey(flags.client));
  }
  return '';
}

async function handleAgent(
  subcommand: string,
  flags: Record<string, string>,
  cliPath: string
): Promise<void> {
  const sub = (subcommand || 'run').trim().toLowerCase();
  const profileName = resolveProfileFlagOrEnv(flags);
  const storeDir = flags['store-dir'];

  // Managed lifecycle subcommands require --profile
  if (['install', 'start', 'stop', 'status', 'uninstall', 'doctor'].includes(sub)) {
    if (!profileName) {
      process.stderr.write(
        `Error: --profile <env>-<client> is required for \`vifaya-mcp agent ${sub}\`.\n`
      );
      process.exitCode = 1;
      return;
    }

    if (sub === 'install' || sub === 'start') {
      const rawRunner = (flags.runner || process.env.VIFAYA_RUNNER || '').trim();
      if (rawRunner && !VALID_DAEMON_RUNNERS.includes(rawRunner as DaemonRunnerKind)) {
        process.stderr.write(
          `Error: unknown --runner "${rawRunner}". Expected one of: ${VALID_DAEMON_RUNNERS.join(', ')}.\n`
        );
        process.exitCode = 1;
        return;
      }
      const effectiveRunner = rawRunner ? (rawRunner as DaemonRunnerKind) : undefined;
      const res = await installAgent({
        profileName,
        deviceSelector: flags.device,
        runner: effectiveRunner,
        workdir: flags.workdir || process.env.VIFAYA_WORKDIR,
        sandbox:
          (flags.sandbox || process.env.VIFAYA_CODEX_SANDBOX) === 'workspace-write'
            ? 'workspace-write'
            : 'read-only',
        customCmd: effectiveRunner === 'cmd' ? flags.cmd || process.env.VIFAYA_BOT_CMD : undefined,
        codexProject: flags['codex-project'] || process.env.VIFAYA_CODEX_PROJECT,
        codexModel: flags['codex-model'] || process.env.VIFAYA_CODEX_MODEL,
        claudeModel: flags['claude-model'] || process.env.VIFAYA_CLAUDE_MODEL,
        geminiModel: flags['gemini-model'] || process.env.VIFAYA_GEMINI_MODEL,
        cliPath,
        storeDir,
      });
      if (flags.json === 'true') {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        process.stdout.write(`${res.message}\n`);
        if (!res.ok && res.manualCommand) {
          process.stdout.write(`Command: ${res.manualCommand}\n`);
        }
      }
      if (!res.ok) process.exitCode = 1;
      return;
    }

    if (sub === 'stop') {
      const res = await stopAgent({
        profileName,
        deviceSelector: flags.device,
        storeDir,
      });
      if (flags.json === 'true') {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        process.stdout.write(`Stopped voice agent ${res.label}.\n`);
      }
      return;
    }

    if (sub === 'uninstall') {
      const res = await uninstallAgent({
        profileName,
        deviceSelector: flags.device,
        storeDir,
      });
      if (flags.json === 'true') {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        process.stdout.write(`Uninstalled voice agent ${res.label}.\n`);
      }
      return;
    }

    if (sub === 'status' || sub === 'doctor') {
      const res = await getAgentStatus({
        profileName,
        deviceSelector: flags.device,
        storeDir,
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      if (sub === 'doctor' && (!res.running || !res.runnerAvailable || !res.tokenMatchesCredentials)) {
        process.exitCode = 1;
      }
      return;
    }
  }

  // `agent run` (or legacy `agent --profile ...` / `daemon --profile ...`)
  if (sub !== 'run') {
    process.stderr.write(
      `Error: unknown agent subcommand "${sub}". Use install | start | stop | status | uninstall | doctor | run.\n`
    );
    process.exitCode = 1;
    return;
  }

  if (profileName) {
    if (flags.token || flags['device-id'] || flags['api-base']) {
      process.stderr.write(
        'Error: do not combine --profile with --token, --device-id, or --api-base.\n'
      );
      process.exitCode = 1;
      return;
    }
    const rawRunner = (flags.runner || process.env.VIFAYA_RUNNER || '').trim();
    if (rawRunner && !VALID_DAEMON_RUNNERS.includes(rawRunner as DaemonRunnerKind)) {
      process.stderr.write(
        `Error: unknown --runner "${rawRunner}". Expected one of: ${VALID_DAEMON_RUNNERS.join(', ')}.\n`
      );
      process.exitCode = 1;
      return;
    }
    const effectiveRunner = rawRunner ? (rawRunner as DaemonRunnerKind) : undefined;
    const runRes = await runManagedAgent({
      profileName,
      deviceSelector: flags.device,
      runner: effectiveRunner,
      workdir: flags.workdir || process.env.VIFAYA_WORKDIR,
      sandbox:
        (flags.sandbox || process.env.VIFAYA_CODEX_SANDBOX) === 'workspace-write'
          ? 'workspace-write'
          : 'read-only',
      customCmd: effectiveRunner === 'cmd' ? flags.cmd || process.env.VIFAYA_BOT_CMD : undefined,
      codexProject: flags['codex-project'] || process.env.VIFAYA_CODEX_PROJECT,
      codexModel: flags['codex-model'] || process.env.VIFAYA_CODEX_MODEL,
      claudeModel: flags['claude-model'] || process.env.VIFAYA_CLAUDE_MODEL,
      geminiModel: flags['gemini-model'] || process.env.VIFAYA_GEMINI_MODEL,
      label: flags.label || process.env.VIFAYA_LABEL,
      locale: flags.locale || process.env.VIFAYA_LOCALE || 'zh-CN',
      storeDir,
    });
    process.exitCode = runRes.exitCode;
    return;
  }

  // Legacy single-device agent mode
  const apiBase = flags['api-base'] || process.env.VIFAYA_API_BASE || 'https://vifaya.app';
  const deviceId = flags['device-id'] || process.env.VIFAYA_DEVICE_ID || '';
  const token = flags.token || process.env.VIFAYA_TOKEN || '';
  if (!deviceId || !token) {
    printUsage();
    process.stderr.write(
      'Error: pass --profile <env>-<client> (recommended) or legacy --device-id + --token.\n'
    );
    process.exitCode = 1;
    return;
  }

  const rawRunner = (flags.runner || process.env.VIFAYA_RUNNER || 'demo').trim();
  if (!VALID_DAEMON_RUNNERS.includes(rawRunner as DaemonRunnerKind)) {
    process.stderr.write(
      `Error: unknown --runner "${rawRunner}". Expected one of: ${VALID_DAEMON_RUNNERS.join(', ')}.\n`
    );
    process.exitCode = 1;
    return;
  }

  const relay = new VifayaRelayClient({
    apiBase,
    deviceId,
    token,
    workspaceToken: flags['workspace-token'] || process.env.VIFAYA_WORKSPACE_TOKEN || undefined,
    label: flags.label || process.env.VIFAYA_LABEL || 'VIFAYA Agent',
    locale: flags.locale || process.env.VIFAYA_LOCALE || 'zh-CN',
    capabilities: [],
  });
  const daemon = new VifayaBotDaemon(relay, {
    runner: rawRunner as DaemonRunnerKind,
    deviceLabel: 'dev_1',
    customCmd: flags.cmd || process.env.VIFAYA_BOT_CMD,
    workdir: flags.workdir || process.env.VIFAYA_WORKDIR || defaultAgentWorkdir('legacy', storeDir),
    codexSandbox:
      (flags.sandbox || process.env.VIFAYA_CODEX_SANDBOX) === 'workspace-write'
        ? 'workspace-write'
        : 'read-only',
    codexProject: flags['codex-project'] || process.env.VIFAYA_CODEX_PROJECT,
    codexModel: flags['codex-model'] || process.env.VIFAYA_CODEX_MODEL,
    claudeModel: flags['claude-model'] || process.env.VIFAYA_CLAUDE_MODEL,
    geminiModel: flags['gemini-model'] || process.env.VIFAYA_GEMINI_MODEL,
    onPermanentRevoked: () => {
      process.exit(0);
    },
  });
  const shutdown = () => {
    void daemon.stopAndWait().finally(() => {
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await daemon.start();
  await new Promise(() => {});
}

async function main(): Promise<void> {
  const { mode, subcommand, extraPositionals, flags } = parseArgs(process.argv.slice(2));
  if (flags.help === 'true' || mode === 'help') {
    printUsage();
    return;
  }

  const cliPath = fileURLToPath(new URL('./cli.js', import.meta.url));

  if (mode === 'connect') {
    await handleConnect(subcommand, flags);
    return;
  }

  if (mode === 'badge') {
    await handleBadge(subcommand, extraPositionals, flags);
    return;
  }

  if (mode === 'agent' || mode === 'daemon') {
    await handleAgent(subcommand, flags, cliPath);
    return;
  }

  const explicitProfile = (flags.profile || process.env.VIFAYA_PROFILE || '').trim();
  const label = flags.label || process.env.VIFAYA_LABEL || 'VIFAYA MCP';
  const locale = flags.locale || process.env.VIFAYA_LOCALE || 'zh-CN';
  // Never auto-inherit VIFAYA_WORKSPACE_TOKEN across environments in --profile mode.
  const explicitWorkspaceToken = flags['workspace-token'] || '';
  const legacyWorkspaceToken = flags['workspace-token'] || process.env.VIFAYA_WORKSPACE_TOKEN || '';

  if (mode === 'print-config') {
    let profileName = explicitProfile;
    if (!profileName) {
      const env = flags.env ? normalizeEnv(flags.env) : 'production';
      const client = flags.client ? normalizeClientKey(flags.client) : 'codex';
      profileName = profileNameFor(env, client);
    }
    const snippet = isPackagedNpmCli(cliPath)
      ? {
          mcpServers: {
            vifaya: {
              command: 'npx',
              args: ['-y', '@vifaya/mcp-server', 'mcp', '--profile', profileName],
            },
          },
        }
      : {
          mcpServers: {
            vifaya: {
              command: 'node',
              args: [cliPath, 'mcp', '--profile', profileName],
            },
          },
        };
    process.stdout.write(`${JSON.stringify(snippet, null, 2)}\n`);
    return;
  }

  if (mode === 'serve' || mode === 'mcp') {
    const portOverride = flags.port ? Number(flags.port) : undefined;
    if (portOverride !== undefined && (!Number.isInteger(portOverride) || portOverride < 1 || portOverride > 65535)) {
      process.stderr.write('Error: invalid --port value.\n');
      process.exitCode = 1;
      return;
    }

    const deviceId = flags['device-id'] || process.env.VIFAYA_DEVICE_ID || '';
    const token = flags.token || process.env.VIFAYA_TOKEN || '';
    const hasLegacyCreds = Boolean(deviceId || token || flags['api-base']);

    // Enforce atomic source loading: NEVER mix --profile credentials with legacy --token / --device-id / --api-base flags.
    if (explicitProfile) {
      if (hasLegacyCreds) {
        process.stderr.write(
          'Error: do not combine --profile with --token, --device-id, or --api-base. Profile credentials are loaded atomically from ~/.vifaya/credentials.json.\n'
        );
        process.exitCode = 1;
        return;
      }

      const registry = await DeviceRegistry.openProfile(explicitProfile, {
        allowMissing: true,
        storeDir: flags['store-dir'],
        label,
        locale,
        workspaceToken: explicitWorkspaceToken || undefined,
        pairingPortOverride: portOverride,
        registerVoiceOnConnect: false,
      });
      const server = new VifayaMcpServer(registry);
      await server.startStdio();
      return;
    }

    // Single-device token mode (used by token configs / legacy integrations)
    if (deviceId || token) {
      if (!deviceId || !token) {
        process.stderr.write(
          'Error: both --device-id (VIFAYA_DEVICE_ID) and --token (VIFAYA_TOKEN) are required in token mode.\n'
        );
        process.exitCode = 1;
        return;
      }
      const apiBase = flags['api-base'] || process.env.VIFAYA_API_BASE || 'https://vifaya.app';
      const relay = new VifayaRelayClient({
        apiBase,
        deviceId,
        token,
        workspaceToken: legacyWorkspaceToken || undefined,
        label,
        locale,
        capabilities: [],
      });
      const server = new VifayaMcpServer(relay);
      await server.startStdio();
      return;
    }

    // Zero-config profile startup: allow starting before pairing and pair via badge_connect_start / badge_connect_finish
    const defaultEnv = normalizeEnv(flags.env || process.env.VIFAYA_ENV || 'production');
    const defaultClient = normalizeClientKey(flags.client || process.env.VIFAYA_CLIENT || 'mcp');
    const defaultProfile = profileNameFor(defaultEnv, defaultClient);
    const registry = await DeviceRegistry.openProfile(defaultProfile, {
      allowMissing: true,
      storeDir: flags['store-dir'],
      label,
      locale,
      workspaceToken: explicitWorkspaceToken || undefined,
      pairingEnv: defaultEnv,
      pairingClient: defaultClient,
      pairingPortOverride: portOverride,
      registerVoiceOnConnect: false,
    });
    const server = new VifayaMcpServer(registry);
    await server.startStdio();
    return;
  }

  printUsage();
  process.exitCode = 1;
}

main().catch(err => {
  process.stderr.write(`[vifaya-mcp] fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
