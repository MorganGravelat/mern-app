import { useEffect, useState } from 'react';

const ALLOWED_ROLES = ['admin', 'amoreno'];

export interface TeamsChannelOption {
    id?: string;
    channelId?: string;
    teamId?: string;
    name?: string;
    channelName?: string;
    teamName?: string;
    displayLabel?: string;
}

export interface TeamsStatusResponse {
    connected: boolean;
    teamId?: string;
    channelId?: string;
}

export interface TeamsIntegrationUser {
    role?: string;
    username?: string;
    email?: string;
}

export type TeamsHttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export interface TeamsRequestOptions {
    method?: TeamsHttpMethod;
    body?: unknown;
}

interface TeamsIntegrationCardProps {
    currentUser?: TeamsIntegrationUser | null;
    apiFetch: <T = unknown>(path: string, options?: TeamsRequestOptions) => Promise<T>;
}

function isAllowedTeamsRole(user?: TeamsIntegrationUser | null): boolean {
    const role = String(user?.role || '').trim().toLowerCase();
    const username = String(user?.username || '').trim().toLowerCase();
    return ALLOWED_ROLES.includes(role) || ALLOWED_ROLES.includes(username);
}

export function TeamsIntegrationCard({ currentUser, apiFetch }: TeamsIntegrationCardProps) {
    const canManageTeams = isAllowedTeamsRole(currentUser);

    const [status, setStatus] = useState<TeamsStatusResponse>({
        connected: false,
        teamId: '',
        channelId: '',
    });
    const [channels, setChannels] = useState<TeamsChannelOption[]>([]);
    const [selectedTeamId, setSelectedTeamId] = useState('');
    const [selectedChannelId, setSelectedChannelId] = useState('');
    const [loading, setLoading] = useState(false);
    const [saving, setSaving] = useState(false);
    const [message, setMessage] = useState('');
    const [error, setError] = useState('');

    useEffect(() => {
        if (!canManageTeams) return;

        let active = true;

        async function loadIntegration() {
            setLoading(true);
            setError('');

            try {
                const statusData = await apiFetch<TeamsStatusResponse>('/api/integrations/teams/status');
                if (!active) return;

                setStatus(statusData);
                setSelectedTeamId(statusData.teamId || '');
                setSelectedChannelId(statusData.channelId || '');

                if (statusData.connected) {
                    const channelResponse = await apiFetch<
                        TeamsChannelOption[] | { channels?: TeamsChannelOption[] }
                    >('/api/integrations/teams/channels');
                    if (!active) return;

                    const items = Array.isArray(channelResponse)
                        ? channelResponse
                        : channelResponse?.channels || [];
                    setChannels(items);
                }
            } catch (err) {
                if (active) {
                    setError(err instanceof Error ? err.message : 'Failed to load Microsoft Teams status.');
                }
            } finally {
                if (active) setLoading(false);
            }
        }

        void loadIntegration();

        return () => {
            active = false;
        };
    }, [canManageTeams, apiFetch]);

    if (!canManageTeams) return null;

    async function handleConnectTeams() {
        setError('');
        setMessage('');

        try {
            const { authUrl } = await apiFetch<{ authUrl?: string }>('/api/integrations/teams/auth-url');
            if (authUrl) {
                window.location.assign(authUrl);
            } else {
                setError('Microsoft Teams authorization URL was not returned.');
            }
        } catch (err) {
            setError(
                err instanceof Error ? err.message : 'Could not start Microsoft Teams connection.'
            );
        }
    }

    function handleChannelChange(e: React.ChangeEvent<HTMLSelectElement>) {
        const channelId = e.target.value;
        setSelectedChannelId(channelId);

        const chosen = channels.find((ch) => (ch.channelId || ch.id) === channelId);
        if (chosen?.teamId) {
            setSelectedTeamId(chosen.teamId);
        }
    }

    async function handleSaveChannel(e: React.FormEvent) {
        e.preventDefault();

        if (!selectedChannelId) {
            setError('Please select a target channel before saving.');
            return;
        }

        setSaving(true);
        setError('');
        setMessage('');

        try {
            const updated = await apiFetch<TeamsStatusResponse>('/api/integrations/teams/channel', {
                method: 'POST',
                body: {
                    teamId: selectedTeamId,
                    channelId: selectedChannelId,
                },
            });

            setStatus((prev) => ({
                ...prev,
                connected: true,
                teamId: updated?.teamId ?? selectedTeamId,
                channelId: updated?.channelId ?? selectedChannelId,
            }));
            setMessage('Microsoft Teams channel saved.');
        } catch (err) {
            setError(
                err instanceof Error ? err.message : 'Failed to save Microsoft Teams channel.'
            );
        } finally {
            setSaving(false);
        }
    }

    return (
        <section className="teams-card" aria-labelledby="teams-card-title">
            <h2 id="teams-card-title">Microsoft Teams Channel</h2>

            {loading && <p>Loading Teams status...</p>}
            {error && <p role="alert">{error}</p>}
            {message && <p role="status">{message}</p>}

            {!loading && (
                <>
                    <p>
                        Status: <strong>{status.connected ? 'Connected' : 'Not connected'}</strong>
                    </p>

                    <button type="button" onClick={handleConnectTeams}>
                        {status.connected ? 'Reconnect Teams' : 'Connect Teams'}
                    </button>

                    {status.connected && (
                        <form onSubmit={handleSaveChannel}>
                            <label htmlFor="teams-channel-select">Target Channel</label>
                            <select
                                id="teams-channel-select"
                                value={selectedChannelId}
                                onChange={handleChannelChange}
                            >
                                <option value="">Select a channel...</option>
                                {channels.map((ch) => {
                                    const id = ch.channelId || ch.id || '';
                                    const channelName = ch.channelName || ch.name;
                                    const label =
                                        ch.displayLabel ||
                                        (ch.teamName && channelName
                                            ? `${ch.teamName} / ${channelName}`
                                            : channelName || id);
                                    return (
                                        <option key={id} value={id}>
                                            {label}
                                        </option>
                                    );
                                })}
                            </select>

                            <button type="submit" disabled={saving || !selectedChannelId}>
                                {saving ? 'Saving...' : 'Save Channel'}
                            </button>
                        </form>
                    )}
                </>
            )}
        </section>
    );
}