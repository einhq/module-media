/**
 * An interlaced video, one whose stream names a field order or DV, which names none: reading it says
 * so on its node, what `generate-derivatives` makes of it is deinterlaced and marked as such, and
 * `renditions-deinterlace` finds the ones whose renditions were not, reading a video whose node does
 * not say and no other.
 */

import { assertEquals } from '@std/assert';
import { ADMIN_ACCESS, assertErrorContains, createTestContext } from '@ein/testing';
import { startStubEms } from '@ems/testing';
import type { RenditionsDeinterlaceAnswer } from '@media/api';
import { interlacedOf } from '@media/probe';

const LIBRARY = '/library/tapes';

const fileRoot = await Deno.makeTempDir({ prefix: 'ein-deinterlace-' });
const testCtx = createTestContext({ modules: ['media'], fileRoot });

Deno.test('a video is interlaced when its stream names a field order, or it is DV', () => {
  assertEquals(interlacedOf({ picture: { codec: 'h264', interlaced: true } }), true);
  assertEquals(interlacedOf({ picture: { codec: 'h264', interlaced: false } }), false);
  assertEquals(interlacedOf({ picture: { codec: 'dvvideo', interlaced: false } }), true);
  assertEquals(interlacedOf({}), undefined);
});

Deno.test({ name: 'what is made of an interlaced video is deinterlaced', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const { vfs } = await testCtx.setup();
  const client = await testCtx.server.createShellClient();

  /** What the stub's probe says of a file, by its bytes. */
  const pictures: Record<string, { codec: string; interlaced: boolean }> = {
    dv: { codec: 'dvvideo', interlaced: false },
    mpeg: { codec: 'mpeg2video', interlaced: true },
    phone: { codec: 'h264', interlaced: false },
  };
  const write = async (path: string) => await Deno.writeTextFile(path, 'bytes');
  const stub = startStubEms({
    ops: {
      'media.probe': async (body) => {
        const picture = pictures[await Deno.readTextFile((body.file as { path: string }).path)];
        if (!picture) return { error: { code: 'undecodable', message: 'moov atom not found', permanent: true }, status: 422 };
        return {
          result: {
            mimetype: 'video/quicktime',
            kind: 'video',
            size: 2,
            duration: 60,
            picture,
            captured_at: [],
            decodable: true,
            raw: { exiftool: { MIMEType: 'video/quicktime' } },
          },
          producer: 'x',
        };
      },
      'video.poster': async (body) => {
        const targets = (body.targets as { output: { path: string } }[]).map((target) => target.output.path);
        for (const path of targets) await write(path);
        return { result: { frame: { width: 720, height: 576 }, targets: targets.map((path) => ({ path, width: 1, height: 1, bytes: 5 })), t: 1 }, producer: 'x' };
      },
      'video.transcode': async (body) => {
        await write((body.output as { path: string }).path);
        return { result: { width: 720, height: 576, duration: 60, bytes: 5, video_codec: 'av1', audio_codec: null }, producer: 'x' };
      },
    },
  });
  const env = `CFG_EMS_URL=${stub.url}`;

  const video = async (name: string, bytes: string, attrs: Record<string, unknown> = {}) => {
    const path = `${LIBRARY}/${name}`;
    await client.exec(`printf ${bytes} > ${path}`);
    await vfs.update(ADMIN_ACCESS, path, { attrs: { mimetype: 'video/quicktime', duration: 60, ...attrs } });
    await vfs.ensure(ADMIN_ACCESS, 'directory', path, 'metadata');
    await vfs.ensure(ADMIN_ACCESS, 'file', `${path}/metadata`, 'exif');
    await vfs.update(ADMIN_ACCESS, `${path}/metadata/exif`, { attrs: { indexedAt: '2026-11-05T20:00:00Z' } });
    return path;
  };
  const make = async (path: string, flags = '') => {
    for (const only of ['still', 'transcode', 'preview']) {
      const made = await client.exec(`${env} generate-derivatives ${path} --only ${only} ${flags}`);
      assertEquals(made.success, true, made.error);
    }
  };
  const interlaced = async (path: string) => (await vfs.get(ADMIN_ACCESS, path)).attrs.interlaced;
  const marks = async (path: string) => (await vfs.children(ADMIN_ACCESS, `${path}/thumbnails`)).map((child) => child.node.attrs.deinterlaced === true);
  const asked = (op: string) => stub.requests.filter((r) => r.op === op).map((r) => r.body);
  const repair = (flags: string) => client.execJson<RenditionsDeinterlaceAnswer>(`${env} JSON_OUTPUT=1 renditions-deinterlace ${flags}`);

  try {
    await client.exec(`mkdir -p ${LIBRARY} /dev && ([ -e /dev/events ] || mknode -t router --as routingKey=system.events /dev/events)`);

    await t.step('exif-extract says on every video whether it is', async () => {
      const tape = await video('read-dv.mov', 'dv');
      const phone = await video('read-phone.mov', 'phone');
      for (const path of [tape, phone]) assertEquals((await client.exec(`${env} exif-extract -f ${path}`)).success, true);
      assertEquals([await interlaced(tape), await interlaced(phone)], [true, false]);
      await client.exec(`rm -r ${tape} ${phone}`);
    });

    await t.step('its poster, playable copy and hover clip are deinterlaced, and another video is not', async () => {
      await make(await video('new.mov', 'dv', { interlaced: true }));
      assertEquals(asked('video.poster').map((body) => body.deinterlace), [true]);
      assertEquals(asked('video.transcode').map((body) => (body.video as { deinterlace?: unknown }).deinterlace), ['auto', 'auto']);
      assertEquals((await marks(`${LIBRARY}/new.mov`)).every(Boolean), true);

      stub.requests.length = 0;
      await make(await video('phone.mov', 'phone', { interlaced: false }));
      assertEquals(asked('video.poster').map((body) => body.deinterlace), [undefined]);
      assertEquals(asked('video.transcode').map((body) => (body.video as { deinterlace?: unknown }).deinterlace), [undefined, undefined]);
      assertEquals((await marks(`${LIBRARY}/phone.mov`)).some(Boolean), false);
    });

    const old = [`${LIBRARY}/old-dv.mov`, `${LIBRARY}/old-mpeg.mov`];
    await t.step('renditions-deinterlace says which old ones show combs, and writes nothing', async () => {
      await make(await video('old-dv.mov', 'dv'));
      await make(await video('old-mpeg.mov', 'mpeg'));
      await make(await video('old-phone.mov', 'phone'));
      await video('unmade.mov', 'dv');
      stub.requests.length = 0;
      const dry = await repair('-v');
      assertEquals({ ...dry, paths: dry.paths?.sort() }, { read: 4, interlaced: 4, failed: 0, announced: 2, applied: false, paths: old });
      assertEquals(asked('media.probe').length, 4);
      assertEquals(await interlaced(old[0]), undefined);
    });

    await t.step('--apply keeps what it read and announces them, and reads none twice', async () => {
      assertEquals(await repair('--apply'), { read: 4, interlaced: 4, failed: 0, announced: 2, applied: true });
      assertEquals([await interlaced(old[0]), await interlaced(old[1]), await interlaced(`${LIBRARY}/old-phone.mov`)], [true, true, false]);
      assertEquals(await repair('--apply'), { read: 0, interlaced: 4, failed: 0, announced: 2, applied: true });
    });

    await t.step('one made again is done', async () => {
      await make(old[0], '-f');
      assertEquals((await repair('-v')).paths, [old[1]]);
    });

    await t.step('a video EMS cannot read is said and passed over', async () => {
      await video('broken.mov', 'broken');
      assertErrorContains(await client.exec(`${env} renditions-deinterlace`), 'moov atom not found');
      await client.exec(`rm -r ${LIBRARY}/broken.mov`);
    });
  } finally {
    client.close();
    await stub.close();
    await testCtx.teardown();
  }
});
