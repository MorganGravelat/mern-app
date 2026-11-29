const express = require('express');
const crypto = require('crypto');
const { TeamsIntegration } = require('../../models');
const { ApiError } = require('../middleware/errors');
const config = require('../config');
const { encryptText, getValidAccessToken } = require('../utils/teamsNotify');
const { requireAuth, requireRole } = require('../middleware/auth');

const router = express.Router();
const GRAPH_BASE = 'https://graph.microsoft.com/v1.0';

const canConnectTeams = [requireAuth, requireRole(...config.teams.connectRoles)];

// GET /api/integrations/teams/status
router.get('/status', canConnectTeams, async (_req, res, next) => {
    try {
        const integration = await TeamsIntegration.findOne().sort({ updatedAt: -1 });
        if (!integration) {
            return res.json({
                connected: false,
                isActive: false,
                teamId: '',
                teamName: '',
                channelId: '',
                channelName: '',
            });
        }

        return res.json({
            connected: Boolean(integration.encryptedRefreshToken || integration.encryptedAccessToken),
            isActive: Boolean(integration.isActive && integration.teamId && integration.channelId),
            tenantId: integration.tenantId,
            teamId: integration.teamId,
            teamName: integration.teamName,
            channelId: integration.channelId,
            channelName: integration.channelName,
        });
    } catch (err) {
        return next(err);
    }
});

// GET /api/integrations/teams/auth-url
router.get('/auth-url', canConnectTeams, async (req, res, next) => {
    try {
        const { clientId, tenantId, redirectUri } = config.teams;
        if (!clientId) {
            return next(new ApiError(400, 'MICROSOFT_CLIENT_ID_MISSING', 'Microsoft OAuth client ID is not configured'));
        }
        if (!redirectUri) {
            return next(new ApiError(400, 'MICROSOFT_REDIRECT_MISSING', 'Microsoft OAuth redirect uri is not configured'));
        }

        const state = crypto.randomBytes(16).toString('hex');
        const params = new URLSearchParams({
            client_id: clientId,
            response_type: 'code',
            redirect_uri: redirectUri,
            response_mode: 'query',
            scope: 'Team.ReadBasic.All Channel.ReadBasic.All ChannelMessage.Send offline_access',
            state,
            prompt: 'select_account',
        });

        const authUrl = `https://login.microsoftonline.com/${tenantId || 'common'}/oauth2/v2.0/authorize?${params.toString()}`;
        return res.json({ authUrl, state, userId: req.user?._id || req.user?.id || null });
    } catch (err) {
        return next(err);
    }
});

// GET /api/integrations/teams/callback
router.get('/callback', async (req, res, next) => {
    try {
        const { code, error, error_description: errorDescription } = req.query;
        if (error) {
            return next(new ApiError(400, 'MICROSOFT_OAUTH_ERROR', `Microsoft OAuth error: ${errorDescription || error}`));
        }
        if (!code) {
            return next(new ApiError(400, 'MISSING_AUTH_CODE', 'Missing authorization code'));
        }

        const { clientId, clientSecret, tenantId, redirectUri } = config.teams;
        const tokenUrl = `https://login.microsoftonline.com/${tenantId || 'common'}/oauth2/v2.0/token`;
        const body = new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            code: String(code),
            redirect_uri: redirectUri,
            grant_type: 'authorization_code',
            scope: 'Team.ReadBasic.All Channel.ReadBasic.All ChannelMessage.Send offline_access',
        });

        const tokenRes = await fetch(tokenUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: body.toString(),
        });

        if (!tokenRes.ok) {
            const errText = await tokenRes.text().catch(() => '');
            return next(new ApiError(502, 'TOKEN_EXCHANGE_FAILED', `Token exchange failed: ${errText}`));
        }

        const tokenData = await tokenRes.json();
        let integration = await TeamsIntegration.findOne().sort({ updatedAt: -1 });
        if (!integration) {
            integration = new TeamsIntegration();
        }

        integration.tenantId = tenantId || 'common';
        integration.encryptedAccessToken = encryptText(tokenData.access_token || '');
        if (tokenData.refresh_token) {
            integration.encryptedRefreshToken = encryptText(tokenData.refresh_token);
        }
        if (tokenData.expires_in) {
            integration.tokenExpiresAt = new Date(Date.now() + Number(tokenData.expires_in) * 1000);
        }
        if (req.user?._id || req.user?.id) {
            integration.connectedBy = req.user._id || req.user.id;
        }
        await integration.save();

        const webBase = (config.appUrl || '').replace(/\/+$/, '');
        if (webBase) {
            return res.redirect(`${webBase}/settings?teams=connected`);
        }
        return res.json({ connected: true });
    } catch (err) {
        return next(err);
    }
});

// GET /api/integrations/teams/channels
router.get('/channels', canConnectTeams, async (_req, res, next) => {
    try {
        const integration = await TeamsIntegration.findOne().sort({ updatedAt: -1 });
        if (!integration) {
            return next(new ApiError(400, 'TEAMS_ACCOUNT_MISSING', 'Teams account is not connected yet'));
        }

        const accessToken = await getValidAccessToken(integration);
        if (!accessToken) {
            return next(new ApiError(401, 'MICROSOFT_ACCESS_TOKEN_INVALID', 'Missing or expired Microsoft access token'));
        }

        const teamsRes = await fetch(`${GRAPH_BASE}/me/joinedTeams`, {
            headers: { Authorization: `Bearer ${accessToken}` },
        });
        if (!teamsRes.ok) {
            const errText = await teamsRes.text().catch(() => '');
            return next(new ApiError(502, 'TEAMS_LIST_FAILED',  `Failed to list Teams: ${errText}`));
        }

        const teamsData = await teamsRes.json();
        const teams = Array.isArray(teamsData.value) ? teamsData.value : [];
        const channels = [];

        for (const team of teams) {
            const chRes = await fetch(`${GRAPH_BASE}/teams/${encodeURIComponent(team.id)}/channels`, {
                headers: { Authorization: `Bearer ${accessToken}` },
            });
            if (!chRes.ok) continue;
            const chData = await chRes.json();
            for (const ch of chData.value || []) {
                channels.push({
                    teamId: team.id,
                    teamName: team.displayName || team.id,
                    channelId: ch.id,
                    channelName: ch.displayName || ch.id,
                });
            }
        }

        return res.json({ channels });
    } catch (err) {
        return next(err);
    }
});

// POST /api/integrations/teams/channel
router.post('/channel', canConnectTeams, async (req, res, next) => {
    try {
        const { teamId, teamName, channelId, channelName } = req.body || {};
        if (!teamId || !channelId) {
            return next(new ApiError(400, 'TEAMS_IDS_MISSING', 'teamId and channelId are required'));
        }

        let integration = await TeamsIntegration.findOne().sort({ updatedAt: -1 });
        if (!integration) {
            integration = new TeamsIntegration();
        }

        integration.teamId = String(teamId);
        integration.teamName = String(teamName || '');
        integration.channelId = String(channelId);
        integration.channelName = String(channelName || '');
        integration.isActive = true;
        await integration.save();

        return res.json({
            isActive: integration.isActive,
            teamId: integration.teamId,
            teamName: integration.teamName,
            channelId: integration.channelId,
            channelName: integration.channelName,
        });
    } catch (err) {
        return next(err);
    }
});

// DELETE /api/integrations/teams/channel
router.delete('/channel', canConnectTeams, async (_req, res, next) => {
    try {
        const integration = await TeamsIntegration.findOne().sort({ updatedAt: -1 });
        if (integration) {
            integration.channelId = '';
            integration.channelName = '';
            integration.isActive = false;
            await integration.save();
        }
        return res.json({ disconnected: true });
    } catch (err) {
        return next(err);
    }
});

module.exports = router;