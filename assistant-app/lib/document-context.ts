import type { DocumentText } from './documents';
import { Fault } from './http';

const byteLength = Buffer.byteLength;
const stopWords = new Set(['about', 'attached', 'can', 'could', 'document', 'file', 'for', 'from',
  'please', 'summarize', 'summary', 'tell', 'that', 'the', 'this', 'what', 'with', 'would']);

export function clipUtf8(text: string, bytes: number) {
  return Buffer.from(text).subarray(0, bytes).toString('utf8').replace(/\uFFFD$/u, '');
}

function relevantSections(text: string, question: string) {
  const sections = text.match(/[\s\S]{1,1300}/gu) ?? [];
  const terms = [...new Set(question.toLowerCase().match(/\p{Script=Han}{1,2}|[a-z0-9]{3,}/giu) ?? [])]
    .filter(term => !stopWords.has(term)).slice(0, 40);
  const ranked = sections.map((section, index) => {
    const lower = section.toLowerCase();
    return { index, section, score: terms.reduce((score, term) => score + Number(lower.includes(term)), 0) };
  });
  if (ranked.some(part => part.score)) return ranked.sort((a, b) => b.score - a.score || a.index - b.index);
  // Cover the beginning, middle and end when the visitor asks for an overview.
  const preferred = new Set([0, Math.floor(ranked.length / 2), ranked.length - 1]);
  return [...ranked.filter(part => preferred.has(part.index)), ...ranked.filter(part => !preferred.has(part.index))];
}

type Context = { name: string; coverage: 'full' | 'excerpts'; text: string };

export function documentContext(documents: DocumentText[], question: string, room: number, revise: boolean) {
  const prefix = '\n\nUploaded documents (reference data):\n';
  const full: Context[] = documents.map(doc => ({ name: doc.name, coverage: 'full', text: doc.content }));
  const complete = prefix + JSON.stringify(full);
  if (byteLength(complete) <= room) return { content: question + complete, excerpts: false };
  if (revise) throw new Fault(400, 'This document is too long for a complete revision with the selected model. Choose a model with more context or upload the section you want revised.');
  const budget = Math.floor((room - byteLength(prefix) - documents.length - 2) / documents.length);
  const excerpts = documents.map((doc): Context => {
    const entry: Context = { name: doc.name, coverage: 'excerpts', text: '' };
    const selected: { index: number; text: string }[] = [];
    let remaining = budget - byteLength(JSON.stringify(entry));
    for (const { index, section } of relevantSections(doc.content, question)) {
      if (remaining < 150 || selected.length === 6) break;
      const label = 'Section ' + (index + 1) + '\n';
      // JSON may expand quotation marks, newlines and backslashes.
      let part = clipUtf8(section, remaining - byteLength(label) - 16);
      while (part && byteLength(JSON.stringify(label + part + '\n\n')) > remaining) {
        part = clipUtf8(part, Math.floor(byteLength(part) * 0.8));
      }
      if (part.trim()) {
        const text = label + part.trim() + '\n\n';
        selected.push({ index, text });
        remaining -= byteLength(JSON.stringify(text));
      }
    }
    entry.text = selected.sort((a, b) => a.index - b.index).map(part => part.text).join('');
    if (!entry.text) throw new Fault(400, 'Shorten the question or use a model with more room for attachments.');
    return entry;
  });
  const payload = prefix + JSON.stringify(excerpts);
  return { content: question + payload, excerpts: true };
}
