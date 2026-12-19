import { Document, HeadingLevel, Packer, Paragraph, TextRun } from 'docx';

const mediaType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const headings = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4, HeadingLevel.HEADING_5, HeadingLevel.HEADING_6] as const;

function inline(text: string) {
  return text.split(/(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`)/g).filter(Boolean).map(part => {
    if (part.startsWith('**') && part.endsWith('**')) return new TextRun({ text: part.slice(2, -2), bold: true });
    if (part.startsWith('*') && part.endsWith('*')) return new TextRun({ text: part.slice(1, -1), italics: true });
    if (part.startsWith('`') && part.endsWith('`')) return new TextRun({ text: part.slice(1, -1), font: 'Courier New' });
    return new TextRun(part);
  });
}

export async function wordDownload(content: string, filename: string) {
  const lines = content.replace(/[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f]/g, '').split(/\r?\n/);
  let code = false;
  const children: Paragraph[] = [];
  for (const line of lines) {
    if (/^\s*```/.test(line)) { code = !code; continue; }
    const heading = code ? null : line.match(/^(#{1,6})\s+(.+)$/);
    const bullet = code ? null : line.match(/^\s*[-*+]\s+(.+)$/);
    if (heading) children.push(new Paragraph({ heading: headings[heading[1].length - 1], children: inline(heading[2]) }));
    else if (bullet) children.push(new Paragraph({ bullet: { level: 0 }, children: inline(bullet[1]) }));
    else children.push(new Paragraph({ children: code ? [new TextRun({ text: line, font: 'Courier New' })] : inline(line) }));
  }
  const buffer = await Packer.toArrayBuffer(new Document({ sections: [{ children }] }));
  const name = filename.replace(/[\uD800-\uDFFF]/gu, '').replace(/[\r\n"\\/]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));
  return new Response(buffer, { headers: {
    'Content-Type': mediaType, 'Content-Disposition': 'attachment; filename="revised-document.docx"; filename*=UTF-8\'\'' + encoded,
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
  } });
}
