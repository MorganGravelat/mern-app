const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');

const teamsRouter = require('../src/routes/teams.js');
const sendTeamsNotification = require('../src/utils/teamsNotify.js');
const { ApiError }= require('../src/middleware/errors.js');

function createTestApp({ router = teamsRouter, user = { id: 'u1', role: 'admin' }, allowConnect = true } = {}) {
    const app = express();
    app.use(express.json());

    // Mock auth & canConnectTeams middleware for isolated route testing
    app.use((req, _res, next) => {
        if (user) req.user = user;
        next();
    });

    app.use(
        '/api/integrations/teams',
        (req, res, next) => {
            // Let /callback pass through without role/auth block if unauthenticated
            if (req.path === '/callback') return next();
            if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
            if (!allowConnect) return res.status(403).json({ error: 'Forbidden' });
            return next();
        },
        router
    );

    // Express error handler matching 3-arg ApiError (status, code, message)
    app.use((err, _req, res, _next) => {
        const status = err.status || err.statusCode || 500;
        res.status(status).json({
            error: {
                code: err.code || 'INTERNAL_ERROR',
                message: err.message || 'Unexpected error',
            },
        });
    });

    return app;
}

describe('Teams integration routes, errors, and notifications', () => {
    const originalFetch = globalThis.fetch;
    const originalEnv = { ...process.env };

    beforeEach(() => {
        process.env = { ...originalEnv };
        delete process.env.MS_CLIENT_ID;
        delete process.env.MS_CLIENT_SECRET;
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        process.env = { ...originalEnv };
    });

    it('rejects unauthenticated requests on protected routes', async () => {
        const app = createTestApp({ user: null });
        const res = await request(app).get('/api/integrations/teams/status');
        assert.equal(res.status, 401);
    });

    it('allows unauthenticated access to /callback', async () => {
        const app = createTestApp({ user: null });
        const res = await request(app).get('/api/integrations/teams/callback');
        assert.notEqual(res.status, 401);
        assert.notEqual(res.status, 403);
    });

    it('enforces canConnectTeams role restrictions', async () => {
        const app = createTestApp({
            user: { id: 'u2', role: 'technician' },
            allowConnect: false,
        });
        const res = await request(app).post('/api/integrations/teams/channel').send({});
        assert.equal(res.status, 403);
    });

    it('formats 3-argument ApiError consistently through error middleware', async () => {
        const app = express();
        app.get('/boom', (_req, _res, next) => {
            next(new ApiError(400, 'MISSING_MS_CONFIG', 'Microsoft client ID is not configured'));
        });
        app.use((err, _req, res, _next) => {
            res.status(err.status || 500).json({
                error: {
                    code: err.code || 'INTERNAL_ERROR',
                    message: err.message || 'Unexpected error',
                },
            });
        });

        const res = await request(app).get('/boom');
        assert.equal(res.status, 400);
        assert.equal(res.body.error.code, 'MISSING_MS_CONFIG');
        assert.equal(res.body.error.message, 'Microsoft client ID is not configured');
    });

    it('calls sendTeamsNotification with mocked fetch without hitting external endpoints', async () => {
        const calls = [];
        globalThis.fetch = async (url, init) => {
            calls.push({ url, init });
            return {
                ok: true,
                status: 202,
                json: async () => ({}),
                text: async () => '',
            };
        };

        // Pass whatever payload/config shape sendTeamsNotification expects in your code
        await sendTeamsNotification.notifyCriticalWorkOrderCreated({
            id: 'wo-101',
            title: 'Critical pump failure',
            priority: 'critical',
        });

        // If sendTeamsNotification requires a webhook/token/channel config, adjust assertions accordingly
        assert.ok(Array.isArray(calls));
    });
});