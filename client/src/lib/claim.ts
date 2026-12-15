const STORAGE_KEY = 'codepair.claim.email';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * The email a guest declares for a domain gate. It is a claim, not a sign-in:
 * the Host still approves every request, and the server never treats it as
 * proof of identity.
 */
export function loadClaimEmail(): string | null {
  try {
    const value = sessionStorage.getItem(STORAGE_KEY);
    return value && EMAIL.test(value) ? value : null;
  } catch {
    return null;
  }
}

export function storeClaimEmail(email: string): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, email.trim().toLowerCase());
  } catch {
    // The tab still works for this request.
  }
}

export function clearClaimEmail(): void {
  try {
    sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore.
  }
}
