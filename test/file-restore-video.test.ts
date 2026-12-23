/**
 * `file-restore` on a video: its noise lessened and its shake taken out in one encode by EMS, into a
 * frozen version beside it with a poster, a web copy and a hover clip of its own, queued or at once.
 * A video has none of a picture's other steps, nor a picture a video's, and a run that fails leaves
 * no version.
 */

import { assertEquals, assertStringIncludes } from '@std/assert';
import { ADMIN_ACCESS, assertErrorContains, createTestContext } from '@ein/testing';
import { startStubEms } from '@ems/testing';
import type { FileRestoreAnswer, FileRestoreQueueAnswer, RestoreRequest } from '@media/api';

const fileRoot = await Deno.makeTempDir({ prefix: 'ein-file-restore-video-' });
const testCtx = createTestContext({ modules: ['media'], fileRoot });

type Transcode = {
  file: { path: string; angle?: number; mirror?: boolean };
  output: { path: string };
  video: { box?: { width: number }; quality?: number; deinterlace?: unknown; denoise?: number; steady?: boolean };
  audio?: { bitrate: string } | null;
  clip?: { start?: number; duration?: number };
};

Deno.test({ name: 'file-restore writes a version of a video through one encode', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const { vfs } = await testCtx.setup();
  const client = await testCtx.server.createShellClient();

  const encodes: Transcode[] = [];
  let posters = 0;
  let posterFails = false;
  const stub = startStubEms({
    ops: {
      'video.transcode': async (raw) => {
        const body = raw as unknown as Transcode;
        encodes.push(body);
        await Deno.writeTextFile(body.output.path, `encode ${encodes.length}`);
        const size = body.video.box ? { width: 480, height: 270 } : body.file.angle === 90 ? { width: 576, height: 720 } : { width: 720, height: 576 };
        return { result: { path: '', ...size, duration: 60, bytes: 9, video_codec: 'av1', audio_codec: 'aac' }, producer: 'ffmpeg/9/av1_nvenc/opencl+steady/1' };
      },
      'video.poster': async (raw) => {
        if (posterFails) return { error: { code: 'undecodable', message: 'no frame to take', permanent: true }, status: 422 };
        posters++;
        const body = raw as unknown as { targets: { output: { path: string } }[] };
        for (const target of body.targets) await Deno.writeTextFile(target.output.path, 'poster');
        return { result: { frame: { width: 720, height: 576 }, targets: body.targets.map(() => ({ path: '', width: 1, height: 1, bytes: 6 })), t: 7 } };
      },
    },
  });
  const env = `CFG_EMS_URL=${stub.url}`;
  const restore = (args: string) => client.execJson<FileRestoreAnswer>(`${env} JSON_OUTPUT=1 file-restore ${args}`);
  const tape = async (name: string, attrs: Record<string, unknown> = {}): Promise<string> => {
    const path = `/library/tapes/${name}`;
    await client.exec(`printf tape > ${path}`);
    await vfs.update(ADMIN_ACCESS, path, { attrs: { mimetype: 'video/x-dv', width: 720, height: 576, sar: 1.066667, duration: 60, codec: 'dvvideo', ...attrs } });
    return path;
  };
  const versionsOf = async (path: string) => (await vfs.children(ADMIN_ACCESS, `${path}/versions`)).map((child) => child.name);

  try {
    await client.exec('mkdir -p /library/tapes');

    await t.step('noise and shake go in one encode at its own size, and the version has renditions of its own', async () => {
      const path = await tape('summer.dv');
      const original = await vfs.get(ADMIN_ACCESS, path);
      const answer = await restore(`${path} --grain 0.5 --steady`);
      assertEquals(answer.path, `${path}/versions/restored-1.mp4`);

      const [own, ...renditions] = encodes;
      assertEquals(own.video.box, undefined);
      assertEquals([own.video.deinterlace, own.video.denoise, own.video.steady], ['auto', 0.5, true]);
      assertEquals(answer.restoration.steps, [
        { op: 'video.transcode', params: { deinterlace: 'auto', denoise: 0.5, steady: true }, producer: 'ffmpeg/9/av1_nvenc/opencl+steady/1' },
      ]);

      const version = await vfs.get(ADMIN_ACCESS, answer.path);
      const { sourceId, frozen, width, height, sar, duration, codec } = version.attrs;
      assertEquals({ sourceId, frozen, width, height, sar, duration, codec }, {
        sourceId: original.id,
        frozen: true,
        width: 720,
        height: 576,
        sar: 1.066667,
        duration: 60,
        codec: 'av1',
      });
      assertEquals((await client.exec(`cat ${answer.path}`)).data, 'encode 1');

      // Made from the version, not from the tape, and the hover clip where its poster is.
      assertEquals(renditions.map((r) => [r.file.path === own.file.path, r.video.denoise, r.video.steady]), [[false, undefined, undefined], [false, undefined, undefined]]);
      assertEquals(renditions.map((r) => r.clip), [{ start: 7, duration: 20 }, undefined]);
      const thumbnails = (await vfs.children(ADMIN_ACCESS, `${answer.path}/thumbnails`)).map((child) => child.name).sort();
      assertEquals(thumbnails.filter((name) => name.endsWith('.mp4')), ['1920x1080.mp4', '480x480.mp4']);
      assertEquals(thumbnails.some((name) => name.endsWith('.avif')), true);
      assertEquals(posters, 1);
      assertEquals((await vfs.get(ADMIN_ACCESS, path)).attrs.sha256, original.attrs.sha256);
    });

    await t.step('a turned video is written upright, its pixels turned with it', async () => {
      encodes.length = 0;
      const path = await tape('sideways.dv', { angle: 90 });
      const { attrs } = await vfs.get(ADMIN_ACCESS, (await restore(`${path} --steady`)).path);
      assertEquals(encodes[0].file.angle, 90);
      assertEquals([attrs.width, attrs.height, attrs.angle, attrs.sar], [576, 720, undefined, 0.9375]);
    });

    await t.step('--queue keeps the steps on each video, and --requested runs them and clears the request', async () => {
      const path = await tape('winter.dv');
      const answer = await client.execJson<FileRestoreQueueAnswer>(`${env} JSON_OUTPUT=1 file-restore --queue --steady ${path}`);
      assertEquals(answer, { queued: [path], refused: [] });
      const request = (await vfs.get(ADMIN_ACCESS, path)).attrs.restoreRequest as RestoreRequest;
      assertEquals({ ...request, at: '' }, { unfade: false, dust: false, dark: false, fill: 'ns', steady: true, colorize: false, at: '' });
      encodes.length = 0;
      await restore(`--requested ${path}`);
      assertEquals([encodes[0].video.denoise, encodes[0].video.steady], [undefined, true]);
      assertEquals((await vfs.get(ADMIN_ACCESS, path)).attrs.restoreRequest, undefined);
      assertEquals(await versionsOf(path), ['restored-1.mp4']);
    });

    await t.step("a picture's steps are refused for a video and a video's for a picture, before EMS is asked", async () => {
      await client.exec('printf print > /library/tapes/print.jpg');
      await vfs.update(ADMIN_ACCESS, '/library/tapes/print.jpg', { attrs: { mimetype: 'image/jpeg', width: 600, height: 400 } });
      encodes.length = 0;
      assertErrorContains(await client.exec(`${env} file-restore /library/tapes/summer.dv --grain 0.5 --dust`), 'only --grain and --steady');
      assertErrorContains(await client.exec(`${env} file-restore /library/tapes/print.jpg --steady`), '--steady is for videos');
      const mixed = await client.execJson<FileRestoreQueueAnswer>(`${env} JSON_OUTPUT=1 file-restore --queue --steady /library/tapes/print.jpg /library/tapes/summer.dv`);
      assertEquals([mixed.queued, mixed.refused.map((entry) => entry.path)], [['/library/tapes/summer.dv'], ['/library/tapes/print.jpg']]);
      assertEquals(encodes.length, 0);
    });

    await t.step('a run whose renditions fail leaves no version, and says why on the request', async () => {
      const path = await tape('torn.dv');
      await client.exec(`${env} file-restore --queue --grain 0.3 ${path}`);
      posterFails = true;
      assertErrorContains(await client.exec(`${env} file-restore --requested ${path}`), 'no frame to take');
      assertEquals(await versionsOf(path), []);
      assertStringIncludes(((await vfs.get(ADMIN_ACCESS, path)).attrs.restoreRequest as RestoreRequest).failed ?? '', 'no frame to take');
    });
  } finally {
    await stub.close();
    await testCtx.teardown();
    await Deno.remove(fileRoot, { recursive: true }).catch(() => {});
  }
});
