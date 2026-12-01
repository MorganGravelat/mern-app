const express = require('express');
const crypto = require('crypto');
const { WorkOrder } = require('../../models');
const { ApiError } = require('../middleware/errors');
const rules = require('../utils/workOrderRules');
const config = require('../config');
const { handleWorkOrderStatusTransition } = require('../utils/teamsNotify');
const { handleDiscordWorkOrderStatusTransition } = require('../utils/discordNotify');

const router = express.Router();

// GitHub push payloads can be several megabytes (GitHub caps them at 25 MB), far above
// the 100 KB limit the rest of the API uses. This route gets its own JSON parser, which
// also keeps the exact bytes GitHub signed so the signature can be checked.
// app.js mounts this router before the global JSON parser, so only this one runs here.
const webhookJson = express.json({
  limit: '25mb',
  verify: (req, _res, buf) => {
    req.rawBody = buf;
  }
});

// A line that starts with "Complete OF-NNN" (case-insensitive, optionally as a "-" or "*"
// list item, as in squash-merge messages) marks tasks done. Only such lines count, so
// 'Revert "Complete OF-102"' and "Do not complete OF-102 yet" do not.
const MARKER_LINE = /^\s*(?:[-*]\s+)?complete\s+OF-\d+\b/i;
// On a marker line, every "complete OF-NNN" counts: "Complete OF-101, complete OF-102".
const MARKER = /\bcomplete\s+(OF-\d+)\b/gi;

// Only work orders that are still open can be changed by a commit.
const OPEN_STATUSES = rules.STATUSES.filter((status) => !rules.isFinal(status));
// ...and only those that could be completed by hand (in progress) are completed by one.
const COMPLETABLE_STATUSES = rules.STATUSES.filter((status) => rules.canChangeStatus(status, 'completed'));

/**
 * Verifies GitHub's X-Hub-Signature-256 header against req.rawBody using
 * our shared secret. Returns true if the signature matches, false otherwise.
 * Uses crypto.timingSafeEqual to avoid timing attacks.
 */
function verifySignature(req) {
  const secret = config.githubWebhookSecret;
  if (!secret) return false; // webhook disabled when no secret set
  const header = req.get('X-Hub-Signature-256');
  if (!header || !header.startsWith('sha256=')) return false;
  if (!req.rawBody) return false;
  const expected = 'sha256=' + crypto
    .createHmac('sha256', secret)
    .update(req.rawBody)
    .digest('hex');
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Pulls all unique OF-XXX ids out of a commit message.
 * Returns an array of strings like ['OF-102', 'OF-105'].
 */
function extractTaskIds(message) {
  if (!message) return [];
  const ids = new Set();
  for (const line of message.split(/\r?\n/)) {
    if (!MARKER_LINE.test(line)) continue;
    for (const match of line.matchAll(MARKER)) {
      ids.add(match[1].toUpperCase());
    }
  }
  return [...ids];
}

/**
 * Handles one commit: for each OF-XXX marker, find the work order linked to
 * repoFullName that contains that taskId, mark the item done, auto-complete
 * the WO if everything is now ticked. Returns the number of tasks marked done.
 */
async function processCommit(commit, repoFullName) {
  const taskIds = extractTaskIds(commit.message);
  if (taskIds.length === 0) return 0;

  const autoInfo = {
    source: 'github-webhook',
    commitSha: commit.id,
    commitAuthor: (commit.author && (commit.author.username || commit.author.name)) || '',
    commitMessage: commit.message || '',
    repoFullName,
    at: new Date()
  };

  // Both steps below are single database updates, not "load, change, save", so commits
  // arriving at the same moment can't overwrite each other's ticks. A person saving from
  // a page opened before the tick is refused instead (see expectedUpdatedAt in workorders.js).
  let marked = 0;
  for (const taskId of taskIds) {
    // 1. Tick the task on every open work order linked to this repo that has it.
    //    Completed and cancelled work orders are final, so commits leave them alone.
    const ticked = await WorkOrder.updateMany(
      {
        githubRepo: repoFullName,
        status: { $in: OPEN_STATUSES },
        checklist: { $elemMatch: { taskId, done: false } }
      },
      { $set: { 'checklist.$[item].done': true } },
      { arrayFilters: [{ 'item.taskId': taskId }] }
    );
    marked += ticked.modifiedCount;

    // 2. Complete those whose checklist is now all done, if they are in progress (the same
    //    rule people follow; a pending or assigned job waits for a technician to start it).
    //    Whichever commit finds the checklist finished first completes it, exactly once.
    if (ticked.modifiedCount > 0) {
      const completionFilter = {
        githubRepo: repoFullName,
        status: { $in: COMPLETABLE_STATUSES },
        'checklist.taskId': taskId,
        checklist: { $not: { $elemMatch: { done: false } } },
      };
      const candidates = await WorkOrder.find(completionFilter).populate('assignedTo', 'firstName lastName');

      await WorkOrder.updateMany(completionFilter, {
        $set: { status: 'completed', completedAt: new Date(), autoCompletedBy: autoInfo },
      });

      for (const order of candidates) {
        const previousStatus = order.status;
        const completedOrder = {
          ...(typeof order.toObject === 'function' ? order.toObject() : order),
          status: 'completed',
        };
        try {
          await handleWorkOrderStatusTransition(previousStatus, completedOrder);
        } catch (err) {
          console.error('Failed to handle Teams work order status transition:', err);
        }
        try {
          await handleDiscordWorkOrderStatusTransition(previousStatus, completedOrder);
        } catch (err) {
          console.error('Failed to handle Discord work order status transition:', err);
        }

      }
    }
  }
  return marked;
}

// POST /api/github/webhook
// GitHub calls this on every push. Auth is by HMAC signature, not JWT.
router.post('/webhook', webhookJson, async (req, res, next) => {
  try {
    // GitHub's default content type is a form, which we can't verify; say what to change
    // instead of a confusing "bad signature".
    if (!req.is('application/json')) {
      throw new ApiError(415, 'UNSUPPORTED_CONTENT_TYPE', 'Set the GitHub webhook content type to application/json');
    }
    if (!verifySignature(req)) {
      throw new ApiError(401, 'BAD_SIGNATURE', 'GitHub signature did not match');
    }

    const event = req.get('X-GitHub-Event');
    // GitHub's "ping" event fires when a webhook is first registered. Respond OK.
    if (event === 'ping') {
      return res.json({ ok: true, pong: true });
    }
    if (event !== 'push') {
      // Not interested; return 200 so GitHub doesn't retry.
      return res.json({ ok: true, ignored: event || 'unknown' });
    }

    const payload = req.body;
    const repository = payload.repository || {};
    if (!repository.full_name) {
      throw new ApiError(400, 'NO_REPO', 'Push payload is missing repository.full_name');
    }
    // Repo names are stored in lowercase (GitHub treats them case-insensitively).
    const repoFullName = repository.full_name.toLowerCase();

    // Only pushes to the default branch (usually main) count, so work on a side branch
    // doesn't tick tasks before it is merged.
    if (!repository.default_branch || payload.ref !== `refs/heads/${repository.default_branch}`) {
      return res.json({ ok: true, ignored: 'not the default branch', ref: payload.ref || null });
    }

    const commits = Array.isArray(payload.commits) ? payload.commits : [];
    let totalMarked = 0;
    for (const commit of commits) {
      totalMarked += await processCommit(commit, repoFullName);
    }

    res.json({ ok: true, repo: repoFullName, commits: commits.length, tasksMarked: totalMarked });
  } catch (err) {
    console.error('Webhook 500 error:', err);
    next(err);
  }
});

module.exports = router;
