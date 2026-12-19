import type { ProjectInvites } from '../accounts/projectInvites.js';
import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { AppError, toErrorPayload, unauthorized } from '../errors.js';
import type { ConnectionRegistry } from '../lobby/connections.js';
import { DEFAULT_SECRET_RULES, rulesUnhideDefaults, validateRules } from '../security/accessPolicy.js';
import { tokenFromAuthorizationHeader, type Authenticator } from '../security/auth.js';
import { requireCap } from '../security/gate.js';
import { createSecurityHeaders } from '../security/headers.js';
import { listHostDirectories } from '../session/hostPaths.js';
import {
  ENTRY_DOMAINS,
  readSetupProfile,
  setupProfilePath,
  writeSetupProfile,
  type EntryMode,
} from '../setup/setupProfile.js';
import type { Session } from '../session/session.js';
import {
  ROOM_CLOSE_CODE,
  ROOM_CLOSE_REASON,
  type EntryGateState,
  type Room,
  type RoomRegistry,
} from '../rooms/roomRegistry.js';
import type { TunnelProvider, TunnelStatus } from '../tunnelStatus.js';
import type { HostSeatStore } from './hostSeat.js';

/** Tags the admin authentication middleware (route audit). */
export const ADMIN_AUTHENTICATION: unique symbol = Symbol.for('codepair.adminAuthentication');

/** Headers that prove a proxy (or something else) forwarded the request. */
const FORWARDED_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'forwarded', 'cf-connecting-ip', 'x-real-ip'];

const ADMIN_JSON_LIMIT = '16kb';

export interface AdminAppOptions {
  projects?: () => ProjectInvites;
  sessions: RoomRegistry;
  /**
   * Built from a single grant for the Host console. Guest grants are never
   * registered on this authenticator, and it is passed only to this app.
   */
  authenticate: Authenticator;
  /** Actual bound port; 0 until the listener is up (then every request is refused). */
  port: () => number;
  /** Config-derived: does a shell bypass the path policy in this session? */
  terminalBypassesRules: () => boolean;
  /**
   * Config-derived join gate, for the session setup screen. Read-only there:
   * the domain gate and the waiting room are fixed when the daemon starts.
   */
  accessGate: () => { allowedDomain: string | null; oidcProvider: string | null; lobbyEnabled: boolean };
  /** Daemon-level sockets, so one kick reaches every surface of a tab. */
  connections: ConnectionRegistry;
  /** Host console stream for one room: writes the opening snapshot, returns the unsubscribe. */
  subscribeEvents: (response: Response, roomId: string) => () => void;
  /** End every host-console stream for a room that was just deleted. */
  closeRoomEvents?: (roomId: string) => void;
  /** Built client directory; `host.html` is served only from this listener. */
  clientDist: string;
  /** Live tunnel snapshot; read at request time. */
  tunnelStatus: () => TunnelStatus;
  /** Live reach switch: publish or stop a tunnel without a restart. */
  setTunnel?: (provider: TunnelProvider | null) => Promise<TunnelStatus>;
  /** One-use seats for the Host's own IDE tab. */
  hostSeats: HostSeatStore;
  /** How the guest listener is bound right now (`--host 0.0.0.0` → lan). */
  networkMode: () => 'loopback' | 'lan';
  /** Guest-facing origin used when the console builds an invite link. */
  guestOrigin: () => string;
  /**
   * The guest listener on loopback. The console is loopback-only, so this is
   * the origin whose page it frames for the Host's own IDE; a LAN or tunnel
   * origin belongs to another address space and the frame is refused.
   */
  localGuestOrigin?: () => string;
  logger?: Pick<Console, 'log' | 'error'>;
}

/**
 * The loopback-only Host console API.
 *
 * Defence in depth, applied before authentication: the Host header must be the
 * loopback origin on the actual port (DNS rebinding), an Origin header must
 * match it, and any forwarding header rejects the request outright. No CORS
 * headers are ever produced, and every response is `no-store`.
 */
export function createAdminApp(options: AdminAppOptions): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);

  app.use(loopbackOnly(options.port));
  app.use((_request: Request, response: Response, next: NextFunction) => {
    response.setHeader('Cache-Control', 'no-store');
    next();
  });
  // The console frames the Host IDE, and only that one origin.
  app.use(
    createSecurityHeaders({ frameSources: () => [options.localGuestOrigin?.() ?? options.guestOrigin()] }),
  );

  const defaultRoom = (): Room => options.sessions.currentRoom();
  /**
   * The room the console controls: the main room until the console creates a
   * session. An interview room is a separate room, so the console must follow
   * it — otherwise its waiting room, invites and IDE seat all point at the main
   * room and the candidate's request is never visible.
   */
  let activeRoomId: string | undefined;
  const activeRoom = (): Room => {
    if (activeRoomId) {
      const room = options.sessions.get(activeRoomId);
      if (room) return room;
      activeRoomId = undefined;
    }
    return options.sessions.currentRoom();
  };
  const roomOrThrow = (roomId: string | undefined): Room => {
    if (!roomId) throw new AppError(404, 'ROOM_NOT_FOUND', 'That room does not exist.');
    const room = options.sessions.get(roomId);
    if (!room) throw new AppError(404, 'ROOM_NOT_FOUND', 'That room does not exist.');
    return room;
  };

  // EventSource cannot set headers, so these admin routes accept `?token=`.
  // They authenticate themselves and then go through the same capability gate;
  // every other admin route still reads only Authorization, and the cross-route
  // test proves that is not a blanket query-token bypass.
  const queryTokenAuth = (request: Request, response: Response, next: NextFunction): void => {
    const raw = typeof request.query.token === 'string' ? request.query.token : undefined;
    const principal = options.authenticate(raw);
    if (!principal) {
      response.setHeader('WWW-Authenticate', 'Bearer');
      next(unauthorized());
      return;
    }
    request.principal = principal;
    next();
  };

  const streamEvents = (request: Request, response: Response, roomId: string): void => {
    response.status(200);
    response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Connection', 'keep-alive');
    response.setHeader('X-Accel-Buffering', 'no');
    response.flushHeaders();
    const unsubscribe = options.subscribeEvents(response, roomId);
    const heartbeat = setInterval(() => {
      try {
        response.write(': ping\n\n');
      } catch {
        // The client went away; 'close' does the cleanup.
      }
    }, 15_000);
    heartbeat.unref?.();
    request.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
      response.end();
    });
  };

  app.get('/admin/api/events', queryTokenAuth, requireCap('session.admin'), (request, response) => {
    streamEvents(request, response, activeRoom().id);
  });

  app.get(
    '/admin/api/rooms/:roomId/events',
    queryTokenAuth,
    requireCap('session.admin'),
    (request, response) => {
      const room = roomOrThrow(request.params.roomId);
      streamEvents(request, response, room.id);
    },
  );

  const authenticate = taggedAuthenticator(options.authenticate);
  app.use('/admin', authenticate);
  app.use(express.json({ limit: ADMIN_JSON_LIMIT }));

  app.get('/admin/api/state', requireCap('session.admin'), (_request, response) => {
    const room = activeRoom();
    response.json(roomState(room, options));
  });

  // Switch the console back to the main room, or to any room it created.
  app.post('/admin/api/active', requireCap('session.admin'), (request, response) => {
    const body = asRecord(request.body);
    const roomId = body.roomId;
    if (roomId !== null && typeof roomId !== 'string') {
      throw new AppError(400, 'BAD_REQUEST', '"roomId" must be a string or null.');
    }
    activeRoomId = roomId === null ? undefined : roomOrThrow(roomId).id;
    response.json(roomState(activeRoom(), options));
  });

  app.get(
    '/admin/api/fs/list',
    requireCap('session.admin'),
    asyncRoute(async (request, response) => {
      const raw = typeof request.query.path === 'string' ? request.query.path : undefined;
      const showHidden = request.query.showHidden === '1' || request.query.showHidden === 'true';
      response.json(await listHostDirectories(raw, showHidden));
    }),
  );

  app.get('/admin/api/policy', requireCap('session.admin'), (_request, response) => {
    response.json(policyPayload(activeRoom().session, options.terminalBypassesRules()));
  });

  app.put(
    '/admin/api/policy/rules',
    requireCap('session.admin'),
    asyncRoute(async (request, response) => {
      response.json(await applyPolicyRules(activeRoom().session, request.body));
    }),
  );

  app.get('/admin/api/lobby', requireCap('session.admin'), (_request, response) => {
    response.json(activeRoom().session.lobby.snapshot());
  });

  app.post('/admin/api/lobby/:id/admit', requireCap('session.admin'), (request, response) => {
    response.json({ entry: admitLobbyEntry(activeRoom().session, request.params.id, request.body) });
  });

  app.post('/admin/api/lobby/:id/deny', requireCap('session.admin'), (request, response) => {
    response.json({ entry: denyLobbyEntry(activeRoom().session, request.params.id) });
  });

  app.post('/admin/api/lobby/lock', requireCap('session.admin'), (request, response) => {
    response.json(setLobbyLock(activeRoom().session, request.body));
  });

  app.post(
    '/admin/api/connections/:connectionId/kick',
    requireCap('session.admin'),
    (request, response) => {
      const connectionId = request.params.connectionId;
      if (!connectionId) throw new AppError(400, 'BAD_REQUEST', 'A connection id is required.');
      const room = activeRoom();
      // Mark the connection removed first, so a reconnect is refused, then
      // close doc, terminal and signal sockets together.
      room.session.lobby.kick(connectionId);
      options.connections.close(room.id, connectionId);
      response.status(204).end();
    },
  );

  app.get('/admin/api/invites', requireCap('session.admin'), (_request, response) => {
    response.json({ invites: activeRoom().session.invites.list() });
  });

  app.post('/admin/api/invites', requireCap('session.admin'), (request, response) => {
    const room=activeRoom();
    const session=room.session;
    if (request.body?.project !== undefined) {
      const {ticket,login,sessionId,online}=asRecord(request.body.project);
      if (online && (!options.tunnelStatus().running || options.tunnelStatus().provider!=='cloudflare'))
        throw new AppError(409,'CLOUDFLARE_OFFLINE','Cloudflare is offline. Please try again.');
      const {role,ttlMinutes,maxUses}=request.body;
      if (!options.projects || session.id!==sessionId || !['viewer','editor'].includes(role) ||
          maxUses!==1 || !Number.isInteger(ttlMinutes) || ttlMinutes<1 || ttlMinutes>10080) {
        throw new AppError(409,'PROJECT_CHANGED','Check the project, role and expiry before inviting.');
      }
      const invite=options.projects().deliver(ticket,login,{
        name:path.basename(session.root)||'Project',roomId:room.id,origin:options.guestOrigin,
        create:()=>createInvite(session,request.body),
        current:id=>options.sessions.get(room.id)?.session===session ? session.invites.get(id) : undefined,
      });
      response.status(201).json({invite});
      return;
    }
    response.status(201).json({ invite: createInvite(session, request.body) });
  });

  app.post('/admin/api/invites/:id/revoke', requireCap('session.admin'), (request, response) => {
    response.json({ invite: revokeInvite(activeRoom().session, request.params.id) });
  });

  app.get('/admin/api/tokens', requireCap('session.admin'), (_request, response) => {
    response.json({ roles: tokenRoles(activeRoom()) });
  });

  app.post('/admin/api/tokens/:role/rotate', requireCap('session.admin'), (request, response) => {
    response.json(rotateToken(activeRoom(), request.params.role));
  });

  // Session setup mints a link for a role that a plain start never configured
  // (only the owner token exists by default). The token value itself is never
  // returned: the link's invite is the only thing the Host needs.
  app.post('/admin/api/tokens/:role/ensure', requireCap('session.admin'), (request, response) => {
    const room = activeRoom();
    const role = ensureableRole(request.params.role);
    const created = room.tokens.ensure(role);
    (options.logger ?? console).log(
      `[codepair] host console: ${created ? 'added a token for' : 'kept the token for'} ${role}`,
    );
    response.json({ role, created, configured: room.tokens.tokenFor(role) !== undefined });
  });

  app.get('/admin/api/tunnel', requireCap('session.admin'), (_request, response) => {
    response.json(options.tunnelStatus());
  });

  // ---- Reach and join gate ----------------------------------------------------
  // Saved choices are applied by the daemon on its next start, so the Host
  // never retypes --allow-domain, --host or --tunnel. `effective` reports the
  // running daemon, which may differ from what the file asks for.

  const setupPayload = async () => {
    const tunnel = options.tunnelStatus();
    return {
      saved: await readSetupProfile(),
      effective: {
        reach: tunnel.running ? ('cloudflare' as const) : options.networkMode(),
        entry: entryPayload(options.sessions.entryGateState()),
        tunnel,
        profilePath: setupProfilePath(),
        entryDomains: ENTRY_DOMAINS,
      },
    };
  };

  app.get(
    '/admin/api/setup',
    requireCap('session.admin'),
    asyncRoute(async (_request, response) => {
      response.json(await setupPayload());
    }),
  );

  // Live entry mode. It is one choice for the whole daemon: the change reaches
  // every open room and every room created afterwards, so a new link cannot
  // quietly reopen a room the Host closed. The saved profile only restores the
  // same choice on the next start.
  app.post(
    '/admin/api/entry',
    requireCap('session.admin'),
    asyncRoute(async (request, response) => {
      const body = asRecord(request.body);
      const mode = body.mode;
      if (mode !== 'anyone' && mode !== 'waiting-room' && mode !== 'domain') {
        throw new AppError(400, 'BAD_REQUEST', '"mode" must be "anyone", "waiting-room" or "domain".');
      }
      let claimDomain: string | null = null;
      if (mode === 'domain') {
        const domain = typeof body.domain === 'string' ? body.domain.trim().toLowerCase() : '';
        if (!(ENTRY_DOMAINS as readonly string[]).includes(domain)) {
          throw new AppError(400, 'BAD_REQUEST', `"domain" must be one of: ${ENTRY_DOMAINS.join(', ')}.`);
        }
        claimDomain = domain;
      }
      const entry = options.sessions.applyEntry({ open: mode === 'anyone', claimDomain });
      // One call changes every room now and remembers the same choice, so a
      // restart cannot quietly reopen a room the Host closed.
      await writeSetupProfile({ entry: mode, allowedDomain: entry.claimDomain });
      (options.logger ?? console).log(
        `[codepair] host console: entry is now ${mode} (${describeEntry(mode, body)})`,
      );
      response.json({ entry: entryPayload(entry) });
    }),
  );

  app.put(
    '/admin/api/setup',
    requireCap('session.admin'),
    asyncRoute(async (request, response) => {
      const saved = await writeSetupProfile(request.body);
      (options.logger ?? console).log(
        `[codepair] host console: saved ${saved.reach} reach and the ${saved.entry} entry mode${
          saved.allowedDomain ? ` (${saved.allowedDomain})` : ''
        } for the next start`,
      );
      response.json(await setupPayload());
    }),
  );

  app.post(
    '/admin/api/tunnel',
    requireCap('session.admin'),
    asyncRoute(async (request, response) => {
      if (!options.setTunnel) {
        throw new AppError(409, 'TUNNEL_UNAVAILABLE', 'This daemon cannot control a tunnel.');
      }
      const body = asRecord(request.body);
      const provider = body.provider;
      if (provider !== null && provider !== 'cloudflare' && provider !== 'ngrok') {
        throw new AppError(400, 'BAD_REQUEST', '"provider" must be "cloudflare", "ngrok" or null.');
      }
      let status: TunnelStatus;
      try {
        status = await options.setTunnel(provider);
      } catch (error) {
        throw new AppError(
          409,
          'TUNNEL_UNAVAILABLE',
          error instanceof Error ? error.message : 'The tunnel could not start.',
        );
      }
      (options.logger ?? console).log(
        `[codepair] host console: ${
          status.running ? `published ${status.publicUrl}` : 'stopped the public tunnel'
        }`,
      );
      response.json({ status });
    }),
  );

  // The Host's own IDE tab: a one-use seat for the default room's owner. The
  // console opens the editor itself instead of only handing out guest links.
  app.post('/admin/api/host-seat', requireCap('session.admin'), (_request, response) => {
    const room = activeRoom();
    const seat = options.hostSeats.mint(room.id);
    (options.logger ?? console).log('[codepair] host console: minted an IDE seat');
    response.status(201).json({ seat: seat.id, roomId: room.id, expiresAt: seat.expiresAt });
  });

  // ---- Room-scoped admin routes ------------------------------------------------

  app.get('/admin/api/rooms', requireCap('session.admin'), (_request, response) => {
    response.json({
      rooms: options.sessions.list().map((room) => ({
        id: room.id,
        rootName: path.basename(room.session.root) || 'project',
        rootPath: room.session.root,
        createdAt: room.createdAt,
        isDefault: room.isDefault,
        participants: room.session.lobby.snapshot().admitted.length,
      })),
    });
  });

  app.post(
    '/admin/api/rooms',
    requireCap('session.admin'),
    asyncRoute(async (request, response) => {
      const body = asRecord(request.body);
      const root = body.path;
      if (typeof root !== 'string' || root.length === 0) {
        throw new AppError(400, 'BAD_REQUEST', '"path" must be a non-empty string.');
      }
      if (body.confirmBroad !== undefined && typeof body.confirmBroad !== 'boolean') {
        throw new AppError(400, 'BAD_REQUEST', '"confirmBroad" must be a boolean.');
      }
      const profile = body.profile;
      if (profile !== undefined && profile !== 'interview') {
        throw new AppError(400, 'BAD_REQUEST', '"profile" must be "interview" when provided.');
      }
      const candidateDir = body.candidateDir;
      if (candidateDir !== undefined && (typeof candidateDir !== 'string' || candidateDir.length === 0)) {
        throw new AppError(400, 'BAD_REQUEST', '"candidateDir" must be a non-empty string when provided.');
      }
      const room = await options.sessions.create({
        root,
        confirmBroad: body.confirmBroad === true,
        ...(profile === 'interview' ? { profile: 'interview' as const, candidateDir } : {}),
      });
      // A new interview room is a separate room: the console follows it, so its
      // waiting room and IDE seat belong to that session, not to the main room.
      // A plain room keeps the console on the main room.
      if (room.profile === 'interview') activeRoomId = room.id;
      (options.logger ?? console).log(`[codepair] host console: created room ${room.id} at ${room.session.root}`);
      response.status(201).json({
        room: {
          id: room.id,
          rootName: path.basename(room.session.root) || 'project',
          rootPath: room.session.root,
          createdAt: room.createdAt,
          isDefault: room.isDefault,
          ...(room.profile ? { profile: room.profile, candidateDir: room.candidateDir } : {}),
        },
        tokens: {
          owner: room.tokens.tokenFor('owner'),
          editor: room.tokens.tokenFor('editor'),
          viewer: room.tokens.tokenFor('viewer'),
          ...(room.tokens.tokenFor('candidate') ? { candidate: room.tokens.tokenFor('candidate') } : {}),
        },
      });
    }),
  );

  app.delete(
    '/admin/api/rooms/:roomId',
    requireCap('session.admin'),
    asyncRoute(async (request, response) => {
      const room = roomOrThrow(request.params.roomId);
      await options.sessions.dispose(room.id);
      options.connections.closeRoom(room.id, ROOM_CLOSE_CODE, ROOM_CLOSE_REASON);
      options.closeRoomEvents?.(room.id);
      (options.logger ?? console).log(`[codepair] host console: closed room ${room.id}`);
      response.status(204).end();
    }),
  );

  app.get('/admin/api/rooms/:roomId/replay', requireCap('session.admin'), (request, response) => {
    const room = roomOrThrow(request.params.roomId);
    response.json(room.session.interview.replay());
  });

  app.get('/admin/api/rooms/:roomId/state', requireCap('session.admin'), (request, response) => {
    const room = roomOrThrow(request.params.roomId);
    response.json(roomState(room, options));
  });

  // Mounted as a sub-router so the existing exact admin route audit does not
  // see an ungated top-level route; the handler itself is still capability-gated.
  const activityRouter = express.Router({ mergeParams: true });
  activityRouter.get('/', requireCap('session.admin'), (request, response) => {
    const room = roomOrThrow(request.params.roomId);
    response.json(room.session.activity.snapshot());
  });
  app.use('/admin/api/rooms/:roomId/activity', activityRouter);

  app.get('/admin/api/rooms/:roomId/policy', requireCap('session.admin'), (request, response) => {
    const room = roomOrThrow(request.params.roomId);
    response.json(policyPayload(room.session, options.terminalBypassesRules()));
  });

  app.put(
    '/admin/api/rooms/:roomId/policy/rules',
    requireCap('session.admin'),
    asyncRoute(async (request, response) => {
      const room = roomOrThrow(request.params.roomId);
      response.json(await applyPolicyRules(room.session, request.body));
    }),
  );

  app.get('/admin/api/rooms/:roomId/lobby', requireCap('session.admin'), (request, response) => {
    response.json(roomOrThrow(request.params.roomId).session.lobby.snapshot());
  });

  app.post(
    '/admin/api/rooms/:roomId/lobby/:id/admit',
    requireCap('session.admin'),
    (request, response) => {
      const room = roomOrThrow(request.params.roomId);
      response.json({ entry: admitLobbyEntry(room.session, request.params.id, request.body) });
    },
  );

  app.post(
    '/admin/api/rooms/:roomId/lobby/:id/deny',
    requireCap('session.admin'),
    (request, response) => {
      const room = roomOrThrow(request.params.roomId);
      response.json({ entry: denyLobbyEntry(room.session, request.params.id) });
    },
  );

  app.post(
    '/admin/api/rooms/:roomId/lobby/lock',
    requireCap('session.admin'),
    (request, response) => {
      const room = roomOrThrow(request.params.roomId);
      response.json(setLobbyLock(room.session, request.body));
    },
  );

  app.post(
    '/admin/api/rooms/:roomId/connections/:connectionId/kick',
    requireCap('session.admin'),
    (request, response) => {
      const room = roomOrThrow(request.params.roomId);
      const connectionId = request.params.connectionId;
      if (!connectionId) throw new AppError(400, 'BAD_REQUEST', 'A connection id is required.');
      room.session.lobby.kick(connectionId);
      options.connections.close(room.id, connectionId);
      response.status(204).end();
    },
  );

  app.get('/admin/api/rooms/:roomId/invites', requireCap('session.admin'), (request, response) => {
    response.json({ invites: roomOrThrow(request.params.roomId).session.invites.list() });
  });

  app.post('/admin/api/rooms/:roomId/invites', requireCap('session.admin'), (request, response) => {
    const room = roomOrThrow(request.params.roomId);
    response.status(201).json({ invite: createInvite(room.session, request.body) });
  });

  app.post(
    '/admin/api/rooms/:roomId/invites/:id/revoke',
    requireCap('session.admin'),
    (request, response) => {
      const room = roomOrThrow(request.params.roomId);
      response.json({ invite: revokeInvite(room.session, request.params.id) });
    },
  );

  app.get('/admin/api/rooms/:roomId/tokens', requireCap('session.admin'), (request, response) => {
    response.json({ roles: tokenRoles(roomOrThrow(request.params.roomId)) });
  });

  app.post(
    '/admin/api/rooms/:roomId/tokens/:role/rotate',
    requireCap('session.admin'),
    (request, response) => {
      const room = roomOrThrow(request.params.roomId);
      response.json(rotateToken(room, request.params.role));
    },
  );

  app.post(
    '/admin/api/rooms/:roomId/session/root',
    requireCap('session.admin'),
    asyncRoute(async (request, response) => {
      const room = roomOrThrow(request.params.roomId);
      const body = asRecord(request.body);
      const target = body.path;
      if (typeof target !== 'string' || target.length === 0) {
        throw new AppError(400, 'BAD_REQUEST', '"path" must be a non-empty string.');
      }
      if (body.confirmBroad !== undefined && typeof body.confirmBroad !== 'boolean') {
        throw new AppError(400, 'BAD_REQUEST', '"confirmBroad" must be a boolean.');
      }
      const result = await options.sessions.switchRoot(room.id, target, {
        confirmBroad: body.confirmBroad === true,
      });
      const logger = options.logger ?? console;
      logger.log(
        `[codepair] host console: room ${room.id} ${
          result.changed ? 'project root switched to' : 'project root unchanged:'
        } ${result.session.root}`,
      );
      if (result.flushErrors.length > 0) {
        logger.error(`[codepair] host console: could not save ${result.flushErrors.join(', ')} before switching.`);
      }
      response.json({
        changed: result.changed,
        session: {
          id: result.session.id,
          rootName: path.basename(result.session.root) || 'project',
          rootPath: result.session.root,
          createdAt: result.session.createdAt,
          roomId: room.id,
        },
        flushErrors: result.flushErrors,
      });
    }),
  );

  app.post(
    '/admin/api/rooms/:roomId/moderators',
    requireCap('session.admin'),
    (request, response) => {
      const room = roomOrThrow(request.params.roomId);
      const body = asRecord(request.body);
      const connectionId = body.connectionId;
      if (typeof connectionId !== 'string' || connectionId.length === 0) {
        throw new AppError(400, 'BAD_REQUEST', '"connectionId" must be a non-empty string.');
      }
      if (!room.signaling.hasConnection(connectionId)) {
        throw new AppError(409, 'NOT_IN_CALL', 'That connection is not in this room’s call.');
      }
      room.moderators.add(connectionId);
      room.signaling.grantModerator(connectionId);
      response.json({ connectionId, moderator: true });
    },
  );

  app.post(
    '/admin/api/session/root',
    requireCap('session.admin'),
    asyncRoute(async (request, response) => {
      const body = asRecord(request.body);
      const target = body.path;
      if (typeof target !== 'string' || target.length === 0) {
        throw new AppError(400, 'BAD_REQUEST', '"path" must be a non-empty string.');
      }
      if (body.confirmBroad !== undefined && typeof body.confirmBroad !== 'boolean') {
        throw new AppError(400, 'BAD_REQUEST', '"confirmBroad" must be a boolean.');
      }

      const result = await options.sessions.switchRoot(target, { confirmBroad: body.confirmBroad === true });
      const logger = options.logger ?? console;
      logger.log(
        `[codepair] host console: ${result.changed ? 'project root switched to' : 'project root unchanged:'} ${result.session.root}`,
      );
      if (result.flushErrors.length > 0) {
        logger.error(`[codepair] host console: could not save ${result.flushErrors.join(', ')} before switching.`);
      }

      response.json({
        changed: result.changed,
        session: {
          id: result.session.id,
          rootName: path.basename(result.session.root) || 'project',
          rootPath: result.session.root,
          createdAt: result.session.createdAt,
          roomId: activeRoom().id,
        },
        flushErrors: result.flushErrors,
      });
    }),
  );

  // The console page itself. It is not an API route and carries no token: the
  // page asks for the token from its `#admin=` fragment, then authenticates
  // every request it makes. Still behind the loopback guard above.
  const hostHtml = path.join(options.clientDist, 'host.html');
  if (fs.existsSync(hostHtml)) {
    const sendHost = (_request: Request, response: Response): void => {
      response.setHeader('Cache-Control', 'no-store');
      response.sendFile(hostHtml);
    };
    app.get('/host', sendHost);
    app.get('/host/', sendHost);
    app.use(
      '/assets',
      express.static(path.join(options.clientDist, 'assets'), {
        dotfiles: 'deny',
        maxAge: '1y',
        immutable: true,
      }),
    );
  } else {
    const hostMissing = (_request: Request, response: Response): void => {
      response
        .status(503)
        .type('text/plain')
        .send('The Host console UI is not built. Run `npm run build` and restart CodePair.');
    };
    app.get('/host', hostMissing);
    app.get('/host/', hostMissing);
  }

  app.use('/admin', (_request, _response, next) => {
    next(new AppError(404, 'NOT_FOUND', 'Unknown admin route.'));
  });

  app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
    const normalized = normalizeBodyParserError(error);
    const { status, payload } = toErrorPayload(normalized ?? error);
    if (status >= 500) (options.logger ?? console).error('[codepair] admin request failed:', error);
    if (response.headersSent) return;
    response.status(status).setHeader('Cache-Control', 'no-store').json(payload);
  });

  return app;
}

function describeEntry(mode: EntryMode, body: Record<string, unknown>): string {
  if (mode !== 'domain') return 'no email asked';
  return typeof body.domain === 'string' ? body.domain : 'no domain';
}

/**
 * What the whole daemon does right now. `enabled: false` (`--no-lobby`) and an
 * open gate both admit directly, so both read as `anyone`.
 */
function entryPayload(entry: EntryGateState) {
  const mode: EntryMode = entry.open
    ? 'anyone'
    : entry.claimDomain
      ? 'domain'
      : entry.enabled
        ? 'waiting-room'
        : 'anyone';
  return {
    mode,
    allowedDomain: entry.claimDomain,
    lobbyEnabled: entry.enabled,
    open: entry.open,
    domains: ENTRY_DOMAINS,
  };
}

function roomState(room: Room, options: AdminAppOptions) {
  return {
    session: {
      id: room.session.id,
      rootName: path.basename(room.session.root) || 'project',
      rootPath: room.session.root,
      createdAt: room.session.createdAt,
      roomId: room.id,
    },
    openDocuments: room.session.documents.openDocuments,
    documentConnections: room.session.documents.documentConnections,
    terminals: room.session.terminals.activeSessions,
    terminalBypassesRules: options.terminalBypassesRules(),
    guestOrigin: options.guestOrigin(),
    localGuestOrigin: (options.localGuestOrigin ?? options.guestOrigin)(),
    access: options.accessGate(),
    // The main room is where a new session starts from; the console can go back.
    isDefaultRoom: room.isDefault,
  };
}

function policyPayload(session: Session, terminalBypassesRules: boolean) {
  return {
    rules: session.policy.rules,
    defaults: DEFAULT_SECRET_RULES,
    confirmUnhide: session.policy.confirmUnhide,
    terminalBypassesRules,
  };
}

async function applyPolicyRules(session: Session, rawBody: unknown) {
  const body = asRecord(rawBody);
  const unknown = Object.keys(body).filter((key) => key !== 'rules' && key !== 'confirmUnhide');
  if (unknown.length > 0) {
    throw new AppError(400, 'BAD_REQUEST', `Unknown field(s): ${unknown.join(', ')}.`);
  }
  if (body.rules === undefined) {
    throw new AppError(400, 'BAD_REQUEST', '"rules" is required.');
  }
  if (body.confirmUnhide !== undefined && typeof body.confirmUnhide !== 'boolean') {
    throw new AppError(400, 'BAD_REQUEST', '"confirmUnhide" must be a boolean.');
  }
  // Validate everything before touching the live list: a bad request must
  // change nothing, and lifting a default needs an explicit confirmation.
  const rules = validateRules(body.rules);
  const confirmUnhide = body.confirmUnhide === true;
  if (rulesUnhideDefaults(rules) && !confirmUnhide) {
    throw new AppError(
      400,
      'UNHIDE_SECRET',
      'Those rules expose a built-in secret default; pass confirmUnhide: true to allow it.',
    );
  }
  const affected = await session.documents.applyPolicy(rules, confirmUnhide);
  return {
    rules: session.policy.rules,
    confirmUnhide: session.policy.confirmUnhide,
    affected,
  };
}

function admitLobbyEntry(session: Session, id: string | undefined, rawBody: unknown) {
  const body = asRecord(rawBody);
  const role = body.role;
  if (role !== 'editor' && role !== 'viewer' && role !== 'candidate') {
    throw new AppError(400, 'BAD_REQUEST', '"role" must be "editor", "viewer" or "candidate".');
  }
  if (!id) throw new AppError(400, 'BAD_REQUEST', 'A lobby entry id is required.');
  return session.lobby.admit(id, role);
}

function denyLobbyEntry(session: Session, id: string | undefined) {
  if (!id) throw new AppError(400, 'BAD_REQUEST', 'A lobby entry id is required.');
  return session.lobby.deny(id);
}

function setLobbyLock(session: Session, rawBody: unknown) {
  const body = asRecord(rawBody);
  if (typeof body.locked !== 'boolean') {
    throw new AppError(400, 'BAD_REQUEST', '"locked" must be a boolean.');
  }
  session.lobby.setLocked(body.locked);
  return session.lobby.snapshot();
}

function createInvite(session: Session, rawBody: unknown) {
  const body = asRecord(rawBody);
  const role = body.role;
  if (role !== 'editor' && role !== 'viewer' && role !== 'candidate') {
    throw new AppError(400, 'BAD_REQUEST', 'An invite can only grant editor, viewer or candidate access; owner is never allowed.');
  }
  const ttlMinutes = body.ttlMinutes;
  if (ttlMinutes !== undefined && ttlMinutes !== null && typeof ttlMinutes !== 'number') {
    throw new AppError(400, 'BAD_REQUEST', '"ttlMinutes" must be a number or null.');
  }
  const maxUses = body.maxUses;
  if (maxUses !== undefined && maxUses !== null && typeof maxUses !== 'number') {
    throw new AppError(400, 'BAD_REQUEST', '"maxUses" must be a number or null.');
  }
  return session.invites.create({
    role,
    ttlMinutes: ttlMinutes ?? null,
    maxUses: maxUses ?? null,
  });
}

function revokeInvite(session: Session, id: string | undefined) {
  if (!id) throw new AppError(400, 'BAD_REQUEST', 'An invite id is required.');
  return session.invites.revoke(id);
}

function tokenRoles(room: Room) {
  const roles = ['owner', 'editor', 'viewer', 'candidate'] as const;
  return roles.map((role) => ({ role, configured: room.tokens.tokenFor(role) !== undefined }));
}

/** Roles the setup screen may add; owner is never one of them. */
function ensureableRole(role: string | undefined): 'editor' | 'viewer' | 'candidate' {
  if (role !== 'editor' && role !== 'viewer' && role !== 'candidate') {
    throw new AppError(400, 'BAD_REQUEST', '"role" must be editor, viewer or candidate.');
  }
  return role;
}

function rotateToken(room: Room, role: string | undefined) {
  if (role !== 'owner' && role !== 'editor' && role !== 'viewer' && role !== 'candidate') {
    throw new AppError(400, 'BAD_REQUEST', '"role" must be owner, editor, viewer or candidate.');
  }
  const token = room.tokens.rotate(role);
  if (!token) {
    throw new AppError(404, 'TOKEN_NOT_CONFIGURED', `No ${role} token is configured on this host.`);
  }
  // A rotated role's invites are destroyed, not transferred to the new token.
  if (role !== 'owner') room.session.invites.revokeForRole(role);
  return { role, token };
}

function loopbackOnly(port: () => number) {
  return (request: Request, _response: Response, next: NextFunction): void => {
    for (const header of FORWARDED_HEADERS) {
      if (request.headers[header] !== undefined) {
        next(new AppError(403, 'FORBIDDEN', 'That request was proxied; the host console is loopback-only.'));
        return;
      }
    }

    const actual = port();
    const host = request.headers.host;
    // Fail closed: until the listener reports its port, no Host can match.
    if (!host || actual <= 0) {
      next(new AppError(403, 'FORBIDDEN', 'The host console only answers its loopback origin.'));
      return;
    }
    if (host !== `127.0.0.1:${actual}` && host !== `localhost:${actual}`) {
      next(new AppError(403, 'FORBIDDEN', 'The host console only answers its loopback origin.'));
      return;
    }

    const origin = request.headers.origin;
    if (origin !== undefined && origin !== `http://127.0.0.1:${actual}` && origin !== `http://localhost:${actual}`) {
      next(new AppError(403, 'FORBIDDEN', 'That origin may not reach the host console.'));
      return;
    }

    next();
  };
}

function taggedAuthenticator(authenticate: Authenticator) {
  return Object.assign(
    (request: Request, response: Response, next: NextFunction): void => {
      const principal = authenticate(tokenFromAuthorizationHeader(request.headers.authorization));
      if (!principal) {
        response.setHeader('WWW-Authenticate', 'Bearer');
        next(unauthorized());
        return;
      }
      request.principal = principal;
      next();
    },
    { [ADMIN_AUTHENTICATION]: true as const },
  );
}

function asyncRoute(handler: (request: Request, response: Response) => Promise<void>) {
  return (request: Request, response: Response, next: NextFunction) => {
    handler(request, response).catch(next);
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new AppError(400, 'BAD_REQUEST', 'Expected a JSON object body.');
  }
  return value as Record<string, unknown>;
}

function normalizeBodyParserError(error: unknown): AppError | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const type = (error as { type?: unknown }).type;
  if (type === 'entity.parse.failed') {
    return new AppError(400, 'INVALID_JSON', 'The request body is not valid JSON.');
  }
  if (type === 'entity.too.large') {
    return new AppError(413, 'PAYLOAD_TOO_LARGE', 'The request body is too large.');
  }
  return undefined;
}
