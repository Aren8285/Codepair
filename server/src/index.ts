import { readyCloudflare, waitForCloudflare } from './cloudflareReady.js';
import { spawn } from 'node:child_process';
import { buildBanner, hostConsoleUrl } from './banner.js';
import { ConfigError, parseConfig, type TunnelProvider } from './config.js';
import { createCodepairServer } from './server.js';
import { applyProfileToArgv, readSetupProfile } from './setup/setupProfile.js';
import { startTunnel, type Tunnel } from './tunnel.js';
import { createTunnelState, detectCloudflaredInstalled, type TunnelStatus } from './tunnelStatus.js';

const HELP = `CodePair — hybrid local-host collaborative IDE

Usage: codepair [options]

Options:
  --root <dir>              Directory to expose (default: current directory)
  --host <host>             Bind address (default: 127.0.0.1, use 0.0.0.0 for LAN)
  --port <port>             Port (default: 7420)
  --admin-port <port>       Loopback-only Host console port (default: port + 1)
  --mode <mode>             "read-write" (default) or "read-only"
  --token <token>           Primary token: owner access, or viewer with --mode read-only
                            (default: random per start)
  --editor-token <token>    Extra token with editor access (not read-only)
  --viewer-token <token>    Extra token with view-only access
  --open-lobby               Admit every authenticated guest immediately (the room can still be closed)
  --no-lobby                Disable the waiting room entirely for this start
  --lobby-timeout <sec>     Pending request lifetime, 1-3600 (default: 120)
  --allow-origin <origin>   Extra WebSocket origin allowed (repeatable)
  --no-terminal             Disable the remote terminal (explicit opt-out)
  --interview-sandbox       Enable the Docker-only candidate terminal sandbox
  --interview-sandbox-image Docker image for the candidate sandbox
                            (default: node:22-bookworm-slim; never pulled)
  --rule <glob=access>      Path rule: hidden, r or rw (repeatable, max 50)
  --confirm-unhide          Let --rule lift a built-in secret default
  --tunnel <provider>       "cloudflare" or "ngrok" public tunnel
  --ice-servers <json>      JSON array of RTCIceServer objects (STUN/TURN)
  --turn-secret <secret>    coturn static-auth-secret; prefer CODE_PAIR_TURN_SECRET
  --turn-urls <url,url>     TURN service URLs; required when --turn-secret is set
  --turn-credential-ttl <s> Minted credential lifetime, 1-86400 (default: 3600)
  --allow-domain <domain>   Require a verified Google/Microsoft account from this domain
  --oidc-provider <name>    "google" or "microsoft" (required with --allow-domain)
  --oidc-client-id <id>     OAuth client id (required with --allow-domain)
  --oidc-client-secret <s>  OAuth client secret; prefer CODE_PAIR_OIDC_CLIENT_SECRET
  --oidc-redirect-uri <url> Registered callback URL (default: public origin + /api/oidc/callback)
  --dev-client <url>        Vite dev server origin, used in the printed link
  --no-open                 Don't open the Host console in the browser
  --quiet                   Less startup output
  --help                    Show this help
  --version                 Print the version

Environment:
  CODE_PAIR_MODE, CODE_PAIR_TOKEN, CODE_PAIR_PORT, CODE_PAIR_ADMIN_PORT, CODE_PAIR_HOST,
  CODE_PAIR_ALLOW_ORIGINS, CODE_PAIR_DEV_CLIENT, CODE_PAIR_TERMINAL=off,
  CODE_PAIR_TUNNEL, CODE_PAIR_ICE_SERVERS, CODE_PAIR_TURN_SECRET, CODE_PAIR_TURN_URLS,
  CODE_PAIR_TURN_CREDENTIAL_TTL, CODE_PAIR_MAX_FILE_BYTES,
  CODE_PAIR_SAVE_DEBOUNCE_MS, CODE_PAIR_IGNORE, CODE_PAIR_INTERVIEW_SANDBOX_IMAGE,
  CODE_PAIR_ALLOW_DOMAIN, CODE_PAIR_OIDC_PROVIDER, CODE_PAIR_OIDC_CLIENT_ID,
  CODE_PAIR_OIDC_CLIENT_SECRET, CODE_PAIR_OIDC_REDIRECT_URI

Security note:
  Holding the access token is equivalent to being allowed to edit this project
  and, unless --no-terminal is used, to run commands as your user on this
  machine. Only share the link with people you trust, or run read-only.
`;

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP);
    return;
  }
  if (argv.includes('--version')) {
    process.stdout.write('0.9.0\n');
    return;
  }

  // The Host window saves the join gate and the reach here, so the Host never
  // has to retype flags. Explicit flags and env still win over the file.
  const profile = await readSetupProfile();
  const config = parseConfig(applyProfileToArgv(argv, profile));
  const tunnelState = createTunnelState(config.tunnelProvider, () => detectCloudflaredInstalled());

  let tunnel: Tunnel | undefined;
  let guestPort = config.port;
  let tunnelQueue: Promise<unknown> = Promise.resolve();

  // The console switches reach live: publishing or stopping a tunnel needs no
  // restart, and the tunnel always points at the guest listener.
  const controlTunnel = async (provider: TunnelProvider | null): Promise<TunnelStatus> => {
    const run = async (): Promise<void> => {
      if (provider === 'cloudflare' && tunnel?.provider === 'cloudflare' && tunnel.active?.() !== false) {
        await waitForCloudflare(tunnel, fetch, undefined, false);
        return;
      }
      if (tunnel) {
        await tunnel.stop().catch(() => undefined);
        tunnel = undefined;
        tunnelState.setPublicUrl(null);
      }
      tunnelState.setProvider(provider);
      if (provider === null) return;
      const next = provider === 'cloudflare'
        ? await readyCloudflare(() => startTunnel('cloudflare',guestPort))
        : await startTunnel(provider, guestPort);
      tunnel = next;
      tunnelState.setPublicUrl(next.publicUrl);
    };
    const queued = tunnelQueue.then(run, run);
    tunnelQueue = queued.catch(() => undefined);
    await queued;
    return tunnelState.status();
  };

  const server = await createCodepairServer(config, {
    tunnelStatus: () => {
      if (tunnel?.active?.() === false) tunnelState.setPublicUrl(null);
      return tunnelState.status();
    },
    setTunnel: controlTunnel,
  });
  const { port, adminPort } = await server.start();
  guestPort = port;

  if (config.tunnelProvider) {
    try {
      await controlTunnel(config.tunnelProvider);
    } catch (error) {
      console.error(
        `\n  [codepair] Public tunnel unavailable: ${error instanceof Error ? error.message : String(error)}\n` +
          '  The Host is still reachable on the LAN only.\n',
      );
    }
  }

  if (!config.quiet) {
    process.stdout.write(
      buildBanner(config, {
        root: server.root,
        port,
        adminPort,
        adminToken: server.admin.token,
        tunnelUrl: tunnelState.status().publicUrl ?? undefined,
      }),
    );
    // The Host window comes first: no guest link exists until the Host picks a
    // folder and a session type there. The console is loopback-only, and its
    // token travels in the fragment of this URL alone.
    if (config.openConsole) openInBrowser(hostConsoleUrl(adminPort, server.admin.token));
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (!config.quiet) process.stdout.write(`\n  ${signal}: saving open files and shutting down…\n`);
    try {
      await tunnel?.stop();
      tunnelState.setPublicUrl(null);
      await server.close();
      process.exit(0);
    } catch (error) {
      console.error('[codepair] shutdown failed:', error);
      process.exit(1);
    }
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

/** Open a URL with the platform's default handler; never fatal, never logged. */
function openInBrowser(url: string): void {
  const [command, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '', url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    // A missing opener is not an error: the link is already printed.
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // Ignore: the Host can open the printed link instead.
  }
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    console.error(`\n  Configuration error: ${error.message}\n`);
    process.exit(1);
  }
  console.error('\n  CodePair failed to start:\n', error);
  process.exit(1);
});
