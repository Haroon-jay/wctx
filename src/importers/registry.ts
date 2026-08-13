import type { Config } from '../config/index.js';
import { WctxError } from '../shared/errors.js';
import { ClaudeCodeAdapter } from './claude-code.js';
import { GenericJsonlAdapter } from './generic-jsonl.js';
import { XirpAdapter } from './xirp.js';
import type { AdapterAvailability, AdapterId, SessionAdapter } from './adapter.js';

/**
 * Adapter registry.
 *
 * Order matters for auto-detection: it is the fallback chain from the requirements, most specific
 * first. `xirp` claims bare UUIDs, `claude-code` claims paths inside its own transcript store, and
 * `generic-jsonl` claims any remaining .jsonl/.json file — so an explicit `--adapter` flag is
 * rarely needed.
 */
export function createAdapters(config?: Config): SessionAdapter[] {
  const squabPath = config?.xirp.squabPath;
  return [
    new XirpAdapter(squabPath === undefined ? {} : { squabPath }),
    new ClaudeCodeAdapter(),
    new GenericJsonlAdapter(),
  ];
}

export function getAdapter(id: AdapterId, config?: Config): SessionAdapter {
  const adapter = createAdapters(config).find((candidate) => candidate.id === id);
  if (adapter === undefined) {
    throw new WctxError('INVALID_INPUT', `Unknown session adapter: ${id}`, {
      hint: `Known adapters: ${createAdapters()
        .map((a) => a.id)
        .join(', ')}`,
    });
  }
  return adapter;
}

/**
 * Picks the adapter for a reference. Availability is *not* considered: if a user names a Claude
 * Code transcript path, they should get a clear error from that adapter rather than a silent
 * fallback to a different one.
 */
export function detectAdapter(reference: string, config?: Config): SessionAdapter {
  const adapter = createAdapters(config).find((candidate) => candidate.canHandle(reference));
  if (adapter === undefined) {
    throw new WctxError('INVALID_INPUT', `Could not determine an adapter for: ${reference}`, {
      hint:
        'Pass --adapter explicitly. A transcript file should end in .jsonl or .json; an Xirp ' +
        'session reference should be its UUID.',
    });
  }
  return adapter;
}

export interface AdapterDescription extends AdapterAvailability {
  id: AdapterId;
  displayName: string;
}

/** Availability of every adapter, for `wctx doctor`. */
export function describeAdapters(config?: Config): AdapterDescription[] {
  return createAdapters(config).map((adapter) => ({
    id: adapter.id,
    displayName: adapter.displayName,
    ...adapter.availability(),
  }));
}
