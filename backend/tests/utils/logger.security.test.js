const logger = require('../../src/utils/logger');

describe('logger path hardening', () => {
  test('rejects path traversal attempts when reading logs', () => {
    expect(() => logger.readLogFile('../../../.env')).toThrow(expect.objectContaining({
      code: 'INVALID_LOG_FILENAME'
    }));
  });

  test('filters import logs for user-facing log listings', () => {
    const result = logger.getLogFiles(true, 1, 20, { allowedPrefixes: ['import'] });

    expect(result.files.every(file => file.name.startsWith('import_'))).toBe(true);
  });
});

test('a partial last log page preserves the final line and total', () => {
  const fs = require('fs');
  const file = jest.spyOn(logger, 'resolveLogFilePath').mockReturnValue('/virtual/import_2026-01-01.log');
  const stat = jest.spyOn(fs, 'statSync').mockReturnValue({ size: 20 });
  const read = jest.spyOn(fs, 'readFileSync').mockReturnValue('first\nsecond\nthird\n');
  try {
    expect(logger.readLogFile('import_2026-01-01.log', 2, 2, true)).toMatchObject({
      content: 'third', pagination: { totalPages: 2, total: 3, hasMore: false }
    });
  } finally {
    read.mockRestore();
    stat.mockRestore();
    file.mockRestore();
  }
});
