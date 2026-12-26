export interface LineChange {
	kind: 'add' | 'remove' | 'context';
	text: string;
}

const TEXT = /^[\s\S]*$/;

/** whether these bytes look like text worth diffing line by line */
export function isTextual(bytes: Uint8Array): boolean {
	const sample = bytes.subarray(0, 8000);
	for (const byte of sample) {
		// a NUL byte is the cheap and reliable separator between text and a compiled artifact
		if (byte === 0) return false;
	}
	return TEXT.test('');
}

/**
 * A line diff, longest-common-subsequence over lines.
 *
 * Small on purpose. A Worker bundle is usually one minified line, so the value here is in the
 * hand-written sources a caller also ships, and a full Myers implementation would be a dependency for
 * a case this shape does not reward.
 */
export function diffLines(before: string, after: string): LineChange[] {
	const a = before.split('\n');
	const b = after.split('\n');
	const lengths: number[][] = Array.from({ length: a.length + 1 }, () =>
		new Array<number>(b.length + 1).fill(0)
	);
	for (let i = a.length - 1; i >= 0; i -= 1) {
		for (let j = b.length - 1; j >= 0; j -= 1) {
			const row = lengths[i] as number[];
			const next = lengths[i + 1] as number[];
			row[j] =
				a[i] === b[j]
					? (next[j + 1] as number) + 1
					: Math.max(next[j] as number, row[j + 1] as number);
		}
	}

	const out: LineChange[] = [];
	let i = 0;
	let j = 0;
	while (i < a.length && j < b.length) {
		if (a[i] === b[j]) {
			out.push({ kind: 'context', text: a[i] as string });
			i += 1;
			j += 1;
			continue;
		}
		const down = (lengths[i + 1] as number[])[j] as number;
		const right = (lengths[i] as number[])[j + 1] as number;
		if (down >= right) {
			out.push({ kind: 'remove', text: a[i] as string });
			i += 1;
		} else {
			out.push({ kind: 'add', text: b[j] as string });
			j += 1;
		}
	}
	while (i < a.length) {
		out.push({ kind: 'remove', text: a[i] as string });
		i += 1;
	}
	while (j < b.length) {
		out.push({ kind: 'add', text: b[j] as string });
		j += 1;
	}
	return out;
}
