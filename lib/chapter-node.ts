/**
 * A video's chapters as a node: `<video>/metadata/chapters`, one WebVTT cue per chapter, so `cat`
 * reads it and any player can take it as a chapters track. On its attrs are the cuts that stand
 * (`boundaries`) and the layers they are made of: `detected`, `handAdded` and `handRemoved`
 * (`@media/chapters`).
 */
import { type Command, shq } from '@ein/client';
import { type ChapterBoundary, type ChapterLayers, chaptersToVtt, standingCuts } from '@media/chapters';

type ChapterAttrs = {
  boundaries?: ChapterBoundary[];
  detected?: ChapterBoundary[];
  handAdded?: number[];
  handRemoved?: number[];
  /** Set once the detector has looked. */
  detectedAt?: string | null;
  duration?: number;
};

export const readChapterNode = async (cmd: Command, path: string): Promise<ChapterAttrs | undefined> =>
  (await cmd.sys.vfs.get(cmd.access, path).catch(() => undefined))?.attrs as ChapterAttrs | undefined;

export const chapterLayers = (attrs: ChapterAttrs | undefined): ChapterLayers => ({
  // Media up to 0.5.6 wrote the detector's cuts as `boundaries` alone.
  detected: attrs?.detected ?? attrs?.boundaries ?? [],
  added: attrs?.handAdded ?? [],
  removed: attrs?.handRemoved ?? [],
});

/** Write the node's body through the VFS, creating it and its folder first when they are not there. */
export const writeChapterBody = async (cmd: Command, path: string, body: string): Promise<boolean> => {
  if (!await cmd.sys.vfs.exists(cmd.access, path)) {
    await cmd.execute(`mkdir -p ${shq(path.slice(0, path.lastIndexOf('/')))}`);
    if ((await cmd.execute(`mknode -t file --as "mimetype=text/vtt" --tier db ${shq(path)}`)).code !== 0) return false;
  }
  const handle = await cmd.sys.vfs.open(cmd.access, path, { mode: 'w' });
  try {
    await handle.write(new TextEncoder().encode(body));
  } finally {
    await handle.close();
  }
  return true;
};

/** Write the chapters the layers make, as the body and on the node, with `attrs` beside them; false when the node cannot be made. */
export const writeChapters = async (
  cmd: Command,
  path: string,
  layers: ChapterLayers,
  duration: number,
  attrs: Record<string, unknown> = {},
): Promise<boolean> => {
  const boundaries = standingCuts(layers);
  if (!await writeChapterBody(cmd, path, chaptersToVtt(boundaries, duration))) return false;
  await cmd.sys.vfs.update(cmd.access, path, {
    attrs: {
      ...attrs,
      mimetype: 'text/vtt',
      duration,
      detected: layers.detected,
      handAdded: layers.added,
      handRemoved: layers.removed,
      boundaries,
      chapterCount: boundaries.length + 1,
    },
  });
  return true;
};
