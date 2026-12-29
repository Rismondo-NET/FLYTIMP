import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { rm } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { vendorSelectionHash } from './vendor-feed.js';
import { githubSelectionHash } from './github-releases.js';
import { assertRecipeTemplateText, assertReleaseTemplateText } from './script-template-text.js';

export const contentFingerprintNormalizationVersion = 3;
// Replay corrections invalidate assessment claims without changing stored fingerprints/build keys.
export const contentAssessmentRevision = 4;

// This protocol only reads retained artifacts or replays generation in a scratch folder.
// It does not use the Graph bridge or invoke the Content Prep Tool.
export function contentArtifacts(root, payload, timeoutMs = 60000, { spawnProcess = spawn } = {}) {
  const result = new Promise((resolve, reject) => {
    // Preview replays the package generator: the same reserved-text refusal as a build. The tool
    // matches its mode without regard to case, so only an exact measure request is exempt.
    if (payload.mode !== 'measure') assertRecipeTemplateText(payload.recipe);
    if (payload.mode !== 'measure') assertReleaseTemplateText(payload.release);
    if (payload.mode === 'preview' && payload.recipe?.source === 'vendor') {
      const r = payload.release,
        retained = payload.build?.release;
      if (
        !r?.sourceFingerprint ||
        r.vendor?.selectionHash !== vendorSelectionHash(payload.recipe) ||
        r.sourceFingerprint !== retained?.sourceFingerprint ||
        r.uri !== retained.uri ||
        r.type !== retained.type ||
        r.version !== retained.version ||
        r.sha256 !== retained.sha256 ||
        r.type !== payload.recipe.vendorFeed.installerType
      )
        throw Error('Vendor installer changed. Check for updates and build again.');
    }
    if (payload.mode === 'preview' && payload.recipe?.source === 'github') {
      const requested = payload.release,
        retained = payload.build?.release;
      if (
        !['msi', 'exe'].includes(requested?.type) ||
        requested?.github?.selectionHash !== githubSelectionHash(payload.recipe) ||
        requested.github.repository !== payload.recipe.githubRepository ||
        !requested.sourceFingerprint ||
        requested.sourceFingerprint !== retained?.sourceFingerprint ||
        requested.uri !== retained?.uri ||
        requested.type !== retained?.type
      )
        throw Error(
          'GitHub source selection or asset changed; discover the release and create a current build',
        );
    }
    const child = spawnProcess(
      process.env.FACTORY_POWERSHELL || 'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        join(root, 'tools/content-artifacts.ps1'),
      ],
      {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, FACTORY_NODE_EXECUTABLE: process.execPath },
      },
    );
    let out = '',
      err = '',
      stopped = null;
    const stop = (message, code, deadline = false) => {
      if (stopped) return;
      const failure = Object.assign(Error(message), { code });
      if (!deadline) stopped = failure;
      if (deadline && (child.exitCode != null || child.signalCode != null)) return;
      // A busy parent can receive the timer before an already-completed child's exit.
      // kill() then returns false; its buffered output and successful close remain valid.
      if (child.kill()) stopped ||= failure;
    };
    const timer = setTimeout(
      () =>
        stop(
          `Local content assessment timed out after ${timeoutMs} ms`,
          'CONTENT_ASSESSMENT_TIMEOUT',
          true,
        ),
      timeoutMs,
    );
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (out.length > 1024 * 1024)
        stop(
          'Local content assessment exceeded the output limit',
          'CONTENT_ASSESSMENT_OUTPUT_LIMIT',
        );
    });
    child.stderr.on('data', (chunk) => {
      err = (err + chunk).slice(-2000);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('exit', () => clearTimeout(timer));
    child.on('close', (code) => {
      clearTimeout(timer);
      try {
        if (stopped) throw stopped;
        if (code !== 0) throw Error(err || 'Local content assessment failed');
        resolve(JSON.parse(out.replace(/^\uFEFF/, '').trim()));
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ root, ...payload }));
  });
  return result.finally(async () => {
    if (payload.mode !== 'preview' || !payload.scratch || !payload.dataDir) return;
    const scratch = resolve(payload.scratch),
      parent = resolve(payload.dataDir) + sep;
    if (
      !scratch.toLowerCase().startsWith(parent.toLowerCase()) ||
      !scratch.slice(parent.length).startsWith('content-preview-') ||
      scratch.slice(parent.length).includes(sep)
    )
      throw Error('Invalid preview cleanup path');
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
  });
}
