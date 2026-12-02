jest.mock('../../src/config/database', () => ({
  query: jest.fn()
}));

const db = require('../../src/config/database');
const deviceService = require('../../src/services/device.service');

describe('deviceService.removePushToken', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('clears devices.push_token and deactivates the same token in device_tokens', async () => {
    db.query.mockResolvedValue({ rows: [{ cleared: 1, deactivated: 1 }] });

    const result = await deviceService.removePushToken('device-1', 'user-1');

    expect(result).toEqual({ removed: true, deactivated_tokens: 1 });
    expect(db.query).toHaveBeenCalledTimes(1);
    const [sql, params] = db.query.mock.calls[0];
    expect(params).toEqual(['device-1', 'user-1']);
    expect(sql).toMatch(/UPDATE devices d\s+SET push_token = NULL/);
    expect(sql).toMatch(/UPDATE device_tokens dt\s+SET active = false/);
    // Scoped to this user and this device's token only.
    expect(sql).toMatch(/dt\.user_id = \$2/);
    expect(sql).toMatch(/dt\.device_token = target\.push_token/);
    expect(sql).toMatch(/WHERE id = \$1 AND user_id = \$2/);
  });

  test('throws Device not found when the device does not belong to the user', async () => {
    db.query.mockResolvedValue({ rows: [{ cleared: 0, deactivated: 0 }] });

    await expect(deviceService.removePushToken('device-1', 'other-user'))
      .rejects.toThrow('Device not found');
  });
});
