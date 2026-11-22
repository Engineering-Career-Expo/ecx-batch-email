const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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

  // Reject consecutive dots before structural check
  if (normalizedEmail.includes('..') || !EMAIL_REGEX.test(normalizedEmail)) {
    return {
      rawEmail,
      normalizedEmail,
      isValid: false,
      reason: 'INVALID_FORMAT',
    };
  }

  const [localPart, domainPart] = normalizedEmail.split('@');
  // RFC 5321 max local-part length is 64 octets
  if (!localPart || !domainPart || localPart.length > 64) {
    return {
      rawEmail,
      normalizedEmail,
      isValid: false,
      reason: 'INVALID_FORMAT',
    };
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