import fs from 'node:fs/promises';
import path from 'node:path';
import { isNonSymlinkRealpathEquivalent } from '../launcher/pathSecurity.js';
import { pathToFileURL } from 'node:url';

export type DesktopRendererRoute = 'main' | 'pet';

export type DesktopRendererLoadTarget =
  | { kind: 'file'; filePath: string; fileUrl: string }
  | { kind: 'url'; url: string; origin: string };

export type DesktopRuntimeSecurityCode =
  | 'RUNTIME_ROOT_UNTRUSTED'
  | 'RENDERER_ENTRY_MISSING'
  | 'RENDERER_ENTRY_UNTRUSTED'
  | 'PRELOAD_ENTRY_MISSING'
  | 'PRELOAD_ENTRY_UNTRUSTED'
  | 'CHILD_ENTRY_MISSING'
  | 'CHILD_ENTRY_UNTRUSTED'
  | 'DEV_SERVER_URL_INVALID'
  | 'EXTERNAL_URL_INVALID';

export class DesktopRuntimeSecurityError extends Error {
  readonly code: DesktopRuntimeSecurityCode;

  constructor(code: DesktopRuntimeSecurityCode) {
    super(code);
    this.name = 'DesktopRuntimeSecurityError';
    this.code = code;
  }
}

export function selectDesktopDevServerUrl(input: {
  isPackaged: boolean;
  readEnvironment: (name: 'VITE_DEV_SERVER_URL' | 'MAIN_VITE_DEV_SERVER_URL') => string | undefined;
}): string | undefined {
  if (input.isPackaged) return undefined;
  return input.readEnvironment('VITE_DEV_SERVER_URL')
    ?? input.readEnvironment('MAIN_VITE_DEV_SERVER_URL');
}

export async function resolveTrustedRuntimeFile(input: {
  trustedRoot: string;
  candidatePath: string;
  missingCode: DesktopRuntimeSecurityCode;
  unsafeCode: DesktopRuntimeSecurityCode;
}): Promise<string> {
  if (!path.isAbsolute(input.trustedRoot)) {
    throw securityError('RUNTIME_ROOT_UNTRUSTED');
  }

  const lexicalRoot = path.resolve(input.trustedRoot);
  const canonicalRoot = await resolveTrustedRoot(lexicalRoot);

  if (!path.isAbsolute(input.candidatePath)) {
    throw securityError(input.unsafeCode);
  }

  const lexicalCandidate = path.resolve(input.candidatePath);
  if (!isStrictChildPath(lexicalRoot, lexicalCandidate)) {
    throw securityError(input.unsafeCode);
  }

  let candidateStats: import('node:fs').Stats;
  try {
    candidateStats = await fs.lstat(lexicalCandidate);
  } catch (error) {
    if (isMissingFileError(error)) {
      throw securityError(input.missingCode);
    }
    throw securityError(input.unsafeCode);
  }

  if (candidateStats.isSymbolicLink() || !candidateStats.isFile()) {
    throw securityError(input.unsafeCode);
  }

  let canonicalCandidate: string;
  try {
    canonicalCandidate = await fs.realpath(lexicalCandidate);
  } catch {
    throw securityError(input.unsafeCode);
  }

  if (
    !(await isNonSymlinkRealpathEquivalent(lexicalCandidate, canonicalCandidate))
    || !isStrictChildPath(canonicalRoot, canonicalCandidate)
  ) {
    throw securityError(input.unsafeCode);
  }

  return canonicalCandidate;
}

export async function resolveDesktopRendererLoadTarget(input: {
  isPackaged: boolean;
  devServerUrl?: string;
  trustedRoot: string;
  packagedRendererEntry: string;
}): Promise<DesktopRendererLoadTarget> {
  if (!input.isPackaged && input.devServerUrl !== undefined) {
    return resolveDevelopmentRendererTarget(input.devServerUrl);
  }

  const filePath = await resolveTrustedRuntimeFile({
    trustedRoot: input.trustedRoot,
    candidatePath: input.packagedRendererEntry,
    missingCode: 'RENDERER_ENTRY_MISSING',
    unsafeCode: 'RENDERER_ENTRY_UNTRUSTED'
  });
  return {
    kind: 'file',
    filePath,
    fileUrl: pathToFileURL(filePath).toString()
  };
}

export function createDesktopRendererLoadRequest(
  target: DesktopRendererLoadTarget,
  route: DesktopRendererRoute
): { kind: 'file'; filePath: string; options?: { hash: string } }
  | { kind: 'url'; url: string } {
  if (target.kind === 'file') {
    return route === 'pet'
      ? { kind: 'file', filePath: target.filePath, options: { hash: '/pet' } }
      : { kind: 'file', filePath: target.filePath };
  }

  const routeUrl = new URL(target.url);
  if (route === 'pet') routeUrl.hash = '/pet';
  return { kind: 'url', url: routeUrl.href };
}

export function isDesktopNavigationAllowed(
  target: DesktopRendererLoadTarget,
  candidateUrl: string,
  isMainFrame: boolean
): boolean {
  if (!isMainFrame) return false;

  try {
    const candidate = new URL(candidateUrl);
    if (target.kind === 'file') {
      const approved = new URL(target.fileUrl);
      if (candidate.protocol !== 'file:' || approved.protocol !== 'file:' || candidate.search !== '') {
        return false;
      }
      candidate.hash = '';
      approved.hash = '';
      return candidate.href === approved.href;
    }

    const approved = new URL(target.url);
    return (candidate.protocol === 'http:' || candidate.protocol === 'https:')
      && candidate.protocol === approved.protocol
      && candidate.username === ''
      && candidate.password === ''
      && candidate.origin === target.origin;
  } catch {
    return false;
  }
}

export function createDesktopWebPreferences(preload: string): {
  preload: string;
  contextIsolation: true;
  nodeIntegration: false;
  sandbox: true;
  webSecurity: true;
  allowRunningInsecureContent: false;
  nodeIntegrationInWorker: false;
  nodeIntegrationInSubFrames: false;
  webviewTag: false;
} {
  return {
    preload,
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    webviewTag: false
  };
}

export function resolveExternalHttpsUrl(input: unknown): string {
  if (typeof input !== 'string' || input.length === 0 || input.length > 2048) {
    throw securityError('EXTERNAL_URL_INVALID');
  }

  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    throw securityError('EXTERNAL_URL_INVALID');
  }

  if (
    parsed.protocol !== 'https:'
    || parsed.hostname === ''
    || parsed.username !== ''
    || parsed.password !== ''
  ) {
    throw securityError('EXTERNAL_URL_INVALID');
  }
  return parsed.href;
}

async function resolveTrustedRoot(lexicalRoot: string): Promise<string> {
  let rootStats: import('node:fs').Stats;
  try {
    rootStats = await fs.lstat(lexicalRoot);
  } catch {
    throw securityError('RUNTIME_ROOT_UNTRUSTED');
  }

  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    throw securityError('RUNTIME_ROOT_UNTRUSTED');
  }

  let canonicalRoot: string;
  try {
    canonicalRoot = await fs.realpath(lexicalRoot);
  } catch {
    throw securityError('RUNTIME_ROOT_UNTRUSTED');
  }

  if (!(await isNonSymlinkRealpathEquivalent(lexicalRoot, canonicalRoot))) {
    throw securityError('RUNTIME_ROOT_UNTRUSTED');
  }
  return canonicalRoot;
}

function resolveDevelopmentRendererTarget(input: string): DesktopRendererLoadTarget {
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    throw securityError('DEV_SERVER_URL_INVALID');
  }

  const hostname = parsed.hostname.toLowerCase();
  const isLoopback = hostname === 'localhost'
    || hostname === '127.0.0.1'
    || hostname === '[::1]';
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || !isLoopback
    || parsed.username !== ''
    || parsed.password !== ''
  ) {
    throw securityError('DEV_SERVER_URL_INVALID');
  }

  return {
    kind: 'url',
    url: parsed.href,
    origin: parsed.origin
  };
}

function isStrictChildPath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative.length > 0
    && relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative);
}

function samePath(left: string, right: string): boolean {
  const normalizedLeft = path.normalize(left);
  const normalizedRight = path.normalize(right);
  return process.platform === 'win32'
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

function isMissingFileError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

function securityError(code: DesktopRuntimeSecurityCode): DesktopRuntimeSecurityError {
  return new DesktopRuntimeSecurityError(code);
}
