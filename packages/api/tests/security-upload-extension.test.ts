/**
 * Security regression: the extension of a stored upload comes from the
 * validated MIME type, never from the client-supplied filename. Before the
 * fix `evil.html` uploaded as image/png was stored as `<uuid>.html`, which a
 * static host / CDN that infers Content-Type from the extension would serve
 * as HTML (stored XSS) once legacy uploads move off the API's /uploads route.
 */
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { bytesToStore, storeFile, removeFile, storedFileExtension } from '../src/services/upload.service';
import { TEST_PNG_BYTES } from './helpers/fixtures';

const PNG = TEST_PNG_BYTES; // decodable: stored images are re-encoded without metadata
const PDF = Buffer.from('%PDF-1.4\n%test\n', 'latin1');
const uploadRoot = path.join(os.tmpdir(), 'construction-platform-test-uploads');

describe('stored upload extension', () => {
  const created: string[] = [];
  afterAll(async () => {
    for (const key of created) await removeFile(key);
  });

  it.each([
    ['evil.html', 'image/png', PNG, '.png'],
    ['evil.svg', 'image/png', PNG, '.png'],
    ['payload.js', 'application/pdf', PDF, '.pdf'],
    ['noext', 'application/pdf', PDF, '.pdf'],
    ['PHOTO.JPEG', 'image/png', PNG, '.png'],
  ])('%s declared as %s is stored with %s', async (name, mime, body, ext) => {
    const result = await storeFile(body, name, mime, 'photos');
    created.push(result.fileKey);
    expect(path.extname(result.fileKey)).toBe(ext);
    expect(result.fileKey).toMatch(new RegExp(`^photos/[0-9a-f-]{36}\\${ext}$`));
    expect(result.fileUrl).toBe(`/uploads/${result.fileKey}`);
    // The display name is kept as given; only the on-disk key changes.
    expect(result.fileName).toBe(name);
    const onDisk = await fs.readFile(path.join(uploadRoot, result.fileKey));
    expect(onDisk.equals(await bytesToStore(body, mime))).toBe(true);
  });

  it('maps every accepted MIME type to a fixed extension', () => {
    expect(storedFileExtension('image/jpeg')).toBe('.jpg');
    expect(storedFileExtension('image/jpg')).toBe('.jpg');
    expect(storedFileExtension('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')).toBe('.xlsx');
    expect(storedFileExtension('text/html')).toBe('');
  });
});
