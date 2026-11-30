const mongoose = require("mongoose");

const teamsIntegrationSchema = new mongoose.Schema(
    {
        tenantId: { type: String, default: "" },
        teamId: { type: String, default: "" },
        teamName: { type: String, default: "" },
        channelId: { type: String, default: "" },
        channelName: { type: String, default: "" },
        encryptedAccessToken: { type: String, default: "" },
        encryptedRefreshToken: { type: String, default: "" },
        tokenExpiresAt: { type: Date, default: null },
        connectedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
        isActive: { type: Boolean, default: false },
    },
    { timestamps: true }
);

module.exports = mongoose.model("TeamsIntegration", teamsIntegrationSchema);