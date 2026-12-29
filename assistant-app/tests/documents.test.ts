import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { documentContext } from '../lib/document-context';
import { extractDocument, type DocumentText } from '../lib/documents';
import { wordDownload } from '../lib/word-export';
import { attachmentCountLimit, attachmentTooLarge, mebibyte } from '../lib/shared';

test('extracts text from a generated Word revision without opening links', async () => {
  const download = await wordDownload('# Revised notes\n\nThe **confirmed** result.\n\n- Next step', '研究-revised.docx');
  assert.match(download.headers.get('content-type') ?? '', /wordprocessingml/);
  assert.match(download.headers.get('content-disposition') ?? '', /filename\*=UTF-8''%E7%A0%94/);
  const file = new File([await download.arrayBuffer()], '研究-revised.docx');
  const extracted = await extractDocument(file, AbortSignal.timeout(8000));
  assert.equal(extracted.content.replace(/\n+/g, '\n'), 'Revised notes\nThe confirmed result.\nNext step');
  await assert.rejects(extractDocument(new File(['text only'], 'mismatch.pdf'), AbortSignal.timeout(8000)), /Could not read/);
});

test('extracts a PDF locally and labels readable pages', async () => {
  const stream = 'BT /F1 12 Tf 15 120 Td (Sample study notes) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (const [i, body] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += (i + 1) + ' 0 obj\n' + body + '\nendobj\n';
  }
  const xref = pdf.length;
  pdf += 'xref\n0 6\n0000000000 65535 f \n' + offsets.map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('')
    + 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  const extracted = await extractDocument(new File([pdf], 'study.pdf'), AbortSignal.timeout(8000));
  assert.equal(extracted.content, 'Page 1\nSample study notes');
});

test('long files supply bounded relevant excerpts and cannot be exported as a full revision', () => {
  const text = 'Opening notes for the document. '.repeat(110) + 'Convergence hypothesis for the synthetic example. '.repeat(24)
    + 'Additional commentary and recommendations. '.repeat(190);
  const documents: DocumentText[] = [{ name: 'research.md', content: text }];
  const question = 'What is the convergence hypothesis?';
  const result = documentContext(documents, question, 1400, false);
  assert.equal(result.excerpts, true);
  assert.ok(Buffer.byteLength(result.content) - Buffer.byteLength(question) <= 1400);
  assert.match(result.content, /Convergence hypothesis/);
  assert.throws(() => documentContext(documents, question, 1400, true), /too long for a complete revision/);
});

test('PNG and JPEG become bounded raster attachments with metadata removed', async () => {
  const sample = sharp({ create: { width: 800, height: 600, channels: 3, background: '#2d729d' } });
  const png = await sample.clone().png().toBuffer();
  const jpeg = await sample.clone().jpeg().withExif({ IFD0: { ImageDescription: 'synthetic metadata' } }).toBuffer();
  assert.ok((await sharp(jpeg).metadata()).exif);
  for (const [name, bytes] of [['chart.png', png], ['scan.JPEG', jpeg]] as const) {
    const image = await extractDocument(new File([new Uint8Array(bytes)], name), AbortSignal.timeout(8000), 'quick');
    const metadata = await sharp(image.image_data!).metadata();
    assert.equal(metadata.format, 'jpeg');
    assert.equal(metadata.width, 640);
    assert.equal(metadata.height, 480);
    assert.equal(metadata.exif, undefined);
    assert.equal(image.upload_bytes, bytes.length);
  }
  await assert.rejects(extractDocument(new File([new Uint8Array(png)], 'wrong.jpg'),
    AbortSignal.timeout(8000), 'quick'), /still PNG or JPG/);
});

test('attachment caps depend on the active model tier', () => {
  assert.equal(attachmentTooLarge([2 * mebibyte], 'quick'), '');
  assert.match(attachmentTooLarge([2 * mebibyte + 1], 'quick'), /2 MB per file/);
  assert.equal(attachmentTooLarge([3 * mebibyte], 'standard'), '');
  assert.match(attachmentTooLarge([4 * mebibyte, 4 * mebibyte, 1], 'standard'), /8 MB per question/);
  assert.equal(attachmentTooLarge([6 * mebibyte, 6 * mebibyte], 'research'), '');
  assert.equal(attachmentTooLarge([12 * mebibyte], 'research'), '');
  assert.match(attachmentTooLarge([12 * mebibyte + 1], 'research'), /12 MB per file/);
  assert.equal(attachmentTooLarge([20 * mebibyte], 'deep'), '');
  assert.equal(attachmentTooLarge([40 * mebibyte], 'deep', attachmentCountLimit('owner')), '');
  assert.match(attachmentTooLarge([40 * mebibyte, 1], 'deep', attachmentCountLimit('owner')), /40 MB per question/);
  assert.equal(attachmentTooLarge([24 * mebibyte], 'research', attachmentCountLimit('owner')), '');
  assert.match(attachmentTooLarge([20 * mebibyte + 1], 'deep'), /20 MB per file/);
  assert.equal(attachmentTooLarge([12 * mebibyte, 8 * mebibyte], 'deep'), '');
  assert.match(attachmentTooLarge([12 * mebibyte, 8 * mebibyte, 1], 'deep'), /20 MB per question/);
});

test('question attachment counts follow the account category', () => {
  for (const [category, count] of [['owner', 20], ['collaborator', 10], ['phd', 5], ['course', 3], ['prospective', 3]] as const) {
    assert.equal(attachmentCountLimit(category), count);
    assert.equal(attachmentTooLarge(Array(count).fill(100), 'quick', count), '');
    assert.match(attachmentTooLarge(Array(count + 1).fill(100), 'deep', count), new RegExp('up to ' + count + ' files'));
  }
});
