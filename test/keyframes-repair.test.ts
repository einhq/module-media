/**
 * `keyframes-repair` finds the videos with fewer fingerprints or picture vectors than EMS takes
 * keyframes, and with `--apply` makes what is short again. It passes over a whole one, one never
 * fingerprinted, one too short to have a keyframe from each part, and one in a trash.
 */

import { assertEquals } from '@std/assert';
import { ADMIN_ACCESS, assertErrorContains, createTestContext } from '@ein/testing';
import { startStubEms } from '@ems/testing';
import type { KeyframesRepairAnswer } from '@media/api';

const LIBRARY = '/library/films';

const testCtx = createTestContext({ modules: ['media'] });

Deno.test({ name: 'keyframes-repair makes the prints and vectors of a video short of a keyframe again', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const { vfs } = await testCtx.setup();
  const client = await testCtx.server.createShellClient();
  const eight = Array.from({ length: 8 }, (_, i) => i);
  const old = startStubEms({ health: { api: '0.6.11' } });
  let busy = false;
  const stub = startStubEms({
    health: { api: '0.6.12' },
    ops: {
      'fingerprint.compute': () =>
        busy ? { error: { code: 'busy', message: 'busy: the queue is full' }, status: 503 } : ({
          result: { fingerprints: eight.map((i) => ({ kind: 'sscd-video', dimension: 2, vector: [0.6, 0.8], label: `keyframe-${i}` })) },
          producer: 'sscd',
        }),
      'vision.embed': { result: { frames: eight.map((i) => ({ at: i, embedding: [0.6, 0.8] })), dimension: 2 }, producer: 'ViT-SO400M-16-SigLIP2-384__webli' },
    },
  });
  const run = (flags: string) => client.execJson<KeyframesRepairAnswer>(`CFG_EMS_URL=${stub.url} JSON_OUTPUT=1 keyframes-repair ${flags}`);

  /** A video with so many prints and picture vectors. */
  const video = async (path: string, prints: number, vectors: number, duration = 40) => {
    await client.exec(`mkdir -p ${path.slice(0, path.lastIndexOf('/'))} && printf x > ${path}`);
    await vfs.update(ADMIN_ACCESS, path, { attrs: { mimetype: 'video/x-msvideo', duration } });
    await client.exec(`mkdir -p ${path}/metadata`);
    if (vectors > 0) {
      await client.exec(`mkdir -p ${path}/metadata/picture`);
      await vfs.update(ADMIN_ACCESS, `${path}/metadata/picture`, { attrs: { embeddedBy: 'ViT-SO400M-16-SigLIP2-384__webli' } });
    }
    for (let i = 0; i < prints; i++) await client.exec(`mknode -t embedding ${path}/metadata/sscd-video-keyframe-${i} --as embeddingType=sscd-video --an capacity=2`);
    for (let i = 0; i < vectors; i++) await client.exec(`mknode -t embedding ${path}/metadata/picture/k${i} --as embeddingType=picture_siglip2 --an capacity=2`);
    return path;
  };
  const asked = () => stub.requests.map((r) => r.op).sort();

  try {
    const both = await video(`${LIBRARY}/both.avi`, 7, 7);
    const vectors = await video(`${LIBRARY}/vectors.avi`, 8, 7);
    await video(`${LIBRARY}/whole.avi`, 8, 8);
    await video(`${LIBRARY}/never.avi`, 0, 0);
    await video(`${LIBRARY}/blink.avi`, 7, 7, 1.4);
    await video('/home/sam/.trash/1/gone.avi', 7, 7);

    await t.step('it says which, and asks EMS for nothing', async () => {
      const dry = await run('-v');
      assertEquals({ ...dry, paths: dry.paths?.sort() }, { short: 2, repaired: 0, failed: 0, applied: false, paths: [both, vectors] });
      assertEquals(asked(), []);
    });

    await t.step('--apply is refused while EMS could lose the keyframe again', async () => {
      assertErrorContains(await client.exec(`CFG_EMS_URL=${old.url} keyframes-repair --apply`), 'update it first');
    });

    await t.step('--apply makes what is short again, and then nothing is', async () => {
      assertEquals(await run('--apply'), { short: 2, repaired: 2, failed: 0, applied: true });
      assertEquals(asked(), ['fingerprint.compute', 'vision.embed', 'vision.embed']);
      assertEquals(await run(''), { short: 0, repaired: 0, failed: 0, applied: false });
    });
    await t.step('vectors a stopped run left half made are made again', async () => {
      await client.exec(`rm -r ${both}/metadata/picture`);
      await vfs.update(ADMIN_ACCESS, `${vectors}/metadata/picture`, { attrs: { embeddedBy: null } });
      assertEquals(await run('--apply'), { short: 2, repaired: 2, failed: 0, applied: true });
      assertEquals((await run('')).short, 0);
    });

    await t.step('a video in two albums is one video, and the run ends when EMS says to wait', async () => {
      await video(`${LIBRARY}/linked.avi`, 7, 8);
      await client.exec(`mkdir -p /library/more && ln ${LIBRARY}/linked.avi /library/more/linked.avi`);
      assertEquals(await vfs.exists(ADMIN_ACCESS, '/library/more/linked.avi'), true);
      assertEquals((await run('')).short, 1);
      await video(`${LIBRARY}/later.avi`, 7, 8);
      busy = true;
      const out = await client.exec(`CFG_EMS_URL=${stub.url} keyframes-repair --apply`);
      assertEquals(out.success, false);
      assertErrorContains(out, 'busy');
      assertEquals((await run('')).short, 2);
    });
  } finally {
    client.close();
    await stub.close();
    await old.close();
    await testCtx.teardown();
  }
});
