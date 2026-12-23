/**
 * The transcoded renditions — a video's playable mp4s and a recording's m4a — as nodes.
 *
 * EMS does the encoding (`video.transcode`, `audio.transcode`: the GPU/CPU ladder, the
 * projected CPU-decode budget, the windowed encode, the audio ceilings); this side owns the
 * node. The output is created as a hidden temp sibling of its final path, EMS writes its bytes
 * there, the size is checked, and only then is the temp renamed over the final — so an
 * interrupted encode (container restart, OOM kill, a stopped worker) never leaves the final path
 * holding a partial file, and a failed re-encode leaves the old rendition playable; the temps
 * such an encode leaves behind are swept by the next one into the same directory.
 *
 * A **refusal** is not a failure: EMS answers `refused` (permanent) when a source cannot be
 * encoded on the CPU within its budget and cannot be split into windows. The temp is dropped
 * and the reason handed back, for `generate-derivatives` to record on the file node, so
 * `renditions-scan` reopens the file only once EMS runs under another budget.
 */
import type { Command } from '@ein/client';
import { dirname } from '@std/path';
import { EmsError, transcodeAudio, transcodeVideo } from '@ems/client';
import { normalizeAngle, normalizeMirror } from '@media/orientation';
import { DEINTERLACED_ATTR } from '@media/rendition-marker';
import { removeNode, sweepStaleTemps, syncNonEmpty } from '@media/staged-output';

type TranscodeSource = {
  path: string;
  id: string;
  mimetype: string;
  angle?: unknown;
  mirror?: unknown;
  /** ffmpeg's name for the picture codec, off the node (`codec`), when known. */
  codec?: string;
  /** Whether a video is interlaced, off the node (`interlaced`): its renditions are then deinterlaced. */
  interlaced?: unknown;
};

export type VideoRendition = {
  kind: 'video';
  outputPath: string;
  width: number;
  height: number;
  crf?: number;
  preset?: number | string;
  audioBitrate?: string;
  mute?: boolean;
  start?: number;
  seconds?: number;
};

export type AudioRendition = {
  kind: 'audio';
  outputPath: string;
  bitrate?: string;
  sampleRate?: number;
};

/**
 * Below this, a video gets no clipped rendition, such as its hover clip: the poster frame already
 * is the whole video.
 */
export const MIN_CLIP_SECONDS = 2;

/**
 * The part of a video of `duration` seconds a clipped rendition takes: from where the poster frame
 * is, when the frame at the configured `start` was blank. A clip begun at or past the end is empty
 * but still has mp4 headers, so its size would read as success: one that would be begins at the
 * start instead. An unknown duration takes the configured start.
 */
export const clipOf = (def: { start?: number; seconds?: number }, duration?: number, posterAt?: number): { start?: number; seconds?: number } => {
  if (def.seconds === undefined) return {};
  const start = Math.max(def.start ?? 0, Number.isFinite(posterAt) ? posterAt! : 0);
  const pastEnd = duration !== undefined && duration > 0 && duration <= start + 2;
  return { ...(start > 0 && !pastEnd ? { start } : {}), seconds: def.seconds };
};

type TranscodeOutcome =
  | { made: string; producer: string }
  | { refused: string };

const positive = (value: unknown): number | undefined => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

/**
 * Make one transcoded rendition: stage it, have EMS write it, validate it, publish it.
 *
 * Returns what was made, or the reason EMS refused. Anything else — EMS unreachable, an encode
 * that failed — throws, which is the retryable outcome and the caller's pipeline handles it.
 */
export const writeTranscode = async (cmd: Command, source: TranscodeSource, target: VideoRendition | AudioRendition): Promise<TranscodeOutcome> => {
  const destDir = dirname(target.outputPath);
  const finalName = target.outputPath.slice(destDir.length + 1);
  const prefix = target.kind === 'video' ? '.tmpvideo-' : '.tmpaudio-';
  const tempName = `${prefix}${crypto.randomUUID()}.${target.kind === 'video' ? 'mp4' : 'm4a'}`;
  const tempPath = `${destDir}/${tempName}`;
  await sweepStaleTemps(cmd, destDir, prefix);
  const deinterlace = target.kind === 'video' && source.interlaced === true;
  await cmd.sys.vfs.create(cmd.access, 'file', destDir, tempName, { attrs: { sourceId: source.id, ...(deinterlace ? { [DEINTERLACED_ATTR]: true } : {}) } });

  try {
    let producer: string;
    try {
      if (target.kind === 'video') {
        const preset = positive(target.preset);
        const made = await transcodeVideo(cmd, source.path, {
          output: tempPath,
          angle: normalizeAngle(source.angle),
          mirror: normalizeMirror(source.mirror),
          mimetype: source.mimetype,
          box: { width: target.width, height: target.height },
          ...(target.crf !== undefined ? { quality: target.crf } : {}),
          ...(preset !== undefined ? { speed: preset } : {}),
          // `auto` mends the frames that show combs and no others, but decodes on the CPU, so it is
          // asked for only where there are some to mend.
          ...(deinterlace ? { deinterlace: 'auto' as const } : {}),
          // A muted rendition drops the sound; otherwise the bitrate is the size's, or EMS's default.
          audioBitrate: target.mute ? null : target.audioBitrate,
          ...(target.start !== undefined || target.seconds !== undefined
            ? { clip: { ...(target.start !== undefined ? { start: target.start } : {}), ...(target.seconds !== undefined ? { duration: target.seconds } : {}) } }
            : {}),
          ...(source.codec ? { sourceCodec: source.codec } : {}),
        });
        producer = made.producer;
      } else {
        const made = await transcodeAudio(cmd, source.path, {
          output: tempPath,
          mimetype: source.mimetype,
          ...(target.bitrate ? { bitrate: target.bitrate } : {}),
          ...(target.sampleRate ? { sampleRate: target.sampleRate } : {}),
        });
        producer = made.producer;
      }
    } catch (error) {
      if (error instanceof EmsError && error.code === 'refused') return { refused: error.detail };
      throw error;
    }

    await syncNonEmpty(cmd, tempPath, 'transcode');
    if (await cmd.sys.vfs.exists(cmd.access, target.outputPath)) {
      await cmd.sys.vfs.unlink(cmd.access, target.outputPath, destDir, { recursive: true });
    }
    await cmd.sys.vfs.rename(cmd.access, destDir, tempName, destDir, finalName, { failIfExists: true });
    return { made: target.outputPath, producer };
  } finally {
    await removeNode(cmd, tempPath, destDir);
  }
};
