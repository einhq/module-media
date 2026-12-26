/**
 * A version whose own rendition was lost, in a booted EiN: `renditions-scan` announces the version,
 * and the rendition pipeline takes it although it is derived.
 */
import { assertEquals } from '@std/assert';
import { PIPELINE_INSTANCES_PATH } from '@ein/paths';
import { ADMIN_ACCESS, createTestContext, PATIENCE_MS } from '@ein/testing';
import type { RenditionsScanAnswer } from '@media/api';

const testCtx = createTestContext({ modules: ['media'], boot: true });
const VERSION = '/archive/boat.jpg/versions/boat.dng';

Deno.test({ name: 'a version whose rendition was lost starts media-stills', sanitizeResources: false, sanitizeOps: false }, async () => {
  const { vfs } = await testCtx.setup();
  const client = await testCtx.server.createShellClient();
  try {
    await client.exec(`mkdir -p /archive && mkfile /archive/boat.jpg && mkdir -p ${VERSION.slice(0, VERSION.lastIndexOf('/'))} && mkfile ${VERSION}`);
    await client.exec(`mkdir -p ${VERSION}/thumbnails && mkfile ${VERSION}/thumbnails/320x320.avif`);
    const sourceId = (await vfs.get(ADMIN_ACCESS, '/archive/boat.jpg')).id;
    const version = await vfs.update(ADMIN_ACCESS, VERSION, { attrs: { mimetype: 'image/x-adobe-dng', size: 9, sourceId, frozen: true } });
    await vfs.update(ADMIN_ACCESS, `${VERSION}/thumbnails/320x320.avif`, { attrs: { sourceId: version.id, size: 0, lostAt: '2026-12-01T10:00:00Z' } });

    assertEquals((await client.execJson<RenditionsScanAnswer>('renditions-scan -v')).paths, [VERSION]);
    const deadline = Date.now() + PATIENCE_MS;
    while (!await vfs.exists(ADMIN_ACCESS, `${PIPELINE_INSTANCES_PATH}/media-stills/${version.id}`)) {
      if (Date.now() > deadline) throw new Error('media-stills did not start on the version');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } finally {
    client.close();
    await testCtx.teardown();
  }
});
