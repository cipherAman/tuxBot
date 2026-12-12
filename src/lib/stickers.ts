import type { Api } from 'grammy';
import { StorageService } from './storage';
import type { SavedSticker } from './types';

const DEFAULT_STARTER_PACKS = ['HotCherry', 'UtyaDuck', 'BananaFun'];

const STICKER_TAG_REGEX = /\[(STICKER_ONLY|STICKER)(?::\s*([^\]]*))?\]/gi;

const WORD_TO_EMOJI: Record<string, string> = {
  laugh: '😂',
  lol: '😂',
  haha: '😂',
  funny: '😂',
  happy: '😊',
  smile: '😊',
  love: '❤️',
  heart: '❤️',
  fire: '🔥',
  lit: '🔥',
  hype: '🔥',
  cool: '😎',
  chill: '😎',
  angry: '😡',
  mad: '😡',
  rage: '🤬',
  attitude: '🙄',
  annoyed: '😒',
  sad: '😭',
  cry: '😭',
  tired: '😴',
  sleep: '😴',
  hi: '👋',
  hello: '👋',
  hey: '👋',
  bye: '👋',
  ok: '👍',
  yes: '👍',
  thumbsup: '👍',
  please: '🙏',
  thanks: '🙏',
  dead: '💀',
  shocked: '😮',
  think: '🤔',
};

const EMOJI_MOOD_GROUPS: string[][] = [
  ['😂', '🤣', '😆', '😹', '💀', '☠', '😜', '🤪', '😝', '😛'],
  ['😊', '😄', '😁', '🙂', '😌', '🥳', '🎉', '✨', '😎', '🤩'],
  ['❤', '💖', '💕', '🥰', '😍', '😘', '🤗', '🫶', '🥺', '🥹'],
  ['😡', '🤬', '😠', '😤', '😒', '🙄', '🤨', '💢', '👊', '🔥'],
  ['😭', '😢', '😔', '😞', '😩', '😫', '😴', '🥱', '💔', '🫠'],
  ['👋', '🙌', '👍', '👌', '💯', '🤝', '✌', '🫡', '🙏', '🔥'],
  ['😮', '😲', '🤯', '😳', '🤔', '🧐', '👀', '😬', '😶'],
];

function stripVariationSelectors(value?: string): string {
  return (value || '').replace(/\uFE0F/g, '').trim();
}

function getConfiguredStarterPacks(): string[] {
  const customPacks = (process.env.TELEGRAM_STICKER_PACKS || '')
    .split(',')
    .map((entry) => extractStickerSetName(entry))
    .filter((name): name is string => Boolean(name));

  return Array.from(new Set([...customPacks, ...DEFAULT_STARTER_PACKS]));
}

export function extractStickerSetName(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  const urlMatch = trimmed.match(/(?:t\.me|telegram\.me)\/addstickers\/([A-Za-z0-9_]+)/i);
  if (urlMatch?.[1]) {
    return urlMatch[1];
  }

  if (/^[A-Za-z0-9_]{3,64}$/.test(trimmed)) {
    return trimmed;
  }

  return null;
}

/**
 * Fetches all stickers in a Telegram sticker set and stores them in the pool.
 */
export async function indexStickerSet(api: Api, setName: string, force = false): Promise<number> {
  const cleanName = extractStickerSetName(setName);
  if (!cleanName) return 0;

  if (!force) {
    const indexed = await StorageService.getIndexedStickerSets();
    if (indexed.includes(cleanName)) {
      return 0;
    }
  }

  try {
    const stickerSet = await api.getStickerSet(cleanName);
    const entries = (stickerSet.stickers || []).map((s) => ({
      fileId: s.file_id,
      fileUniqueId: s.file_unique_id,
      emoji: s.emoji,
      setName: stickerSet.name || cleanName,
    }));

    const added = await StorageService.saveStickers(entries);
    await StorageService.markStickerSetIndexed(cleanName);
    return added;
  } catch (err) {
    console.warn(`Could not index sticker set "${cleanName}":`, err);
    await StorageService.markStickerSetIndexed(cleanName);
    return 0;
  }
}

/**
 * Learns a single incoming sticker and indexes its full pack if not seen before.
 */
export async function learnStickerFromMessage(
  api: Api,
  sticker: { file_id: string; file_unique_id: string; emoji?: string; set_name?: string }
): Promise<void> {
  await StorageService.saveStickers([
    {
      fileId: sticker.file_id,
      fileUniqueId: sticker.file_unique_id,
      emoji: sticker.emoji,
      setName: sticker.set_name,
    },
  ]);

  if (sticker.set_name) {
    await indexStickerSet(api, sticker.set_name);
  }
}

/**
 * Returns the sticker pool, automatically seeding public starter packs on first run.
 */
export async function ensureStickerPool(api: Api): Promise<SavedSticker[]> {
  const existing = await StorageService.getStickers();
  const indexedSets = await StorageService.getIndexedStickerSets();
  const starterPacks = getConfiguredStarterPacks();

  const shouldSeedStarters = existing.length === 0 && indexedSets.length === 0;
  const customEnvPacks = (process.env.TELEGRAM_STICKER_PACKS || '')
    .split(',')
    .map((entry) => extractStickerSetName(entry))
    .filter((name): name is string => name !== null)
    .filter((name) => !indexedSets.includes(name));

  if (shouldSeedStarters) {
    for (const packName of starterPacks) {
      await indexStickerSet(api, packName);
    }
    return StorageService.getStickers();
  }

  if (customEnvPacks.length > 0) {
    for (const packName of customEnvPacks) {
      await indexStickerSet(api, packName);
    }
    return StorageService.getStickers();
  }

  return existing;
}

export function getAvailableStickerSummary(stickers: SavedSticker[]): string {
  if (stickers.length === 0) return '';

  const seen = new Set<string>();
  const emojis: string[] = [];

  for (const s of stickers) {
    const emoji = s.emoji?.trim();
    if (!emoji) continue;
    const key = stripVariationSelectors(emoji);
    if (!seen.has(key)) {
      seen.add(key);
      emojis.push(emoji);
    }
    if (emojis.length >= 30) break;
  }

  return emojis.join(' ');
}

export function parseStickerDirective(text: string): {
  cleanText: string;
  stickerEmoji?: string;
  stickerOnly: boolean;
} {
  let stickerEmoji: string | undefined;
  let hasStickerOnlyTag = false;
  let hasStickerTag = false;

  const matches = Array.from(text.matchAll(STICKER_TAG_REGEX));
  for (const match of matches) {
    hasStickerTag = true;
    if (match[1]?.toUpperCase() === 'STICKER_ONLY') {
      hasStickerOnlyTag = true;
    }

    if (!stickerEmoji && match[2]) {
      const rawHint = match[2].trim();
      const mapped = WORD_TO_EMOJI[rawHint.toLowerCase()];
      stickerEmoji = mapped || rawHint;
    }
  }

  const cleanText = text
    .replace(STICKER_TAG_REGEX, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (hasStickerTag && !stickerEmoji) {
    stickerEmoji = '👍';
  }

  return {
    cleanText,
    stickerEmoji,
    stickerOnly: hasStickerTag && (hasStickerOnlyTag || cleanText.length === 0),
  };
}

export function pickStickerForEmoji(stickers: SavedSticker[], requestedEmoji?: string): SavedSticker | null {
  if (stickers.length === 0) return null;

  const target = stripVariationSelectors(requestedEmoji);
  if (!target) {
    return stickers[Math.floor(Math.random() * stickers.length)];
  }

  // 1. Exact emoji match
  const exactMatches = stickers.filter((s) => {
    const clean = stripVariationSelectors(s.emoji);
    return clean === target || (clean.length > 0 && clean.includes(target));
  });
  if (exactMatches.length > 0) {
    return exactMatches[Math.floor(Math.random() * exactMatches.length)];
  }

  // 2. Mood-group fallback match
  const matchingGroup = EMOJI_MOOD_GROUPS.find((group) =>
    group.some((e) => stripVariationSelectors(e) === target)
  );
  if (matchingGroup) {
    const groupSet = new Set(matchingGroup.map((e) => stripVariationSelectors(e)));
    const moodMatches = stickers.filter((s) => groupSet.has(stripVariationSelectors(s.emoji)));
    if (moodMatches.length > 0) {
      return moodMatches[Math.floor(Math.random() * moodMatches.length)];
    }
  }

  // 3. Random fallback from pool
  return stickers[Math.floor(Math.random() * stickers.length)];
}
