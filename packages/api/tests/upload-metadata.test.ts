/**
 * Images stored through storeFile carry no metadata (EXIF incl. GPS, XMP,
 * IPTC, ICC). The EXIF orientation is applied first, the format and the full
 * size are kept (no 1600 px resize as for daily report photos), and any other
 * file is stored byte for byte. Covers stripImageMetadata, bytesToStore and
 * every upload path: delivery photo, delivery document, drawing revision and
 * instruction attachment. Fixtures are generated in-test with sharp.
 */
import zlib from 'zlib';
import sharp from 'sharp';
import { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server';
import { prisma } from '../src/utils/prisma';
import { MemoryStorageDriver } from '../src/services/storage/memory';
import { InvalidImageError, MAX_INPUT_PIXELS, stripImageMetadata } from '../src/services/storage/image';
import { bytesToStore, UnreadableImageError } from '../src/services/upload.service';
import {
  clearDatabase, createTestCompany, createTestDelivery, createTestDrawing, createTestInstruction,
  createTestProject, createTestSite, TestUser,
} from './helpers/fixtures';

const GPS_MARKER = 'TEST-FIXTURE-GPS-DATUM';
const DESC_MARKER = 'TEST-FIXTURE-DESCRIPTION';
const XMP_MARKER = 'TEST-FIXTURE-XMP';
const XMP = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">`
  + `<rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" dc:source="${XMP_MARKER}"/></rdf:RDF></x:xmpmeta>`;
const EXIF_WITH_GPS = {
  IFD0: { ImageDescription: DESC_MARKER },
  IFD3: {
    GPSLatitudeRef: 'S',
    GPSLatitude: '1/1 17/1 30/1',
    GPSLongitudeRef: 'E',
    GPSLongitude: '36/1 49/1 0/1',
    GPSMapDatum: GPS_MARKER,
  },
};

/** width×height from raw pixels: left half red, right half blue (alpha < 1: half transparent). */
async function redLeftBlueRight(width: number, height: number, alpha = 1) {
  const channels = alpha < 1 ? 4 : 3;
  const raw = Buffer.alloc(width * height * channels);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * channels;
      const red = x < width / 2;
      raw[i] = red ? 255 : 0;
      raw[i + 2] = red ? 0 : 255;
      if (channels === 4) raw[i + 3] = Math.round(alpha * 255);
    }
  }
  return sharp(raw, { raw: { width, height, channels } });
}

/**
 * A 2000×1000 JPEG (larger than normalisePhoto's 1600 px box) carrying EXIF
 * with a GPS IFD, XMP, and EXIF Orientation 6 (displayed rotated 90° clockwise).
 */
async function jpegWithGps(orientation = 6): Promise<Buffer> {
  const base = await (await redLeftBlueRight(2000, 1000)).jpeg({ quality: 90 }).toBuffer();
  return sharp(base)
    .withExif({ ...EXIF_WITH_GPS, IFD0: { ...EXIF_WITH_GPS.IFD0, Orientation: String(orientation) } })
    .withXmp(XMP)
    .withMetadata({ orientation })
    .jpeg({ quality: 90 })
    .toBuffer();
}

/** A 1800×1200 PNG with transparency and an EXIF (eXIf) chunk carrying GPS. */
async function pngWithGps(): Promise<Buffer> {
  const base = await (await redLeftBlueRight(1800, 1200, 0.5)).png().toBuffer();
  return sharp(base).withExif(EXIF_WITH_GPS).png().toBuffer();
}

async function pixel(img: Buffer, x: number, y: number): Promise<number[]> {
  const { data, info } = await sharp(img).raw().toBuffer({ resolveWithObject: true });
  const i = (y * info.width + x) * info.channels;
  return [...data.subarray(i, i + info.channels)];
}
const isRed = ([r, g, b]: number[]) => r! > 200 && g! < 60 && b! < 60;
const isBlue = ([r, g, b]: number[]) => b! > 200 && r! < 60 && g! < 60;

/** Marker bytes of every JPEG segment between SOI and SOS. */
function jpegHeaderMarkers(b: Buffer): number[] {
  const markers: number[] = [];
  if (b[0] !== 0xff || b[1] !== 0xd8) throw new Error('not a JPEG');
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) throw new Error(`bad marker at ${i}`);
    const marker = b[i + 1]!;
    markers.push(marker);
    if (marker === 0xda) break;
    i += 2 + b.readUInt16BE(i + 2);
  }
  return markers;
}

async function expectNoMetadata(stored: Buffer): Promise<void> {
  const meta = await sharp(stored).metadata();
  expect(meta.exif).toBeUndefined();
  expect(meta.xmp).toBeUndefined();
  expect(meta.iptc).toBeUndefined();
  expect(meta.icc).toBeUndefined();
  expect(meta.orientation).toBeUndefined();
  for (const marker of [GPS_MARKER, DESC_MARKER, XMP_MARKER, 'Exif']) {
    expect(stored.includes(marker)).toBe(false);
  }
}

/** The 2000×1000 orientation-6 fixture, stored upright at full size as a JPEG. */
async function expectUprightFullSizeJpeg(stored: Buffer): Promise<void> {
  const meta = await sharp(stored).metadata();
  expect(meta.format).toBe('jpeg');
  expect([meta.width, meta.height]).toEqual([1000, 2000]);
  // The stored left half (red) is displayed on top.
  expect(isRed(await pixel(stored, 500, 300))).toBe(true);
  expect(isBlue(await pixel(stored, 500, 1700))).toBe(true);
  const markers = jpegHeaderMarkers(stored);
  expect(markers).not.toContain(0xe1); // APP1: EXIF / XMP
  expect(markers).not.toContain(0xe2); // APP2: ICC
  expect(markers).not.toContain(0xed); // APP13: IPTC
}

// ── Header-only PNG for the pixel limit ──────────────────────────────────────
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function pngClaiming(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(Buffer.alloc(1 + width))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const NOT_A_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const PDF = Buffer.from('%PDF-1.4\n% upload metadata test\n1 0 obj << /Author (Site Office) >> endobj\n%%EOF\n', 'latin1');

describe('stripImageMetadata', () => {
  it('fixture sanity: the JPEG carries EXIF with GPS, XMP and orientation 6; the PNG carries EXIF with GPS', async () => {
    const jpeg = await jpegWithGps();
    const meta = await sharp(jpeg).metadata();
    expect([meta.width, meta.height, meta.orientation]).toEqual([2000, 1000, 6]);
    expect(meta.exif!.includes(GPS_MARKER)).toBe(true);
    expect(meta.xmp!.toString().includes(XMP_MARKER)).toBe(true);
    expect(jpegHeaderMarkers(jpeg)).toContain(0xe1);
    const png = await pngWithGps();
    const pngMeta = await sharp(png).metadata();
    expect(pngMeta.format).toBe('png');
    expect(pngMeta.exif!.includes(GPS_MARKER)).toBe(true);
    expect(png.includes(GPS_MARKER)).toBe(true);
  });

  it('JPEG: removes EXIF (incl. GPS), XMP, IPTC and ICC, applies the orientation, keeps the full size', async () => {
    const out = await stripImageMetadata(await jpegWithGps());
    expect(out.format).toBe('jpeg');
    expect([out.width, out.height]).toEqual([1000, 2000]);
    await expectNoMetadata(out.data);
    await expectUprightFullSizeJpeg(out.data);
  });

  it('PNG: stays a PNG of the same size with its transparency and exact pixels, without metadata', async () => {
    const input = await pngWithGps();
    const out = await stripImageMetadata(input);
    expect(out.format).toBe('png');
    const meta = await sharp(out.data).metadata();
    expect([meta.format, meta.width, meta.height, meta.hasAlpha]).toEqual(['png', 1800, 1200, true]);
    await expectNoMetadata(out.data);
    const before = await sharp(input).raw().toBuffer();
    const after = await sharp(out.data).raw().toBuffer();
    expect(after.equals(before)).toBe(true);
  });

  it('WebP and GIF stay in their format without metadata', async () => {
    const webp = await sharp(await jpegWithGps()).keepMetadata().webp().toBuffer();
    expect((await sharp(webp).metadata()).exif!.includes(GPS_MARKER)).toBe(true);
    const webpOut = await stripImageMetadata(webp);
    expect(webpOut.format).toBe('webp');
    expect([webpOut.width, webpOut.height]).toEqual([1000, 2000]);
    await expectNoMetadata(webpOut.data);

    const gif = await (await redLeftBlueRight(300, 100)).gif().toBuffer();
    const gifOut = await stripImageMetadata(gif);
    expect([gifOut.format, gifOut.width, gifOut.height]).toEqual(['gif', 300, 100]);
  });

  it('refuses an empty or undecodable file and one over the pixel limit, as InvalidImageError', async () => {
    await expect(stripImageMetadata(Buffer.alloc(0))).rejects.toBeInstanceOf(InvalidImageError);
    await expect(stripImageMetadata(NOT_A_JPEG)).rejects.toBeInstanceOf(InvalidImageError);
    await expect(stripImageMetadata(PDF)).rejects.toBeInstanceOf(InvalidImageError);
    expect(MAX_INPUT_PIXELS).toBe(40_000_000);
    await expect(stripImageMetadata(pngClaiming(10_000, 10_000)))
      .rejects.toThrow(new InvalidImageError('Image dimensions are too large'));
  });
});

describe('bytesToStore', () => {
  it('re-encodes every declared image type and leaves anything else byte for byte', async () => {
    const jpeg = await jpegWithGps();
    for (const type of ['image/jpeg', 'image/jpg']) await expectNoMetadata(await bytesToStore(jpeg, type));
    await expectNoMetadata(await bytesToStore(await pngWithGps(), 'image/png'));
    const pdf = await bytesToStore(PDF, 'application/pdf');
    expect(pdf.equals(PDF)).toBe(true);
    const docx = Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);
    expect((await bytesToStore(docx, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')).equals(docx)).toBe(true);
  });

  it('answers 422 INVALID_FILE_TYPE when the bytes are not a readable image of the declared type', async () => {
    const refused = bytesToStore(NOT_A_JPEG, 'image/jpeg');
    await expect(refused).rejects.toBeInstanceOf(UnreadableImageError);
    await expect(refused).rejects.toMatchObject({ statusCode: 422, code: 'INVALID_FILE_TYPE' });
    // A real PNG declared as JPEG: the decoder disagrees with the declared type.
    await expect(bytesToStore(await pngWithGps(), 'image/jpeg')).rejects.toBeInstanceOf(UnreadableImageError);
    await expect(bytesToStore(pngClaiming(10_000, 10_000), 'image/png')).rejects.toBeInstanceOf(UnreadableImageError);
  });
});

describe('every upload path stores images without metadata', () => {
  const memory = new MemoryStorageDriver();
  let app: FastifyInstance;
  let admin: TestUser;
  let paths: { name: string; url: string; fields?: Record<string, string>; row: (id: string) => Promise<{ fileKey: string; fileSizeBytes: number }> }[];

  beforeAll(async () => {
    await clearDatabase();
    app = await buildApp({ uploadStorage: memory });
    await app.ready();
    const world = await createTestCompany(app, 'upload-metadata');
    admin = world.admin;
    const project = await createTestProject(world.company.id, 'Metadata Project');
    const site = await createTestSite(world.company.id, project.id);
    const delivery = await createTestDelivery(world.company.id, project.id, site.id, admin.id);
    const drawing = await createTestDrawing(world.company.id, project.id, admin.id);
    const instruction = await createTestInstruction(world.company.id, project.id, admin.id);
    const deliveryBase = `/api/v1/projects/${project.id}/sites/${site.id}/deliveries/${delivery.id}`;
    let revision = 0;
    paths = [
      {
        name: 'delivery photo', url: `${deliveryBase}/photos`,
        row: (id) => prisma.deliveryPhoto.findUniqueOrThrow({ where: { id } }),
      },
      {
        name: 'delivery document', url: `${deliveryBase}/documents`,
        row: (id) => prisma.deliveryDocument.findUniqueOrThrow({ where: { id } }),
      },
      {
        name: 'drawing revision', url: `/api/v1/projects/${project.id}/drawings/${drawing.id}/revisions`,
        get fields() { revision += 1; return { revisionNumber: `R${revision}` }; },
        row: (id) => prisma.drawingRevision.findUniqueOrThrow({ where: { id } }),
      },
      {
        name: 'instruction attachment', url: `/api/v1/projects/${project.id}/instructions/${instruction.id}/attachments`,
        row: (id) => prisma.instructionAttachment.findUniqueOrThrow({ where: { id } }),
      },
    ];
  });

  afterAll(async () => {
    await clearDatabase();
    await app.close();
    await prisma.$disconnect();
  });

  /** multipart/form-data with the text fields first, then the file. */
  function upload(url: string, fields: Record<string, string>, filename: string, type: string, content: Buffer) {
    const boundary = `----UploadMetadata${Math.random().toString(36).slice(2)}`;
    const parts = Object.entries(fields).map(([name, value]) =>
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
    const body = Buffer.concat([
      ...parts,
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`),
      content,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    return app.inject({
      method: 'POST', url, payload: body,
      headers: { authorization: `Bearer ${admin.accessToken}`, 'content-type': `multipart/form-data; boundary=${boundary}` },
    });
  }

  async function storedAfterUpload(p: (typeof paths)[number], filename: string, type: string, content: Buffer) {
    const res = await upload(p.url, p.fields ?? {}, filename, type, content);
    expect({ path: p.name, status: res.statusCode }).toEqual({ path: p.name, status: 201 });
    const body = res.json() as Record<string, { id: string }>;
    const created = Object.values(body)[0]!;
    const row = await p.row(created.id);
    const object = memory.objects.get(row.fileKey);
    expect(object).toBeDefined();
    expect(row.fileSizeBytes).toBe(object!.body.length);
    return object!;
  }

  it('a JPEG with GPS is stored upright, at full size, with no EXIF, GPS or XMP, on all four paths', async () => {
    const jpeg = await jpegWithGps();
    for (const p of paths) {
      const stored = await storedAfterUpload(p, 'site.jpg', 'image/jpeg', jpeg);
      expect(stored.contentType).toBe('image/jpeg');
      await expectNoMetadata(stored.body);
      await expectUprightFullSizeJpeg(stored.body);
    }
  });

  it('a PNG keeps its format and dimensions without metadata (drawing revision and delivery document)', async () => {
    const png = await pngWithGps();
    for (const p of paths.filter((x) => ['drawing revision', 'delivery document'].includes(x.name))) {
      const stored = await storedAfterUpload(p, 'plan.png', 'image/png', png);
      const meta = await sharp(stored.body).metadata();
      expect([meta.format, meta.width, meta.height]).toEqual(['png', 1800, 1200]);
      await expectNoMetadata(stored.body);
    }
  });

  it('a PDF is stored byte for byte on the document, drawing and instruction paths', async () => {
    for (const p of paths.filter((x) => x.name !== 'delivery photo')) {
      const stored = await storedAfterUpload(p, 'plan.pdf', 'application/pdf', PDF);
      expect(stored.body.equals(PDF)).toBe(true);
      expect(stored.contentType).toBe('application/pdf');
    }
  });

  it('an undecodable "JPEG" is refused with 422 INVALID_FILE_TYPE and nothing is stored', async () => {
    const before = memory.objects.size;
    const photos = await prisma.deliveryPhoto.count();
    const res = await upload(paths[0]!.url, {}, 'broken.jpg', 'image/jpeg', NOT_A_JPEG);
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ code: 'INVALID_FILE_TYPE' });
    expect(memory.objects.size).toBe(before);
    expect(await prisma.deliveryPhoto.count()).toBe(photos);
  });
});
