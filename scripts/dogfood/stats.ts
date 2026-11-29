// Statistics for the dogfood protocol (design 7). Test-only tooling, not shipped in the client.

const Z = 1.96;

function isCount(value: number): boolean {
	return Number.isInteger(value) && value >= 0;
}

/** The 95 percent Wilson score interval for `successes` out of `n` (n of 0 throws RangeError). */
export function wilson(
	successes: number,
	n: number,
): { low: number; high: number } {
	if (!isCount(n) || n === 0) {
		throw new RangeError(`n must be a positive integer, got ${n}`);
	}
	if (!isCount(successes) || successes > n) {
		throw new RangeError(
			`successes must be an integer from 0 to ${n}, got ${successes}`,
		);
	}
	const p = successes / n;
	const z2 = Z * Z;
	const denominator = 1 + z2 / n;
	const centre = (p + z2 / (2 * n)) / denominator;
	const half =
		(Z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denominator;
	return {
		low: successes === 0 ? 0 : Math.max(0, centre - half),
		high: successes === n ? 1 : Math.min(1, centre + half),
	};
}

/**
 * The staged false-alarm rule of design 7, per harness, on the control sessions.
 * n = 20: 0 or 1 pass, 2 or 3 expand to 40, 4 or more revise the rule.
 * n = 40: 0 to 2 pass, 3 or 4 are ambiguous (the owner decides), 5 or more revise.
 */
export function falseAlarmStage(
	alarms: number,
	n: 20 | 40,
): "pass" | "expand" | "revise" | "ambiguous" {
	if (n !== 20 && n !== 40) {
		throw new RangeError(`n must be 20 or 40, got ${String(n)}`);
	}
	if (!isCount(alarms) || alarms > n) {
		throw new RangeError(
			`alarms must be an integer from 0 to ${n}, got ${alarms}`,
		);
	}
	if (n === 20) {
		if (alarms <= 1) return "pass";
		if (alarms <= 3) return "expand";
		return "revise";
	}
	if (alarms <= 2) return "pass";
	if (alarms <= 4) return "ambiguous";
	return "revise";
}
