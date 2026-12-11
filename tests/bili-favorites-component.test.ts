import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
test('Bili favorites open a folder directly and switch folders through the real component', async () => {
  const child = Bun.spawn([Bun.which('bun')!, '--conditions=browser', 'test', resolve(import.meta.dir, 'bili-favorites-component.isolated.ts')], { stdout: 'pipe', stderr: 'pipe' });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(code, out + err).toBe(0); expect(out + err).toContain('9 pass'); expect(out + err).toContain(' 0 fail');
});
