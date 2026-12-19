import { AppError } from '../errors.js';

export interface Registration {
  username: string;
  password: string;
  githubUsername: string;
  githubUrl: string;
}

export function objectBody(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError(400, 'INVALID_INPUT', 'Send a JSON object.');
  }
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some(key => !keys.includes(key))) {
    throw new AppError(400, 'INVALID_INPUT', 'The request contains an unsupported field.');
  }
  return body;
}

function username(value: unknown, min: number, max: number): string {
  if (typeof value !== 'string' || value.trim().length < min || value.trim().length > max || !/^[a-z0-9][a-z0-9_-]*$/i.test(value.trim())) {
    throw new AppError(400, 'INVALID_USERNAME', `Use ${min}–${max} letters, numbers, hyphens or underscores; start with a letter or number.`);
  }
  return value.trim().toLowerCase();
}
export function parseUsername(value: unknown): string { return username(value, 7, 15); }
// Existing handles remain usable for sign-in, deletion and profile lookup.
export function parseExistingUsername(value: unknown): string { return username(value, 3, 32); }

function password(value: unknown, max: number): string {
  if (typeof value !== 'string' || [...value].length < 6 || [...value].length > max) {
    throw new AppError(400, 'INVALID_PASSWORD', `Use a password between 6 and ${max} characters. Spaces and Unicode are welcome.`);
  }
  return value;
}
export function parsePassword(value: unknown): string { return password(value, 10); }
// Verify existing credentials without imposing a new creation limit on them.
export function parseExistingPassword(value: unknown): string { return password(value, 128); }

export function parseGithubLink(value: unknown): { githubUsername: string; githubUrl: string } {
  const invalid = () => new AppError(400, 'INVALID_GITHUB_LINK', 'Paste a GitHub profile link such as https://github.com/your-username.');
  if (typeof value !== 'string' || value.length > 300) throw invalid();
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw invalid(); }
  if (url.protocol !== 'https:' || !['github.com', 'www.github.com'].includes(url.hostname) ||
      url.port || url.username || url.password) throw invalid();
  const username = url.pathname.replace(/^\//, '').replace(/\/$/, '');
  if (!/^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/i.test(username)) throw invalid();
  const githubUsername = username.toLowerCase();
  return { githubUsername, githubUrl: `https://github.com/${githubUsername}` };
}

export function parseRegistration(value: unknown): Registration {
  const body = objectBody(value, ['username', 'password', 'githubUrl']);
  return { username: parseUsername(body.username), password: parsePassword(body.password), ...parseGithubLink(body.githubUrl) };
}
