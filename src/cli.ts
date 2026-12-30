#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import {
  type AgentInstallResult,
  defaultAgentWorkdir,
  getAgentStatus,
  installAgent,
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

function parseJsonStringArray(raw: string | undefined, flagName: string): string[] | undefined {
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`INVALID_JSON: --${flagName} must be a JSON string array`);
  }
  if (!Array.isArray(parsed) || !parsed.every(item => typeof item === 'string')) {
    throw new Error(`INVALID_ARGS: --${flagName} must be a JSON array of strings`);
  }
  return parsed;
}

function printUsage(): void {
  process.stderr.write(
    [
      'Usage: vifaya-mcp <connect|mcp|badge|agent|print-config> [subcommand] [options]',
      '',
      'Commands:',
      '  connect start     Start local desktop approval handshake (prints 6-digit code & exits immediately)',
      '  connect finish    Complete approval, save credentials, and optionally install background voice agent',
      '  mcp | serve       Run passive MCP JSON-RPC 2.0 server over stdio for any MCP-compatible AI client',
      '  badge <cmd>       Immediate badge control CLI (list | status | show-text | show-image | show-media | show-metric | watch-metric | stop-metric | notify | remind)',
      '  agent <cmd>       Manage background K1 voice agent (install | start | stop | status | uninstall | doctor | run)',
      '  print-config      Print secret-free MCP client JSON configuration using --profile',
      '',
      'Recommended Profile Mode (zero secrets in config or chat):',
      '  --profile    VIFAYA_PROFILE    Profile name in ~/.vifaya/credentials.json (e.g. production-default)',
      '  --env        (connect only)    production | staging | local (default: production; staging requires VIFAYA_STAGING_API_BASE)',
      '  --client     (connect only)    Client profile key (default: default)',
      '  --device                       Target badge alias (e.g. dev_1) or name (defaults to profile default badge)',
      '',
      'Badge CLI Examples:',
      '  vifaya-mcp badge list --profile production-default --json',
      '  vifaya-mcp badge show-text --profile production-default --text "Focus Mode" --color "#ACFF00"',
      '  vifaya-mcp badge show-media --profile production-default --file ./clip.mp4 --fps 10',
      '  vifaya-mcp badge show-metric --profile production-default --id btc-usd --label "BTC / USD" --value 92450 --unit USD',
      '  vifaya-mcp badge watch-metric --profile production-default --symbol BTC-USD --interval 60',
      '  vifaya-mcp badge notify --profile production-default --message "Build passed"',
      '  vifaya-mcp badge remind --profile production-default --seconds 600 --label "Tea"',
      '',
      'Background Voice Agent Examples:',
      '  vifaya-mcp agent install --profile production-default --runner process --manifest ~/.vifaya/runner.json',
      '  vifaya-mcp agent install --profile production-default --runner demo',
      '  vifaya-mcp agent status --profile production-default',
      '  vifaya-mcp agent stop --profile production-default',
      '  vifaya-mcp agent uninstall --profile production-default',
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
      '  --runner           VIFAYA_RUNNER           (agent: demo | process | cmd)',
      '  --manifest         VIFAYA_RUNNER_MANIFEST  (JSON runner manifest file for --runner process)',
      '  --exec             VIFAYA_RUNNER_EXEC      (executable path/name for --runner process)',
      '  --args-json                                (JSON string array of fixed args for --runner process)',
      '  --input                                    (stdin | arg, default: stdin)',
      '  --cmd              VIFAYA_BOT_CMD          (agent --runner cmd shell command)',
      '  --workdir          VIFAYA_WORKDIR          (agent working directory; defaults to ~/.vifaya/workspaces/<profile>)',
      '  --sandbox          VIFAYA_SANDBOX          (read-only | workspace-write, default: read-only)',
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

function buildRegistrationHint(cliPath: string, profileName: string): string {
  const runner = buildCliInvocation(cliPath);
  return `${runner} mcp --profile ${profileName}`;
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
    const client = flags.client || 'default';
    const res = await connectStart({
      env,
      client,
      clientName: flags['client-name'],
      voiceAgent: flags['voice-agent'] === 'true',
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

    // Install background voice agent when user approved voice AND passed an explicit runner/manifest/exec.
    let voiceAgentResult: AgentInstallResult | null = null;
    const requestedRunner = (flags.runner || '').trim() as DaemonRunnerKind | '';
    const hasExplicitRunnerConfig = Boolean(
      requestedRunner || flags.manifest || flags.exec || flags.cmd
    );
    if (
      res.voiceAgentApproved &&
      res.voiceEnabled &&
      hasExplicitRunnerConfig &&
      flags['no-agent-install'] !== 'true'
    ) {
      const effectiveRunner: DaemonRunnerKind = requestedRunner
        ? requestedRunner
        : flags.manifest || flags.exec
          ? 'process'
          : flags.cmd
            ? 'cmd'
            : 'demo';
      try {
        voiceAgentResult = await installAgent({
          profileName: res.profileName,
          deviceSelector: res.alias,
          runner: effectiveRunner,
          manifestPath: flags.manifest,
          executable: flags.exec,
          runnerArgs: parseJsonStringArray(flags['args-json'], 'args-json'),
          runnerInput: flags.input === 'arg' ? 'arg' : flags.input === 'stdin' ? 'stdin' : undefined,
          customCmd: effectiveRunner === 'cmd' ? flags.cmd : undefined,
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
          runner: effectiveRunner,
          runnerPath: null,
          workdir: defaultAgentWorkdir(res.profileName, storeDir),
          logPath: '',
          manualCommand: `${buildCliInvocation(cliPath)} agent install --profile ${res.profileName} --device ${res.alias} --runner ${effectiveRunner}`,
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
        lines.push(`Voice Agent (Badge K1 -> ${voiceAgentResult.runner}): ${stateLabel} (${voiceAgentResult.label})`);
      } else {
        lines.push(`Voice Agent (Badge K1 -> ${voiceAgentResult.runner}): ${voiceAgentResult.message}`);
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
    lines.push(`  ${buildRegistrationHint(cliPath, res.profileName)}`);
    lines.push('Control this badge immediately in this chat before restarting MCP:');
    lines.push(`  ${buildCliInvocation(cliPath)} badge show-text --profile ${res.profileName} --device ${res.alias} --text "Hello"`);
    process.stdout.write(`${lines.join('\n')}\n`);
    return;
  }

  process.stderr.write('Usage: vifaya-mcp connect <start|finish> --env <production|staging|local> --client <client-key>\n');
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
        manifestPath: flags.manifest || process.env.VIFAYA_RUNNER_MANIFEST,
        executable: flags.exec || process.env.VIFAYA_RUNNER_EXEC,
        runnerArgs: parseJsonStringArray(flags['args-json'], 'args-json'),
        runnerInput: flags.input === 'arg' ? 'arg' : flags.input === 'stdin' ? 'stdin' : undefined,
        workdir: flags.workdir || process.env.VIFAYA_WORKDIR,
        sandbox:
          (flags.sandbox || process.env.VIFAYA_SANDBOX) === 'workspace-write'
            ? 'workspace-write'
            : 'read-only',
        customCmd: effectiveRunner === 'cmd' ? flags.cmd || process.env.VIFAYA_BOT_CMD : undefined,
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
      manifestPath: flags.manifest || process.env.VIFAYA_RUNNER_MANIFEST,
      executable: flags.exec || process.env.VIFAYA_RUNNER_EXEC,
      runnerArgs: parseJsonStringArray(flags['args-json'], 'args-json'),
      runnerInput: flags.input === 'arg' ? 'arg' : undefined,
      workdir: flags.workdir || process.env.VIFAYA_WORKDIR,
      sandbox:
        (flags.sandbox || process.env.VIFAYA_SANDBOX) === 'workspace-write'
          ? 'workspace-write'
          : 'read-only',
      customCmd: effectiveRunner === 'cmd' ? flags.cmd || process.env.VIFAYA_BOT_CMD : undefined,
      label: flags.label || process.env.VIFAYA_LABEL,
      locale: flags.locale || process.env.VIFAYA_LOCALE || 'zh-CN',
      storeDir,
    });
    process.exitCode = runRes.exitCode;
    return;
  }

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
    manifestPath: flags.manifest || process.env.VIFAYA_RUNNER_MANIFEST,
    executable: flags.exec || process.env.VIFAYA_RUNNER_EXEC,
    runnerArgs: parseJsonStringArray(flags['args-json'], 'args-json'),
    runnerInput: flags.input === 'arg' ? 'arg' : undefined,
    customCmd: flags.cmd || process.env.VIFAYA_BOT_CMD,
    workdir: flags.workdir || process.env.VIFAYA_WORKDIR || defaultAgentWorkdir('legacy', storeDir),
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
  const explicitWorkspaceToken = flags['workspace-token'] || '';
  const legacyWorkspaceToken = flags['workspace-token'] || process.env.VIFAYA_WORKSPACE_TOKEN || '';

  if (mode === 'print-config') {
    let profileName = explicitProfile;
    if (!profileName) {
      const env = flags.env ? normalizeEnv(flags.env) : 'production';
      const client = flags.client ? normalizeClientKey(flags.client) : 'default';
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
