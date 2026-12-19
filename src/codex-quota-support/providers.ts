export type QuotaWindowKey = "5h" | "weekly" | "monthly";
export type QuotaWindowSpec = { key: QuotaWindowKey; label: string };
export type QuotaWindow = { key: QuotaWindowKey; remaining: number; resetAt?: number };
type QuotaRequest = { url: string; headers: Record<string, string> };
export type QuotaProvider = {
	id: string;
	label: string;
	requiresOAuth: boolean;
	authRequired: string;
	windows: readonly QuotaWindowSpec[];
	createRequest(token: string): QuotaRequest | undefined;
	parseWindows(payload: unknown): QuotaWindow[];
};

const FIVE_HOUR_AND_WEEKLY: readonly QuotaWindowSpec[] = [
	{ key: "5h", label: "5h" },
	{ key: "weekly", label: "hebdo" },
];

const FIVE_HOUR_WEEKLY_MONTHLY: readonly QuotaWindowSpec[] = [
	...FIVE_HOUR_AND_WEEKLY,
	{ key: "monthly", label: "mois" },
];

function object(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function finite(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function remaining(used: number): number {
	return Math.max(0, Math.min(100, 100 - used));
}

function requireWindows(windows: QuotaWindow[]): QuotaWindow[] {
	if (windows.length === 0) throw new Error("format de quota non reconnu");
	return windows;
}

function parseCodexWindows(payload: unknown): QuotaWindow[] {
	const limits = object(object(payload)?.rate_limit);
	const windows: QuotaWindow[] = [];
	for (const raw of [limits?.primary_window, limits?.secondary_window]) {
		const window = object(raw);
		if (!window || !finite(window.used_percent) || !finite(window.limit_window_seconds)) continue;
		// Identify windows by their actual duration, not their position in the response.
		const key: QuotaWindowKey | undefined = window.limit_window_seconds === 18_000 ? "5h"
			: window.limit_window_seconds === 604_800 ? "weekly" : undefined;
		if (!key) continue;
		const resetAt = finite(window.reset_at) ? window.reset_at * 1000 : undefined;
		windows.push({
			key,
			remaining: remaining(window.used_percent),
			resetAt: finite(resetAt) && resetAt > 0 ? resetAt : undefined,
		});
	}
	return requireWindows(windows);
}

function parseAnthropicWindows(payload: unknown): QuotaWindow[] {
	const usage = object(payload);
	const windows: QuotaWindow[] = [];
	for (const [field, key] of [["five_hour", "5h"], ["seven_day", "weekly"]] as const) {
		const window = object(usage?.[field]);
		if (!window || !finite(window.utilization)) continue;
		const resetAt = typeof window.resets_at === "string" ? Date.parse(window.resets_at) : undefined;
		windows.push({
			key,
			remaining: remaining(window.utilization),
			resetAt: finite(resetAt) && resetAt > 0 ? resetAt : undefined,
		});
	}
	return requireWindows(windows);
}

function parseOpenCodeGoWindows(payload: unknown): QuotaWindow[] {
	const usage = object(object(payload)?.usage);
	const windows: QuotaWindow[] = [];
	for (const [field, key] of [["rolling", "5h"], ["weekly", "weekly"], ["monthly", "monthly"]] as const) {
		const window = object(usage?.[field]);
		if (!window || !finite(window.percent)) continue;
		const resetAt = typeof window.resetsAt === "string" ? Date.parse(window.resetsAt) : undefined;
		windows.push({
			key,
			remaining: remaining(window.percent),
			resetAt: finite(resetAt) && resetAt > 0 ? resetAt : undefined,
		});
	}
	return requireWindows(windows);
}

function accountIdFromToken(token: string): string | undefined {
	try {
		const payload = object(JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")));
		const accountId = object(payload?.["https://api.openai.com/auth"])?.chatgpt_account_id;
		return typeof accountId === "string" && accountId.length > 0 ? accountId : undefined;
	} catch {
		return undefined;
	}
}

const codex: QuotaProvider = {
	id: "openai-codex",
	label: "Codex",
	requiresOAuth: true,
	authRequired: "connexion OAuth Codex requise",
	windows: FIVE_HOUR_AND_WEEKLY,
	createRequest(token) {
		const accountId = accountIdFromToken(token);
		if (!accountId) return undefined;
		return {
			url: "https://chatgpt.com/backend-api/wham/usage",
			headers: { Authorization: `Bearer ${token}`, "chatgpt-account-id": accountId },
		};
	},
	parseWindows: parseCodexWindows,
};

const anthropic: QuotaProvider = {
	id: "anthropic",
	label: "Anthropic",
	requiresOAuth: true,
	authRequired: "connexion OAuth Anthropic requise",
	windows: FIVE_HOUR_AND_WEEKLY,
	createRequest(token) {
		if (!token) return undefined;
		return {
			url: "https://api.anthropic.com/api/oauth/usage",
			headers: {
				Authorization: `Bearer ${token}`,
				"anthropic-beta": "oauth-2025-04-20",
				Accept: "application/json",
			},
		};
	},
	parseWindows: parseAnthropicWindows,
};

const opencodeGo: QuotaProvider = {
	id: "opencode-go",
	label: "OpenCode Go",
	requiresOAuth: false,
	authRequired: "clé API OpenCode Go requise",
	windows: FIVE_HOUR_WEEKLY_MONTHLY,
	createRequest(token) {
		if (!token) return undefined;
		return {
			url: "https://opencode.ai/inference/go/v1/usage",
			headers: {
				Authorization: `Bearer ${token}`,
				Accept: "application/json",
			},
		};
	},
	parseWindows: parseOpenCodeGoWindows,
};

export function getQuotaProvider(provider: string | undefined): QuotaProvider | undefined {
	switch (provider) {
		case "openai-codex": return codex;
		case "anthropic": return anthropic;
		case "opencode-go": return opencodeGo;
		default: return undefined;
	}
}
