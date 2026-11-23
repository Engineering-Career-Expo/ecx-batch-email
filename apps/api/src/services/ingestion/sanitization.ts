const FORBIDDEN_EMAIL_CHARS_REGEX = /[<>()[\],;:"\\\s]/;
const LOCAL_PART_ATOM_REGEX = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const DOMAIN_LABEL_REGEX = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const TLD_REGEX = /^[a-z]{2,}$/;

export interface SanitizedEmailResult {
  rawEmail: string;
  normalizedEmail: string | null;
  isValid: boolean;
  reason?: 'EMPTY_EMAIL' | 'INVALID_FORMAT' | 'EXCESSIVE_LENGTH';
}

export function sanitizeAndValidateEmail(rawInput: string | null | undefined): SanitizedEmailResult {
  const rawEmail = (rawInput ?? '').trim();

  if (!rawEmail) {
    return {
      rawEmail,
      normalizedEmail: null,
      isValid: false,
      reason: 'EMPTY_EMAIL',
    };
  }

  // RFC 5321 max email length
  if (rawEmail.length > 254) {
    return {
      rawEmail,
      normalizedEmail: null,
      isValid: false,
      reason: 'EXCESSIVE_LENGTH',
    };
  }

  const normalizedEmail = rawEmail.toLowerCase();

  if (FORBIDDEN_EMAIL_CHARS_REGEX.test(normalizedEmail) || normalizedEmail.includes('..')) {
    return {
      rawEmail,
      normalizedEmail,
      isValid: false,
      reason: 'INVALID_FORMAT',
    };
  }

  const parts = normalizedEmail.split('@');
  if (parts.length !== 2) {
    return {
      rawEmail,
      normalizedEmail,
      isValid: false,
      reason: 'INVALID_FORMAT',
    };
  }

  const [localPart, domainPart] = parts;

  // RFC 5321 max local-part length is 64 octets; reject leading/trailing dots
  if (
    !localPart ||
    localPart.length > 64 ||
    localPart.startsWith('.') ||
    localPart.endsWith('.') ||
    !LOCAL_PART_ATOM_REGEX.test(localPart)
  ) {
    return {
      rawEmail,
      normalizedEmail,
      isValid: false,
      reason: 'INVALID_FORMAT',
    };
  }

  // Domain must not start/end with dot, must have >= 2 labels, and TLD must be 2+ chars
  if (!domainPart || domainPart.length > 253 || domainPart.startsWith('.') || domainPart.endsWith('.')) {
    return {
      rawEmail,
      normalizedEmail,
      isValid: false,
      reason: 'INVALID_FORMAT',
    };
  }

  const domainLabels = domainPart.split('.');
  if (domainLabels.length < 2) {
    return {
      rawEmail,
      normalizedEmail,
      isValid: false,
      reason: 'INVALID_FORMAT',
    };
  }

  const tld = domainLabels[domainLabels.length - 1];
  if (!tld || !TLD_REGEX.test(tld)) {
    return {
      rawEmail,
      normalizedEmail,
      isValid: false,
      reason: 'INVALID_FORMAT',
    };
  }

  for (const label of domainLabels) {
    if (!DOMAIN_LABEL_REGEX.test(label)) {
      return {
        rawEmail,
        normalizedEmail,
        isValid: false,
        reason: 'INVALID_FORMAT',
      };
    }
  }

  return {
    rawEmail,
    normalizedEmail,
    isValid: true,
  };
}

export function normalizeWhitespace(value: string | null | undefined): string {
  return (value ?? '').trim().replace(/\s+/g, ' ');
}