const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { WorkOrder, User } = require('../models');
const testDb = require('./db');
const config = require('../src/config');
const { handleDiscordWorkOrderStatusTransition } = require('../src/utils/discordNotify');

describe('discordNotify', () => {
    let originalFetch;
    let originalWebhookUrl;
    let calls;
    let testUser;

    before(async () => {
        await testDb.start();
        originalFetch = global.fetch;
        originalWebhookUrl = config.discord.webhookUrl;

        testUser = await User.create({
            login: 'ada.lovelace',
            firstName: 'Ada',
            lastName: 'Lovelace',
            email: 'ada@example.com',
            password: 'Password123!',
            role: 'admin',
        });
    });

    afterEach(async () => {
        await testDb.clear();
        calls = [];
        global.fetch = originalFetch;
        config.discord.webhookUrl = originalWebhookUrl;
    });

    after(async () => {
        config.discord.webhookUrl = originalWebhookUrl;
        global.fetch = originalFetch;
        await testDb.stop();
    });

    async function makeWorkOrder(overrides = {}) {
        return WorkOrder.create({
            orderNumber: 'WO-9001',
            title: 'Discord Thread Test',
            description: 'Testing forum thread behavior',
            customerName: 'Test Customer',
            location: 'Site A',
            category: 'hardware',
            priority: 'critical',
            status: 'assigned',
            createdBy: testUser._id,
            dueDate: new Date(Date.now() + 86400000),
            ...overrides,
        });
    }

    it('does nothing when webhookUrl is empty', async () => {
        config.discord.webhookUrl = '';
        calls = [];
        global.fetch = async (url, init) => {
            calls.push({ url, init });
            return { ok: true, status: 200, json: async () => ({}) };
        };

        const order = await makeWorkOrder();
        await handleDiscordWorkOrderStatusTransition('pending', order);

        assert.equal(calls.length, 0);
    });

    it('creates a forum thread on first transition and reuses thread_id on later updates', async () => {
        config.discord.webhookUrl = 'https://discord.com/api/webhooks/12345/token-abc';
        calls = [];

        global.fetch = async (url, init) => {
            const body = JSON.parse(init.body);
            calls.push({ url, body });

            if (url.includes('?wait=true')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ id: 'msg-1', channel_id: 'thread-777' }),
                };
            }

            return {
                ok: true,
                status: 204,
                text: async () => '',
                json: async () => null,
            };
        };

        const order = await makeWorkOrder({ assignedTo: testUser._id });

        await handleDiscordWorkOrderStatusTransition('pending', order, { updatedBy: testUser });
        assert.equal(calls.length, 1);
        assert.ok(calls[0].url.endsWith('?wait=true'));
        assert.ok(calls[0].body.thread_name.includes('WO-9001'));
        assert.equal(calls[0].body.embeds.length, 1);

        const saved = await WorkOrder.findById(order._id).lean();
        assert.equal(saved.discordThreadId, 'thread-777');

        order.status = 'in_progress';
        order.discordThreadId = saved.discordThreadId;
        await order.save();

        await handleDiscordWorkOrderStatusTransition('assigned', order, { updatedBy: testUser });
        assert.equal(calls.length, 2);
        assert.ok(calls[1].url.includes('thread_id=thread-777'));
        assert.equal(calls[1].body.thread_name, undefined);
    });

    it('recreates the thread if Discord returns 404 for a deleted thread', async () => {
        config.discord.webhookUrl = 'https://discord.com/api/webhooks/12345/token-abc';
        calls = [];

        global.fetch = async (url, init) => {
            const body = JSON.parse(init.body);
            calls.push({ url, body });

            if (url.includes('thread_id=stale-thread')) {
                return {
                    ok: false,
                    status: 404,
                    text: async () => 'Unknown Channel',
                };
            }

            return {
                ok: true,
                status: 200,
                json: async () => ({ id: 'msg-2', channel_id: 'new-thread-999' }),
            };
        };

        const order = await makeWorkOrder({ status: 'in_progress', discordThreadId: 'stale-thread' });
        await handleDiscordWorkOrderStatusTransition('assigned', order);

        assert.equal(calls.length, 2);
        assert.ok(calls[0].url.includes('thread_id=stale-thread'));
        assert.ok(calls[1].url.endsWith('?wait=true'));

        const saved = await WorkOrder.findById(order._id).lean();
        assert.equal(saved.discordThreadId, 'new-thread-999');
    });

    it('throws on non-404 Discord webhook errors so callers can catch and log', async () => {
        config.discord.webhookUrl = 'https://discord.com/api/webhooks/12345/token-abc';
        global.fetch = async () => ({
            ok: false,
            status: 400,
            text: async () => 'Invalid Webhook Token or Payload',
        });

        const order = await makeWorkOrder({
            status: 'in_progress',
            discordThreadId: 'stale-thread',
        });

        await assert.rejects(
            () => handleDiscordWorkOrderStatusTransition('pending', order),
            /Discord webhook failed \(400\)/
        );
    });
});