/**
 * The nickname rule (CLB-55, CLB-75). Pure: no state, so the room store and tests share it.
 *
 * A nickname is trimmed and runs of plain spaces inside it collapse to one space (CLB-83). It must then
 * be 1 to 20 characters, counted as user-visible characters (grapheme clusters), so a joined emoji
 * like the family emoji or a flag counts as one, and at least one must be visible. Invisible
 * characters are rejected: control characters, format characters (zero-width spaces and joiners,
 * direction overrides), other default-ignorable characters (variation selectors, Hangul fillers, tag
 * characters), lone surrogates, the blank braille pattern, and any whitespace except a plain space.
 * Two exceptions keep emoji working: the zero-width joiner (U+200D) and the emoji variation selector
 * (U+FE0F) are allowed directly next to an emoji, and the tag characters of the England, Scotland and
 * Wales flags are allowed inside exactly those flags (black flag U+1F3F4, the tag letters, cancel tag).
 * Two more caps (CLB-85) stop very long characters: at most 60 code points in total, and at most 12
 * code points in any one character. Both fail with the usual length message.
 */

export const MIN_NICKNAME_LENGTH = 1;
export const MAX_NICKNAME_LENGTH = 20;
/** Most code points a whole nickname may have (CLB-85), so joined or stacked characters can't make a huge name. */
export const MAX_NICKNAME_CODE_POINTS = 60;
/** Most code points a single character (grapheme cluster) may have (CLB-85): fits a four-person family emoji with skin tones, and the subdivision flags. */
export const MAX_GRAPHEME_CODE_POINTS = 12;

const ZWJ = "\u200D";
const VS16 = "\uFE0F";

/** Tag letters for a subdivision code, as used after the black flag: "gbeng" becomes U+E0067 U+E0062 ... */
const tagged = (code: string): string => [...code].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("");
/**
 * The only tag sequences allowed (CLB-83): the England, Scotland and Wales flags, each the black flag
 * U+1F3F4, the tag letters of its code and the cancel tag U+E007F.
 */
const TAG_FLAGS: readonly string[] = ["gbeng", "gbsct", "gbwls"].map((code) => "\u{1F3F4}" + tagged(code) + "\u{E007F}");

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** How many user-visible characters (grapheme clusters) a string has. */
export function nicknameLength(name: string): number {
  let n = 0;
  for (const _ of graphemes.segment(name)) n++;
  return n;
}

/** Characters that render as nothing (or only move other text around). A plain space is handled separately. */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\p{White_Space}\u2800]/u;
/** A character that draws something on its own. */
const VISIBLE = /[\p{L}\p{N}\p{P}\p{S}]/u;
/** Anything that can carry an emoji presentation selector, including keycap bases like "#" and "1". */
const EMOJI = /\p{Emoji}/u;
/** A pictographic emoji, as joined by ZWJ sequences like the family emoji (man, ZWJ, woman, ZWJ, girl). */
const PICTOGRAPHIC = /\p{Extended_Pictographic}/u;
/** What may come right before a joiner: a pictograph, a skin tone, or a pictograph's VS16. */
const BEFORE_JOINER = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F]/u;

export type NicknameCheck =
  | { readonly ok: true; readonly name: string }
  | { readonly ok: false; readonly message: string };

const lengthMessage = `Nicknames must be ${MIN_NICKNAME_LENGTH} to ${MAX_NICKNAME_LENGTH} characters.`;
const invisibleMessage = "Nicknames can only use visible characters, letters, numbers, spaces, punctuation and emoji.";

/**
 * Check a nickname. On success `name` is the trimmed original with runs of spaces collapsed to one,
 * which is what gets stored and shown.
 */
export function checkNickname(nickname: unknown): NicknameCheck {
  if (typeof nickname !== "string") return { ok: false, message: "Enter a nickname." };
  const name = nickname.trim().replace(/ {2,}/g, " ");
  const length = nicknameLength(name);
  if (length < MIN_NICKNAME_LENGTH || length > MAX_NICKNAME_LENGTH) {
    return { ok: false, message: lengthMessage };
  }
  if ([...name].length > MAX_NICKNAME_CODE_POINTS) return { ok: false, message: lengthMessage };
  for (const { segment } of graphemes.segment(name)) {
    if ([...segment].length > MAX_GRAPHEME_CODE_POINTS) return { ok: false, message: lengthMessage };
  }
  const chars = [...name];
  let visible = false;
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]!;
    // An England, Scotland or Wales flag: take the whole sequence, tag characters and all.
    const flag = TAG_FLAGS.find((f) => chars.slice(i, i + [...f].length).join("") === f);
    if (flag !== undefined) {
      visible = true;
      i += [...flag].length - 1;
      continue;
    }
    const prev = chars[i - 1];
    const next = chars[i + 1];
    if (c === VS16) {
      if (prev === undefined || !EMOJI.test(prev)) return { ok: false, message: invisibleMessage };
      continue;
    }
    if (c === ZWJ) {
      const joinsEmoji =
        prev !== undefined && BEFORE_JOINER.test(prev) && next !== undefined && PICTOGRAPHIC.test(next);
      if (!joinsEmoji) return { ok: false, message: invisibleMessage };
      continue;
    }
    if (c === " ") continue;
    if (INVISIBLE.test(c)) return { ok: false, message: invisibleMessage };
    if (VISIBLE.test(c)) visible = true;
  }
  if (!visible) return { ok: false, message: invisibleMessage };
  return { ok: true, name };
}

/**
 * The form two nicknames are compared in for the "already taken" check: NFKC-normalised and
 * lowercased (so "Ａ" and "a" match "A"), with the emoji joiner and selector removed, since they
 * don't change how a name looks next to the same name without them (a red heart with or without
 * U+FE0F, or "1" with or without it). Runs of spaces count as one space.
 */
export function nicknameKey(name: string): string {
  return name
    .normalize("NFKC")
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[\u200D\uFE0F]/gu, "")
    .replace(/ {2,}/g, " ");
}
