/**
 * A video's chapters: the cuts that stand, each the start of a chapter. They are what the detector
 * found with what a person did by hand applied over it, so looking again keeps the hand's work.
 * Pure; `@media/chapter-node` keeps them on `metadata/chapters`.
 */
import { formatVttTime } from '@media/vtt';

/**
 * One cut: its second on the rendition's clock, and how sure the detector was (null for a leader's
 * end and for a cut set by hand).
 */
export type ChapterBoundary = { t: number; score: number | null; kind: 'cut' | 'leader' | 'hand' };

/** The layers the standing cuts are made of. */
export type ChapterLayers = {
  /** The cuts the detector found. */
  detected: ChapterBoundary[];
  /** The seconds a cut was set at by hand. */
  added: number[];
  /** The seconds of detected cuts taken away by hand. */
  removed: number[];
};

/** Cuts closer than this, in seconds, are one: a detector that looks again may land a frame or two off. */
const SAME_CUT = 0.5;

/** How far from a given time the cut to remove may be: a clock shows whole seconds. */
const REACH = 1;

const near = (a: number, b: number): boolean => Math.abs(a - b) < SAME_CUT;

/** The cuts that stand, in order. A cut set by hand stands for any detected one beside it. */
export const standingCuts = ({ detected, added, removed }: ChapterLayers): ChapterBoundary[] =>
  [
    ...detected.filter((cut) => !removed.some((t) => near(t, cut.t)) && !added.some((t) => near(t, cut.t))),
    ...added.map((t): ChapterBoundary => ({ t, score: null, kind: 'hand' })),
  ].sort((a, b) => a.t - b.t);

/** A time as a person writes it: seconds, `m:ss` or `h:mm:ss`, with decimals on the seconds; else null. */
export const parseChapterTime = (text: string): number | null => {
  if (!/^(?:\d+:){0,2}\d+(?:\.\d+)?$/.test(text)) return null;
  return Math.round(text.split(':').reduce((sum, part) => sum * 60 + Number(part), 0) * 1000) / 1000;
};

/**
 * The layers after removing the cuts at `remove` and then setting cuts at `add`, so both together
 * move a cut; or why not, as an error message. Each removal takes the standing cut nearest its time.
 */
export const editCuts = (layers: ChapterLayers, edit: { remove: number[]; add: number[] }, duration: number): ChapterLayers | string => {
  let { detected, added, removed } = layers;
  for (const at of edit.remove) {
    const cut = standingCuts({ detected, added, removed }).filter((c) => Math.abs(c.t - at) <= REACH).sort((a, b) => Math.abs(a.t - at) - Math.abs(b.t - at))[0];
    if (!cut) return `no chapter starts at ${formatVttTime(at)}`;
    added = added.filter((t) => t !== cut.t);
    // Every detected cut this one stood for goes with it, or it would show again.
    removed = [...removed, ...detected.map((d) => d.t).filter((t) => near(t, cut.t) && !removed.includes(t))];
  }
  for (const at of edit.add) {
    if (at < SAME_CUT || at > duration - SAME_CUT) return `${formatVttTime(at)} is not inside the video (${formatVttTime(duration)})`;
    const taken = standingCuts({ detected, added, removed }).find((c) => near(c.t, at));
    if (taken) return `a chapter already starts at ${formatVttTime(taken.t)}`;
    // Setting a cut back where the detector found it undoes its removal.
    const found = detected.find((d) => Math.abs(d.t - at) < 0.001);
    if (found) removed = removed.filter((t) => t !== found.t);
    if (!found || removed.some((t) => near(t, at))) added = [...added, at].sort((a, b) => a - b);
  }
  return { detected, added, removed };
};

/** The chapters' WebVTT: one cue per chapter titled "Chapter N", the first from 0, the last to `duration`. */
export const chaptersToVtt = (boundaries: ChapterBoundary[], duration: number): string => {
  const starts = [0, ...boundaries.map((b) => b.t)];
  const cues = starts.map((start, i) => {
    const end = i + 1 < starts.length ? starts[i + 1] : duration;
    return `chapter-${i + 1}\n${formatVttTime(start)} --> ${formatVttTime(end)}\nChapter ${i + 1}`;
  });
  return `WEBVTT\n\n${cues.join('\n\n')}\n`;
};
