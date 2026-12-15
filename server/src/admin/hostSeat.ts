import { randomBytes } from 'node:crypto';
import { AppError } from '../errors.js';

/** A seat lives two minutes and is spent by its first redeem. */
export const HOST_SEAT_TTL_MS = 120_000;
const SEAT_BYTES = 18;

export interface HostSeat {
  readonly id: string;
  readonly roomId: string;
  readonly expiresAt: number;
}

/** Unknown, expired and spent seats answer the same way. */
export function seatNotFound(): AppError {
  return new AppError(404, 'SEAT_INVALID', 'This editor seat is no longer valid. Open the host IDE again.');
}

export interface HostSeatOptions {
  /** Injectable clock for expiry tests. */
  now?: () => number;
  ttlMs?: number;
}

/**
 * Seats for the Host's own IDE tab. Minting happens only on the loopback admin
 * listener; redeeming happens once on the guest listener, where the seat is
 * exchanged for the default room's owner token. A copied IDE URL cannot be
 * replayed, because a seat is spent by its first redeem.
 */
export class HostSeatStore {
  private readonly seats = new Map<string, HostSeat>();
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(options: HostSeatOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = options.ttlMs ?? HOST_SEAT_TTL_MS;
  }

  mint(roomId: string): HostSeat {
    this.prune();
    const seat: HostSeat = {
      id: randomBytes(SEAT_BYTES).toString('base64url'),
      roomId,
      expiresAt: this.now() + this.ttlMs,
    };
    this.seats.set(seat.id, seat);
    return seat;
  }

  /** Spend a seat: the same id never works twice. */
  redeem(id: string | undefined): HostSeat {
    if (!id) throw seatNotFound();
    const seat = this.seats.get(id);
    if (!seat) throw seatNotFound();
    this.seats.delete(id);
    if (seat.expiresAt <= this.now()) throw seatNotFound();
    return seat;
  }

  dispose(): void {
    this.seats.clear();
  }

  private prune(): void {
    const now = this.now();
    for (const [id, seat] of this.seats) {
      if (seat.expiresAt <= now) this.seats.delete(id);
    }
  }
}
