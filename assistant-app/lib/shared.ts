export const tiers = ['quick', 'standard', 'research', 'deep'] as const;
export type Tier = typeof tiers[number];
export const replyMinutes: Record<Tier, number> = { quick: 6, standard: 6, research: 30, deep: 60 };
export const tierNames: Record<Tier, string> = {
  quick: 'Quick', standard: 'Standard', research: 'Research', deep: 'Deep Research',
};
export const tierDescriptions: Record<Tier, string> = {
  quick: 'Course questions and quick explanations', standard: 'Reading papers and everyday discussion',
  research: 'Technical research and mathematical reasoning', deep: 'Difficult proofs and extended analysis',
};
export const categories = ['course', 'prospective', 'phd', 'collaborator'] as const;
export type Category = typeof categories[number];
export type Portal = 'member' | 'admin';
export const adminViews = ['overview','requests','users','records','reports','budget','models','library','domains'] as const;
export const categoryNames = {
  course: 'Course student', prospective: 'Prospective PhD', phd: 'My PhD student',
  collaborator: 'Collaborator', owner: 'Owner',
};
export type Policy = {
  models: Tier[];
  defaultTier: Tier;
  questions: number | null;
  tokens: number | null;
  deep: number | null;
  cycleMicro: number | null;
  web: boolean;
};
export type Profile = {
  id: string;
  auth_id: string | null;
  email: string;
  name: string;
  category: Category | 'owner';
  state: 'active' | 'invited' | 'paused';
  policy: Partial<Policy>;
};
export type Source = { title: string; url: string; locator?: string; kind: 'publication' | 'web' };
export type ChatDocument = { id: string; name: string; kind: 'document' | 'image'; bytes: number };
export const defaultAttachmentLimit = 3;
const collaboratorFiles = 10;
export const maxAttachmentLimit = 2 * collaboratorFiles;
export function attachmentCountLimit(category: Profile['category']) {
  if (category === 'owner') return maxAttachmentLimit;
  if (category === 'collaborator') return collaboratorFiles;
  return category === 'phd' ? 5 : defaultAttachmentLimit;
}
export const mebibyte = 1024 * 1024;
export const attachmentLimits: Record<Tier, { file: number; total: number }> = {
  quick: { file: 2, total: 4 },
  standard: { file: 4, total: 8 },
  research: { file: 12, total: 12 },
  deep: { file: 20, total: 20 },
};
export const imageExtensions = ['.png', '.jpg', '.jpeg'] as const;
export const attachmentExtensions = ['.pdf', '.docx', '.txt', '.md', ...imageExtensions] as const;
export const isImageAttachment = (name: string) => imageExtensions.some(extension => name.toLowerCase().endsWith(extension));
export function attachmentSize(tier: Tier, maxFiles: number) {
  const { file, total } = attachmentLimits[tier];
  return maxFiles === maxAttachmentLimit ? { file: file * 2, total: total * 2 } : { file, total };
}
export function attachmentTooLarge(sizes: number[], tier: Tier, maxFiles = defaultAttachmentLimit) {
  const { file, total } = attachmentSize(tier, maxFiles);
  if (sizes.length > maxFiles) return 'Your account allows up to ' + maxFiles + ' files per question.';
  if (sizes.some(bytes => bytes <= 0)) return 'Empty files cannot be attached.';
  if (sizes.some(bytes => bytes > file * mebibyte)) return tierNames[tier] + ' allows up to ' + file + ' MB per file.';
  if (sizes.reduce((sum, bytes) => sum + bytes, 0) > total * mebibyte) return tierNames[tier] + ' allows up to ' + total + ' MB per question.';
  return '';
}
export type Message = {
  id: string; role: 'user' | 'assistant'; content: string; tier: Tier | null;
  sources: Source[]; completion: 'complete' | 'stopped' | 'failed'; created_at: string;
  documents?: ChatDocument[]; document_excerpts?: boolean; revision_name?: string | null;
};
export type Conversation = { id: string; title: string; archived: boolean; updated_at: string };
export type Model = {
  tier: Tier; model_id: string; effort: string; input_rate: number; output_rate: number;
  input_ceiling: number; output_ceiling: number;
};
export type Totals = {
  questions: number; tokens: number; reservedTokens: number; deep: number; input: number; output: number;
  reasoning: number; search: number; micro: number;
};

const quickPolicy: Policy = {
  models: ['quick'], defaultTier: 'quick', questions: 5, tokens: 10_000,
  deep: 0, cycleMicro: 1_000_000, web: false,
};

const collaboratorPolicy = {
  models: [...tiers], defaultTier: 'research', questions: 30,
  tokens: 300_000, deep: 2, cycleMicro: 30_000_000, web: true,
} satisfies Policy;
export const defaults: Record<Category | 'owner', Policy> = {
  course: quickPolicy,
  prospective: quickPolicy,
  phd: {
    models: ['quick', 'standard', 'research'], defaultTier: 'standard', questions: 20,
    tokens: 200_000, deep: 0, cycleMicro: 20_000_000, web: true,
  },
  collaborator: collaboratorPolicy,
  owner: {
    ...collaboratorPolicy, questions: 2 * collaboratorPolicy.questions, tokens: 2 * collaboratorPolicy.tokens,
    deep: 2 * collaboratorPolicy.deep, cycleMicro: 2 * collaboratorPolicy.cycleMicro,
  },
};

export function effectivePolicy(category: Profile['category'], override: Partial<Policy> = {}): Policy {
  const policy = { ...defaults[category], ...override };
  // The member profile may still carry legacy unlimited overrides.
  if (category === 'owner') {
    for (const key of ['questions', 'tokens', 'deep', 'cycleMicro'] as const) {
      policy[key] = Math.min(policy[key] ?? Infinity, defaults.owner[key]!);
    }
  }
  if (policy.models.length && !policy.models.includes(policy.defaultTier)) policy.defaultTier = policy.models[0];
  return policy;
}

export function dayKey(time = new Date(), offset = 0) {
  return new Date(time.getTime() + (8 + offset * 24) * 3_600_000).toISOString().slice(0, 10);
}

// Display convention: HK$7.80 per provider dollar. The credit ledger stays in micro-USD.
const hkdTenthsPerUsd = 78;
const hkdFormat = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'HKD' });
export function hongKongDollars(microUsd: number) {
  return microUsd * hkdTenthsPerUsd / 10_000_000;
}
export function microUsdFromHkd(hkd: number, round = Math.floor) {
  // Seven HKD decimal places represent every integer micro-USD at this fixed conversion.
  return round(Math.round(hkd * 10_000_000) / hkdTenthsPerUsd);
}
export function money(microUsd: number) {
  return hkdFormat.format(hongKongDollars(microUsd));
}
