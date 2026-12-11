jest.mock('../../src/models/User', () => ({ findById: jest.fn() }));
jest.mock('../../src/services/errorTelemetry', () => ({
  getStatus: jest.fn(),
  setEnabled: jest.fn()
}));

const express = require('express');
const request = require('supertest');
const User = require('../../src/models/User');
const errorTelemetry = require('../../src/services/errorTelemetry');
const { generateToken, clearAuthUserCache } = require('../../src/middleware/auth');

const app = express();
app.use(express.json());
app.use('/admin', require('../../src/routes/admin.routes'));

const userWithRole = (role) => ({
  id: `telemetry-${role}`,
  email: `${role}@example.com`,
  username: role,
  role,
  is_active: true
});

function as(role, call) {
  const user = userWithRole(role);
  User.findById.mockResolvedValue(user);
  return call.set('Authorization', `Bearer ${generateToken(user)}`);
}

describe('admin telemetry routes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearAuthUserCache();
    process.env.JWT_SECRET = 'admin-telemetry-test-secret';
    process.env.NODE_ENV = 'test';
  });

  test('requires an admin', async () => {
    expect((await request(app).get('/admin/telemetry')).status).toBe(401);
    expect((await as('user', request(app).get('/admin/telemetry'))).status).toBe(403);
    expect((await as('user', request(app).put('/admin/telemetry')).send({ enabled: true })).status).toBe(403);
    expect(errorTelemetry.setEnabled).not.toHaveBeenCalled();
  });

  test('returns status for admins', async () => {
    errorTelemetry.getStatus.mockResolvedValue({ enabled: false, locked_by_env: null });
    const response = await as('admin', request(app).get('/admin/telemetry'));
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ enabled: false, locked_by_env: null });
  });

  test('only accepts a boolean', async () => {
    const response = await as('admin', request(app).put('/admin/telemetry')).send({ enabled: 'yes' });
    expect(response.status).toBe(400);
    expect(errorTelemetry.setEnabled).not.toHaveBeenCalled();
  });

  test('turns reporting on and off', async () => {
    errorTelemetry.setEnabled.mockImplementation(async (enabled) => ({ enabled }));
    const on = await as('admin', request(app).put('/admin/telemetry')).send({ enabled: true });
    expect(on.status).toBe(200);
    expect(on.body).toEqual({ enabled: true });
    expect(errorTelemetry.setEnabled).toHaveBeenLastCalledWith(true);
  });

  test('reports 409 when an environment variable locks it off', async () => {
    errorTelemetry.setEnabled.mockRejectedValue(Object.assign(new Error('Telemetry is disabled by environment variable'), { code: 'TELEMETRY_LOCKED' }));
    const response = await as('admin', request(app).put('/admin/telemetry')).send({ enabled: true });
    expect(response.status).toBe(409);
  });
});
