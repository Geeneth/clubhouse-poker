/**
 * The nickname rule (CLB-55, CLB-75). Pure: no state, so the room store and tests share it.
 *
 * A nickname is trimmed, then must be 1 to 20 characters (counted in Unicode code points) of which
 * at least one is visible. Invisible characters are rejected: control characters, format characters
 * (zero-width spaces and joiners, direction overrides), other default-ignorable characters (variation
 * selectors, Hangul fillers, tag characters), lone surrogates, the blank braille pattern, and any
 * whitespace except a plain space. One exception keeps emoji working: the zero-width joiner (U+200D)
 * and the emoji variation selector (U+FE0F) are allowed directly next to an emoji.
 */

export const MIN_NICKNAME_LENGTH = 1;
export const MAX_NICKNAME_LENGTH = 20;

const ZWJ = "\u200D";
const VS16 = "\uFE0F";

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

/** Check a nickname. On success `name` is the trimmed original, which is what gets stored and shown. */
export function checkNickname(nickname: unknown): NicknameCheck {
  if (typeof nickname !== "string") return { ok: false, message: "Enter a nickname." };
  const name = nickname.trim();
  const chars = [...name];
  if (chars.length < MIN_NICKNAME_LENGTH || chars.length > MAX_NICKNAME_LENGTH) {
    return { ok: false, message: lengthMessage };
  }
  let visible = false;
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]!;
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
 * U+FE0F, or "1" with or without it).
 */
export function nicknameKey(name: string): string {
  return name.normalize("NFKC").toLowerCase().normalize("NFKC").replace(/[\u200D\uFE0F]/gu, "");
}
