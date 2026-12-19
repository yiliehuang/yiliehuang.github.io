import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import publications from '../data/publications.json';
import type { Db } from './db';
import type { Source } from './shared';

type Passage = { id: string; page: number; text: string };
let passages: Passage[] | undefined;
function loadLibrary() {
  if (!passages) {
    try { passages = JSON.parse(readFileSync(resolve('.generated/library.json'), 'utf8')); }
    catch { passages = []; }
  }
  return passages ?? [];
}
const stop = new Set('the and for can our how what are with when about this into explain from should have which does paper could their time first new using use help want would will like some class through approach problems'.split(' '));
function terms(value: string) {
  const bilingual = [
    [/扩散|扩散模型/, 'diffusion sampling'],
    [/强化学习/, 'reinforcement learning'],
    [/随机控制/, 'stochastic control'],
    [/金融|投资组合/, 'portfolio financial'],
    [/线性二次/, 'linear quadratic'],
    [/时间调度|时间步/, 'timestep scheduling'],
    [/图像修复/, 'image inpainting'],
  ] as const;
  const expanded = value + ' ' + bilingual.filter(([pattern]) => pattern.test(value)).map(([, words]) => words).join(' ');
  return [...new Set((expanded.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}-]{2,}/gu) ?? []).filter(word => !stop.has(word)))].slice(0, 28);
}
function match(value: string, words: string[]) {
  const haystack = value.toLowerCase();
  return words.reduce((score, word) => score + (haystack.includes(word) ? 1 : 0), 0);
}
export function aboutOwner(value: string) {
  return /yilie(?:\s|-)*huang|yiliehuang|huang[, ]+yilie|(?:prof(?:essor)?|dr)\.?\s+huang|yilie|prospective phd|黄教授|博士招生/i.test(value);
}
export async function sourceCatalog(db: Db) {
  const overrides = new Map((await db.query<{ source_id: string; enabled: boolean }>('select * from academic.source_controls'))
    .map(row => [row.source_id, row.enabled]));
  return publications.map(doc => ({
    id: doc.id, title: doc.title, note: doc.note, url: doc.url, enabled: overrides.get(doc.id) ?? true,
    indexed: loadLibrary().some(p => p.id === doc.id),
  }));
}
export function knownSource(id: string) { return publications.some(source => source.id === id); }
export async function library(db: Db, query: string, focusOnAttachments = false) {
  const owner = aboutOwner(query);
  const asksForSources = /\b(cite|citations?|references?|sources?|literature|arxiv|doi)\b|引用|参考文献|来源/i.test(query);
  if (focusOnAttachments && !owner && !asksForSources) return [];
  const words = terms(query);
  const exclusions = new Set((await db.query<{ source_id: string }>('select source_id from academic.source_controls where not enabled')).map(row => row.source_id));
  const titles = publications.filter(item => !exclusions.has(item.id)).map(item => ({ ...item, score: 3 * match(item.title, words) + match(item.note, words) }));
  const topicInTitle = titles.some(item => item.pdf && terms(item.title.replace(/[-–]/g, ' ')).some(word => words.includes(word)));
  const asksForLiterature = /\b(papers?|publications?|preprints?|theorem|lemma|arxiv|doi|derivation)\b|论文|文献|定理|引理|推导/i.test(query);
  if (!owner && !topicInTitle && !asksForLiterature) return [];
  const docs = new Map(titles.map(item => [item.id, item]));
  const sorted = loadLibrary().map(p => ({ ...p, score: match(p.text, words) + (docs.get(p.id)?.score ?? 0) / 2 }))
    .filter(p => p.score > 0).sort((a, b) => b.score - a.score);
  const evidence: { source: Source; text: string }[] = [];
  const home = docs.get('home');
  if (owner && home) {
    evidence.push({ source: { title: home.title, url: home.url, kind: 'publication' }, text: home.note });
  }
  const seen = new Set<string>();
  for (const p of sorted) {
    if (evidence.length >= 3 || seen.has(p.id)) continue;
    const doc = docs.get(p.id);
    if (!doc || !doc.pdf) continue;
    seen.add(p.id);
    evidence.push({
      source: { title: doc.title, url: 'https://yiliehuang.github.io/files/' + doc.pdf + '#page=' + p.page,
        locator: 'PDF page ' + p.page, kind: 'publication' },
      text: doc.note + '\n' + p.text.trim(),
    });
  }
  for (const doc of titles.sort((a, b) => b.score - a.score)) {
    if (evidence.length >= 3 || doc.score < 1 || seen.has(doc.id) || evidence.some(e => e.source.url === doc.url)) continue;
    evidence.push({ source: { title: doc.title, url: doc.url, kind: 'publication' }, text: doc.note });
  }
  return evidence;
}
