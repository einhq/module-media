/**
 * `file-set-chapters`: cuts added, removed and moved by hand, kept beside the detector's so that
 * looking again leaves them as set.
 */

import { assertEquals, assertStringIncludes } from '@std/assert';
import { ADMIN_ACCESS, createTestContext } from '@ein/testing';
import { startStubEms } from '@ems/testing';
import { editCuts, parseChapterTime, standingCuts } from '@media/chapters';

const LIBRARY = '/library';

Deno.test('a time is seconds, m:ss or h:mm:ss', () => {
  assertEquals(['90', '90.25', '1:30', '1:02:03.5'].map(parseChapterTime), [90, 90.25, 90, 3723.5]);
  assertEquals(['', 'x', '-1', '1:', '1:2:3:4'].map(parseChapterTime), [null, null, null, null, null]);
});

Deno.test('a moved cut stays moved, and removing it does not bring the detected one back', () => {
  const detected = [{ t: 10, score: 0.9, kind: 'cut' as const }];
  const moved = editCuts({ detected, added: [], removed: [] }, { remove: [10], add: [10.2] }, 60);
  if (typeof moved === 'string') throw new Error(moved);
  assertEquals(standingCuts(moved).map((c) => [c.t, c.kind]), [[10.2, 'hand']]);
  // A detector that looks again and lands a little off.
  assertEquals(standingCuts({ ...moved, detected: [{ t: 10.04, score: 0.9, kind: 'cut' }] }).map((c) => c.t), [10.2]);
  const gone = editCuts(moved, { remove: [10], add: [] }, 60);
  if (typeof gone === 'string') throw new Error(gone);
  assertEquals(standingCuts(gone), []);
  // Set back where it was found, it is the detector's again.
  const back = editCuts(gone, { remove: [], add: [10] }, 60);
  if (typeof back === 'string') throw new Error(back);
  assertEquals(standingCuts(back), detected);
});

const fileRoot = await Deno.makeTempDir({ prefix: 'ein-set-chapters-' });
const testCtx = createTestContext({ modules: ['media'], fileRoot });

Deno.test({
  name: 'file-set-chapters edits a video chapters, which detect-chapters keeps',
  sanitizeResources: false,
  sanitizeOps: false,
}, async (t) => {
  const { vfs } = await testCtx.setup();
  const client = await testCtx.server.createShellClient();
  let cuts = [{ t: 6.2, score: 0.97, kind: 'cut' }, { t: 19.48, score: 0.99, kind: 'cut' }];
  const stub = startStubEms({
    ops: { 'video.shots': () => Promise.resolve({ result: { duration: 30, frames: 750, cuts, gaps: [], params: {} }, producer: 'transnetv2' }) },
  });

  const film = `${LIBRARY}/t/film.avi`;
  const set = (flags: string) => client.exec(`file-set-chapters ${film} ${flags}`);
  const detect = () => client.exec(`CFG_EMS_URL=${stub.url} detect-chapters -f ${film}`);
  const attrs = async () => (await vfs.get(ADMIN_ACCESS, `${film}/metadata/chapters`)).attrs;
  const starts = async () => ((await attrs()).boundaries as { t: number }[]).map((b) => b.t);

  try {
    await client.exec(`mkdir -p ${LIBRARY}/t && mkfile ${film}`);
    await vfs.update(ADMIN_ACCESS, film, { attrs: { mimetype: 'video/x-msvideo', duration: 30 } });
    await client.exec(`mkdir -p ${film}/thumbnails && printf mp4-bytes > ${film}/thumbnails/1920x1080.mp4`);

    await t.step('a cut set before anything looked is kept when it does', async () => {
      assertEquals((await set('--add 0:12')).success, true);
      assertEquals(await starts(), [12]);
      assertEquals((await attrs()).detectedAt, undefined);
      assertEquals((await detect()).success, true);
      assertEquals(await starts(), [6.2, 12, 19.48]);
    });

    await t.step('a cut is removed by its time on the clock, and moved; looking again keeps both', async () => {
      assertEquals((await set('--remove 0:19')).success, true);
      assertEquals((await set('--remove 6.2 --add 7')).success, true);
      assertEquals(await starts(), [7, 12]);
      cuts = [{ t: 6.24, score: 0.9, kind: 'cut' }, { t: 19.52, score: 0.9, kind: 'cut' }, { t: 25, score: 0.9, kind: 'cut' }];
      assertEquals((await detect()).success, true);
      assertEquals(await starts(), [7, 12, 25]);
      const vtt = String((await client.exec(`cat ${film}/metadata/chapters`)).data);
      assertStringIncludes(vtt, '00:00:07.000 --> 00:00:12.000\nChapter 2');
      assertEquals((await attrs()).chapterCount, 4);
    });

    await t.step("a node from an earlier release has the detector's cuts as its boundaries alone", async () => {
      const node = `${film}/metadata/chapters`;
      await vfs.update(ADMIN_ACCESS, node, { attrs: { detected: null, handAdded: null, handRemoved: null, boundaries: [cuts[0], cuts[1]] } });
      assertEquals((await set('--add 25')).success, true);
      assertEquals(await starts(), [6.24, 19.52, 25]);
      assertEquals((await attrs()).detected, [cuts[0], cuts[1]]);
      await vfs.update(ADMIN_ACCESS, node, { attrs: { handAdded: [7, 12, 25], handRemoved: [6.24, 19.52] } });
      assertEquals((await detect()).success, true);
    });

    await t.step('what cannot be done changes nothing', async () => {
      for (const flags of ['', '--add 31', '--add 0', '--add 7.2', '--remove 3', '--add soon', '--remove 7 --add 12']) {
        assertEquals((await set(flags)).success, false, flags);
      }
      assertEquals(await starts(), [7, 12, 25]);
    });
  } finally {
    await stub.close();
    await testCtx.teardown();
    await Deno.remove(fileRoot, { recursive: true }).catch(() => {});
  }
});
