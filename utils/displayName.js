// Apply only to a person's name or an Item Master name, never an identifier.
// Preserve deliberate mixed casing, acronyms, spacing and punctuation.
export function formatDisplayName(value) {
  if (typeof value !== 'string') return value;
  return value.replace(/\S+/gu, token => token.includes('@') ? token
    : token.replace(/[^\p{Pd}]+/gu, word => /[\p{Lu}\p{Lt}]/u.test(word)
      ? word
      : word.replace(/^\p{Ll}/u, initial => initial.toUpperCase())));
}

export const formatUserForDisplay = user => user && typeof user.fullName === 'string'
  ? { ...user, fullName: formatDisplayName(user.fullName) }
  : user;

export function formatShotName(name, familyCode) {
  if (familyCode !== 'SHORTS' || typeof name !== 'string') return name;
  return name.replace(/\b(?:shorts?|shots?)\b(?:\s+recoverable by-product\b)?/gi, 'Shot');
}
