const config = require("../config");
const { WorkOrder } = require("../../models");

const STATUS_COLORS = {
  pending: 16766720, // Gold
  assigned: 3447003, // Blue
  in_progress: 15105570, // Orange
  completed: 5763719, // Green
  cancelled: 10070709, // Gray
};

function formatPerson(user, fallback = "Unassigned") {
  if (!user) return fallback;
  if (typeof user === "string") return fallback;

  const fullName = [user.firstName, user.lastName]
    .filter(Boolean)
    .join(" ")
    .trim();
  return fullName || user.name || user.email || fallback;
}

async function postWebhookJson(url, payload) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const err = new Error(`Discord webhook failed (${res.status}): ${text}`);
    err.status = res.status;
    throw err;
  }

  return res.status === 204 ? null : res.json().catch(() => null);
}

function buildWebhookUrl(baseUrl, params = {}) {
  const url = new URL(baseUrl);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

function resolvePriorityTagId(workOrder) {
  const priority = String(workOrder?.priority || "")
    .trim()
    .toLowerCase();
  const tagMap = config.discord?.tags || {};
  console.log("This is the map: ", tagMap)
  console.log("This is the tag selected: ", tagMap[priority] || "None")
  return tagMap[priority] || "";
}

async function createWorkOrderThread(workOrder, embed) {
  const baseUrl = config.discord.webhookUrl;
  const orderLabel = workOrder.orderNumber || workOrder._id;
  const threadName = `${orderLabel}: ${workOrder.title || "Work Order"}`.slice(
    0,
    100,
  );

  const payload = {
    thread_name: threadName,
    embeds: [embed],
  };

  const tagId = resolvePriorityTagId(workOrder);
  if (tagId) {
    payload.applied_tags = [tagId];
  }

  const createUrl = buildWebhookUrl(baseUrl, { wait: "true" });
  const created = await postWebhookJson(createUrl, payload);

  if (created?.channel_id && workOrder._id) {
    workOrder.discordThreadId = created.channel_id;
    await WorkOrder.updateOne(
      { _id: workOrder._id },
      { $set: { discordThreadId: created.channel_id } },
    );
  }
}

async function sendToWorkOrderThread(workOrder, embed) {
  const baseUrl = config.discord.webhookUrl;
  if (!baseUrl || !workOrder) return;

  // Fetch discordThreadId from DB if not already present on the object
  let threadId = workOrder.discordThreadId;
  if (!threadId && workOrder._id) {
    const existing = await WorkOrder.findById(workOrder._id)
      .select("discordThreadId")
      .lean();
    threadId = existing?.discordThreadId || "";
  }

  if (threadId) {
    try {
      const threadUrl = buildWebhookUrl(baseUrl, { thread_id: threadId });
      await postWebhookJson(threadUrl, { embeds: [embed] });
      return;
    } catch (err) {
      // If the thread was deleted in Discord (404), fall through and create a fresh one
      if (err.status !== 404) throw err;
    }
  }

  await createWorkOrderThread(workOrder, embed);
}

async function handleDiscordWorkOrderStatusTransition(
  previousStatus,
  workOrder,
  options = {},
) {
  if (
    !config.discord.webhookUrl ||
    !workOrder ||
    previousStatus === workOrder.status
  ) {
    return;
  }

  const orderLabel = workOrder.orderNumber || workOrder._id;
  const orderUrl = workOrder._id
    ? `${config.appUrl}/work-orders/${workOrder._id}`
    : undefined;

  const fields = [
    { name: "Previous Status", value: previousStatus || "none", inline: true },
    { name: "New Status", value: workOrder.status, inline: true },
    { name: "Priority", value: workOrder.priority || "normal", inline: true },
    {
      name: "Assigned To",
      value: formatPerson(workOrder.assignedTo),
      inline: true,
    },
  ];

  if (options.updatedBy) {
    fields.push({
      name: "Updated By",
      value: formatPerson(
        options.updatedBy,
        typeof options.updatedBy === "string" ? options.updatedBy : "System",
      ),
      inline: true,
    });
  }

  await sendToWorkOrderThread(workOrder, {
    title: `Work Order ${orderLabel}: ${workOrder.title || "Updated"}`,
    url: orderUrl,
    color: STATUS_COLORS[workOrder.status] || 5793266,
    fields,
    timestamp: new Date().toISOString(),
  });
}

module.exports = {
  sendToWorkOrderThread,
  handleDiscordWorkOrderStatusTransition,
};
