import { describe, expect, it } from 'vitest';
import { checksumOf, parseMigrations } from './migrations';

describe('parseMigrations', () => {
  it('sorts by version and computes checksums', () => {
    const migrations = parseMigrations([
      { name: '002_teams.sql', sql: 'SELECT 2' },
      { name: '001_foundation.sql', sql: 'SELECT 1' },
    ]);
    expect(migrations.map((m) => m.name)).toEqual(['001_foundation.sql', '002_teams.sql']);
    expect(migrations[0]!.checksum).toBe(checksumOf('SELECT 1'));
  });

  it('rejects badly named files', () => {
    expect(() => parseMigrations([{ name: 'teams.sql', sql: '' }])).toThrow(/Invalid migration/);
    expect(() => parseMigrations([{ name: '1_teams.sql', sql: '' }])).toThrow(/Invalid migration/);
  });

  it('rejects duplicate versions', () => {
    expect(() =>
      parseMigrations([
        { name: '001_a.sql', sql: '' },
        { name: '001_b.sql', sql: '' },
      ]),
    ).toThrow(/Duplicate migration version 001/);
  });

  it('checksum changes whenever the file changes', () => {
    expect(checksumOf('SELECT 1')).not.toBe(checksumOf('SELECT 1;'));
  });
});
