// Google Drive access for the AI Studio bridge through the Google Workspace CLI (gws), so OAuth
// credentials stay inside gws and never pass through Crossfeed.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { check, Fault, object, privateDirectory } from './security.ts';

export const PROMPT_MIME = 'application/vnd.google-makersuite.prompt';
export interface DriveMeta { id: string; name: string; mimeType: string; version: string; modifiedTime: string; size?: string; md5Checksum?: string; headRevisionId?: string }
/**
 * What tells one saved state of the file from another. Drive's `version` alone is not enough: AI Studio's own saves were
 * seen to leave it unchanged (30 Nov 2026, version 4 before and after two new turns), so the time, revision and checksum count too.
 */
export const changeKey = (meta: DriveMeta) => [meta.version, meta.modifiedTime, meta.headRevisionId ?? '', meta.md5Checksum ?? '', meta.size ?? ''].join('|');
export type Runner = (args: string[], cwd?: string) => { status: number | null; stdout: string };
// gws reads --upload and writes --output only inside its working directory, so file transfers run in the scratch folder.
// configDir selects a separate gws sign-in (GOOGLE_WORKSPACE_CLI_CONFIG_DIR), such as the Google account AI Studio uses.
export const gwsRunner = (binary = 'gws', configDir?: string): Runner => (args, cwd) => {
  const env = configDir ? { ...process.env, GOOGLE_WORKSPACE_CLI_CONFIG_DIR: configDir } : process.env;
  const result = spawnSync(binary, args, { cwd, env, encoding: 'utf8', timeout: 60_000, maxBuffer: 80 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  return { status: result.status, stdout: result.stdout ?? '' };
};
const FILE_ID = /^[A-Za-z0-9_-]{10,128}$/;
function json(run: Runner, args: string[]) {
  const result = run(args);
  check(result.status === 0, 'Google Drive request failed through gws; run gws auth status', 502, 'studio_drive');
  try { return JSON.parse(result.stdout.slice(result.stdout.indexOf('{'))); }
  catch { throw new Fault(502, 'studio_drive', 'gws returned unreadable output'); }
}

export class DriveSource {
  declare run: Runner; declare id: string; declare scratch: string;
  constructor(id: string, scratch: string, run: Runner = gwsRunner()) {
    check(FILE_ID.test(id), 'Use the Drive file id of the AI Studio conversation');
    privateDirectory(scratch);
    this.id = id; this.scratch = scratch; this.run = run;
  }
  meta(): DriveMeta {
    const meta = json(this.run, ['drive', 'files', 'get', '--params', JSON.stringify({ fileId: this.id, fields: 'id,name,mimeType,version,modifiedTime,size,md5Checksum,headRevisionId' })]);
    check(object(meta) && meta.id === this.id && typeof meta.version === 'string', 'Drive returned no file metadata', 502, 'studio_drive');
    check(meta.mimeType === PROMPT_MIME, `That Drive file is not an AI Studio conversation (${meta.mimeType})`, 400, 'studio_format');
    return meta as unknown as DriveMeta;
  }
  download() {
    const name = `${this.id}.${process.pid}.download`, target = path.join(this.scratch, name);
    fs.rmSync(target, { force: true });
    const result = this.run(['drive', 'files', 'get', '--params', JSON.stringify({ fileId: this.id, alt: 'media' }), '--output', name], this.scratch);
    check(result.status === 0, 'Could not download the conversation from Drive', 502, 'studio_drive');
    check(fs.existsSync(target), 'gws did not save the downloaded conversation', 502, 'studio_drive');
    try { return fs.readFileSync(target, 'utf8'); } finally { fs.rmSync(target, { force: true }); }
  }
  /** Uploads only if Drive still holds what was read (same change key and, when given, the same content), then reads it back to prove it landed. */
  upload(expected: string, next: string, before?: string) {
    const now = this.meta();
    const conflict = 'AI Studio saved the conversation while Crossfeed worked; nothing was written. Run the step again';
    check(changeKey(now) === expected, conflict, 409, 'studio_conflict');
    if (before !== undefined) check(this.download() === before, conflict, 409, 'studio_conflict');
    const name = `${this.id}.${process.pid}.upload.json`, source = path.join(this.scratch, name);
    fs.writeFileSync(source, next, { mode: 0o600 });
    try {
      const result = this.run(['drive', 'files', 'update', '--params', JSON.stringify({ fileId: this.id }), '--upload', name, '--upload-content-type', PROMPT_MIME], this.scratch);
      check(result.status === 0, 'Drive refused the update', 502, 'studio_drive');
    } finally { fs.rmSync(source, { force: true }); }
    check(this.download() === next, 'Drive does not hold the staged message after the update; check the conversation by hand', 502, 'studio_drive');
    return this.meta();
  }
}

/** AI Studio conversations on Drive, newest first, optionally filtered by a name fragment. */
export function listConversations(run: Runner = gwsRunner(), name?: string) {
  const clauses = [`mimeType='${PROMPT_MIME}'`, 'trashed=false'];
  if (name) { check(name.length <= 200 && !/['\\]/.test(name), 'Invalid name filter'); clauses.push(`name contains '${name}'`); }
  const result = json(run, ['drive', 'files', 'list', '--params', JSON.stringify({ q: clauses.join(' and '), orderBy: 'modifiedTime desc', pageSize: 20, fields: 'files(id,name,modifiedTime,version)' })]);
  return Array.isArray(result.files) ? result.files as Pick<DriveMeta, 'id' | 'name' | 'modifiedTime' | 'version'>[] : [];
}
