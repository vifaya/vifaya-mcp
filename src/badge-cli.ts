import {
  normalizeClientKey,
  normalizeEnv,
  profileNameFor,
} from './credentials-store.js';
import { DeviceRegistry } from './device-registry.js';
import { NOTIFY_LEVEL_FROM_NAME } from './protocol.js';
import { type RelayClientOptions, VifayaRelayClient } from './relay-client.js';

export interface BadgeCliResult {
  ok: boolean;
  data: Record<string, unknown>;
}

export interface BadgeCliDeps {
  webSocketFactory?: RelayClientOptions['webSocketFactory'];
  log?: (msg: string) => void;
}

function parseOptionalNumber(raw: string | undefined, flagName: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`INVALID_NUMBER: --${flagName} must be a valid number`);
  }
  return n;
}

function resolveProfileFromFlags(flags: Record<string, string>): string {
  const explicit = (flags.profile || process.env.VIFAYA_PROFILE || '').trim();
  if (explicit) return explicit;
  if (flags.env && flags.client) {
    return profileNameFor(normalizeEnv(flags.env), normalizeClientKey(flags.client));
  }
  return '';
}

/**
 * Executes a single short-lived badge control command over Relay with `capabilities: []`
 * so the user can control their badge immediately in the current chat session before
 * restarting their AI client to load newly registered MCP tools.
 */
export async function runBadgeCommand(
  subcommand: string,
  flags: Record<string, string>,
  extraPositionals: string[] = [],
  deps: BadgeCliDeps = {}
): Promise<BadgeCliResult> {
  const sub = subcommand.trim().toLowerCase();
  if (
    !sub ||
    ![
      'list',
      'status',
      'show-text',
      'show-image',
      'show-media',
      'show-metric',
      'watch-metric',
      'stop-metric',
      'notify',
      'remind',
    ].includes(sub)
  ) {
    throw new Error(
      'BADGE_USAGE: Use `vifaya-mcp badge <list|status|show-text|show-image|show-media|show-metric|watch-metric|stop-metric|notify|remind> --profile <profile> [options]`'
    );
  }

  const profileName = resolveProfileFromFlags(flags);
  const label = flags['client-label'] || process.env.VIFAYA_LABEL || 'VIFAYA Badge CLI';
  const locale = flags.locale || process.env.VIFAYA_LOCALE || 'zh-CN';
  const deviceSelector = flags.device?.trim() || undefined;

  let registry: DeviceRegistry;
  if (profileName) {
    if (flags.token || flags['device-id'] || flags['api-base']) {
      throw new Error(
        'Do not combine --profile with --token, --device-id, or --api-base.'
      );
    }
    registry = await DeviceRegistry.fromProfile(profileName, {
      storeDir: flags['store-dir'],
      label,
      locale,
      watchIntervalMs: 0,
      registerVoiceOnConnect: false,
      webSocketFactory: deps.webSocketFactory,
      log: deps.log,
    });
  } else {
    const apiBase = flags['api-base'] || process.env.VIFAYA_API_BASE || 'https://vifaya.app';
    const deviceId = flags['device-id'] || process.env.VIFAYA_DEVICE_ID || '';
    const token = flags.token || process.env.VIFAYA_TOKEN || '';
    if (!deviceId || !token) {
      throw new Error(
        'Missing --profile <env>-<client> (or legacy --device-id + --token).'
      );
    }
    const relay = new VifayaRelayClient({
      apiBase,
      deviceId,
      token,
      label,
      locale,
      capabilities: [],
      webSocketFactory: deps.webSocketFactory,
      log: deps.log,
    });
    registry = DeviceRegistry.fromSingleClient(relay, {
      registerVoiceOnConnect: false,
    });
  }

  try {
    switch (sub) {
      case 'list': {
        const all = registry.getAllManagedDevices();
        await Promise.allSettled(
          all
            .filter(d => d.status === 'active')
            .map(d => d.relay.waitForInitialPresence(1500))
        );
        return {
          ok: true,
          data: {
            defaultDevice: registry.getDefaultAlias(),
            devices: registry.listDevices(),
          },
        };
      }

      case 'status': {
        const target = registry.resolveDevice(deviceSelector);
        await target.relay.waitForInitialPresence(1500);
        return {
          ok: true,
          data: registry.getDeviceStatus(target.alias),
        };
      }

      case 'show-text': {
        const target = registry.resolveDevice(deviceSelector);
        const text = (flags.text ?? extraPositionals.join(' ')).trim();
        if (!text) {
          throw new Error('INVALID_TEXT: provide --text "<message>"');
        }
        const ack = await target.relay.showText({
          text,
          textColor: flags.color || flags['text-color'],
          fontSize: parseOptionalNumber(flags['font-size'], 'font-size'),
          scrollSpeedPxPerSec: parseOptionalNumber(flags['scroll-speed'], 'scroll-speed'),
        });
        return {
          ok: true,
          data: {
            ok: true,
            device: target.alias,
            ...(ack.disposition ? { disposition: ack.disposition } : {}),
          },
        };
      }

      case 'show-media':
      case 'show-image': {
        const target = registry.resolveDevice(deviceSelector);
        const filePath = flags.file || flags['file-path'] || extraPositionals[0];
        const imageBase64 = flags.base64 || flags['image-base64'];
        const assetId = flags['asset-id'];
        const slotId = parseOptionalNumber(flags.slot || flags['slot-id'], 'slot');
        const fps = parseOptionalNumber(flags.fps, 'fps');
        const durationSec = parseOptionalNumber(flags.duration, 'duration');
        const ack = await target.relay.showMedia({
          filePath,
          imageBase64,
          assetId,
          slotId,
          fps,
          durationSec,
          fit: flags.fit === 'contain' ? 'contain' : flags.fit === 'cover' ? 'cover' : undefined,
        });
        return {
          ok: true,
          data: {
            ok: true,
            device: target.alias,
            ...(ack.assetId ? { assetId: ack.assetId } : {}),
            ...(ack.mediaKind ? { mediaKind: ack.mediaKind } : {}),
            ...(ack.disposition ? { disposition: ack.disposition } : {}),
          },
        };
      }

      case 'show-metric': {
        const target = registry.resolveDevice(deviceSelector);
        const symbol = flags.symbol?.trim();
        const ack = symbol
          ? await target.relay.showMetric({ symbol })
          : await target.relay.showMetric({
              metric: {
                version: 1,
                id: (flags.id || 'custom-metric').trim(),
                label: (flags.label || flags.title || '').trim(),
                value: parseOptionalNumber(flags.value, 'value') ?? NaN,
                unit: flags.unit,
                precision: parseOptionalNumber(flags.precision, 'precision'),
                min: parseOptionalNumber(flags.min, 'min'),
                max: parseOptionalNumber(flags.max, 'max'),
                status:
                  flags.status === 'good' ||
                  flags.status === 'warn' ||
                  flags.status === 'critical' ||
                  flags.status === 'normal'
                    ? flags.status
                    : undefined,
                layout:
                  flags.layout === 'ring' || flags.layout === 'sparkline' || flags.layout === 'number'
                    ? flags.layout
                    : 'number',
              },
            });
        return {
          ok: true,
          data: {
            ok: true,
            device: target.alias,
            metric: ack.metric,
            ...(ack.disposition ? { disposition: ack.disposition } : {}),
          },
        };
      }

      case 'watch-metric': {
        const target = registry.resolveDevice(deviceSelector);
        const symbol = (flags.symbol || extraPositionals[0] || '').trim();
        if (!symbol) {
          throw new Error('INVALID_METRIC_SYMBOL: provide --symbol BTC-USD or local:ai-usage');
        }
        const ack = await target.relay.watchMetric({
          symbol,
          intervalSec: parseOptionalNumber(flags.interval || flags['interval-sec'] || flags.refresh, 'interval'),
        });
        return {
          ok: true,
          data: {
            ok: true,
            device: target.alias,
            symbol: ack.symbol,
            intervalSec: ack.intervalSec,
            ...(ack.disposition ? { disposition: ack.disposition } : {}),
          },
        };
      }

      case 'stop-metric': {
        const target = registry.resolveDevice(deviceSelector);
        const ack = await target.relay.stopMetric(flags.symbol);
        return {
          ok: true,
          data: {
            ok: true,
            device: target.alias,
            stopped: ack.stopped,
            ...(ack.disposition ? { disposition: ack.disposition } : {}),
          },
        };
      }

      case 'notify': {
        const target = registry.resolveDevice(deviceSelector);
        const message = (flags.message ?? flags.text ?? extraPositionals.join(' ')).trim();
        if (!message) {
          throw new Error('INVALID_MESSAGE: provide --message "<text>"');
        }
        const levelName = (flags.level || 'info').trim().toLowerCase();
        const level = NOTIFY_LEVEL_FROM_NAME[levelName] ?? 0;
        const ack = await target.relay.sendNotify({
          source: flags.source || 'AI BOT',
          body: message,
          level,
          ttlSec: parseOptionalNumber(flags.ttl || flags['ttl-sec'], 'ttl'),
        });
        return {
          ok: true,
          data: {
            ok: true,
            device: target.alias,
            ...(ack.disposition ? { disposition: ack.disposition } : {}),
          },
        };
      }

      case 'remind': {
        const target = registry.resolveDevice(deviceSelector);
        const cancel = flags.cancel === 'true';
        const durationSec = cancel
          ? 0
          : parseOptionalNumber(flags.seconds || flags.duration || extraPositionals[0], 'seconds');
        await target.relay.setReminder({
          durationSec,
          label: flags.label || flags['remind-label'] || flags.title || flags.text || 'TIMER',
          cancel,
        });
        return {
          ok: true,
          data: {
            ok: true,
            device: target.alias,
            cancelled: cancel,
            ...(cancel ? {} : { durationSec }),
          },
        };
      }

      default:
        throw new Error(`UNKNOWN_BADGE_SUBCOMMAND:${sub}`);
    }
  } finally {
    registry.close();
  }
}
