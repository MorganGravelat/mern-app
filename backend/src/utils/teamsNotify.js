const crypto = require("crypto");
const { TeamsIntegration } = require("../../models");
const config = require("../config");

const GRAPH_BASE = "https://graph.microsoft.com/v1.0";

function getEncryptionKey() {
    const raw = config.teams.tokenEncryptionKey || "";
    if (!raw) return null;
    if (/^[0-9a-fA-F]{64}$/.test(raw)) {
        return Buffer.from(raw, "hex");
    }
    return crypto.createHash("sha256").update(raw).digest();
}

function encryptText(plainText) {
    if (!plainText) return "";
    const key = getEncryptionKey();
    if (!key) return plainText;

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const encrypted = Buffer.concat([
        cipher.update(plainText, "utf8"),
        cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();
    return `${iv.toString("hex")}:${authTag.toString("hex")}:${encrypted.toString("hex")}`;
}

function decryptText(payload) {
    if (!payload) return "";
    const key = getEncryptionKey();
    const parts = payload.split(":");
    if (!key || parts.length !== 3) return payload;

    const [ivHex, tagHex, dataHex] = parts;
    const decipher = crypto.createDecipheriv(
        "aes-256-gcm",
        key,
        Buffer.from(ivHex, "hex"),
    );
    decipher.setAuthTag(Buffer.from(tagHex, "hex"));
    return Buffer.concat([
        decipher.update(Buffer.from(dataHex, "hex")),
        decipher.final(),
    ]).toString("utf8");
}

function getWorkOrderUrl(workOrder) {
    const baseUrl = (config.appUrl || "").replace(/\/+$/, "");
    const id = workOrder._id || workOrder.id;
    if (!baseUrl || !id) return "";
    return `${baseUrl}/workorders/${id}`;
}

function buildAdaptiveCardMessage(adaptiveCard) {
    return {
        body: {
            contentType: "html",
            content: '<attachment id="teams-card"></attachment>',
        },
        attachments: [
            {
                id: "teams-card",
                contentType: "application/vnd.microsoft.card.adaptive",
                // Graph wants the card as a JSON string here, not an object (400 BadRequest otherwise).
                content: JSON.stringify(adaptiveCard),
            },
        ],
    };
}

function buildCriticalWorkOrderCard(workOrder) {
    const orderNumber =
        workOrder.orderNumber || workOrder.code || workOrder._id || "N/A";
    const title = workOrder.title || "Untitled Work Order";
    const priority = String(workOrder.priority || "critical").toUpperCase();
    const actionUrl = getWorkOrderUrl(workOrder);

    const card = {
        $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
        type: "AdaptiveCard",
        version: "1.4",
        body: [
            {
                type: "TextBlock",
                text: "Critical Work Order Created",
                size: "Large",
                weight: "Bolder",
                color: "Attention",
                wrap: true,
            },
            {
                type: "FactSet",
                facts: [
                    { title: "Order Number", value: String(orderNumber) },
                    { title: "Title", value: String(title) },
                    { title: "Priority", value: priority },
                ],
            },
        ],
    };

    if (actionUrl) {
        card.actions = [
            { type: "Action.OpenUrl", title: "View Work Order", url: actionUrl },
        ];
    }

    return card;
}

function buildCompletedWorkOrderCard(workOrder) {
    const orderNumber =
        workOrder.orderNumber || workOrder.code || workOrder._id || "N/A";
    const title = workOrder.title || "Untitled Work Order";
    const status = String(workOrder.status || "completed").toUpperCase();
    const actionUrl = getWorkOrderUrl(workOrder);

    const card = {
        $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
        type: "AdaptiveCard",
        version: "1.4",
        body: [
            {
                type: "TextBlock",
                text: "Work Order Completed",
                size: "Large",
                weight: "Bolder",
                color: "Good",
                wrap: true,
            },
            {
                type: "FactSet",
                facts: [
                    { title: "Order Number", value: String(orderNumber) },
                    { title: "Title", value: String(title) },
                    { title: "Status", value: status },
                ],
            },
        ],
    };

    if (actionUrl) {
        card.actions = [
            { type: "Action.OpenUrl", title: "View Work Order", url: actionUrl },
        ];
    }

    return card;
}

async function getValidAccessToken(integration) {
    const now = Date.now();
    const currentAccess = decryptText(integration.encryptedAccessToken);
    const expiresAt = integration.tokenExpiresAt
        ? new Date(integration.tokenExpiresAt).getTime()
        : 0;

    if (currentAccess && expiresAt - now > 60_000) {
        return currentAccess;
    }

    const refreshToken = decryptText(integration.encryptedRefreshToken);
    const { clientId, clientSecret, tenantId: defaultTenant } = config.teams;
    const tenantId = integration.tenantId || defaultTenant || "common";

    if (!refreshToken || !clientId || !clientSecret) {
        return currentAccess || null;
    }

    const tokenUrl = `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`;
    const params = new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        scope:
            "Team.ReadBasic.All Channel.ReadBasic.All ChannelMessage.Send offline_access",
    });

    const res = await fetch(tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
    });

    if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new Error(`Token refresh failed (${res.status}): ${errText}`);
    }

    const data = await res.json();
    integration.encryptedAccessToken = encryptText(data.access_token || "");
    if (data.refresh_token) {
        integration.encryptedRefreshToken = encryptText(data.refresh_token);
    }
    if (data.expires_in) {
        integration.tokenExpiresAt = new Date(
            Date.now() + Number(data.expires_in) * 1000,
        );
    }
    await integration.save();

    return data.access_token;
}

async function postAdaptiveCardToChannel(adaptiveCard, fetchImpl = fetch) {
    const integration = await TeamsIntegration.findOne({ isActive: true });
    if (!integration || !integration.teamId || !integration.channelId) {
        return { sent: false, reason: "no_active_channel" };
    }

    const accessToken = await getValidAccessToken(integration);
    if (!accessToken) {
        return { sent: false, reason: "missing_access_token" };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);

    try {
        const url = `${GRAPH_BASE}/teams/${encodeURIComponent(integration.teamId)}/channels/${encodeURIComponent(integration.channelId)}/messages`;
        const res = await fetchImpl(url, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${accessToken}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(buildAdaptiveCardMessage(adaptiveCard)),
            signal: controller.signal,
        });

        if (!res.ok) {
            const errBody = await res.text().catch(() => "");
            console.error(`Teams Graph send failed (${res.status}): ${errBody}`);
            return { sent: false, reason: "graph_error", status: res.status };
        }

        return { sent: true };
    } finally {
        clearTimeout(timer);
    }
}

async function notifyCriticalWorkOrderCreated(workOrder, fetchImpl = fetch) {
    try {
        if (
            !workOrder ||
            String(workOrder.priority || "")
                .trim()
                .toLowerCase() !== "critical"
        ) {
            return { sent: false, reason: "not_critical" };
        }
        return await postAdaptiveCardToChannel(
            buildCriticalWorkOrderCard(workOrder),
            fetchImpl,
        );
    } catch (err) {
        console.error(
            "Failed to send critical work order Teams notification:",
            err,
        );
        return { sent: false, reason: "exception" };
    }
}

async function notifyWorkOrderCompleted(workOrder, fetchImpl = fetch) {
    try {
        if (!workOrder) {
            return { sent: false, reason: "missing_work_order" };
        }
        return await postAdaptiveCardToChannel(
            buildCompletedWorkOrderCard(workOrder),
            fetchImpl,
        );
    } catch (err) {
        console.error(
            "Failed to send completed work order Teams notification:",
            err,
        );
        return { sent: false, reason: "exception" };
    }
}

async function handleWorkOrderStatusTransition(
    previousStatus,
    workOrder,
    fetchImpl = fetch,
) {
    const prev = String(previousStatus || "")
        .trim()
        .toLowerCase();
    const next = String(workOrder?.status || "")
        .trim()
        .toLowerCase();
    if (prev !== "completed" && next === "completed") {
        return notifyWorkOrderCompleted(workOrder, fetchImpl);
    }
    return { sent: false, reason: "not_completed_transition" };
}

module.exports = {
    encryptText,
    decryptText,
    getValidAccessToken,
    buildCriticalWorkOrderCard,
    buildCompletedWorkOrderCard,
    notifyCriticalWorkOrderCreated,
    notifyWorkOrderCompleted,
    handleWorkOrderStatusTransition,
};
