import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { SaxesParser } from 'saxes';
import { fromBuffer } from 'yauzl';
import { Fault, parseJson, requestBytes } from './http';
import sharp from 'sharp';
import { attachmentExtensions, attachmentSize, defaultAttachmentLimit, attachmentTooLarge, imageExtensions, mebibyte, type Tier } from './shared';
import type { z } from 'zod';

export type DocumentText = { name: string; content: string };
export type Attachment = DocumentText & { id: string; upload_bytes: number; image_data: Uint8Array | null };
const maxExtractedBytes = 512 * 1024;
const maxWordXmlBytes = 2 * 1024 * 1024;
const maxImageBytes = 768 * 1024;
const pixelSide: Record<Tier, number> = { quick: 640, standard: 1024, research: 1400, deep: 1600 };
const wordNamespaces = new Set([
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  'http://purl.oclc.org/ooxml/wordprocessingml/main',
]);

function pdfText(bytes: Buffer, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile('pdftotext', ['-f', '1', '-l', '101', '-layout', '-enc', 'UTF-8', '-', '-'],
      { signal, timeout: 6000, killSignal: 'SIGKILL', maxBuffer: maxExtractedBytes * 2 }, (error, stdout) => {
        if (error) reject(error);
        else {
          const pages = stdout.replace(/\f$/, '').split('\f');
          if (pages.length > 100) reject(new Fault(413, 'Choose a PDF with at most 100 pages.'));
          else resolve(pages.map((page, i) => page.trim() ? 'Page ' + (i + 1) + '\n' + page.trim() : '').filter(Boolean).join('\n\n'));
        }
      });
    child.stdin?.on('error', () => {});
    child.stdin?.end(bytes);
  });
}

function wordXml(bytes: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    fromBuffer(bytes, { lazyEntries: true, validateEntrySizes: true }, (error, zip) => {
      if (error || !zip) { reject(error ?? new Error('Invalid Word archive')); return; }
      zip.on('error', reject);
      zip.once('end', () => reject(new Error('Word document body missing')));
      zip.on('entry', entry => {
        if (entry.fileName !== 'word/document.xml') { zip.readEntry(); return; }
        if (entry.uncompressedSize > maxWordXmlBytes) {
          zip.close(); reject(new Fault(413, 'The Word document is too large to read.')); return;
        }
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) { zip.close(); reject(streamError ?? new Error('Invalid Word body')); return; }
          const chunks: Buffer[] = [];
          let size = 0;
          stream.on('data', (chunk: Buffer) => {
            size += chunk.byteLength;
            if (size > maxWordXmlBytes) stream.destroy(new Fault(413, 'The Word document is too large to read.'));
            else chunks.push(chunk);
          });
          stream.once('error', failure => { zip.close(); reject(failure); });
          stream.once('end', () => { zip.close(); resolve(Buffer.concat(chunks, size)); });
        });
      });
      if (zip.entryCount > 1500) { zip.close(); reject(new Fault(413, 'The Word document has too many parts.')); }
      else zip.readEntry();
    });
  });
}

function wordText(xml: Buffer) {
  const parser = new SaxesParser({ xmlns: true });
  const text: string[] = [];
  let reading = false;
  parser.on('doctype', () => { throw Error('Document types are unsupported'); });
  parser.on('error', error => { throw error; });
  parser.on('opentag', tag => {
    if (!wordNamespaces.has(tag.uri)) return;
    if (tag.local === 't') reading = true;
    if (tag.local === 'tab') text.push('\t');
    if (tag.local === 'br') text.push('\n');
  });
  parser.on('text', value => { if (reading) text.push(value); });
  parser.on('closetag', tag => {
    if (!wordNamespaces.has(tag.uri)) return;
    if (tag.local === 't') reading = false;
    if (tag.local === 'p') text.push('\n');
  });
  parser.write(new TextDecoder('utf-8', { fatal: true }).decode(xml)).close();
  return text.join('');
}

async function imageData(bytes: Buffer, extension: string, tier: Tier) {
  const png = extension === '.png';
  const expected = png ? 'png' : 'jpeg';
  // Reject other formats before invoking the decoder. Only raster PNG and JPEG are accepted.
  const signature = png ? '89504e470d0a1a0a' : 'ffd8ff';
  if (!bytes.subarray(0, signature.length / 2).equals(Buffer.from(signature, 'hex'))) throw Error('Invalid image signature');
  const image = sharp(bytes, { limitInputPixels: 24_000_000, failOn: 'warning' });
  const info = await image.metadata();
  if (info.format !== expected || (info.pages ?? 1) > 1) throw Error('Unsupported image');
  const side = pixelSide[tier];
  // Re-encoding strips EXIF, including GPS data, before storage or model access.
  const transformed = image.rotate().resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#fff' });
  const output = await transformed.clone().jpeg({ quality: 86, chromaSubsampling: '4:4:4' }).toBuffer();
  if (output.length <= maxImageBytes) return output;
  const smaller = await transformed.jpeg({ quality: 70 }).toBuffer();
  if (smaller.length > maxImageBytes) throw new Fault(413, 'This image is too detailed to store. Crop it or upload a smaller copy.');
  return smaller;
}

export async function extractDocument(file: File, signal: AbortSignal, tier: Tier = 'research', maxFiles = defaultAttachmentLimit): Promise<Attachment> {
  const originalName = (file.name.split(/[\\/]/).at(-1) ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim();
  const originalExtension = extname(originalName);
  const extension = originalExtension.toLowerCase();
  if (!(attachmentExtensions as readonly string[]).includes(extension)) {
    throw new Fault(415, 'Choose a PDF, Word (.docx), text, Markdown, PNG or JPG file.');
  }
  const name = originalName.slice(0, -originalExtension.length).slice(0, 155) + originalExtension;
  const limitError = attachmentTooLarge([file.size], tier, maxFiles);
  if (limitError) throw new Fault(413, limitError);
  const bytes = Buffer.from(await file.arrayBuffer());
  const id = randomUUID();
  const isImage = (imageExtensions as readonly string[]).includes(extension);
  let text: string;
  try {
    if (isImage) return { id, name, content: '', upload_bytes: file.size, image_data: await imageData(bytes, extension, tier) };
    if (extension === '.pdf') {
      if (!bytes.subarray(0, 1024).includes('%PDF-')) throw Error('Invalid PDF header');
      text = await pdfText(bytes, signal);
    } else if (extension === '.docx') text = wordText(await wordXml(bytes));
    else text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    if (error instanceof Fault) throw error;
    if (isImage) throw new Fault(422, 'Could not read “' + name + '”. Try a still PNG or JPG under 24 megapixels.');
    throw new Fault(422, 'Could not read “' + name + '”. Check the file format and remove any password protection.');
  }
  const content = text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim();
  if (!content) throw new Fault(422, '“' + name + '” has no readable text. For a scanned PDF, upload a text or OCR version.');
  if (Buffer.byteLength(content) > maxExtractedBytes) throw new Fault(413, '“' + name + '” has too much text. Split it into smaller files.');
  return { id, name, content, upload_bytes: file.size, image_data: null };
}

export async function readAttachments<T extends { tier: Tier; documentIds?: string[] }>(
  request: Request, schema: z.ZodType<T>, tier: Tier, maxFiles: number) {
  const bytes = await requestBytes(request, attachmentSize(tier, maxFiles).total * mebibyte + 64 * 1024);
  let form: FormData;
  try {
    form = await new Response(bytes, { headers: { 'Content-Type': request.headers.get('content-type')! } }).formData();
  } catch {
    throw new Fault(400, 'The attachments could not be uploaded.');
  }
  const fields = form.getAll('request');
  if (fields.length !== 1 || typeof fields[0] !== 'string' || fields[0].length > 12_000) {
    throw new Fault(400, 'Check the question and attachments.');
  }
  const options = parseJson(fields[0], schema);
  if (options.tier !== tier) throw new Fault(400, 'The upload must use the selected model tier.');
  const files = form.getAll('files');
  if (!files.every(file => typeof file !== 'string')) throw new Fault(400, 'Check the files being uploaded.');
  if (files.length + (options.documentIds?.length ?? 0) > maxFiles) {
    throw new Fault(413, 'Your account allows up to ' + maxFiles + ' files per question.');
  }
  const limitError = attachmentTooLarge(files.map(file => file.size), tier, maxFiles);
  if (limitError) throw new Fault(413, limitError);
  const documents: Attachment[] = [];
  for (const file of files) documents.push(await extractDocument(file, request.signal, options.tier, maxFiles));
  return { options, documents };
}
