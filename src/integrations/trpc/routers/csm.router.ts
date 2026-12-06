import { TRPCError, type TRPCRouterRecord } from "@trpc/server";
import { confirmCsmSchema } from "@/features/csm/validations/schema/submit-csm.schema";
import { assertPermission } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { protectedProcedure } from "../init";

/**
 * The last step of a request: the requestor confirms they answered the
 * satisfaction form.
 *
 * ## The form is not in this app
 *
 * The office measures satisfaction with its own Client Satisfaction Measurement
 * form, reached by a printed QR code or a link (`VITE_CSM_FORM_URL`). This app
 * cannot see whether anybody filled it in, so the requestor tells it - and that
 * confirmation is what completes the request. The `Csm` row's `submittedAt` is
 * the record of when they did; `rating` and `comment` are only ever read from
 * rows answered under the old in-app form.
 *
 * ## Ownership is the gate, not role
 *
 * Only the person who filed the request can confirm it. A staff member who filed
 * one of their own owns it and may confirm it; a director confirming somebody
 * else's would be completing a request on behalf of a requestor who was never
 * asked.
 *
 * ## The row is not created here
 *
 * `request.finalDirectorApprove` creates the `Csm` row and sets `CSM_PENDING` in
 * one transaction. This router only completes it.
 */
export const csmRouter = {
	/**
	 * Mark the external form answered, and complete the request.
	 *
	 * Ownership, then the grant, then the stage - the order `comment.create` uses,
	 * so a caller who does not own the request cannot learn from the error whether
	 * they merely lack `SUBMIT_CSM`.
	 *
	 * The `submittedAt: null` condition rides ON the update rather than being read
	 * first, so a double press cannot pass a check twice and write twice: the
	 * second matches zero rows and becomes the CONFLICT, rolling its transaction
	 * back. `masterStatus` moves with `completionStatus` because the status chips
	 * read the former.
	 */
	confirmAnswered: protectedProcedure.input(confirmCsmSchema).mutation(async ({ ctx, input }) => {
		const { requestId } = input;
		const { user } = ctx;

		const request = await prisma.request.findUnique({
			where: { id: requestId },
			select: { completionStatus: true, userId: true },
		});

		// NOT_FOUND for both "no such request" and "not yours".
		if (!request || request.userId !== user.id) {
			throw new TRPCError({ code: "NOT_FOUND", message: "Request not found" });
		}

		await assertPermission(user.id, "SUBMIT_CSM");

		if (request.completionStatus !== "CSM_PENDING") {
			throw new TRPCError({
				code: "FORBIDDEN",
				message: "This request is not waiting for the satisfaction form",
			});
		}

		return await prisma.$transaction(async (tx) => {
			const submittedAt = new Date();

			const claimed = await tx.csm.updateMany({
				where: { requestId, submittedAt: null },
				data: { submittedAt },
			});

			if (claimed.count === 0) {
				// No row at all is a broken record (the approval writes both together);
				// a row already stamped is a second confirmation. Say which.
				const existing = await tx.csm.findUnique({ where: { requestId }, select: { id: true } });

				throw existing
					? new TRPCError({ code: "CONFLICT", message: "This request is already complete" })
					: new TRPCError({ code: "NOT_FOUND", message: "There is no satisfaction record for this request" });
			}

			await tx.request.update({
				where: { id: requestId },
				data: { completionStatus: "COMPLETED", masterStatus: "COMPLETED" },
			});

			return { submittedAt };
		});
	}),
} satisfies TRPCRouterRecord;
