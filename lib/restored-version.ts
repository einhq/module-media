/**
 * A restored version of a picture or a video (`file-restore`): a file of its own under the
 * original's `versions/`, frozen, with renditions of its own and, for a picture whose dust was
 * filled, the marks that were filled.
 */
import type { Command } from '@ein/client';
import { renditions } from '@ems/client';
import { normalizeAngle, normalizeMirror } from '@media/orientation';
import { syncNonEmpty } from '@media/staged-output';

/** The mask a picture was filled by, in its raster, kept under the version on the disk tier. */
export const MASK_NAME = 'mask.png';

/** The mask in the picture's display frame, as a page lays it over the original: a rendition of it. */
export const MARKS_NAME = 'marks.png';

/** The box the marks are fitted into. */
const MARKS_EDGE = 1600;

/**
 * Whether a file's attrs are a version's, of a picture or a video: a restored one, a camera RAW, a
 * scan's master. It is made from, or filed under, another, and can have renditions of its own.
 */
export const isVersion = (attrs: Record<string, unknown>): boolean => Boolean(attrs.sourceId && attrs.frozen);

/** Draw the marks of the version at `path` from its mask into the node that is there for them; returns their path. */
export const writeMarks = async (cmd: Command, path: string, attrs: { angle?: unknown; mirror?: unknown }): Promise<string> => {
  const output = `${path}/${MARKS_NAME}`;
  await renditions(cmd, `${path}/${MASK_NAME}`, {
    mimetype: 'image/png',
    angle: normalizeAngle(attrs.angle),
    mirror: normalizeMirror(attrs.mirror),
    targets: [{ output, format: 'png', box: { width: MARKS_EDGE, height: MARKS_EDGE }, fit: 'contain' }],
  });
  await syncNonEmpty(cmd, output, 'marks');
  return output;
};
