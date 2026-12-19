import assert from "node:assert/strict";
import { test } from "node:test";
import { getQuotaProvider } from "../src/codex-quota-support/providers.ts";

const codex = getQuotaProvider("openai-codex")!;
const anthropic = getQuotaProvider("anthropic")!;
const opencodeGo = getQuotaProvider("opencode-go")!;

function token(payload: unknown): string {
	return `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
}

test("only the exact supported provider IDs enable quotas", () => {
	assert.equal(codex.label, "Codex");
	assert.equal(codex.requiresOAuth, true);
	assert.equal(anthropic.label, "Anthropic");
	assert.equal(anthropic.requiresOAuth, true);
	assert.equal(opencodeGo.label, "OpenCode Go");
	assert.equal(opencodeGo.requiresOAuth, false);
	assert.deepEqual(opencodeGo.windows, [
		{ key: "5h", label: "5h" },
		{ key: "weekly", label: "hebdo" },
		{ key: "monthly", label: "mois" },
	]);
	for (const provider of [undefined, "", "openai", "opencode", "openrouter", "amazon-bedrock", "claude", "toString", "__proto__"]) {
		assert.equal(getQuotaProvider(provider), undefined);
	}
});

test("Codex identifies windows by duration and converts used percent to remaining", () => {
	assert.deepEqual(codex.parseWindows({ rate_limit: {
		primary_window: { limit_window_seconds: 604_800, used_percent: 36, reset_at: 2_000_000_000 },
		secondary_window: { limit_window_seconds: 18_000, used_percent: 18.5, reset_at: 1_999_999_000 },
	} }), [
		{ key: "weekly", remaining: 64, resetAt: 2_000_000_000_000 },
		{ key: "5h", remaining: 81.5, resetAt: 1_999_999_000_000 },
	]);
});

test("Codex accepts partial windows, clamps percentages and ignores invalid reset dates", () => {
	assert.deepEqual(codex.parseWindows({ rate_limit: {
		primary_window: { limit_window_seconds: 18_000, used_percent: 120, reset_at: -1 },
		secondary_window: { limit_window_seconds: 3600, used_percent: 5 },
	} }), [{ key: "5h", remaining: 0, resetAt: undefined }]);
	assert.deepEqual(codex.parseWindows({ rate_limit: {
		primary_window: { limit_window_seconds: 604_800, used_percent: -10, reset_at: Number.MAX_VALUE },
	} }), [{ key: "weekly", remaining: 100, resetAt: undefined }]);
});

test("Anthropic converts five_hour and seven_day utilization and ISO reset timestamps", () => {
	const resetsAt = "2030-01-02T03:04:05+01:00";
	assert.deepEqual(anthropic.parseWindows({
		five_hour: { utilization: 12.5, resets_at: resetsAt },
		seven_day: { utilization: 40, resets_at: null },
		seven_day_sonnet: { utilization: 90, resets_at: resetsAt },
	}), [
		{ key: "5h", remaining: 87.5, resetAt: Date.parse(resetsAt) },
		{ key: "weekly", remaining: 60, resetAt: undefined },
	]);
});

test("Anthropic accepts partial windows, clamps percentages and ignores invalid reset dates", () => {
	assert.deepEqual(anthropic.parseWindows({
		five_hour: null,
		seven_day: { utilization: 130, resets_at: "not a date" },
	}), [{ key: "weekly", remaining: 0, resetAt: undefined }]);
	assert.deepEqual(anthropic.parseWindows({
		five_hour: { utilization: -1, resets_at: "1970-01-01T00:00:00Z" },
	}), [{ key: "5h", remaining: 100, resetAt: undefined }]);
});

test("OpenCode Go converts rolling, weekly and monthly percent and ISO reset timestamps", () => {
	const rollingReset = "2030-01-02T05:00:00.000Z";
	const weeklyReset = "2030-01-06T00:00:00.000Z";
	const monthlyReset = "2030-02-01T00:00:00.000Z";
	assert.deepEqual(opencodeGo.parseWindows({
		usage: {
			rolling: { status: "ok", percent: 30, resetsAt: rollingReset },
			weekly: { status: "rate-limited", percent: 100, resetsAt: weeklyReset },
			monthly: { status: "ok", percent: 50, resetsAt: monthlyReset },
		},
	}), [
		{ key: "5h", remaining: 70, resetAt: Date.parse(rollingReset) },
		{ key: "weekly", remaining: 0, resetAt: Date.parse(weeklyReset) },
		{ key: "monthly", remaining: 50, resetAt: Date.parse(monthlyReset) },
	]);
});

test("OpenCode Go accepts partial windows, clamps percentages and ignores invalid reset dates", () => {
	assert.deepEqual(opencodeGo.parseWindows({
		usage: {
			rolling: null,
			weekly: { percent: 130, resetsAt: "not a date" },
			monthly: { percent: -5, resetsAt: "1970-01-01T00:00:00Z" },
		},
	}), [
		{ key: "weekly", remaining: 0, resetAt: undefined },
		{ key: "monthly", remaining: 100, resetAt: undefined },
	]);
});

test("all providers reject unrecognized data rather than inventing a quota", () => {
	for (const payload of [null, [], {}, "invalid", { rate_limit: [] }, { usage: [] }, {
		rate_limit: {
			primary_window: { used_percent: "20", limit_window_seconds: 18_000 },
			secondary_window: { used_percent: Number.NaN, limit_window_seconds: 604_800 },
		},
	}, { five_hour: { utilization: "10" }, seven_day: { utilization: Number.POSITIVE_INFINITY } }, {
		usage: {
			rolling: { percent: "30" },
			weekly: { percent: Number.NaN },
			monthly: { percent: Number.POSITIVE_INFINITY },
		},
	}]) {
		assert.throws(() => codex.parseWindows(payload), /format de quota non reconnu/);
		assert.throws(() => anthropic.parseWindows(payload), /format de quota non reconnu/);
		assert.throws(() => opencodeGo.parseWindows(payload), /format de quota non reconnu/);
	}
});

test("Codex requests only its fixed endpoint with the account ID from the OAuth token", () => {
	const accessToken = token({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" } });
	assert.deepEqual(codex.createRequest(accessToken), {
		url: "https://chatgpt.com/backend-api/wham/usage",
		headers: { Authorization: `Bearer ${accessToken}`, "chatgpt-account-id": "test-account" },
	});
	for (const value of ["", "invalid", token({}), token({ "https://api.openai.com/auth": { chatgpt_account_id: "" } })]) {
		assert.equal(codex.createRequest(value), undefined);
	}
});

test("Anthropic requests only its fixed endpoint with OAuth beta headers, without Codex headers", () => {
	assert.deepEqual(anthropic.createRequest("test-oauth-token"), {
		url: "https://api.anthropic.com/api/oauth/usage",
		headers: {
			Authorization: "Bearer test-oauth-token",
			"anthropic-beta": "oauth-2025-04-20",
			Accept: "application/json",
		},
	});
	assert.equal(anthropic.createRequest(""), undefined);
});

test("OpenCode Go requests only its fixed endpoint with Bearer API key, without Codex or Anthropic headers", () => {
	assert.deepEqual(opencodeGo.createRequest("oc_sk_test"), {
		url: "https://opencode.ai/inference/go/v1/usage",
		headers: {
			Authorization: "Bearer oc_sk_test",
			Accept: "application/json",
		},
	});
	assert.equal(opencodeGo.createRequest(""), undefined);
});
