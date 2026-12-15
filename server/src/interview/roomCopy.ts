import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AppError } from '../errors.js';

/** The copy never carries history, dependencies or build output. */
const SKIP = new Set(['node_modules', 'dist', 'build', 'out', 'target', 'vendor', 'coverage']);
const MAX_FILES = 4_000;
const MAX_BYTES = 64 * 1024 * 1024;

export interface InterviewCopy {
  root: string;
  files: number;
}

export function interviewCopyTooLarge(): AppError {
  return new AppError(
    409,
    'INTERVIEW_COPY_TOO_LARGE',
    'That project is too large to copy for an interview room. Pick a smaller folder.',
  );
}

/**
 * Two rooms must never share a project root: each has its own document hub, so
 * two guests editing the same file would overwrite each other on save. When the
 * Host picks the folder already open in the main room, the interview room gets
 * its own bounded copy instead of a 409.
 *
 * Hidden entries and symlinks stay behind, so the copy cannot reach outside the
 * project. The copy is removed when its room is deleted.
 */
export async function copyProjectForInterview(source: string, roomId: string): Promise<InterviewCopy> {
  const parent = path.join(os.tmpdir(), 'codepair-interview', roomId);
  const root = path.join(parent, path.basename(source) || 'project');
  let files = 0;
  let bytes = 0;

  const copyDir = async (from: string, to: string): Promise<void> => {
    await fsp.mkdir(to, { recursive: true });
    const entries = await fsp.readdir(from, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.') || SKIP.has(entry.name)) continue;
      const fromPath = path.join(from, entry.name);
      const toPath = path.join(to, entry.name);
      if (entry.isDirectory()) {
        await copyDir(fromPath, toPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const stat = await fsp.stat(fromPath);
      bytes += stat.size;
      files += 1;
      if (files > MAX_FILES || bytes > MAX_BYTES) throw interviewCopyTooLarge();
      await fsp.copyFile(fromPath, toPath);
    }
  };

  try {
    await copyDir(source, root);
    return { root: await fsp.realpath(root), files };
  } catch (error) {
    await fsp.rm(parent, { recursive: true, force: true });
    if (error instanceof AppError) throw error;
    throw new AppError(
      409,
      'INTERVIEW_COPY_UNAVAILABLE',
      'The interview room could not copy that project. Pick a different folder.',
    );
  }
}

/** Remove one interview copy; a failed cleanup must not fail the delete. */
export async function removeInterviewCopy(root: string): Promise<void> {
  await fsp.rm(path.dirname(root), { recursive: true, force: true }).catch(() => undefined);
}
