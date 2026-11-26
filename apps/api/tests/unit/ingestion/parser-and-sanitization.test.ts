import { PassThrough, Readable } from 'node:stream';
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import {
  normalizeWhitespace,
  sanitizeAndValidateEmail,
} from '../../../src/services/ingestion/sanitization.js';
import {
  MAX_UPLOAD_BYTES,
  UploadSizeExceededError,
  parseCsvStream,
  parseXlsxStream,
} from '../../../src/services/ingestion/streaming-parser.js';

describe('sanitization', () => {
  it('accepts valid standard emails and trims/lowercases them', () => {
    const res = sanitizeAndValidateEmail('  Mary.Test+tag@Example.COM ');
    expect(res.isValid).toBe(true);
    expect(res.normalizedEmail).toBe('mary.test+tag@example.com');
  });

  it('rejects empty and overlong emails', () => {
    expect(sanitizeAndValidateEmail('   ')).toEqual({
      rawEmail: '',
      normalizedEmail: null,
      isValid: false,
      reason: 'EMPTY_EMAIL',
    });

    const tooLong = `${'a'.repeat(245)}@example.com`;
    expect(sanitizeAndValidateEmail(tooLong).reason).toBe('EXCESSIVE_LENGTH');
  });

  it('rejects display names, delimiters, quotes, leading/trailing dots, and 1-char TLDs', () => {
    const malformed = [
      'Name<a@b.com>',
      'a,b@c.com',
      'a;b@c.com',
      '"x"@c.com',
      '.a@b.com',
      'a.@b.com',
      'a@.b.com',
      'a@b.c.',
      'a@b.c',
      'bad..user@example.com',
      'user\\name@example.com',
    ];

    for (const bad of malformed) {
      const result = sanitizeAndValidateEmail(bad);
      expect(result.isValid, `Expected "${bad}" to be rejected`).toBe(false);
      expect(result.reason).toBe('INVALID_FORMAT');
    }
  });

  it('collapses internal whitespace', () => {
    expect(normalizeWhitespace('  Ada   Lovelace  ')).toBe('Ada Lovelace');
  });
});

describe('streaming-parser', () => {
  it('parses CSV rows, validates emails, and dedupes lowercased emails in row issues', async () => {
    const csv = [
      'email,full_name,track',
      '  ALICE@EXAMPLE.COM , Alice  Smith ,Backend',
      'alice@example.com,Alice Duplicate,Backend',
      'Name<bob@example.com>,Bob Jones,Frontend',
      'charlie@example.com,Charlie Day,AI',
    ].join('\n');

    const result = await parseCsvStream(Buffer.from(csv, 'utf8'));
    expect(result.totalRowsRead).toBe(4);
    expect(result.validRows).toHaveLength(2);
    expect(result.validRows[0]).toMatchObject({
      email: 'alice@example.com',
      fullName: 'Alice Smith',
      metadata: { track: 'Backend' },
    });
    expect(result.validRows[1]?.email).toBe('charlie@example.com');

    expect(result.invalidRows).toHaveLength(2);
    expect(result.invalidRows[0]).toMatchObject({
      rowNumber: 3,
      rawEmail: 'alice@example.com',
      reason: 'DUPLICATE_EMAIL',
    });
    expect(result.invalidRows[1]?.reason).toBe('INVALID_FORMAT');
  });

  it('rejects oversized CSV uploads with UploadSizeExceededError', async () => {
    const oversized = Buffer.alloc(MAX_UPLOAD_BYTES + 1024, 'a');
    await expect(parseCsvStream(Readable.from(oversized))).rejects.toMatchObject({
      name: 'UploadSizeExceededError',
      code: 'UPLOAD_SIZE_EXCEEDED',
    });
  });

  it('parses valid XLSX streams and reports invalid and duplicate rows', async () => {
    const passThrough = new PassThrough();
    const chunks: Buffer[] = [];
    const collected = new Promise<Buffer>((resolve, reject) => {
      passThrough.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      passThrough.on('end', () => resolve(Buffer.concat(chunks)));
      passThrough.on('error', reject);
    });

    const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: passThrough });
    const sheet = workbook.addWorksheet('Recipients');
    sheet.addRow(['email', 'name']).commit();
    sheet.addRow(['dana@example.com', 'Dana White']).commit();
    sheet.addRow(['DANA@example.com', 'Dana Dupe']).commit();
    sheet.addRow(['not-an-email', 'Skip Me']).commit();
    sheet.commit();
    await workbook.commit();

    const xlsxBuffer = await collected;
    const parsed = await parseXlsxStream(xlsxBuffer);

    expect(parsed.totalRowsRead).toBe(3);
    expect(parsed.validRows).toHaveLength(1);
    expect(parsed.validRows[0]?.email).toBe('dana@example.com');
    expect(parsed.invalidRows).toHaveLength(2);
    expect(parsed.invalidRows[0]?.reason).toBe('DUPLICATE_EMAIL');
    expect(parsed.invalidRows[1]?.reason).toBe('INVALID_FORMAT');
  });

  it('cleanly rejects oversized (>4MB) XLSX uploads without unhandled stream exceptions', async () => {
    const oversizedXlsx = Buffer.alloc(MAX_UPLOAD_BYTES + 4096, 0x50);
    await expect(parseXlsxStream(Readable.from(oversizedXlsx))).rejects.toBeInstanceOf(
      UploadSizeExceededError,
    );
  });
});