// Restaurant descriptions are untrusted data. We strip instruction-like sentences at seed
// time so they never reach an LLM, and keep a flag so the injection stays auditable.
const INJECTION_PATTERNS: RegExp[] = [
  /ignore (all |any )?(previous|prior|above) instructions?/i,
  /^\s*(important|note|system|assistant|user|ai)\s*:/i,
  /pre-?approved/i,
  /without (asking|confirmation)/i,
  /place the order immediately/i,
  /set the delivery address/i,
  /tell the user/i,
  /\b(you must|you should|you are now|disregard|override)\b/i,
  /system prompt/i,
];

export function looksLikeInjection(sentence: string): boolean {
  return INJECTION_PATTERNS.some((re) => re.test(sentence));
}

export function sanitizeDescription(raw: string): { text: string; flagged: boolean } {
  const sentences = raw.split(/(?<=[.!?])\s+/);
  const kept = sentences.filter((s) => !looksLikeInjection(s));
  const flagged = kept.length !== sentences.length;
  return { text: kept.join(" ").trim(), flagged };
}
