/**
 * Whether work waits for a fact, or a run of it failed: what a scan asks before it announces a gap, so
 * that it never announces again what is already on its way, or what `pipeline heal` runs again.
 */

import { PIPELINE_INSTANCES_PATH, POOLS_PATH } from '@ein/paths';
import type { PipelineSummary } from '@ein/api';
import type { AttrCondition, Command, DomainEvent, NodeQueryCursor } from '@ein/client';
import { join } from '@std/path';

/** The kinds with a ready job in the pool at `path`; none when there is no pool yet (a fresh boot). */
const readyKinds = async (cmd: Command, path: string): Promise<Set<string>> => {
  if (!await cmd.sys.vfs.exists(cmd.access, path)) return new Set();
  const stat = await cmd.sys.vfs.stat(cmd.access, path) as { byKind?: Record<string, { ready?: number }> };
  return new Set(Object.entries(stat.byKind ?? {}).filter(([, counts]) => (counts.ready ?? 0) > 0).map(([kind]) => kind));
};

/**
 * The fact types whose work waits, each mapped to whether it does: a type waits when a pipeline it
 * starts has a ready trigger, or a ready job in the media pool of a kind one of its steps runs. A
 * scan then would announce again what is already on its way, so `--if-idle` holds those facts
 * back. Counted per pipeline, not per pool: a backlog of one kind of work does not hold off gaps
 * that feed another, and a live tracker's debounced `track-trips` job, ready for as long as it
 * sends, holds off nothing here. Types no pipeline starts are left out.
 *
 * Undefined when the definitions cannot be read, which the caller takes as everything waiting.
 */
export const factsWaiting = async (cmd: Command, name: string): Promise<Map<string, boolean> | undefined> => {
  const listed = await cmd.execute('JSON_OUTPUT=1 pipeline list');
  let pipelines: PipelineSummary[];
  try {
    pipelines = JSON.parse(listed.stdout);
  } catch {
    await cmd.writeError(`${name}: could not read the pipeline definitions: ${listed.stderr.trim() || listed.stdout.trim()}\n`);
    return undefined;
  }

  const pools = cmd.env.POOLS_PATH || POOLS_PATH;
  const triggers = await readyKinds(cmd, join(pools, 'triggers'));
  const media = await readyKinds(cmd, join(pools, 'media'));
  const waiting = new Map<string, boolean>();
  for (const pipeline of pipelines) {
    const busy = triggers.has(pipeline.name) || Object.values(pipeline.stepKinds ?? {}).some((kind) => media.has(kind));
    for (const type of pipeline.triggers.flatMap((trigger) => trigger.on ?? [])) {
      waiting.set(type, (waiting.get(type) ?? false) || busy);
    }
  }

  return waiting;
};

/** Whether every one of `types` waits by `waiting`, which a scan of only those types would hold back whole. */
export const allWait = (waiting: Map<string, boolean> | undefined, types: string[]): boolean => !waiting || types.every((type) => waiting.get(type) !== false);

/** Failed instances one query page returns. */
const FAILED_PAGE = 500;

/** `data` as a string that is the same for the same keys and values, whatever their order. */
const canonical = (data: Record<string, unknown> | undefined): string =>
  JSON.stringify(Object.keys(data ?? {}).filter((key) => data![key] !== undefined).sort().map((key) => [key, data![key]]));

/** A fact as `failedAlike` compares it. */
type FactKey = { type: string; nodeId?: string; data?: Record<string, unknown> };

/**
 * Whether a fact is the one a failed pipeline instance was started by: the same type, the same
 * node and the same data, so the same bytes or the same model as the run that failed. Such a fact
 * is `pipeline heal`'s to run again, after a wait that grows with each try; announced again, it
 * would replace the failed instance with a fresh one every pass and reset that count.
 *
 * Read once, from every failed instance, so a pass asks no more of each file. A fact that differs
 * in anything — the file's bytes changed, EMS runs another model — is announced as before.
 */
export const failedAlike = async (cmd: Command, name: string): Promise<(fact: FactKey) => boolean> => {
  const failed = new Set<string>();
  const where: AttrCondition[] = [{ ref: 'pipelineName', op: 'exists' }, { ref: 'status', op: 'eq', value: 'failed' }];
  let after: NodeQueryCursor | undefined;
  try {
    do {
      const page = await cmd.sys.vfs.query(cmd.access, { where, within: PIPELINE_INSTANCES_PATH, after, limit: FAILED_PAGE });
      for (const row of page) {
        const event = (row.node.attrs as { triggerEvent?: DomainEvent }).triggerEvent;
        if (event?.type && event.nodeId) failed.add(`${event.nodeId} ${event.type} ${canonical(event.data)}`);
      }
      after = page.length === FAILED_PAGE ? { value: page[page.length - 1].sortValue, id: page[page.length - 1].id } : undefined;
    } while (after);
  } catch (error) {
    // Unreadable: every fact is announced, as it would be with no failure on record.
    await cmd.writeError(`${name}: could not read the failed pipeline instances: ${error instanceof Error ? error.message : String(error)}\n`);
  }

  return (fact) => fact.nodeId !== undefined && failed.has(`${fact.nodeId} ${fact.type} ${canonical(fact.data)}`);
};
