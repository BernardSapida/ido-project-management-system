import { z } from "zod";

/**
 * The Dept. Head's three outcomes, and the note two of them require.
 *
 * Approve takes no note: it stamps the head's signature and sends the request on
 * to IDO. Reject and Return both take one, because it is what the requestor reads
 * on their request - the reason it stopped, or what to fix.
 */

const requestIdRule = z.string().min(1);

const requiredNoteRule = z.string().trim().min(1, "Note is required");

/* -------------------------------------------------------------------------- */
/* What the procedures parse                                                   */

export const deptHeadApproveSchema = z.object({
	id: requestIdRule,
});

export const deptHeadRejectSchema = z.object({
	id: requestIdRule,
	note: requiredNoteRule,
});

export const deptHeadReturnSchema = z.object({
	id: requestIdRule,
	note: requiredNoteRule,
});

/* -------------------------------------------------------------------------- */
/* What the dialogs bind to                                                    */

export const deptHeadNoteFormSchema = z.object({ note: requiredNoteRule });

export type DeptHeadNoteFormValues = z.infer<typeof deptHeadNoteFormSchema>;
