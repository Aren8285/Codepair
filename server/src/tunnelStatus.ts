import fs from 'node:fs';
import path from 'node:path';
export type TunnelProvider = 'cloudflare' | 'ngrok';

export interface TunnelStatus {
  configured: boolean;
  provider: TunnelProvider | null;
  running: boolean;
  publicUrl: string | null;
  cloudflaredInstalled: boolean;
  installInstructions: string | null;
}

/**
 * Cheap, local detection only. This never spawns cloudflared and never fetches
 * anything: it checks the executable paths a normal install uses.
 */
export function detectCloudflaredInstalled(_env: NodeJS.ProcessEnv = process.env): boolean {
  const candidates = [
    ...(_env.PATH ?? '')
      .split(path.delimiter)
      .filter(Boolean)
      .map((dir) => path.join(dir.replace(/^"|"$/g, ''), process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared')),
    '/opt/homebrew/bin/cloudflared',
    '/usr/local/bin/cloudflared',
    '/usr/bin/cloudflared',
  ];
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      // Try the next known location.
    }
  }
  return false;
}

export interface TunnelState {
  status(): TunnelStatus;
  setPublicUrl(publicUrl: string | null): void;
  /** The console can publish or stop a tunnel without restarting the daemon. */
  setProvider(provider: TunnelProvider | null): void;
}

/** Mutable state owned by the daemon; the admin API only reads a snapshot. */
export function createTunnelState(
  provider: TunnelProvider | undefined,
  detect: () => boolean = () => detectCloudflaredInstalled(),
): TunnelState {
  let publicUrl: string | null = null;
  let current: TunnelProvider | null = provider ?? null;
  return {
    status(): TunnelStatus {
      const installed = detect();
      return {
        configured: current !== null,
        provider: current,
        running: publicUrl !== null,
        publicUrl,
        cloudflaredInstalled: installed,
        installInstructions: tunnelInstructions(current, installed, publicUrl !== null),
      };
    },
    setProvider(next: TunnelProvider | null): void {
      current = next;
    },
    setPublicUrl(next: string | null): void {
      publicUrl = next;
    },
  };
}

export function tunnelInstructions(
  provider: TunnelProvider | null,
  installed: boolean,
  running: boolean,
): string | null {
  if (provider === null) {
    return [
      installed
        ? 'cloudflared is installed, but this daemon was started without a tunnel.'
        : 'cloudflared is not installed. Install the Cloudflare connector and add it to PATH.',
      'Restart CodePair with --tunnel cloudflare (or CODE_PAIR_TUNNEL=cloudflare) to publish a public URL.',
      'Docs: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/',
    ].join(' ');
  }

  if (running) return null;
  if (!installed) {
    return [
      `cloudflared is not installed, so the ${provider} tunnel could not start.`,
      'Install the Cloudflare connector and add it to PATH, then restart CodePair with --tunnel cloudflare.',
      'Docs: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/',
    ].join(' ');
  }
  return `The ${provider} tunnel is configured but not running. Check the startup output, then restart CodePair with --tunnel ${provider}.`;
}
