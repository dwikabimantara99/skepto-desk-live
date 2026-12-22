/**
 * Deterministic offline sandbox entrypoint for make.fun `predicted-stocks-race-01`.
 *
 * Runs with no network access and `env_secrets: false` on Node 22+ (stdlib only).
 * Resolves `PREDICTED.json` from `MAKEFUN_BOT_DIR` (falling back to `/bot` then
 * `./PREDICTED.json`) and writes a byte-identical copy to
 * `MAKEFUN_OUTPUT_DIR/PREDICTED.json` (falling back to `/output/PREDICTED.json`)
 * with file mode `0644`.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const FILE_NAME = 'PREDICTED.json';
const OUTPUT_MODE = 0o644;
const MAX_BIND_BYTES = 16_384;
const BIND_NONCE_RE = /^mf1:[a-z2-7]{40}$/;

function resolveSourcePath(): string {
  const candidates: string[] = [];
  const envBotDir = process.env.MAKEFUN_BOT_DIR?.trim();
  if (envBotDir) {
    candidates.push(join(envBotDir, FILE_NAME));
  }
  candidates.push(join('/bot', FILE_NAME));
  candidates.push(resolve('.', FILE_NAME));

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(`Unable to locate ${FILE_NAME} in any candidate path: ${candidates.join(', ')}`);
}

function resolveDestinationPath(): string {
  const envOutputDir = process.env.MAKEFUN_OUTPUT_DIR?.trim();
  if (envOutputDir) {
    return join(envOutputDir, FILE_NAME);
  }
  return join('/output', FILE_NAME);
}

function assertValidReceiptPayload(raw: Buffer, sourcePath: string): void {
  if (raw.byteLength === 0 || raw.byteLength > MAX_BIND_BYTES) {
    throw new Error(`${sourcePath} size (${raw.byteLength} bytes) must be within 1..${MAX_BIND_BYTES} bytes`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid UTF-8 JSON in ${sourcePath}: ${msg}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${sourcePath} must contain a JSON object`);
  }
  const record = parsed as Record<string, unknown>;
  const order = record.order as Record<string, unknown> | undefined;
  const receipt = record.receipt as Record<string, unknown> | undefined;
  if (!order || typeof order !== 'object' || !receipt || typeof receipt !== 'object') {
    throw new Error(`${sourcePath} is missing required "order" or "receipt" fields`);
  }
  if (typeof order.client_order_id !== 'string' || !BIND_NONCE_RE.test(order.client_order_id)) {
    throw new Error(`${sourcePath} order.client_order_id is not a valid mf1:<base32> bind nonce`);
  }
  if (typeof receipt.signature !== 'string' || receipt.signature.length === 0) {
    throw new Error(`${sourcePath} receipt.signature is missing`);
  }
  if (typeof record.handle !== 'string' && typeof receipt.agent_id !== 'string') {
    throw new Error(`${sourcePath} must include "handle" or "receipt.agent_id"`);
  }
}

function run(): void {
  const sourcePath = resolveSourcePath();
  const destPath = resolveDestinationPath();
  const payload = readFileSync(sourcePath);

  assertValidReceiptPayload(payload, sourcePath);

  mkdirSync(dirname(destPath), { recursive: true });
  writeFileSync(destPath, payload, { mode: OUTPUT_MODE });

  try {
    chmodSync(destPath, OUTPUT_MODE);
  } catch {
    // Non-POSIX filesystems may ignore chmod; writeFileSync already requested 0644.
  }
}

try {
  run();
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`main.ts error: ${message}\n`);
  process.exit(1);
}
