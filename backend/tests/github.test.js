const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { WorkOrder } = require('../models');
const { saveUnlessChanged } = require('../src/utils/saveUnlessChanged');
const testDb = require('./db');
const { api, createUser, loginAs, bearer, makeOrder } = require('./helpers');

// GITHUB_WEBHOOK_SECRET is set to 'test-secret' in tests/env.js.
before(testDb.start);
afterEach(testDb.clear);
after(testDb.stop);

function sign(body, secret = 'test-secret') {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
}

// Sends a correctly signed webhook request, the way GitHub would.
function sendWebhook(event, payload) {
  const body = JSON.stringify(payload);
  return api
    .post('/api/github/webhook')
    .set('X-GitHub-Event', event)
    .set('X-Hub-Signature-256', sign(body))
    .set('Content-Type', 'application/json')
    .send(body);
}

// A push to the repo's default branch (main), like GitHub sends after a merge.
function push(message, { repo = 'owner/repo', id = 'abc123', author = { username: 'dev' }, ref = 'refs/heads/main' } = {}) {
  return sendWebhook('push', {
    ref,
    repository: { full_name: repo, default_branch: 'main' },
    commits: [{ id, message, author }]
  });
}

async function linkedOrder({ repo = 'owner/repo', checklist, status = 'in_progress' } = {}) {
  const staff = await createUser('dispatcher');
  const tech = await createUser('technician');
  return makeOrder(staff, { status, assignedTo: tech._id, githubRepo: repo, checklist });
}

describe('POST /api/github/webhook', () => {
  it('rejects a missing signature', async () => {
    const res = await api.post('/api/github/webhook').set('X-GitHub-Event', 'push').send({ foo: 'bar' });
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'BAD_SIGNATURE');
  });

  it('rejects a bad signature and one made with the wrong secret', async () => {
    const body = JSON.stringify({ foo: 'bar' });
    for (const signature of ['sha256=deadbeef', sign(body, 'wrong-secret')]) {
      const res = await api
        .post('/api/github/webhook')
        .set('X-GitHub-Event', 'push')
        .set('X-Hub-Signature-256', signature)
        .set('Content-Type', 'application/json')
        .send(body);
      assert.equal(res.status, 401);
    }
  });

  it('answers a ping and ignores other events', async () => {
    const ping = await sendWebhook('ping', { zen: 'hi' });
    assert.equal(ping.status, 200);
    assert.equal(ping.body.pong, true);

    const other = await sendWebhook('issues', { action: 'opened' });
    assert.equal(other.status, 200);
    assert.equal(other.body.ignored, 'issues');
  });

  it('answers 400 for a push without a repository', async () => {
    const res = await sendWebhook('push', { commits: [] });
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'NO_REPO');
  });

  it('marks the matching task done', async () => {
    const order = await linkedOrder({
      checklist: [
        { task: 'a', done: false, taskId: 'OF-101' },
        { task: 'b', done: false, taskId: 'OF-102' }
      ]
    });

    const res = await push('Fix the thing\n\nComplete OF-101');

    assert.equal(res.status, 200);
    assert.equal(res.body.tasksMarked, 1);
    const updated = await WorkOrder.findById(order._id);
    assert.equal(updated.checklist[0].done, true);
    assert.equal(updated.checklist[1].done, false);
    assert.equal(updated.status, 'in_progress');
    assert.equal(updated.autoCompletedBy, null);
  });

  it('reads several markers in any case, but only "Complete OF-XXX" ones', async () => {
    const order = await linkedOrder({
      checklist: [
        { task: 'a', done: false, taskId: 'OF-101' },
        { task: 'b', done: false, taskId: 'OF-102' },
        { task: 'c', done: false, taskId: 'OF-103' }
      ]
    });

    const res = await push('COMPLETE of-101, complete OF-102 (see also OF-103, incomplete OF-103)');

    assert.equal(res.body.tasksMarked, 2);
    const updated = await WorkOrder.findById(order._id);
    assert.deepEqual(updated.checklist.map((item) => item.done), [true, true, false]);
  });

  it('auto-completes the work order when the last task is marked', async () => {
    const order = await linkedOrder({
      checklist: [
        { task: 'a', done: true, taskId: 'OF-200' },
        { task: 'b', done: false, taskId: 'OF-201' }
      ]
    });

    await push('Complete OF-201', { id: 'sha2', author: { name: 'Dev' } });

    const updated = await WorkOrder.findById(order._id);
    assert.equal(updated.status, 'completed');
    assert.ok(updated.completedAt instanceof Date);
    assert.equal(updated.autoCompletedBy.source, 'github-webhook');
    assert.equal(updated.autoCompletedBy.commitSha, 'sha2');
    assert.equal(updated.autoCompletedBy.commitAuthor, 'Dev');
    assert.equal(updated.autoCompletedBy.repoFullName, 'owner/repo');
  });

  it('ignores commits for unlinked repos and unknown task ids', async () => {
    const order = await linkedOrder({
      repo: 'owner/other',
      checklist: [{ task: 'a', done: false, taskId: 'OF-300' }]
    });

    const wrongRepo = await push('Complete OF-300');
    assert.equal(wrongRepo.status, 200);
    assert.equal(wrongRepo.body.tasksMarked, 0);

    const unknownId = await push('Complete OF-999', { repo: 'owner/other' });
    assert.equal(unknownId.body.tasksMarked, 0);

    const updated = await WorkOrder.findById(order._id);
    assert.equal(updated.checklist[0].done, false);
  });

  it('leaves completed and cancelled work orders alone', async () => {
    for (const status of ['completed', 'cancelled']) {
      const order = await linkedOrder({
        status,
        checklist: [{ task: 'a', done: false, taskId: 'OF-310' }, { task: 'b', done: false, taskId: 'OF-311' }]
      });

      const res = await push('Complete OF-310');

      assert.equal(res.body.tasksMarked, 0, status);
      const updated = await WorkOrder.findById(order._id);
      assert.equal(updated.checklist[0].done, false, status);
      await updated.deleteOne();
    }
  });

  it('ticks tasks on a pending or assigned work order but only completes one in progress', async () => {
    for (const status of ['pending', 'assigned']) {
      const order = await linkedOrder({ status, checklist: [{ task: 'a', done: false, taskId: 'OF-320' }] });

      const res = await push('Complete OF-320');

      assert.equal(res.body.tasksMarked, 1, status);
      const updated = await WorkOrder.findById(order._id);
      assert.equal(updated.checklist[0].done, true, status);
      assert.equal(updated.status, status, 'a commit must not skip the technician starting the job');
      assert.equal(updated.completedAt, null);
      assert.equal(updated.autoCompletedBy, null);
      await updated.deleteOne();
    }
  });

  it('matches the repo name in any case', async () => {
    const order = await linkedOrder({ checklist: [{ task: 'a', done: false, taskId: 'OF-330' }, { task: 'b', done: false, taskId: 'OF-331' }] });

    const res = await push('Complete OF-330', { repo: 'Owner/Repo' });

    assert.equal(res.body.tasksMarked, 1);
    assert.equal(res.body.repo, 'owner/repo');
    assert.equal((await WorkOrder.findById(order._id)).checklist[0].done, true);
  });

  it('ignores pushes to branches other than the default branch', async () => {
    const order = await linkedOrder({ checklist: [{ task: 'a', done: false, taskId: 'OF-340' }] });

    const res = await push('Complete OF-340', { ref: 'refs/heads/wip-login' });

    assert.equal(res.status, 200);
    assert.equal(res.body.ignored, 'not the default branch');
    assert.equal((await WorkOrder.findById(order._id)).checklist[0].done, false);
  });

  it('only counts lines that start with "Complete", so reverts and "do not complete" are ignored', async () => {
    const order = await linkedOrder({
      checklist: [
        { task: 'a', done: false, taskId: 'OF-350' },
        { task: 'b', done: false, taskId: 'OF-351' },
        { task: 'c', done: false, taskId: 'OF-352' },
        { task: 'd', done: false, taskId: 'OF-353' }
      ]
    });

    const ignored = await push('Revert "Complete OF-350"\n\nDo not complete OF-351 yet');
    assert.equal(ignored.body.tasksMarked, 0);

    // A squash merge lists each commit as "* message"; those lines count.
    const squashed = await push('Login page fixes (#12)\n\n* Complete OF-352\n* complete OF-353');
    assert.equal(squashed.body.tasksMarked, 2);

    const updated = await WorkOrder.findById(order._id);
    assert.deepEqual(updated.checklist.map((item) => item.done), [false, false, true, true]);
  });

  it('accepts a push larger than the 100 KB limit the rest of the API uses', async () => {
    const order = await linkedOrder({ checklist: [{ task: 'a', done: false, taskId: 'OF-360' }, { task: 'b', done: false, taskId: 'OF-361' }] });
    const commits = [{ id: 'big', message: 'Complete OF-360', author: { username: 'dev' } }];
    for (let i = 0; i < 400; i++) commits.push({ id: `c${i}`, message: 'x'.repeat(500), author: { username: 'dev' } });

    const res = await sendWebhook('push', { ref: 'refs/heads/main', repository: { full_name: 'owner/repo', default_branch: 'main' }, commits });

    assert.equal(res.status, 200);
    assert.equal(res.body.tasksMarked, 1);
    assert.equal((await WorkOrder.findById(order._id)).checklist[0].done, true);
  });

  it('explains a wrong content type instead of reporting a bad signature', async () => {
    const res = await api
      .post('/api/github/webhook')
      .set('X-GitHub-Event', 'push')
      .type('form')
      .send({ payload: '{}' });

    assert.equal(res.status, 415);
    assert.equal(res.body.error.code, 'UNSUPPORTED_CONTENT_TYPE');
  });
});

describe('saving a work order that changed since it was opened', () => {
  it('refuses a technician page opened before a commit ticked a task, so the tick is not undone', async () => {
    const dispatcher = await loginAs('dispatcher');
    const tech = await loginAs('technician');
    const order = await makeOrder(dispatcher.user, {
      status: 'in_progress',
      assignedTo: tech.user._id,
      githubRepo: 'owner/repo',
      checklist: [{ task: 'a', done: false, taskId: 'OF-401' }, { task: 'b', done: false, taskId: 'OF-402' }]
    });
    const url = `/api/workorders/${order.id}`;
    // The technician's page loads the order...
    const opened = (await api.get(url).set(bearer(tech.token))).body.workOrder;
    // ...then a commit ticks OF-401...
    assert.equal((await push('Complete OF-401')).body.tasksMarked, 1);
    // ...then the technician ticks OF-402 from the old page, which still shows OF-401 unticked.
    const stale = await api.patch(url).set(bearer(tech.token)).send({
      expectedUpdatedAt: opened.updatedAt,
      checklist: [{ task: 'a', done: false }, { task: 'b', done: true }]
    });

    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.code, 'STALE_WORK_ORDER');
    const saved = await WorkOrder.findById(order._id);
    assert.deepEqual(saved.checklist.map((item) => item.done), [true, false], 'the commit\'s tick is kept');

    // With the reloaded copy, the same change goes through.
    const fresh = (await api.get(url).set(bearer(tech.token))).body.workOrder;
    const retried = await api.patch(url).set(bearer(tech.token)).send({
      expectedUpdatedAt: fresh.updatedAt,
      checklist: [{ task: 'a', done: true }, { task: 'b', done: true }]
    });
    assert.equal(retried.status, 200);
    assert.deepEqual(retried.body.workOrder.checklist.map((item) => item.done), [true, true]);
  });

  it('applies to staff edits too, and rejects a value that is not a date', async () => {
    const dispatcher = await loginAs('dispatcher');
    const order = await makeOrder(dispatcher.user);
    const url = `/api/workorders/${order.id}`;

    const old = await api.patch(url).set(bearer(dispatcher.token))
      .send({ title: 'New title', expectedUpdatedAt: '2020-01-01T00:00:00.000Z' });
    assert.equal(old.status, 409);
    assert.equal(old.body.error.code, 'STALE_WORK_ORDER');

    const bad = await api.patch(url).set(bearer(dispatcher.token)).send({ title: 'New title', expectedUpdatedAt: 'yesterday' });
    assert.equal(bad.status, 400);

    // Apps that don't send it (older versions) still save as before.
    const noCheck = await api.patch(url).set(bearer(dispatcher.token)).send({ title: 'New title' });
    assert.equal(noCheck.status, 200);
  });

  it('keeps every tick and completes once when commits for the same work order arrive together', async () => {
    const checklist = Array.from({ length: 10 }, (_, i) => ({ task: `t${i}`, done: false, taskId: `OF-${420 + i}` }));
    const order = await linkedOrder({ checklist });

    const replies = await Promise.all(checklist.map((item, i) => push(`Complete ${item.taskId}`, { id: `race${i}` })));

    assert.ok(replies.every((res) => res.status === 200));
    assert.equal(replies.reduce((sum, res) => sum + res.body.tasksMarked, 0), 10);
    const updated = await WorkOrder.findById(order._id);
    assert.ok(updated.checklist.every((item) => item.done), 'no tick was lost');
    assert.equal(updated.status, 'completed');
    assert.ok(updated.completedAt instanceof Date);
    assert.match(updated.autoCompletedBy.commitSha, /^race\d$/);
  });

  it('never writes over a save that landed after the order was loaded', async () => {
    const dispatcher = await createUser('dispatcher');
    const order = await makeOrder(dispatcher, { checklist: [{ task: 'a', done: false, taskId: 'OF-410' }] });
    const loaded = await WorkOrder.findById(order._id);
    // Someone else saves after we loaded our copy.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await WorkOrder.findByIdAndUpdate(order._id, { title: 'Changed by someone else', updatedAt: new Date() });

    loaded.title = 'Our stale change';
    assert.equal(await saveUnlessChanged(loaded), false);
    assert.equal((await WorkOrder.findById(order._id)).title, 'Changed by someone else');
  });
});

describe('request size limit outside the webhook', () => {
  it('answers 413 instead of a server error for a body over 100 KB', async () => {
    const res = await api.post('/api/auth/login').send({ login: 'x'.repeat(150000), password: 'y' });
    assert.equal(res.status, 413);
    assert.equal(res.body.error.code, 'PAYLOAD_TOO_LARGE');
  });
});

describe('task ids on work order edits', () => {
  it('keeps ids when a technician ticks items', async () => {
    const dispatcher = await loginAs('dispatcher');
    const tech = await loginAs('technician');
    const order = await makeOrder(dispatcher.user, {
      status: 'in_progress',
      assignedTo: tech.user._id,
      checklist: [{ task: 'a', done: false, taskId: 'OF-101' }, { task: 'b', done: false, taskId: 'OF-102' }]
    });

    // The technician's client may leave the ids out; they are kept anyway.
    const res = await api.patch(`/api/workorders/${order.id}`).set(bearer(tech.token))
      .send({ checklist: [{ task: 'a', done: true }, { task: 'b', done: false }] });

    assert.equal(res.status, 200);
    assert.deepEqual(res.body.workOrder.checklist, [
      { task: 'a', done: true, taskId: 'OF-101' },
      { task: 'b', done: false, taskId: 'OF-102' }
    ]);
  });

  it('gives only new items an id when staff edit the checklist, and links a repo', async () => {
    const dispatcher = await loginAs('dispatcher');
    // An old work order from before task ids: its items have none.
    const order = await makeOrder(dispatcher.user, {
      checklist: [{ task: 'old one', done: true }, { task: 'old two', done: false }]
    });

    const res = await api.patch(`/api/workorders/${order.id}`).set(bearer(dispatcher.token)).send({
      githubRepo: 'owner/repo',
      checklist: [
        { task: 'old one', done: true, taskId: null },
        { task: 'old two', done: false, taskId: null },
        { task: 'brand new', done: false }
      ]
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.workOrder.githubRepo, 'owner/repo');
    assert.deepEqual(res.body.workOrder.checklist.map((item) => item.taskId), [null, null, 'OF-101']);
  });

  it('does not let staff copy or invent task ids', async () => {
    const dispatcher = await loginAs('dispatcher');
    const order = await makeOrder(dispatcher.user, {
      checklist: [{ task: 'a', done: false, taskId: 'OF-150' }]
    });

    const res = await api.patch(`/api/workorders/${order.id}`).set(bearer(dispatcher.token)).send({
      checklist: [
        { task: 'a', done: false, taskId: 'OF-150' },
        { task: 'b', done: false, taskId: 'OF-150' }, // duplicate of an id on this order
        { task: 'c', done: false, taskId: 'OF-777' } // made up
      ]
    });

    assert.equal(res.status, 200);
    assert.deepEqual(res.body.workOrder.checklist.map((item) => item.taskId), ['OF-150', 'OF-101', 'OF-102']);
  });

  it('rejects a githubRepo that is not owner/repo and unlinks with null', async () => {
    const dispatcher = await loginAs('dispatcher');
    const order = await makeOrder(dispatcher.user, { githubRepo: 'owner/repo' });
    const url = `/api/workorders/${order.id}`;

    const bad = await api.patch(url).set(bearer(dispatcher.token)).send({ githubRepo: 'https://github.com/owner/repo' });
    assert.equal(bad.status, 400);

    const mixedCase = await api.patch(url).set(bearer(dispatcher.token)).send({ githubRepo: ' MorganGravelat/Mern-App ' });
    assert.equal(mixedCase.status, 200);
    assert.equal(mixedCase.body.workOrder.githubRepo, 'morgangravelat/mern-app');

    const unlinked = await api.patch(url).set(bearer(dispatcher.token)).send({ githubRepo: null });
    assert.equal(unlinked.status, 200);
    assert.equal(unlinked.body.workOrder.githubRepo, null);
  });
});
