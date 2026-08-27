/**
 * Key-face title formatting. Stream Deck keys are small: long titles shrink to unreadable, so
 * titles are wrapped onto short lines instead.
 */

/** Longest line a key face carries comfortably: every line stays under 9 characters. */
export const MAX_LINE = 8;

/**
 * Wraps at word boundaries so no line reaches 9 characters — "Stash or Pass" becomes
 * "Stash or\nPass". Greedy packing: a word joins the current line only while the result still
 * fits. A single word longer than the limit keeps its own line rather than being split mid-word,
 * since breaking inside a word reads worse than one long line.
 */
export function wrapTitle(text: string): string {
	const words = text.split(" ").filter((w) => w !== "");
	if (words.length === 0) {
		return text;
	}

	const lines: string[] = [];
	let line = "";

	for (const word of words) {
		const candidate = line === "" ? word : `${line} ${word}`;
		if (candidate.length <= MAX_LINE || line === "") {
			line = candidate;
		} else {
			lines.push(line);
			line = word;
		}
	}

	lines.push(line);
	return lines.join("\n");
}

/**
 * Formats a direction arrow followed by a stage label.
 *
 * The arrow shares a line with the label ONLY when the whole thing fits; otherwise it takes a line
 * of its own and the label wraps beneath it. Plain greedy wrapping would not guarantee that — with
 * a two-word label like "Break Open" it would produce "→ Break" / "Open", stranding the arrow
 * against a fragment of the label.
 */
export function stageTitle(arrow: string, label: string): string {
	const oneLine = `${arrow} ${label}`;
	return oneLine.length <= MAX_LINE ? oneLine : `${arrow}\n${wrapTitle(label)}`;
}
