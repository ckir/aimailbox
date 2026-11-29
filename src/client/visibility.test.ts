import { describe, expect, test } from "bun:test";
import { visibleFrom } from "./visibility.ts";

const here = { workspaceDir: "/work/app", remotes: ["github.com/acme/tool"] };

type Note = Parameters<typeof visibleFrom>[0];

function note(overrides: Partial<Note>): Note {
	return {
		status: "pending",
		reason: "not-connected",
		workspaceDir: "/elsewhere",
		remotes: [],
		...overrides,
	};
}

describe("visibleFrom (9.6 rule 4)", () => {
	test("a published or pending note shows from anywhere", () => {
		for (const status of ["published", "pending"] as const) {
			for (const reason of [
				"not-connected",
				"policy",
				"needs-human",
			] as const) {
				expect<unknown>(visibleFrom(note({ status, reason }), here)).toBe(true);
			}
		}
	});

	test("a note kept local for context shows only from its own workspace", () => {
		const context = { status: "local-only", reason: "context" } as const;
		expect<unknown>(
			visibleFrom(note({ ...context, workspaceDir: "/work/app" }), here),
		).toBe(true);
		expect<unknown>(visibleFrom(note(context), here)).toBe(false);
		// a shared remote does not make it show
		expect<unknown>(
			visibleFrom(
				note({ ...context, remotes: ["github.com/acme/tool"] }),
				here,
			),
		).toBe(false);
	});

	test("a note kept local by a veto shows from its workspace or one sharing a remote", () => {
		const veto = { status: "local-only", reason: "veto" } as const;
		expect<unknown>(
			visibleFrom(note({ ...veto, workspaceDir: "/work/app" }), here),
		).toBe(true);
		expect<unknown>(
			visibleFrom(note({ ...veto, remotes: ["github.com/acme/tool"] }), here),
		).toBe(true);
		expect<unknown>(
			visibleFrom(note({ ...veto, remotes: ["github.com/acme/other"] }), here),
		).toBe(false);
		expect<unknown>(visibleFrom(note(veto), here)).toBe(false);
	});

	test("a local-only note for any other reason is not shown (fail closed)", () => {
		for (const reason of ["not-connected", "policy", "needs-human"] as const) {
			expect<unknown>(
				visibleFrom(
					note({
						status: "local-only",
						reason,
						workspaceDir: "/work/app",
						remotes: ["github.com/acme/tool"],
					}),
					here,
				),
			).toBe(false);
		}
	});
});
