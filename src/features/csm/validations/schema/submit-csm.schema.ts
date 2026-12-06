import { z } from "zod";

/**
 * What `csm.confirmAnswered` parses: the request, and nothing else.
 *
 * The satisfaction form itself is external - the Client Satisfaction Measurement
 * form the office's printed QR code opens - so this app never sees a rating or a
 * comment. All it records is the requestor saying they have answered it, which
 * is what moves the request from Approved to Completed.
 */
export const confirmCsmSchema = z.object({
	requestId: z.string().min(1, "Request ID is required"),
});

export type ConfirmCsmInput = z.infer<typeof confirmCsmSchema>;
