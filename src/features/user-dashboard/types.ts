/**
 * One row of the requestor's list.
 *
 * It mirrors `REQUEST_ROW_SELECT` in `request.router.ts` rather than the Prisma
 * `Request` model - the query sends six columns and an id, and a type promising
 * the other twenty-five would let a cell reach for a field that never arrives.
 */
export interface RequestRow {
	createdAt: Date;
	/** `null` on a draft: a number is issued at submit, not at creation. */
	documentNumber: string | null;
	id: string;
	masterStatus: string;
	priority: string;
	title: string;
	typeOfRequest: string;
}

/** The four counters. Every status is in exactly one, so they add up to the
 *  requestor's total - see `request.mySummary`. */
export interface RequestSummary {
	completed: number;
	inReview: number;
	needsAction: number;
	notApproved: number;
}

/**
 * What the counter tiles put in the URL's `status`.
 *
 * `null` is no filter at all (no tile pressed), and the four others are values
 * `FILTER_OPTIONS` also offers, so a press on a tile and a pick in the dropdown
 * are the same edit to the same piece of state.
 */
export type StatusGroupKey = "COMPLETED" | "NEEDS_ACTION" | "NOT_APPROVED" | "PENDING" | null;
