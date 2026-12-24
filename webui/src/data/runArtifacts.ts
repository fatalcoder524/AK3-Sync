import type { FileStore } from "./fileStore";
import { deleteRelPath } from "./deletion";

/**
 * Deleting a flash run's folder (`flash/logs/<stamp>/`).
 *
 * History records only hold text, so removing one used to leave the log, the
 * raw AK3 stream and the debugging archive on disk forever. The record carries
 * `runRel` when it was created, and this removes that folder outright.
 */
export async function deleteRunArtifacts(store: FileStore, runRel: string): Promise<boolean> {
  const rel = runRel.replace(/^\/+|\/+$/g, "");
  // Only ever inside the flash log tree - nothing else may be removed through
  // a history record.
  if (!rel.startsWith("flash/logs/")) return false;
  const res = await deleteRelPath(store, rel, { recursive: true });
  return res.deleted;
}

/**
 * Removes run folders under `flash/logs/` that no surviving record refers to.
 *
 * Records written before `runRel` existed (and anything a failed delete left
 * behind) keep their folders forever otherwise; this is the retrospective half
 * of the same clean-up, and it can only ever touch folders nobody references.
 */
/** Every `flash/logs/<folder>` the store currently holds. */
export async function listRunFolders(store: FileStore): Promise<string[]> {
  let entries: { path: string }[] = [];
  try {
    entries = await store.list();
  } catch {
    return [];
  }
  const folders = new Set<string>();
  for (const entry of entries) {
    const rel = String(entry.path ?? "").replace(/^\/+/, "");
    if (!rel.startsWith("flash/logs/")) continue;
    const parts = rel.split("/");
    if (parts.length < 3) continue;
    folders.add(`${parts[0]}/${parts[1]}/${parts[2]}`);
  }
  return Array.from(folders).sort();
}

export async function sweepOrphanRunFolders(
  store: FileStore,
  keepRelPaths: string[]
): Promise<string[]> {
  const keep = new Set(
    keepRelPaths
      .map((rel) => rel.replace(/^\/+|\/+$/g, ""))
      .filter((rel) => rel.startsWith("flash/logs/"))
  );

  let entries: { path: string }[] = [];
  try {
    entries = await store.list();
  } catch {
    return [];
  }

  const folders = new Set<string>();
  for (const entry of entries) {
    const rel = String(entry.path ?? "").replace(/^\/+/, "");
    if (!rel.startsWith("flash/logs/")) continue;
    const parts = rel.split("/");
    if (parts.length < 3) continue;
    folders.add(`${parts[0]}/${parts[1]}/${parts[2]}`);
  }

  const removed: string[] = [];
  for (const folder of folders) {
    if (keep.has(folder)) continue;
    if (await deleteRunArtifacts(store, folder)) removed.push(folder);
  }
  return removed;
}
