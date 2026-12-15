import type { NextFunction, Request, Response } from 'express';

export interface SecurityHeaderOptions {
  /**
   * Origins allowed to frame this app. Empty (the default) means nobody may.
   * The Host console is the only framer: its loopback origin is passed here on
   * the guest listener, so the Host IDE iframe loads and a remote page cannot.
   */
  frameAncestors?: () => readonly string[];
  /** Origins this app may frame. The console frames the guest IDE origin. */
  frameSources?: () => readonly string[];
}

function clean(origins: readonly string[]): string[] {
  return origins.map((origin) => origin.replace(/\/+$/, '')).filter(Boolean);
}

function policy(options: SecurityHeaderOptions): { csp: string; ancestors: string[] } {
  const ancestors = clean(options.frameAncestors?.() ?? []);
  const sources = clean(options.frameSources?.() ?? []);
  const csp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "img-src 'self' data: blob:",
    "media-src 'self' blob: mediastream:",
    "connect-src 'self' ws: wss:",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    // Same-origin frames are always allowed; the Host console adds its own port.
    `frame-ancestors ${ancestors.length > 0 ? `'self' ${ancestors.join(' ')}` : "'none'"}`,
    ...(sources.length > 0 ? [`frame-src 'self' ${sources.join(' ')}`] : []),
  ].join('; ');
  return { csp, ancestors };
}

/** Security headers shared by the guest app and the loopback admin app. */
export function createSecurityHeaders(options: SecurityHeaderOptions = {}) {
  return (request: Request, response: Response, next: NextFunction): void => {
    const { csp, ancestors } = policy(options);
    response.setHeader('Content-Security-Policy', csp);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    // CSP frame-ancestors wins in current browsers; the legacy header must not
    // contradict it, so it is sent only when nobody may frame the app.
    if (ancestors.length === 0) response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    // WebRTC needs camera/mic/display capture, but only same-origin pages may ask.
    response.setHeader(
      'Permissions-Policy',
      'camera=(self), microphone=(self), display-capture=(self), geolocation=()',
    );
    if (request.path.startsWith('/api')) response.setHeader('Cache-Control', 'no-store');
    next();
  };
}

export const securityHeaders = createSecurityHeaders();
