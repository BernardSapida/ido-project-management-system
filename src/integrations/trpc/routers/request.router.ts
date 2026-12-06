import { randomUUID } from "node:crypto";
import { TRPCError, type TRPCRouterRecord } from "@trpc/server";
import { z } from "zod";
import {
	budgetApproveSchema,
	budgetRejectSchema,
} from "@/features/budget-review/validations/schema/budget-approver.schema";
import {
	deptHeadApproveSchema,
	deptHeadRejectSchema,
	deptHeadReturnSchema,
} from "@/features/dept-head-review/validations/schema/dept-head-approver.schema";
import {
	directorApproveSchema,
	directorRejectSchema,
} from "@/features/director-review/validations/schema/director-approver.schema";
import {
	finalDirectorApproveSchema,
	finalDirectorRejectSchema,
} from "@/features/final-director-approval/validations/schema/final-director-approver.schema";
import {
	idoFinalApproveSchema,
	idoFinalRejectSchema,
} from "@/features/ido-final-review/validations/schema/ido-final-approver.schema";
import {
	idoDeferSchema,
	idoRecommendSchema,
	idoRejectSchema,
	idoReturnSchema,
	optionalText,
} from "@/features/ido-review/validations/schema/ido-approver.schema";
import {
	createRequestSchema,
	saveDraftRequestSchema,
	submitRequestSchema,
} from "@/features/request-form/validations/schema/request.schema";
import type { RequestPdfData, SignaturesBase64 } from "@/features/request-pdf/types/request-pdf.types";
import { assertPermission, hasPermission } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { assertCanReadRequest } from "@/lib/request-access";
import { readUploadedObject } from "@/lib/s3.server";
import {
	BUDGET_ACTIONABLE_DIRECTOR_STATUS,
	DEPT_HEAD_SKIPPED_STATUS,
	deptHeadStatusMap,
	directorReviewStatusMap,
	finalDirectorStatusMap,
	idoFinalStatusMap,
	isDeptHeadActionableStatus,
	isDirectorApprovableStatus,
	isDirectorRejectableStatus,
	isEditableStatus,
	isFinalDirectorActionableStatus,
	isIdoActionableStatus,
	isIdoFinalActionableStatus,
	masterStatusMap,
	NEEDS_ACTION_STATUSES,
	NOT_APPROVED_STATUSES,
	PENDING_STATUSES,
	STATUS_GROUPS,
} from "@/lib/status-maps/request-status";
import { storageKeyOf } from "@/lib/upload-urls";
import { Prisma } from "../../../../prisma/generated/client.ts";
import type { RequestWhereInput } from "../../../../prisma/generated/models.ts";
import { protectedProcedure, roleProcedure } from "../init";

/**
 * Issue the next document number for the current year, as `YYYY-NNNN`.
 *
 * One statement, never a read-then-write: two people submitting in the same
 * second must come out with two different numbers, and a `findUnique` followed
 * by an `update` gives them the same one. It also covers the year rollover for
 * free - January's first submit creates that year's row.
 *
 * ## Why it reads `requests` instead of trusting the counter
 *
 * `document_sequences` is a cache of "highest number issued", and nothing in the
 * database enforces that. A restored dump, an imported backlog or a hand-seeded
 * demo set writes `documentNumber`s without touching the counter, and the
 * counter is then BEHIND the numbers already on paper. Trusting it hands the
 * next requestor a number some 2026 request is already filed under, `submit`
 * dies on the unique index, and it dies again on every retry - the request is
 * permanently unsubmittable, and no amount of pressing the button fixes it.
 *
 * So the floor is the highest number actually recorded for the year, and the
 * counter can only ever move above it. That makes the drift self-healing: the
 * first submit after an import corrects the counter instead of failing. The
 * `CASE` is what makes the `::int` safe - it is evaluated per row only when the
 * regex matched, so a `documentNumber` in some other shape is skipped rather
 * than aborting the statement.
 *
 * `id` and the timestamps are supplied by hand because raw SQL does not go
 * through Prisma's `@default(cuid())` / `@updatedAt`, and the whole point of
 * this being raw is that `GREATEST` inside `ON CONFLICT` has no Prisma
 * equivalent - the read and the increment have to stay one atomic statement.
 *
 * Exported as a plain helper as well as a procedure, because `request.submit`
 * calls it inline rather than over the wire.
 */
export async function generateDocumentNumber(): Promise<string> {
	const year = new Date().getFullYear();
	const pattern = `^${year}-[0-9]+$`;

	const [issued] = await prisma.$queryRaw<{ lastSequence: number }[]>`
		WITH issued AS (
			SELECT COALESCE(
			         MAX(CASE WHEN "documentNumber" ~ ${pattern}
			                  THEN split_part("documentNumber", '-', 2)::int END),
			         0) AS high
			  FROM requests
		)
		INSERT INTO document_sequences (id, year, "lastSequence", "createdAt", "updatedAt")
		SELECT ${randomUUID()}, ${year}, issued.high + 1, NOW(), NOW() FROM issued
		    ON CONFLICT (year) DO UPDATE
		   SET "lastSequence" = GREATEST(document_sequences."lastSequence",
		                                 (SELECT high FROM issued)) + 1,
		       "updatedAt" = NOW()
		 RETURNING "lastSequence";
	`;

	if (!issued) {
		throw new TRPCError({
			code: "INTERNAL_SERVER_ERROR",
			message: "Could not issue a document number. Please try again.",
		});
	}

	const padded = String(issued.lastSequence).padStart(4, "0");
	return `${year}-${padded}`;
}

/**
 * What a row in the requestor's list actually needs.
 *
 * Explicit rather than the whole model: a `Request` carries four signature URLs,
 * an attachments blob and six per-stage status columns, none of which a six-column
 * table renders. Sending them anyway puts a reviewer's signature URL into the
 * payload of a page that has no business holding one.
 */
const REQUEST_ROW_SELECT = {
	createdAt: true,
	documentNumber: true,
	id: true,
	masterStatus: true,
	priority: true,
	title: true,
	typeOfRequest: true,
} as const;

/**
 * What one request's own page needs.
 *
 * Explicit for the reason `REQUEST_ROW_SELECT` is, and narrower than the model
 * in one direction that matters: the eight reviewer signature columns are NOT
 * here. They are stamped onto the printed form (spec 016) and belong to whatever
 * renders it; a detail page that never draws a signature has no reason to hold
 * four reviewers' signature URLs in a payload the browser keeps.
 *
 * `userId` IS here, and it is not decoration - the page decides whether to offer
 * Edit, Submit and the CSM banner by comparing it to the session, and a staff
 * reader must get none of them.
 */
const REQUEST_DETAIL_SELECT = {
	approverNote: true,
	attachments: true,
	completionStatus: true,
	createdAt: true,
	// The department the request was filed under, and where it stands with the
	// Dept. Head. Neither is a secret from the requestor: the stepper draws the
	// Dept. Head step from them.
	department: true,
	deptHeadStatus: true,
	details: true,
	documentNumber: true,
	finalTitle: true,
	id: true,
	idoEvaluationStatus: true,
	justification: true,
	masterStatus: true,
	position: true,
	priority: true,
	processor: true,
	// The IDO's own two columns, and they belong to the DETAIL payload rather than
	// to a review-only query: the requestor's page prints the reference beside the
	// document number once one is issued, and the review page (spec 010) has to
	// show a reviewer what an earlier reviewer already decided.
	reference: true,
	requestedBy: true,
	title: true,
	typeOfRequest: true,
	updatedAt: true,
	userId: true,
	workScope: true,
} as const;

const myListInputSchema = z.object({
	masterStatus: z.string().optional(),
	page: z.number().int().min(1).default(1),
	// Capped, not merely defaulted. Without the max a caller asks for 100000 and
	// turns a paginated endpoint into a full table scan it will happily serve.
	pageSize: z.number().int().min(1).max(100).default(10),
	search: z.string().optional(),
	// An enum of one rather than a string: `sortBy` becomes an ORDER BY column
	// name, and the only safe way to accept one from a client is a fixed list.
	sortBy: z.enum(["createdAt"]).optional(),
	sortDir: z.enum(["asc", "desc"]).optional(),
});

/**
 * The row as the two write procedures need to see it before they touch it.
 *
 * Read in one query and checked in one place, because the order of the checks is
 * the security: ownership is asserted before the status is reported, so a caller
 * probing another person's request cannot learn from the error message whether
 * it exists, let alone what stage it has reached.
 */
async function loadOwnEditableRequest(id: string, userId: string, verb: "edited" | "submitted") {
	const existing = await prisma.request.findUnique({
		where: { id },
		select: { documentNumber: true, masterStatus: true, userId: true },
	});

	if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "Request not found" });

	// FORBIDDEN rather than NOT_FOUND, deliberately: the row exists, and the two
	// answers are indistinguishable to an honest caller who mistyped an id.
	if (existing.userId !== userId) throw new TRPCError({ code: "FORBIDDEN", message: "Access denied" });

	if (!isEditableStatus(existing.masterStatus)) {
		// The status is NAMED, not merely refused. This error is what an edit page
		// left open on a request somebody else has since acted on gets back (spec
		// 007), and it is shown there as a banner - "cannot be edited in its
		// current status" leaves the requestor with no idea what happened, while
		// "(IDO Review)" tells them who has it now. `masterStatusMap` is the same
		// label the chip shows, so the banner and the page agree.
		const label = masterStatusMap[existing.masterStatus]?.label ?? existing.masterStatus;

		throw new TRPCError({
			code: "FORBIDDEN",
			message: `Request cannot be ${verb} in its current status (${label})`,
		});
	}

	return existing;
}

/* -------------------------------------------------------------------------- */
/* The staff queue - spec 009                                                  */

/**
 * The first IDO stage, which BOTH IDO desks answer for.
 *
 * Named once and spread into the two roles below rather than written twice: the
 * chairperson's queue is the officer's queue plus the final-review stage, and
 * two copies of the first half is how a status added to one desk quietly goes
 * missing from the other.
 */
const IDO_FIRST_STAGE_SCOPE: RequestWhereInput[] = [
	{ masterStatus: "SUBMITTED" },
	// Still with the Dept. Head, but IDO may act first and close that step.
	{ masterStatus: "UNDER_DEPT_HEAD_REVIEW" },
	{
		idoEvaluationStatus: {
			in: ["UNDER_IDO_REVIEW", "RECOMMENDED_BY_IDO", "RETURNED_TO_REQUESTOR", "REJECTED_BY_IDO", "FOR_NEXT_YEAR_PPMP"],
		},
	},
];

/**
 * Every request a desk has a stake in - what it can act on now, PLUS what it has
 * already finished with.
 *
 * ## One OR, never two queries
 *
 * The chairperson and the director each appear at two stages, and a request can
 * legitimately match both clauses at once - a director's request sitting at
 * IDO-final still carries `directorReviewStatus: DIRECTOR_APPROVED`. Unioning
 * two queries would list it twice and count it twice; a single `OR` inside one
 * `where` is what makes the row appear once.
 *
 * ## History stays in scope
 *
 * `budgetOfficerSignedAt: { not: null }` is not decoration. A budget officer's
 * approved request moves on to the director the moment they sign it, and without
 * that clause their own signed work vanishes from their screen the instant they
 * finish it - which is the point at which they most want to look at it again.
 *
 * The destination pages this scope feeds must therefore render READ-ONLY for a
 * request the role has already handled rather than refusing it. That refusal is
 * exactly what IRMS-old logged as "Request is not available for IDO review".
 */
const STAFF_QUEUE_SCOPE = {
	/*
	 * One Dept. Head for every department, so the scope is every request that
	 * went through the Dept. Head stage at all - waiting, or already decided.
	 */
	DEPT_HEAD: [{ deptHeadStatus: { not: null } }],
	BUDGET_OFFICER: [
		{ directorReviewStatus: { in: ["UNDER_BUDGET_OFFICER_REVIEW", "BUDGET_OFFICER_REJECTED"] } },
		{ budgetOfficerSignedAt: { not: null } },
	],
	DIRECTOR: [
		{
			directorReviewStatus: {
				/*
				 * `UNDER_BUDGET_OFFICER_REVIEW` is in the DIRECTOR scope and it is not a
				 * widening. `DIRECTOR_APPROVABLE_STATUSES` accepts it - the documented
				 * two-path rule, budget-then-director or director alone - and without
				 * this clause that second path exists only for a director who was handed
				 * the URL. The symptom is exactly what it reads like on screen: a request
				 * whose header says Director Review, absent from the director's own queue.
				 *
				 * Spec 009's scope description predates spec 012 and omits it. 012 wins:
				 * a queue that hides what its own procedure permits is the narrower of
				 * the two mistakes to make.
				 */
				in: ["UNDER_BUDGET_OFFICER_REVIEW", "UNDER_DIRECTOR_REVIEW", "DIRECTOR_APPROVED", "DIRECTOR_REJECTED"],
			},
		},
		{ finalDirectorStatus: { in: ["UNDER_FINAL_DIRECTOR_APPROVAL", "APPROVED", "FINAL_REJECTED"] } },
	],
	IDO_CHAIRPERSON: [
		...IDO_FIRST_STAGE_SCOPE,
		{ idoFinalStatus: { in: ["UNDER_IDO_FINAL_REVIEW", "IDO_FINAL_APPROVED", "IDO_FINAL_REJECTED"] } },
	],
	IDO_OFFICER: IDO_FIRST_STAGE_SCOPE,
} satisfies Record<string, RequestWhereInput[]>;

/**
 * The four desks. The `roleProcedure` on both queue procedures is built from
 * these keys, so the gate and the scope map cannot name different sets of roles.
 */
type StaffRole = keyof typeof STAFF_QUEUE_SCOPE;

const STAFF_QUEUE_ROLES = Object.keys(STAFF_QUEUE_SCOPE) as StaffRole[];

/** The stage columns a "waiting" rule may be written against. */
type StageColumn =
	| "deptHeadStatus"
	| "directorReviewStatus"
	| "finalDirectorStatus"
	| "idoFinalStatus"
	| "masterStatus";

/**
 * One "waiting" rule, as a column and the values on it, rather than as a ready
 * `RequestWhereInput`.
 *
 * The extra indirection buys the NULL-safe negation below: a prebuilt `where`
 * can only be negated by wrapping it in `NOT`, and that is exactly the thing
 * that mis-counts a nullable column. Declared this way, the positive and the
 * negative clause are both DERIVED, and cannot drift apart.
 */
interface StageClause {
	column: StageColumn;
	values: readonly string[];
}

/**
 * The three stage columns declared `String?` in `prisma/models/request.prisma`,
 * as opposed to `masterStatus`, which is `String @default("DRAFT")`.
 *
 * It is read by `handledWhere` and it has to match the schema: an `IS NULL`
 * branch on `masterStatus` is not merely redundant, Prisma REFUSES it at
 * runtime ("Argument `masterStatus` is missing"), and the computed key in that
 * builder means the compiler will not tell you first.
 */
const NULLABLE_STAGE_COLUMNS: ReadonlySet<StageColumn> = new Set<StageColumn>([
	"deptHeadStatus",
	"directorReviewStatus",
	"finalDirectorStatus",
	"idoFinalStatus",
]);

/**
 * The subset of the scope this desk can act on RIGHT NOW - the "Waiting on you"
 * tile, and the `stage=waiting` filter behind it.
 *
 * "Handled" is deliberately defined as the scope MINUS this rather than as a
 * third list. Written out separately the two would eventually stop partitioning
 * the queue, and the visible failure - a request in neither tile, or counted in
 * both - is a staff member's counters disagreeing with their own table.
 */
const STAFF_WAITING_SCOPE = {
	DEPT_HEAD: [{ column: "deptHeadStatus", values: ["UNDER_DEPT_HEAD_REVIEW"] }],
	BUDGET_OFFICER: [{ column: "directorReviewStatus", values: ["UNDER_BUDGET_OFFICER_REVIEW"] }],
	DIRECTOR: [
		/*
		 * Both approver sub-stages, because "can act RIGHT NOW" is decided by
		 * `DIRECTOR_APPROVABLE_STATUSES` and that accepts both. Filing an
		 * approvable request under "Handled" instead would tell the director they
		 * had already dealt with something they have never seen.
		 */
		{ column: "directorReviewStatus", values: ["UNDER_BUDGET_OFFICER_REVIEW", "UNDER_DIRECTOR_REVIEW"] },
		{ column: "finalDirectorStatus", values: ["UNDER_FINAL_DIRECTOR_APPROVAL"] },
	],
	IDO_CHAIRPERSON: [
		{ column: "masterStatus", values: ["SUBMITTED", "UNDER_IDO_REVIEW", "UNDER_DEPT_HEAD_REVIEW"] },
		{ column: "idoFinalStatus", values: ["UNDER_IDO_FINAL_REVIEW"] },
	],
	IDO_OFFICER: [{ column: "masterStatus", values: ["SUBMITTED", "UNDER_IDO_REVIEW", "UNDER_DEPT_HEAD_REVIEW"] }],
} satisfies Record<StaffRole, StageClause[]>;

/** The rows this desk can act on now. */
function waitingWhere(role: StaffRole): RequestWhereInput {
	return { OR: STAFF_WAITING_SCOPE[role].map(({ column, values }) => ({ [column]: { in: values } })) };
}

/**
 * Its complement, and the NULL is the whole reason this is a function rather
 * than `{ NOT: waiting }`.
 *
 * Three of the four stage columns are nullable, and in SQL `NOT (col IN (…))` is
 * NULL - not TRUE - when `col` is NULL, so a wrapped `NOT` silently drops every
 * request that has not reached that stage yet. The symptom is arithmetic on
 * screen: a director reading "5 in your queue" above a table of 8 rows, because
 * the three requests with no `finalDirectorStatus` counted in neither tile.
 *
 * De Morgan by hand, with the NULL branch spelled out: NOT (a OR b) is
 * (NOT a) AND (NOT b), and "NOT a" for a nullable column is "null OR not in".
 * Derived from the same declaration the waiting clause is, because two lists
 * that are meant to partition a queue and are written out separately will not.
 */
function handledWhere(role: StaffRole): RequestWhereInput {
	return {
		AND: STAFF_WAITING_SCOPE[role].map(({ column, values }): RequestWhereInput => {
			const notIn: RequestWhereInput = { [column]: { notIn: values } };

			// A NOT NULL column needs no null branch, and Prisma rejects one.
			return NULLABLE_STAGE_COLUMNS.has(column) ? { OR: [{ [column]: null }, notIn] } : notIn;
		}),
	};
}

/**
 * Narrows `ctx.user.role` to the four keys above.
 *
 * `roleProcedure` is the GATE and has already thrown for anybody else; this is
 * the type system catching up with it, and the throw at each call site is
 * unreachable by design. Indexing the map with an unnarrowed `Role` instead
 * would need a cast, and a cast is what turns a seventh role added to the enum
 * from a compile error into an `undefined` scope - which is a `where` of
 * `{ OR: undefined }`, i.e. every request in the system.
 */
function isStaffRole(role: string): role is StaffRole {
	return role in STAFF_QUEUE_SCOPE;
}

/**
 * Thrown where `isStaffRole` fails. The same message `roleProcedure` uses,
 * because it is the same refusal arriving one layer later.
 */
function notStaffError() {
	return new TRPCError({ code: "FORBIDDEN", message: "Insufficient permissions" });
}

/**
 * What a row in the staff queue needs.
 *
 * The six visible columns, plus `idoFinalStatus` and `finalDirectorStatus` -
 * which are never rendered. They are what `resolveReviewRoute` reads to decide
 * WHERE a row click goes, and dropping them from the payload silently sends
 * every chairperson to the first-stage review page.
 */
const STAFF_ROW_SELECT = {
	createdAt: true,
	documentNumber: true,
	finalDirectorStatus: true,
	id: true,
	idoFinalStatus: true,
	masterStatus: true,
	priority: true,
	title: true,
	typeOfRequest: true,
} as const;

const staffListInputSchema = z.object({
	page: z.number().int().min(1).default(1),
	pageSize: z.number().int().min(1).max(100).default(10),
	priority: z.string().optional(),
	search: z.string().optional(),
	/**
	 * Which half of the queue: what is waiting on this desk, or what it has
	 * finished with. Absent is both - the whole role scope.
	 */
	stage: z.enum(["handled", "waiting"]).optional(),
	status: z.string().optional(),
});

type StaffListInput = z.infer<typeof staffListInputSchema>;

/**
 * The role scope, ANDed with whatever the caller asked for.
 *
 * The AND is the security. Every filter is pushed as an ADDITIONAL condition
 * beside the role clause, never in place of it, so a `status=DRAFT` from a budget
 * officer narrows their queue to nothing rather than reaching a draft that never
 * left the requestor's desk. Building `where` as `{ ...roleScope, ...filters }` -
 * the shape this reads as if you skim it - would let a `masterStatus` key in the
 * filters overwrite the one in the scope, and that is the whole leak.
 */
function staffQueueWhere(role: StaffRole, input: Omit<StaffListInput, "page" | "pageSize">): RequestWhereInput {
	const search = input.search?.trim();
	const conditions: RequestWhereInput[] = [{ OR: STAFF_QUEUE_SCOPE[role] }];

	if (input.stage === "waiting") conditions.push(waitingWhere(role));
	if (input.stage === "handled") conditions.push(handledWhere(role));
	if (input.status) conditions.push({ masterStatus: input.status });
	if (input.priority) conditions.push({ priority: input.priority });

	if (search) {
		conditions.push({
			OR: [
				{ title: { contains: search, mode: "insensitive" } },
				// Insensitive on a numeric-looking column for the reason `myList` gives:
				// `YYYY-NNNN` is one letter suffix away from needing it.
				{ documentNumber: { contains: search, mode: "insensitive" } },
			],
		});
	}

	return { AND: conditions };
}

/* -------------------------------------------------------------------------- */
/* The IDO first review - spec 010                                             */

/**
 * The two desks that answer for the FIRST IDO stage.
 *
 * Named once and spread into all four `roleProcedure` calls below AND read by
 * `getById` to decide `canReview`, so the gate and the flag the browser draws
 * its buttons from cannot name different sets of roles. The chairperson is here
 * because they may do an ordinary officer's review; the reverse is not true, and
 * the final review (spec 013) is a separate list.
 */
const IDO_REVIEW_ROLES = ["IDO_OFFICER", "IDO_CHAIRPERSON"] as const;

function isIdoReviewRole(role: string): boolean {
	return (IDO_REVIEW_ROLES as readonly string[]).includes(role);
}

/**
 * The reviewer's name as it is stamped onto the request and printed on the form.
 *
 * From `firstname`/`lastname` rather than from `name`, for the reason `create`
 * gives: those two are the fields the printed form is laid out for, and `name` is
 * a display string the user can put anything into. The fallback exists only for
 * an account that predates the profile fields - a blank processor reads as "not
 * yet assigned" on the requestor's side rail, which would be a lie about a
 * request that has been recommended.
 */
function reviewerName(user: { firstname?: string | null; lastname?: string | null; name?: string | null }): string {
	const composed = `${user.firstname ?? ""} ${user.lastname ?? ""}`.trim();

	return composed || (user.name ?? "IDO");
}

/**
 * The three checks every one of the four IDO actions shares, in the order the
 * spec's guard list names them: grant, existence, stage.
 *
 * ## Why the grant comes first here, and last in `comment.create`
 *
 * The comment router checks access before the grant so a caller who cannot read
 * a request cannot learn from the error that there is a request to read. That
 * concern does not exist on this path: `roleProcedure` has already established
 * the caller is an IDO desk, and both IDO roles are in `REQUEST_READER_ROLES` -
 * they may read every request in the system. So the order carries no information
 * and the cheaper check runs first.
 *
 * ## Why the status is NAMED in the refusal
 *
 * This error is what a review page left open on a request a colleague has since
 * acted on gets back, and "not at the IDO review stage" leaves the officer with
 * no idea what happened. `masterStatusMap` is the same label the chip shows, so
 * the message and the page agree about where the request went.
 *
 * `requestStartAt` is selected because `recommend` needs it and the other three
 * do not care - one query rather than a second read on the one path that does.
 */
async function loadIdoActionableRequest(id: string, userId: string) {
	await assertPermission(userId, "REVIEW_REQUEST");

	const existing = await prisma.request.findUnique({
		where: { id },
		select: { masterStatus: true, requestStartAt: true },
	});

	if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "Request not found" });

	if (!isIdoActionableStatus(existing.masterStatus)) {
		const label = masterStatusMap[existing.masterStatus]?.label ?? existing.masterStatus;

		throw new TRPCError({
			code: "FORBIDDEN",
			message: `This request is not at the IDO review stage (${label})`,
		});
	}

	return existing;
}

/**
 * The three outcomes that are one status pair plus one audit entry.
 *
 * A map rather than three near-identical procedure bodies, because the ONLY
 * thing that differs between returning, rejecting and deferring is which three
 * strings get written - and three copies of the transaction is how one of them
 * ends up writing the audit log outside it. Note that `masterStatus` and
 * `idoEvaluationStatus` are separate keys rather than one: a return sets
 * `RETURNED` on the first and `RETURNED_TO_REQUESTOR` on the second, and the
 * other two happen to agree.
 *
 * `toStatus` is the master status, deliberately. IRMS-old wrote `DRAFT` here on a
 * return, which made the timeline read "Submitted -> Draft" for a request whose
 * status is Returned by IDO - the audit log disagreeing with the row it describes.
 */
const IDO_OUTCOMES = {
	defer: {
		action: "DEFERRED_TO_NEXT_YEAR_PPMP",
		idoEvaluationStatus: "FOR_NEXT_YEAR_PPMP",
		masterStatus: "FOR_NEXT_YEAR_PPMP",
	},
	reject: {
		action: "REJECTED_BY_IDO",
		idoEvaluationStatus: "REJECTED_BY_IDO",
		masterStatus: "REJECTED_BY_IDO",
	},
	return: {
		action: "RETURNED_TO_REQUESTOR",
		idoEvaluationStatus: "RETURNED_TO_REQUESTOR",
		masterStatus: "RETURNED",
	},
} as const;

/**
 * Write one of the three outcomes, and its audit entry, in one transaction.
 *
 * One transaction and not two writes: the audit log is the only history this app
 * has, and a request that changed status with no entry saying who changed it is
 * a record nobody can account for. The reverse - an entry for a status change
 * that never committed - is worse, because the timeline then reports a decision
 * that was never taken.
 */
/**
 * IDO acting on a request the Dept. Head has not decided yet closes that step,
 * as the Director approving past an open budget review closes the budget step.
 * The head's box on the printed form stays unsigned.
 */
function closeDeptHeadStep(fromStatus: string) {
	return fromStatus === "UNDER_DEPT_HEAD_REVIEW" ? { deptHeadStatus: DEPT_HEAD_SKIPPED_STATUS } : {};
}

/**
 * Which audit entries feed which note cell on the printed form. Approvals at
 * the two final desks take no note of their own (the IDO Chairperson's entry
 * records a title rename, which is not a note to the requestor), so only their
 * rejections are listed.
 */
const PDF_NOTE_ACTIONS = {
	finalDirectorNote: ["FINAL_DIRECTOR_REJECTED"],
	idoActionNote: ["IDO_FINAL_REJECTED"],
	idoReason: ["RECOMMENDED_BY_IDO", "RETURNED_TO_REQUESTOR", "REJECTED_BY_IDO", "DEFERRED_TO_NEXT_YEAR_PPMP"],
} as const;

async function applyIdoOutcome(
	outcome: keyof typeof IDO_OUTCOMES,
	{ actorId, fromStatus, id, note }: { actorId: string; fromStatus: string; id: string; note?: string },
) {
	const { action, idoEvaluationStatus, masterStatus } = IDO_OUTCOMES[outcome];

	return await prisma.$transaction(async (tx) => {
		const request = await tx.request.update({
			// `masterStatus` in the where: if the Dept. Head acted between the
			// guard's read and this write, the update finds nothing and fails
			// rather than overwriting their decision.
			where: { id, masterStatus: fromStatus },
			data: { idoEvaluationStatus, masterStatus, ...closeDeptHeadStep(fromStatus) },
			select: { id: true, idoEvaluationStatus: true },
		});

		await tx.auditLog.create({
			data: { action, actorId, fromStatus, note: note ?? null, requestId: id, toStatus: masterStatus },
		});

		return request;
	});
}

/* -------------------------------------------------------------------------- */
/* The budget officer review - spec 011                                        */

/**
 * The conditional stage's guard, shared by both of its actions.
 *
 * ## Why it reads `directorReviewStatus` and never `masterStatus`
 *
 * `masterStatus` is `UNDER_DIRECTOR_REVIEW` for the budget desk AND for the
 * director's own desk - the requestor is told "the approvers have it" and
 * nothing finer, which is the whole reason `recommend` sets it once and this
 * stage leaves it alone. Guarding on it would therefore make the two stages
 * indistinguishable, and the concrete failure is not theoretical: a budget
 * officer would still be able to stamp a signature onto a request the Campus
 * Director had already approved and moved on.
 *
 * ## Why exactly one status, when the director's guard takes two
 *
 * The two-approver race is intended. `approveByDirector` (spec 012) accepts
 * `UNDER_BUDGET_OFFICER_REVIEW` OR `UNDER_DIRECTOR_REVIEW`, so the director can
 * approve past an open budget stage; this accepts only the first, so once the
 * director has acted the budget desk cannot. The asymmetry IS the rule - see
 * `BUDGET_ACTIONABLE_DIRECTOR_STATUS`.
 *
 * ## The grant, and why it is checked here rather than by the role
 *
 * `roleProcedure("BUDGET_OFFICER")` says what the caller IS. `APPROVE_BUDGET` is
 * a per-user grant an admin can revoke without touching the role, so the role
 * alone is not the answer - see `ROLE_DEFAULT_PERMISSIONS`. Checked first, for
 * the reason `loadIdoActionableRequest` gives: `roleProcedure` has already
 * established this is a budget desk and every budget desk may read every
 * request, so the order leaks nothing and the cheaper check runs first.
 *
 * The refusal NAMES the stage, because this error is what a page left open on a
 * request the director has since approved gets back, and "not at the budget
 * review stage" leaves the officer with no idea where it went.
 */
async function loadBudgetActionableRequest(id: string, userId: string) {
	await assertPermission(userId, "APPROVE_BUDGET");

	const existing = await prisma.request.findUnique({
		where: { id },
		select: { directorReviewStatus: true, masterStatus: true },
	});

	if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "Request not found" });

	if (existing.directorReviewStatus !== BUDGET_ACTIONABLE_DIRECTOR_STATUS) {
		const label = existing.directorReviewStatus
			? (directorReviewStatusMap[existing.directorReviewStatus]?.label ?? existing.directorReviewStatus)
			: (masterStatusMap[existing.masterStatus]?.label ?? existing.masterStatus);

		throw new TRPCError({
			code: "FORBIDDEN",
			message: `This request is not at the budget review stage (${label})`,
		});
	}

	return existing;
}

/* -------------------------------------------------------------------------- */
/* The Dept. Head - first stage for a request filed with a department          */

/**
 * The Dept. Head's stage guard, shared by all three of their actions.
 *
 * Reads `deptHeadStatus`, never `masterStatus`, for the reason the other desks
 * read their own columns: it is the column only this stage writes. The grant is
 * checked first - the role gate has already established this is a Dept. Head,
 * and a Dept. Head may read every request in their scope, so the order leaks
 * nothing. The refusal names the stage, because it is what a page left open on a
 * request that has since moved gets back.
 */
async function loadDeptHeadActionableRequest(id: string, userId: string) {
	await assertPermission(userId, "APPROVE_DEPT_HEAD");

	const existing = await prisma.request.findUnique({
		where: { id },
		select: { deptHeadStatus: true, masterStatus: true },
	});

	if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "Request not found" });

	if (!isDeptHeadActionableStatus(existing.deptHeadStatus)) {
		const label = existing.deptHeadStatus
			? (deptHeadStatusMap[existing.deptHeadStatus]?.label ?? existing.deptHeadStatus)
			: (masterStatusMap[existing.masterStatus]?.label ?? existing.masterStatus);

		throw new TRPCError({
			code: "FORBIDDEN",
			message: `This request is not at the Dept. Head stage (${label})`,
		});
	}

	return existing;
}

/* -------------------------------------------------------------------------- */
/* The director's FIRST approval - spec 012                                    */

/**
 * The director's stage guard, and the one place its asymmetry is written down.
 *
 * ## Two stages for approving, one for rejecting
 *
 * `mode` is not a convenience. Approving accepts `UNDER_BUDGET_OFFICER_REVIEW`
 * as well as `UNDER_DIRECTOR_REVIEW`, because the Campus Director may approve
 * past an open budget stage and end it - that is the documented two-scenario
 * routing. Rejecting accepts only `UNDER_DIRECTOR_REVIEW`, so a request cannot
 * be killed at a stage it has not reached: while the budget desk still holds
 * it, the director has not been asked the question yet.
 *
 * The two predicates live in `request-status.ts` beside
 * `BUDGET_ACTIONABLE_DIRECTOR_STATUS`, because the three constants only make
 * sense together - and unifying any two of them breaks the intended race in the
 * direction nothing on screen reports. This function takes a `mode` rather than
 * a status list so a third caller cannot invent a fourth rule.
 *
 * ## Why it reads `directorReviewStatus` and never `masterStatus`
 *
 * `masterStatus` is `UNDER_DIRECTOR_REVIEW` for the budget desk AND for this
 * one, so it cannot tell the two sub-stages apart. Guarding on it would let a
 * director reject a request the budget officer is still holding, which is the
 * exact case the asymmetry above exists to refuse.
 *
 * ## The grant, and the order
 *
 * `roleProcedure("DIRECTOR")` says what the caller IS; `APPROVE_DIRECTOR` is a
 * per-user grant an admin can revoke without touching the role. Checked first
 * for the reason `loadIdoActionableRequest` gives: the role gate has already
 * established this is a director and every director may read every request, so
 * the order leaks nothing and the cheaper check runs first.
 *
 * The refusal NAMES the stage. This error is what a page left open on a request
 * a colleague has since moved gets back, and "not at the director review stage"
 * alone leaves the director with no idea where it went.
 */
async function loadDirectorActionableRequest(id: string, userId: string, mode: "approve" | "reject") {
	await assertPermission(userId, "APPROVE_DIRECTOR");

	const existing = await prisma.request.findUnique({
		where: { id },
		select: { directorReviewStatus: true, masterStatus: true },
	});

	if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "Request not found" });

	const isActionable =
		mode === "approve"
			? isDirectorApprovableStatus(existing.directorReviewStatus)
			: isDirectorRejectableStatus(existing.directorReviewStatus);

	if (!isActionable) {
		const label = existing.directorReviewStatus
			? (directorReviewStatusMap[existing.directorReviewStatus]?.label ?? existing.directorReviewStatus)
			: (masterStatusMap[existing.masterStatus]?.label ?? existing.masterStatus);

		throw new TRPCError({
			code: "FORBIDDEN",
			message: `This request is not at the director review stage (${label})`,
		});
	}

	return existing;
}

/* -------------------------------------------------------------------------- */
/* The IDO chairperson's FINAL review - spec 013                               */

/**
 * The final IDO stage's guard, shared by both of its actions.
 *
 * ## The role gate is somewhere else, and that is the point
 *
 * This function checks `REVIEW_REQUEST`, which BOTH IDO desks hold - an officer
 * who can do the first review holds exactly the same grant. What closes this
 * stage to them is `roleProcedure("IDO_CHAIRPERSON")` on the two procedures, and
 * it is the only place in the app where the role and the permission genuinely
 * decide different things. A refactor that "simplifies" the pair by gating on
 * the permission alone opens the final review to every officer in the office,
 * silently, and the audit log would record it as a legitimate approval.
 *
 * ## Why it reads `idoFinalStatus` and never `masterStatus`
 *
 * The same reason the two stages before it read their own columns.
 * `masterStatus` says where the request IS, and it is written by whichever desk
 * moved it - it cannot say whether THIS desk has already decided. The column
 * this reads is set by `approveByDirector`, never here, which is the coupling
 * `IDO_FINAL_ACTIONABLE_STATUS` documents.
 *
 * The refusal NAMES the stage, because this error is what a page left open on a
 * request a colleague has since acted on gets back.
 *
 * `finalTitle` is selected because the approval needs it to tell a real rename
 * from an override that retyped the title already there.
 */
async function loadIdoFinalActionableRequest(id: string, userId: string) {
	await assertPermission(userId, "REVIEW_REQUEST");

	const existing = await prisma.request.findUnique({
		where: { id },
		select: { finalTitle: true, idoFinalStatus: true, masterStatus: true },
	});

	if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "Request not found" });

	if (!isIdoFinalActionableStatus(existing.idoFinalStatus)) {
		const label = existing.idoFinalStatus
			? (idoFinalStatusMap[existing.idoFinalStatus]?.label ?? existing.idoFinalStatus)
			: (masterStatusMap[existing.masterStatus]?.label ?? existing.masterStatus);

		throw new TRPCError({
			code: "FORBIDDEN",
			message: `This request is not at the IDO final review stage (${label})`,
		});
	}

	return existing;
}

/* -------------------------------------------------------------------------- */
/* The Campus Director's FINAL approval - spec 014                             */

/**
 * The last stage's guard, shared by both of its actions.
 *
 * ## Why it reads `finalDirectorStatus` and nothing else
 *
 * The DIRECTOR appears twice in this workflow, holding one role and one grant
 * across both appearances. `roleProcedure("DIRECTOR")` and `APPROVE_DIRECTOR`
 * therefore say exactly as much about the first approval as about this one, and
 * neither can tell the two apart - this column is the only thing that can. A
 * guard here that read `masterStatus`, or that reused
 * `isDirectorApprovableStatus`, would let a director give the final approval
 * from the first-stage page and vice versa.
 *
 * The column is written by the CHAIRPERSON's approval (`idoFinalApprove`), never
 * here, which is the coupling `FINAL_DIRECTOR_ACTIONABLE_STATUS` documents.
 *
 * ## Why `requestEndAt` is selected
 *
 * The approval sets it only when it is null - the same rule `recommend` applies
 * to `requestStartAt`, and for the same reason: the pair is the DURATION the
 * office reports on, and a retry that moved the end date would rewrite a
 * completed request's turnaround time.
 *
 * The refusal NAMES the stage, because this error is what a page left open on a
 * request a colleague has since acted on gets back.
 */
async function loadFinalDirectorActionableRequest(id: string, userId: string) {
	await assertPermission(userId, "APPROVE_DIRECTOR");

	const existing = await prisma.request.findUnique({
		where: { id },
		select: { finalDirectorStatus: true, masterStatus: true, requestEndAt: true },
	});

	if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "Request not found" });

	if (!isFinalDirectorActionableStatus(existing.finalDirectorStatus)) {
		const label = existing.finalDirectorStatus
			? (finalDirectorStatusMap[existing.finalDirectorStatus]?.label ?? existing.finalDirectorStatus)
			: (masterStatusMap[existing.masterStatus]?.label ?? existing.masterStatus);

		throw new TRPCError({
			code: "FORBIDDEN",
			message: `This request is not at the final approval stage (${label})`,
		});
	}

	return existing;
}

/**
 * The one database error this stage translates rather than letting through.
 *
 * `Csm.requestId` is unique, so a second approval that somehow reached the
 * `create` fails with P2002 and takes the whole transaction with it - which is
 * the CORRECT outcome, because a duplicate can only mean the request has already
 * been approved. What is not correct is showing the director a raw write
 * conflict for it: the stage guard above is what normally catches this, and by
 * the time P2002 is the thing that stopped them, the only true sentence left is
 * that the approval already exists.
 *
 * Anything else is re-thrown untouched. Swallowing an unrelated write failure
 * into "already approved" would tell a director their signature landed when it
 * did not.
 */
function asAlreadyApprovedError(error: unknown): unknown {
	if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
		return new TRPCError({
			code: "CONFLICT",
			message: "This request has already been approved. Reload the page to see the approved record.",
		});
	}

	return error;
}

/**
 * The write conflict a requestor can actually be told about.
 *
 * `documentNumber` is unique, so a number that is already on another 2026
 * request fails the `submit` update with P2002 - and Prisma's message for it
 * names the server file, the line, the invocation and the column. tRPC has no
 * error formatter here, so that whole string is what the toast prints; the
 * screenshot of this bug is a requestor reading an absolute path on somebody's
 * laptop.
 *
 * Narrowed to `documentNumber` on purpose. A P2002 on any other column is not
 * something a retry fixes, and telling the user to press Submit again would send
 * them round a loop that cannot end - so anything else is re-thrown untouched.
 */
function asDuplicateDocumentNumberError(error: unknown): unknown {
	const isDuplicateNumber =
		error instanceof Prisma.PrismaClientKnownRequestError &&
		error.code === "P2002" &&
		String(error.meta?.target ?? "").includes("documentNumber");

	if (isDuplicateNumber) {
		return new TRPCError({
			code: "CONFLICT",
			message: "That document number was taken while you were submitting. Press Submit Request again.",
		});
	}

	return error;
}

/** How long one signature image gets before the printed form goes out without
 *  it. Short on purpose: three of these run in parallel behind a page somebody
 *  is watching, and a bucket that has stopped answering must not hold the
 *  document hostage. */
const SIGNATURE_FETCH_TIMEOUT_MS = 5000;

/** Blank ONE box, and leave a line in the server log saying which URL and why.
 *  Returns `null` so every branch of `signatureAsDataUri` below stays a single
 *  `return`. */
function signatureUnavailable(url: string, why: string): null {
	console.warn(`[signature] ${why} - printing an empty box for ${url.slice(0, 200)}`);

	return null;
}

/**
 * One signature image, fetched by the SERVER and returned as a `data:` URI.
 *
 * `@react-pdf/renderer` loads images itself while it lays the page out, and a
 * remote URL there either races the render into a blank cell or - the bucket
 * being private - fails outright. A presigned URL would not survive either,
 * because the document outlives the five minutes such a URL is good for. So the
 * bytes travel inside the payload, and the browser never sees an S3 URL at all.
 *
 * **Our own objects are read with the server's credentials**, not fetched. The
 * bucket answers 403 to an anonymous GET, so the `fetch` below - which is all
 * this used to do - blanked every uploaded signature on every printed form, and
 * did it silently, for exactly the reason the next paragraph gives. `fetch` is
 * still the path for everything else: a seeded `data:` signature, and any link
 * that is not ours.
 *
 * **Every failure resolves to `null`, and says so.** A missing object, a
 * timeout, a 403, a body that is not an image: each of those blanks ONE cell on
 * a form that still prints. Throwing would take the whole document down over a
 * picture, which is the wrong trade on a page whose other twenty fields are
 * correct - a signature cell is a thing the paper form expects to be signed by
 * hand anyway.
 *
 * The `console.warn` is the other half of that trade, and it was missing. A row
 * whose object has gone - deleted from the bucket, uploaded against a different
 * one - printed a blank box on every form that user ever filed, with nothing in
 * any log to say why, and the demo route kept working because its signatures are
 * baked `data:` URIs. The page tells the reader (see `pdf.tsx`); this tells
 * whoever has to go and look at the bucket.
 *
 * The content-type check is what stops S3's error XML being base64'd and handed
 * to the renderer as an image: a bucket answering 403 returns a body, and
 * `response.ok` alone would have let it through on a misconfigured bucket.
 */
async function signatureAsDataUri(url: string | null): Promise<string | null> {
	if (!url) return null;

	try {
		const key = storageKeyOf(url);

		if (key !== null) {
			const object = await readUploadedObject(key);

			if (!object) return signatureUnavailable(url, "no such object in the bucket");

			const contentType = object.contentType ?? "";

			if (!contentType.startsWith("image/"))
				return signatureUnavailable(url, `stored as ${contentType || "an unknown type"}`);

			const buffer = await new Response(object.body).arrayBuffer();

			return `data:${contentType};base64,${Buffer.from(buffer).toString("base64")}`;
		}

		const response = await fetch(url, { signal: AbortSignal.timeout(SIGNATURE_FETCH_TIMEOUT_MS) });

		if (!response.ok) return signatureUnavailable(url, `the host answered ${response.status}`);

		const contentType = response.headers.get("content-type") ?? "";

		if (!contentType.startsWith("image/"))
			return signatureUnavailable(url, `served as ${contentType || "an unknown type"}`);

		const buffer = await response.arrayBuffer();

		return `data:${contentType};base64,${Buffer.from(buffer).toString("base64")}`;
	} catch (error) {
		return signatureUnavailable(url, error instanceof Error ? error.message : "the fetch failed");
	}
}

export const requestRouter = {
	generateDocumentNumber: protectedProcedure.mutation(async () => {
		const documentNumber = await generateDocumentNumber();
		return { documentNumber };
	}),

	/**
	 * File a new DRAFT.
	 *
	 * ## What the client is not allowed to decide
	 *
	 * `userId`, `requestedBy`, `position`, `targetOrg` and `responsibleOrg` are
	 * all written from the session or from a constant, and the input's copies of
	 * the middle two are ignored. The form shows them so the requestor can see
	 * what will be printed; treating them as data would let a crafted payload file
	 * a request in somebody else's name, over somebody else's signature row.
	 *
	 * ## Why the position check is not the permission check
	 *
	 * They fail for different reasons and the user can only act on one of them. A
	 * missing position is a profile they can go and fix; a missing grant is an
	 * administrator they have to go and ask. Both run before anything is written.
	 */
	create: protectedProcedure.input(createRequestSchema).mutation(async ({ ctx, input }) => {
		const { user } = ctx;

		if (!user.position) {
			throw new TRPCError({
				code: "FORBIDDEN",
				message: "Please set your position in your profile before creating a request",
			});
		}

		await assertPermission(user.id, "CREATE_REQUEST");

		// From `firstname`/`lastname` rather than from `name`, because those two are
		// the fields the printed form is laid out for and `name` is a display string
		// the user can put anything into.
		const requestedBy = `${user.firstname ?? ""} ${user.lastname ?? ""}`.trim();

		return await prisma.$transaction(async (tx) => {
			const request = await tx.request.create({
				data: {
					...input,
					masterStatus: "DRAFT",
					position: user.position ?? input.position,
					requestedBy: requestedBy || input.requestedBy,
					responsibleOrg: "IDO",
					targetOrg: "IDO",
					userId: user.id,
				},
				select: { id: true, masterStatus: true },
			});

			// In the SAME transaction as the row. The audit log is the only history
			// this app has, and a request that exists with no CREATED entry is a
			// record whose beginning nobody can account for.
			await tx.auditLog.create({
				data: { action: "CREATED", actorId: user.id, requestId: request.id, toStatus: "DRAFT" },
			});

			return request;
		});
	}),

	/**
	 * Update an editable request in place.
	 *
	 * No audit log, and that is a decision rather than an omission: an edit is not
	 * a lifecycle event. Logging every keystroke-level save would bury the six
	 * entries - created, submitted, reviewed, approved - that the history exists to
	 * show.
	 *
	 * `requestedBy` is rewritten from the session for the same reason `create`
	 * does it, and it has to happen here too: a payload that could not name
	 * somebody else at creation could otherwise do it one save later. `position`
	 * is NOT - a requestor may genuinely change which representative row they
	 * sign, and it is gated by the enum rather than by the session.
	 */
	saveDraft: protectedProcedure.input(saveDraftRequestSchema).mutation(async ({ ctx, input }) => {
		const { id, ...data } = input;
		const { user } = ctx;

		await loadOwnEditableRequest(id, user.id, "edited");

		const requestedBy = `${user.firstname ?? ""} ${user.lastname ?? ""}`.trim();

		return await prisma.request.update({
			where: { id },
			data: { ...data, requestedBy: requestedBy || data.requestedBy },
			select: { id: true, masterStatus: true },
		});
	}),

	/**
	 * Send it to IDO.
	 *
	 * The document number is issued only when there is not one already. A RETURNED
	 * request has been printed, filed and referred to by its number - reissuing on
	 * the resubmit would leave two numbers naming one request, and the paper copy
	 * would be the one that is wrong.
	 *
	 * The SUBMITTED audit entry's `createdAt` is what the PDF prints as the date
	 * and time of filing (spec 016), which is why it is written here rather than
	 * derived from the row's `updatedAt` - that moves every time anybody touches
	 * the request afterwards.
	 *
	 * `idoEvaluationStatus` is CLEARED on the way through, and the only status it
	 * can be holding here is `RETURNED_TO_REQUESTOR` - the other three are
	 * terminal and none of them leave the request editable. Leaving it set puts
	 * the request back in IDO's queue still flagged as returned: the officer
	 * opens a fresh submission and reads their own three-week-old verdict on it,
	 * and the stepper draws a stage the request has already left.
	 */
	submit: protectedProcedure.input(submitRequestSchema).mutation(async ({ ctx, input }) => {
		const { id } = input;
		const { user } = ctx;

		const existing = await loadOwnEditableRequest(id, user.id, "submitted");

		await assertPermission(user.id, "SUBMIT_REQUEST");

		const documentNumber = existing.documentNumber ?? (await generateDocumentNumber());

		/*
		 * Where it goes first. A requestor with a department on their profile is
		 * routed to the Dept. Head, who approves before IDO sees it; one without goes
		 * straight to IDO. Like the budget stage, the Dept. Head step only exists when
		 * an active Dept. Head account does - otherwise nobody could ever act on it.
		 *
		 * The department is read from the profile NOW and copied onto the request, so
		 * changing it later does not re-route a request already in flight. A resubmit
		 * after a return goes through the Dept. Head again: the document changed.
		 */
		const [profile, deptHeadCount] = await Promise.all([
			prisma.user.findUnique({ where: { id: user.id }, select: { department: true } }),
			prisma.user.count({ where: { role: "DEPT_HEAD", status: "active" } }),
		]);

		const department = profile?.department ?? null;
		const goesToDeptHead = Boolean(department) && deptHeadCount > 0;
		const toStatus = goesToDeptHead ? "UNDER_DEPT_HEAD_REVIEW" : "SUBMITTED";

		try {
			return await prisma.$transaction(async (tx) => {
				const request = await tx.request.update({
					where: { id },
					data: {
						department,
						deptHeadSignatureUrl: null,
						deptHeadSignedAt: null,
						deptHeadStatus: goesToDeptHead ? "UNDER_DEPT_HEAD_REVIEW" : null,
						documentNumber,
						idoEvaluationStatus: null,
						masterStatus: toStatus,
					},
					select: { documentNumber: true, id: true, masterStatus: true },
				});

				await tx.auditLog.create({
					data: {
						action: "SUBMITTED",
						actorId: user.id,
						fromStatus: existing.masterStatus,
						requestId: id,
						toStatus,
					},
				});

				return request;
			});
		} catch (error) {
			// `generateDocumentNumber` is what stops this, and it is the backstop
			// rather than the fix: two submits that raced past each other's counter
			// read leave the loser here, and the raw P2002 that Prisma throws travels
			// to the browser as a toast quoting a file path on the server and the
			// name of the column that clashed. The requestor gets a sentence they
			// can act on instead, and pressing Submit again picks up a fresh number.
			throw asDuplicateDocumentNumberError(error);
		}
	}),

	/**
	 * One request, with its history, for the page that shows it.
	 *
	 * ## Five roles read this and one does not
	 *
	 * The owner, plus the four desks in `REQUEST_READER_ROLES`. The rule and the
	 * order of its two checks live in `assertCanReadRequest` (spec 008) rather
	 * than here, because the comment thread hangs off this request and has to
	 * inherit the same visibility exactly - see the note there.
	 *
	 * A staff member following a link from their queue gets the same read the
	 * requestor gets, and no action - the page offers Edit, Submit and the CSM
	 * banner to the owner only, and `saveDraft`/`submit` re-check ownership
	 * themselves regardless.
	 *
	 * The audit logs come back OLDEST-FIRST, which the client relies on twice: the
	 * feed renders a process moving forwards, and `latestNegativeLog` walks the
	 * array backwards to find the complaint the requestor has to answer.
	 */
	getById: protectedProcedure.input(z.object({ id: z.string().min(1) })).query(async ({ ctx, input }) => {
		const { user } = ctx;

		/*
		 * Who is told about which sub-stage, in one rule applied three times.
		 *
		 * A desk is sent the stage columns it ACTS on, plus the stamps of the desks
		 * BEFORE it that its own page has to draw - and nothing else. That is what
		 * makes the matrix below readable rather than a list of exceptions:
		 *
		 * - the budget desk gets `directorReviewStatus` and its own stamp;
		 * - the director gets both of those, because approving past an open budget
		 *   stage is a choice they have to be able to see, plus their own stamp;
		 * - the chairperson's final review gets all of the above (its approval trail
		 *   shows who has signed so far) plus the IDO-final stage and stamp;
		 * - the director's FINAL approval (spec 014) is the widest read in the app,
		 *   and it has to be: they are countersigning three other signatures, so all
		 *   three stamps plus their own final pair and stage column go to them.
		 *   `idoFinalSignatureUrl` is therefore a SIGNED-TRAIL column rather than a
		 *   chairperson-only one - the desk after a signature always sees it.
		 *
		 * The REQUESTOR gets none of it, and that is the whole reason these are
		 * redacted here rather than added to `REQUEST_DETAIL_SELECT`: `masterStatus`
		 * says "Director Review" for both approver sub-stages by design, and the
		 * shared select would hand the requestor the distinction those columns exist
		 * to hide - along with four reviewers' signature URLs, in a payload for a
		 * page that never draws one.
		 *
		 * The columns are SELECTED for everybody and nulled on the way out, so there
		 * is one place that decides who sees what.
		 */
		const isBudgetDesk = user.role === "BUDGET_OFFICER";
		const isDirectorDesk = user.role === "DIRECTOR";
		const isChairDesk = user.role === "IDO_CHAIRPERSON";
		const isApproverDesk = isBudgetDesk || isDirectorDesk || isChairDesk;
		const isSignedTrailDesk = isDirectorDesk || isChairDesk;
		const isDeptHeadDesk = user.role === "DEPT_HEAD";

		const [request, canReview, canApproveBudget, canApproveDirector, canApproveDeptHead] = await Promise.all([
			prisma.request.findUnique({
				where: { id: input.id },
				select: {
					...REQUEST_DETAIL_SELECT,
					/*
					 * The five columns the two approver pages cannot be drawn without,
					 * selected here rather than added to `REQUEST_DETAIL_SELECT` for the
					 * reason the flags above give: that payload also goes to the requestor,
					 * and a reviewer's signature URL has no business in a page that never
					 * draws one.
					 *
					 * The director pair is what makes spec 012's page read-only AFTER the
					 * approval - "you approved this on 3 March" over the signature that was
					 * actually stamped, rather than over whatever is on the profile today.
					 */
					budgetOfficerSignatureUrl: true,
					budgetOfficerSignedAt: true,
					deptHeadSignatureUrl: true,
					deptHeadSignedAt: true,
					directorReviewStatus: true,
					directorSignatureUrl: true,
					directorSignedAt: true,
					finalDirectorSignatureUrl: true,
					finalDirectorSignedAt: true,
					finalDirectorStatus: true,
					idoFinalSignatureUrl: true,
					idoFinalSignedAt: true,
					idoFinalStatus: true,
					auditLogs: {
						select: {
							action: true,
							actor: { select: { firstname: true, id: true, lastname: true, role: true } },
							createdAt: true,
							fromStatus: true,
							id: true,
							note: true,
							toStatus: true,
						},
						orderBy: { createdAt: "asc" },
					},
				},
			}),
			/*
			 * Both halves of the IDO gate - the role AND the grant - answered for the
			 * browser, for the reason `comment.list` sends `canComment`: the session
			 * carries a role, and `REVIEW_REQUEST` is a per-user grant an admin can
			 * revoke without touching it, so there is no other way for the page to
			 * learn that its four buttons would all answer FORBIDDEN.
			 *
			 * Only looked up for the two IDO desks. A requestor, a director or a
			 * budget officer cannot act at this stage whatever grants they hold, so
			 * paying an indexed read on every detail-page load to be told `false`
			 * would be a round trip that changes nothing.
			 *
			 * It decides nothing. All four procedures re-check the grant themselves.
			 */
			isIdoReviewRole(user.role) ? hasPermission(user.id, "REVIEW_REQUEST") : Promise.resolve(false),
			/*
			 * The same courtesy for the budget desk's `APPROVE_BUDGET` grant, looked
			 * up only for the one role that could ever act on it. It decides nothing -
			 * `loadBudgetActionableRequest` re-checks it on both procedures.
			 */
			isBudgetDesk ? hasPermission(user.id, "APPROVE_BUDGET") : Promise.resolve(false),
			/*
			 * And the same for the director's `APPROVE_DIRECTOR` grant. The DIRECTOR
			 * role appears at two stages of the workflow and holds one grant across
			 * both, so this single flag answers for this page and for spec 014.
			 *
			 * It decides nothing - `loadDirectorActionableRequest` re-checks it on
			 * both procedures.
			 */
			isDirectorDesk ? hasPermission(user.id, "APPROVE_DIRECTOR") : Promise.resolve(false),
			// And the Dept. Head's `APPROVE_DEPT_HEAD` grant. Decides nothing -
			// `loadDeptHeadActionableRequest` re-checks it on all three procedures.
			isDeptHeadDesk ? hasPermission(user.id, "APPROVE_DEPT_HEAD") : Promise.resolve(false),
		]);

		assertCanReadRequest(request, user);

		const {
			budgetOfficerSignatureUrl,
			budgetOfficerSignedAt,
			deptHeadSignatureUrl,
			deptHeadSignedAt,
			directorReviewStatus,
			directorSignatureUrl,
			directorSignedAt,
			finalDirectorSignatureUrl,
			finalDirectorSignedAt,
			finalDirectorStatus,
			idoFinalSignatureUrl,
			idoFinalSignedAt,
			idoFinalStatus,
			...rest
		} = request;

		return {
			...rest,
			/*
			 * `null` for everybody else, not absent: an optional key would make the
			 * inferred type a union the review pages would have to narrow, and a
			 * requestor's page reads none of these eight.
			 */
			budgetOfficerSignatureUrl: isApproverDesk ? budgetOfficerSignatureUrl : null,
			budgetOfficerSignedAt: isApproverDesk ? budgetOfficerSignedAt : null,
			canApproveBudget,
			canApproveDeptHead,
			canApproveDirector,
			canReview,
			// The Dept. Head's stamp, for the Dept. Head's own page and for the desks
			// after it. The requestor's page never draws a reviewer's signature.
			deptHeadSignatureUrl: isDeptHeadDesk || isApproverDesk ? deptHeadSignatureUrl : null,
			deptHeadSignedAt: isDeptHeadDesk || isApproverDesk ? deptHeadSignedAt : null,
			directorReviewStatus: isApproverDesk ? directorReviewStatus : null,
			directorSignatureUrl: isSignedTrailDesk ? directorSignatureUrl : null,
			directorSignedAt: isSignedTrailDesk ? directorSignedAt : null,
			/*
			 * The director's own FINAL trio, and nobody else's business - not even the
			 * chairperson's, whose page is finished with the request the moment they
			 * sign it. `finalDirectorStatus` is the column spec 014's guard reads and
			 * the one the printed form's signatures hang on, so it goes to the one desk
			 * that can act on it.
			 */
			finalDirectorSignatureUrl: isDirectorDesk ? finalDirectorSignatureUrl : null,
			finalDirectorSignedAt: isDirectorDesk ? finalDirectorSignedAt : null,
			finalDirectorStatus: isDirectorDesk ? finalDirectorStatus : null,
			// The desk AFTER a signature sees it: the director countersigns the
			// chairperson's at the final approval, so this is `isSignedTrailDesk`
			// while `idoFinalStatus` - what that desk DECIDED - stays theirs.
			idoFinalSignatureUrl: isSignedTrailDesk ? idoFinalSignatureUrl : null,
			idoFinalSignedAt: isSignedTrailDesk ? idoFinalSignedAt : null,
			idoFinalStatus: isChairDesk ? idoFinalStatus : null,
		};
	}),

	/**
	 * One page of the caller's OWN requests.
	 *
	 * `where.userId` is `ctx.user.id` and there is no `userId` input, which is the
	 * whole of the authorization here: there is no argument a crafted call could
	 * send that would widen the set. A staff member calling this gets their own
	 * (usually empty) list rather than an error, because the question they asked -
	 * "what have I filed?" - is one they are entitled to ask.
	 *
	 * `masterStatus` accepts either a literal status or one of the two GROUP keys
	 * in `STATUS_GROUPS`. Sharing that map with the counter tiles is what keeps a
	 * tile reading 5 over a table that shows 5.
	 */
	myList: protectedProcedure.input(myListInputSchema).query(async ({ ctx, input }) => {
		const { masterStatus, page, pageSize, sortBy, sortDir } = input;
		const search = input.search?.trim();
		const group = masterStatus ? STATUS_GROUPS[masterStatus] : undefined;

		const where = {
			userId: ctx.user.id,
			...(masterStatus ? { masterStatus: group ? { in: [...group] } : masterStatus } : {}),
			...(search
				? {
						OR: [
							{ title: { contains: search, mode: "insensitive" as const } },
							// Insensitive on a numeric-looking column on purpose: the format is
							// `YYYY-NNNN` today and a letter suffix is the obvious next
							// change, so an equality match here would silently stop finding
							// rows the day one is added.
							{ documentNumber: { contains: search, mode: "insensitive" as const } },
						],
					}
				: {}),
		};

		const [items, total] = await prisma.$transaction([
			prisma.request.findMany({
				orderBy: { [sortBy ?? "createdAt"]: sortDir ?? "desc" },
				select: REQUEST_ROW_SELECT,
				skip: (page - 1) * pageSize,
				take: pageSize,
				where,
			}),
			prisma.request.count({ where }),
		]);

		return { items, page, pageSize, total, totalPages: Math.ceil(total / pageSize) };
	}),

	/**
	 * The four counters above the list, in one transaction so they are four
	 * readings of the same instant rather than four of four.
	 *
	 * Every master status falls in exactly one of the four groups, so the four
	 * always add up to the requestor's total - a Completed request no longer
	 * counts in a total and nowhere else. The groups are the ones in
	 * `STATUS_GROUPS`, so a card's number matches the rows a press on it shows.
	 */
	mySummary: protectedProcedure.query(async ({ ctx }) => {
		const userId = ctx.user.id;

		const [needsAction, inReview, completed, notApproved] = await prisma.$transaction([
			prisma.request.count({ where: { masterStatus: { in: [...NEEDS_ACTION_STATUSES] }, userId } }),
			prisma.request.count({ where: { masterStatus: { in: [...PENDING_STATUSES] }, userId } }),
			prisma.request.count({ where: { masterStatus: "COMPLETED", userId } }),
			prisma.request.count({ where: { masterStatus: { in: [...NOT_APPROVED_STATUSES] }, userId } }),
		]);

		return { completed, inReview, needsAction, notApproved };
	}),
	/**
	 * One page of the staff queue, scoped to the caller's desk.
	 *
	 * ## The scope comes from the session, never from the input
	 *
	 * `staffQueueWhere` reads `ctx.user.role` and nothing else to build the role
	 * clause; `status`, `priority`, `search` and `stage` are ANDed onto it. So a
	 * crafted filter can NARROW what a desk sees and has no shape at all that
	 * widens it - the failure this is written against is a status dropdown that
	 * turns into a way to read every request in the system.
	 *
	 * `roleProcedure` over the same four roles is the gate. IRMS-old used a
	 * `protectedProcedure` with an inline `else throw`, which worked and had to be
	 * remembered on every endpoint added afterwards.
	 */
	staffList: roleProcedure(...STAFF_QUEUE_ROLES)
		.input(staffListInputSchema)
		.query(async ({ ctx, input }) => {
			const { page, pageSize } = input;
			const role = ctx.user.role;

			if (!isStaffRole(role)) throw notStaffError();

			const where = staffQueueWhere(role, input);

			const [items, total] = await prisma.$transaction([
				prisma.request.findMany({
					// Newest first, and not sortable. Every other column here is a closed
					// enum with no order worth offering, and the one thing a desk scans a
					// queue for is what arrived while they were away.
					orderBy: { createdAt: "desc" },
					select: STAFF_ROW_SELECT,
					skip: (page - 1) * pageSize,
					take: pageSize,
					where,
				}),
				prisma.request.count({ where }),
			]);

			return { items, page, pageSize, total, totalPages: Math.ceil(total / pageSize) };
		}),

	/**
	 * The two counters above the queue, in one transaction so they are two
	 * readings of the same instant rather than two of two.
	 *
	 * UNFILTERED within the role scope, unlike `staffList` - they answer "how big
	 * is my desk", which is the question a filtered count cannot answer. They also
	 * add up to the whole scope by construction: handled is the scope minus
	 * waiting, so `waiting + handled` is the count line the table renders above
	 * itself as "in your queue".
	 */
	staffSummary: roleProcedure(...STAFF_QUEUE_ROLES).query(async ({ ctx }) => {
		const role = ctx.user.role;

		if (!isStaffRole(role)) throw notStaffError();

		const scope: RequestWhereInput = { OR: STAFF_QUEUE_SCOPE[role] };

		const [handledCount, waitingCount] = await prisma.$transaction([
			prisma.request.count({ where: { AND: [scope, handledWhere(role)] } }),
			prisma.request.count({ where: { AND: [scope, waitingWhere(role)] } }),
		]);

		return { handled: handledCount, waiting: waitingCount };
	}),

	/**
	 * The narrow IDO inbox - `SUBMITTED` and `UNDER_IDO_REVIEW` alone.
	 *
	 * A separate procedure from `staffList` rather than a filter on it, because
	 * "what must I action?" and "everything I have ever touched" are two
	 * questions, and folding the first into a `stage` value on the second ties the
	 * IDO inbox to whatever the queue's scope happens to be next year. Both IDO
	 * desks may call it; the chairperson's own final-review stage is not in it,
	 * which is the point - this is the FIRST desk's tray.
	 */
	listSubmitted: roleProcedure("IDO_OFFICER", "IDO_CHAIRPERSON")
		.input(
			z.object({
				page: z.number().int().min(1).default(1),
				pageSize: z.number().int().min(1).max(100).default(10),
				priority: z.string().optional(),
				search: z.string().optional(),
			}),
		)
		.query(async ({ input }) => {
			const { page, pageSize, priority } = input;
			const search = input.search?.trim();

			const where: RequestWhereInput = {
				masterStatus: { in: ["SUBMITTED", "UNDER_IDO_REVIEW", "UNDER_DEPT_HEAD_REVIEW"] },
				...(priority ? { priority } : {}),
				...(search
					? {
							OR: [
								{ title: { contains: search, mode: "insensitive" } },
								{ documentNumber: { contains: search, mode: "insensitive" } },
							],
						}
					: {}),
			};

			const [items, total] = await prisma.$transaction([
				prisma.request.findMany({
					orderBy: { createdAt: "desc" },
					select: STAFF_ROW_SELECT,
					skip: (page - 1) * pageSize,
					take: pageSize,
					where,
				}),
				prisma.request.count({ where }),
			]);

			return { items, page, pageSize, total, totalPages: Math.ceil(total / pageSize) };
		}),

	/**
	 * Recommend it onward - the only one of the four outcomes that moves the
	 * request forwards, and the only one that WRITES anything besides a status.
	 *
	 * ## Six columns and an audit entry, in one transaction
	 *
	 * `finalTitle`, `reference`, `approverNote`, `processor`, the two statuses and
	 * the start date all commit together or none of them do. A failure halfway
	 * would leave a request carrying a final title with its status unchanged: still
	 * in IDO's queue, already retitled, and the next officer to open it cannot tell
	 * which of the two facts is the stale one.
	 *
	 * ## `title` is never overwritten
	 *
	 * `finalTitle` is a second column, not a correction of the first. The requestor
	 * wrote the original and it is the string they will search for; the detail page
	 * shows the final title with the original beneath it. This resolves the open
	 * question IRMS-old left in TASKS.md.
	 *
	 * ## The budget branch is a server-side count, never input
	 *
	 * Whether the request goes to a budget officer or straight to the director is
	 * decided by whether there IS a budget officer, and the browser has no say. It
	 * counts ACTIVE accounts: `protectedProcedure` refuses a suspended or inactive
	 * user on every call, so routing a request to a desk staffed only by accounts
	 * that cannot sign in strands it with no procedure able to move it on. `User.status`
	 * also defaults to `inactive`, which is what makes the distinction real rather
	 * than theoretical.
	 *
	 * The count is read at recommendation time and never revisited. Creating a
	 * budget officer tomorrow does not re-route requests already sent to the
	 * director, and that is correct - see the spec's edge cases.
	 *
	 * ## `masterStatus` does not expose the split
	 *
	 * It becomes `UNDER_DIRECTOR_REVIEW` on both branches. The requestor's view
	 * says the request is with the approvers; which internal desk holds it is
	 * `directorReviewStatus`, and mixing the two is how a request becomes
	 * actionable at two desks at once.
	 */
	recommend: roleProcedure(...IDO_REVIEW_ROLES)
		.input(idoRecommendSchema)
		.mutation(async ({ ctx, input }) => {
			const { finalTitle, id, note, reference } = input;
			const { user } = ctx;

			const existing = await loadIdoActionableRequest(id, user.id);

			const budgetOfficerCount = await prisma.user.count({
				where: { role: "BUDGET_OFFICER", status: "active" },
			});

			const directorReviewStatus = budgetOfficerCount > 0 ? "UNDER_BUDGET_OFFICER_REVIEW" : "UNDER_DIRECTOR_REVIEW";

			return await prisma.$transaction(async (tx) => {
				const request = await tx.request.update({
					// See `applyIdoOutcome`: fails rather than overwrite a Dept. Head
					// decision made since the guard read the status.
					where: { id, masterStatus: existing.masterStatus },
					data: {
						...closeDeptHeadStep(existing.masterStatus),
						approverNote: note ?? null,
						directorReviewStatus,
						finalTitle,
						idoEvaluationStatus: "RECOMMENDED_BY_IDO",
						masterStatus: "UNDER_DIRECTOR_REVIEW",
						processor: reviewerName(user),
						reference: reference ?? null,
						/*
						 * Written ONLY when it was null, through an absent key rather than by
						 * passing the old value back. The status guard above should already
						 * make a second recommendation impossible, and this is the second
						 * lock on the same door: `requestStartAt` is when the work actually
						 * began, and a re-recommendation that moved it would silently rewrite
						 * a date the completion report is measured against.
						 */
						...(existing.requestStartAt ? {} : { requestStartAt: new Date() }),
					},
					select: { id: true, idoEvaluationStatus: true },
				});

				await tx.auditLog.create({
					data: {
						action: "RECOMMENDED_BY_IDO",
						actorId: user.id,
						fromStatus: existing.masterStatus,
						note: note ?? null,
						requestId: id,
						toStatus: "UNDER_DIRECTOR_REVIEW",
					},
				});

				return request;
			});
		}),

	/**
	 * Send it back to the requestor to be fixed.
	 *
	 * Not a refusal: `RETURNED` is one of the two `EDITABLE_STATUSES`, so the
	 * requestor can edit and resubmit, and `request.submit` reissues no document
	 * number - the request keeps the one it was filed under. The note is required
	 * because it IS the instruction; it lands in the audit log and the requestor
	 * reads it as the banner on their detail page.
	 */
	returnToRequestor: roleProcedure(...IDO_REVIEW_ROLES)
		.input(idoReturnSchema)
		.mutation(async ({ ctx, input }) => {
			const { id, note } = input;
			const existing = await loadIdoActionableRequest(id, ctx.user.id);

			return await applyIdoOutcome("return", { actorId: ctx.user.id, fromStatus: existing.masterStatus, id, note });
		}),

	/**
	 * Refuse it at the first checkpoint. Terminal - there is no re-opening action,
	 * and the requestor has to file a new request.
	 *
	 * The note is required for the same reason it is on a return, and it matters
	 * more here: this is the last thing anybody will say about the request.
	 */
	rejectByIdo: roleProcedure(...IDO_REVIEW_ROLES)
		.input(idoRejectSchema)
		.mutation(async ({ ctx, input }) => {
			const { id, note } = input;
			const existing = await loadIdoActionableRequest(id, ctx.user.id);

			return await applyIdoOutcome("reject", { actorId: ctx.user.id, fromStatus: existing.masterStatus, id, note });
		}),

	/**
	 * Set it aside for next year's PPMP - the Project Procurement Management Plan.
	 *
	 * Terminal like a rejection and the opposite of one in meaning: the request was
	 * valid, and the budget calendar rather than a reviewer's judgement is what
	 * stopped it. That is why the note is optional - there may genuinely be nothing
	 * to explain beyond the year - and why the audit entry renders on the neutral
	 * `system` rail rather than the red one.
	 */
	deferToNextYearPpmp: roleProcedure(...IDO_REVIEW_ROLES)
		.input(idoDeferSchema)
		.mutation(async ({ ctx, input }) => {
			const { id, note } = input;
			const existing = await loadIdoActionableRequest(id, ctx.user.id);

			return await applyIdoOutcome("defer", { actorId: ctx.user.id, fromStatus: existing.masterStatus, id, note });
		}),

	/**
	 * The Dept. Head approves, and the request goes on to IDO.
	 *
	 * `masterStatus` moves to SUBMITTED, which is exactly where a request with no
	 * department starts - so from here on IDO sees nothing different. The
	 * signature is COPIED onto the request rather than joined, for the reason
	 * `approveBudget` gives, and it is required: it is stamped into the
	 * "DEPT. HEAD/IMMEDIATE SUPERVISOR" box on the printed form.
	 */
	approveByDeptHead: roleProcedure("DEPT_HEAD")
		.input(deptHeadApproveSchema)
		.mutation(async ({ ctx, input }) => {
			const { id } = input;
			const { user } = ctx;

			const existing = await loadDeptHeadActionableRequest(id, user.id);

			if (!user.signatureUrl) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "Your profile is missing a signature. Please complete your profile before approving.",
				});
			}

			return await prisma.$transaction(async (tx) => {
				const request = await tx.request.update({
					where: { deptHeadStatus: "UNDER_DEPT_HEAD_REVIEW", id },
					data: {
						deptHeadSignatureUrl: user.signatureUrl,
						deptHeadSignedAt: new Date(),
						deptHeadStatus: "DEPT_HEAD_APPROVED",
						masterStatus: "SUBMITTED",
					},
					select: { deptHeadStatus: true, id: true },
				});

				await tx.auditLog.create({
					data: {
						action: "APPROVED_BY_DEPT_HEAD",
						actorId: user.id,
						fromStatus: existing.masterStatus,
						note: null,
						requestId: id,
						toStatus: "SUBMITTED",
					},
				});

				return request;
			});
		}),

	/**
	 * The Dept. Head sends it back to the requestor to fix.
	 *
	 * `RETURNED` is one of the editable statuses, so the requestor edits and
	 * resubmits, and the resubmit comes back to the Dept. Head. The note is the
	 * instruction, shown on the requestor's request.
	 */
	returnByDeptHead: roleProcedure("DEPT_HEAD")
		.input(deptHeadReturnSchema)
		.mutation(async ({ ctx, input }) => {
			const { id, note } = input;
			const { user } = ctx;

			const existing = await loadDeptHeadActionableRequest(id, user.id);

			return await prisma.$transaction(async (tx) => {
				const request = await tx.request.update({
					where: { deptHeadStatus: "UNDER_DEPT_HEAD_REVIEW", id },
					data: { deptHeadStatus: "DEPT_HEAD_RETURNED", masterStatus: "RETURNED" },
					select: { deptHeadStatus: true, id: true },
				});

				await tx.auditLog.create({
					data: {
						action: "RETURNED_BY_DEPT_HEAD",
						actorId: user.id,
						fromStatus: existing.masterStatus,
						note,
						requestId: id,
						toStatus: "RETURNED",
					},
				});

				return request;
			});
		}),

	/**
	 * The Dept. Head says no. Terminal - the requestor has to file a new request.
	 * No signature needed: a refusal is not a signed instrument.
	 */
	rejectByDeptHead: roleProcedure("DEPT_HEAD")
		.input(deptHeadRejectSchema)
		.mutation(async ({ ctx, input }) => {
			const { id, note } = input;
			const { user } = ctx;

			const existing = await loadDeptHeadActionableRequest(id, user.id);

			return await prisma.$transaction(async (tx) => {
				const request = await tx.request.update({
					where: { deptHeadStatus: "UNDER_DEPT_HEAD_REVIEW", id },
					data: { deptHeadStatus: "DEPT_HEAD_REJECTED", masterStatus: "DEPT_HEAD_REJECTED" },
					select: { deptHeadStatus: true, id: true },
				});

				await tx.auditLog.create({
					data: {
						action: "REJECTED_BY_DEPT_HEAD",
						actorId: user.id,
						fromStatus: existing.masterStatus,
						note,
						requestId: id,
						toStatus: "DEPT_HEAD_REJECTED",
					},
				});

				return request;
			});
		}),

	/**
	 * The budget desk says yes, and the request moves to the Campus Director.
	 *
	 * ## `masterStatus` is deliberately NOT touched
	 *
	 * It is already `UNDER_DIRECTOR_REVIEW` and it stays there. The requestor's
	 * view reads "Director Review" from the moment IDO recommends until the
	 * director acts, and the budget sub-stage is invisible to them throughout -
	 * which is why the audit entry below writes the SAME status into `fromStatus`
	 * and `toStatus`. That looks like a bug and is not one: the entry records who
	 * did what, and this action genuinely moved no headline status.
	 *
	 * ## The signature is COPIED, never joined
	 *
	 * `budgetOfficerSignatureUrl` is written from `ctx.user.signatureUrl` onto the
	 * row. A join to the user would mean the officer replacing the image on their
	 * profile next March silently changes what an approval stamped last year
	 * prints as - the record has to keep the signature that was actually used.
	 *
	 * `ctx.user.signatureUrl` comes from `protectedProcedure`, which reads the ROW
	 * rather than the session, so an officer who uploaded one two minutes ago is
	 * not refused by a stale cookie.
	 */
	approveBudget: roleProcedure("BUDGET_OFFICER")
		.input(budgetApproveSchema)
		.mutation(async ({ ctx, input }) => {
			const { id } = input;
			const { user } = ctx;

			const existing = await loadBudgetActionableRequest(id, user.id);

			/*
			 * The gate, not a courtesy. The page disables Approve when the profile has
			 * no signature, and this is what makes that true rather than merely
			 * displayed - an approval with no image stamps a blank box onto the
			 * printed form (spec 016), which is a signed instrument that nobody signed.
			 *
			 * Rejecting deliberately does not check this. A refusal is not a signed
			 * instrument, and an officer with no signature must still be able to stop
			 * a request rather than being forced to approve it.
			 */
			if (!user.signatureUrl) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "Your profile is missing a signature. Please complete your profile before approving.",
				});
			}

			return await prisma.$transaction(async (tx) => {
				const request = await tx.request.update({
					where: { id },
					data: {
						budgetOfficerSignatureUrl: user.signatureUrl,
						budgetOfficerSignedAt: new Date(),
						directorReviewStatus: "UNDER_DIRECTOR_REVIEW",
					},
					select: { id: true, budgetOfficerSignedAt: true, directorReviewStatus: true },
				});

				await tx.auditLog.create({
					data: {
						action: "APPROVED_BY_BUDGET_OFFICER",
						actorId: user.id,
						// Same status on both sides, on purpose - see the note above.
						fromStatus: existing.masterStatus,
						note: null,
						requestId: id,
						toStatus: existing.masterStatus,
					},
				});

				return request;
			});
		}),

	/**
	 * The budget desk says no. Terminal.
	 *
	 * ## This one DOES set `masterStatus`
	 *
	 * The asymmetry with `approveBudget` is the whole point. An approval is
	 * internal - the request carries on to the next desk and the requestor has
	 * nothing to do about it. A rejection stops the request dead, and a requestor
	 * whose headline status still read "Director Review" would be waiting for a
	 * reply that is never coming. So both columns go to `BUDGET_OFFICER_REJECTED`,
	 * and the note travels with the audit entry as the reason their detail page
	 * shows them.
	 *
	 * ## No signature required
	 *
	 * A refusal is not a signed instrument, and an officer who has not yet
	 * uploaded a signature must still be able to stop a request.
	 */
	rejectBudget: roleProcedure("BUDGET_OFFICER")
		.input(budgetRejectSchema)
		.mutation(async ({ ctx, input }) => {
			const { id, note } = input;
			const { user } = ctx;

			const existing = await loadBudgetActionableRequest(id, user.id);

			/*
			 * One transaction, for the reason `applyIdoOutcome` gives: the audit log is
			 * the only history this app has, and a request that stopped with no entry
			 * saying who stopped it is a record nobody can account for. The reverse is
			 * worse - an entry for a rejection that never committed.
			 */
			return await prisma.$transaction(async (tx) => {
				const request = await tx.request.update({
					where: { id },
					data: {
						directorReviewStatus: "BUDGET_OFFICER_REJECTED",
						masterStatus: "BUDGET_OFFICER_REJECTED",
					},
					select: { id: true, directorReviewStatus: true },
				});

				await tx.auditLog.create({
					data: {
						action: "REJECTED_BY_BUDGET_OFFICER",
						actorId: user.id,
						fromStatus: existing.masterStatus,
						note,
						requestId: id,
						toStatus: "BUDGET_OFFICER_REJECTED",
					},
				});

				return request;
			});
		}),
	/**
	 * The Campus Director says yes, and the request leaves the approvers for the
	 * IDO Chairperson's final review.
	 *
	 * ## The guard that accepts TWO stages, on purpose
	 *
	 * `loadDirectorActionableRequest(..., "approve")` takes
	 * `UNDER_BUDGET_OFFICER_REVIEW` as well as `UNDER_DIRECTOR_REVIEW`. A director
	 * may therefore approve while the budget stage is still open, and doing so
	 * ENDS that stage: `directorReviewStatus` moves to `DIRECTOR_APPROVED`, and
	 * `approveBudget`'s own guard - which accepts exactly
	 * `UNDER_BUDGET_OFFICER_REVIEW` - then refuses the officer. Both halves of the
	 * race are correct, and whichever transaction commits first wins.
	 *
	 * `rejectByDirector` below is deliberately narrower. Do not unify them.
	 *
	 * ## `masterStatus` moves here, for the first time since submission
	 *
	 * IDO's recommendation set it to `UNDER_DIRECTOR_REVIEW` and the budget stage
	 * left it alone, so the requestor has seen "Director Review" throughout. This
	 * is the action that changes what they are shown - which is why the mutation
	 * hook invalidates the requestor's list and counters as well as the staff
	 * queue.
	 *
	 * ## Five columns and the audit entry, in ONE transaction
	 *
	 * `directorReviewStatus`, `directorSignatureUrl`, `directorSignedAt`,
	 * `idoFinalStatus` and `masterStatus` commit together or not at all. A partial
	 * failure would leave a request carrying a stamped signature with a status
	 * that never moved - signed by the director and sitting in nobody's queue.
	 *
	 * ## The signature is COPIED, never joined
	 *
	 * Written from `ctx.user.signatureUrl` onto the row, for the reason
	 * `approveBudget` gives: a director who replaces the image on their profile
	 * next March must not silently rewrite what last year's approval prints as.
	 * `protectedProcedure` reads the ROW rather than the session, so a signature
	 * uploaded two minutes ago is not refused by a stale cookie.
	 */
	approveByDirector: roleProcedure("DIRECTOR")
		.input(directorApproveSchema)
		.mutation(async ({ ctx, input }) => {
			const { id } = input;
			const { user } = ctx;

			const existing = await loadDirectorActionableRequest(id, user.id, "approve");

			/*
			 * The gate, not a courtesy. The page disables Approve when the profile has
			 * no signature, and this is what makes that true rather than merely
			 * displayed - an approval with no image stamps a blank box onto the printed
			 * form (spec 016), which is a signed instrument nobody signed.
			 *
			 * Rejecting deliberately does not check this: a refusal is not a signed
			 * instrument, and a director with no signature must still be able to stop a
			 * request rather than being forced to approve it.
			 */
			if (!user.signatureUrl) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "Your profile is missing a signature. Please complete your profile before approving.",
				});
			}

			return await prisma.$transaction(async (tx) => {
				const request = await tx.request.update({
					where: { id },
					data: {
						directorReviewStatus: "DIRECTOR_APPROVED",
						directorSignatureUrl: user.signatureUrl,
						directorSignedAt: new Date(),
						idoFinalStatus: "UNDER_IDO_FINAL_REVIEW",
						masterStatus: "UNDER_IDO_FINAL_REVIEW",
					},
					select: { id: true, directorReviewStatus: true, directorSignedAt: true, idoFinalStatus: true },
				});

				await tx.auditLog.create({
					data: {
						action: "APPROVED_BY_DIRECTOR",
						actorId: user.id,
						/*
						 * The status the request was ACTUALLY in, which on the early-approval
						 * path is the budget stage's `UNDER_DIRECTOR_REVIEW` headline rather
						 * than anything naming the budget desk. Reading it from the row rather
						 * than assuming one is what keeps the timeline honest about where the
						 * request came from.
						 */
						fromStatus: existing.masterStatus,
						note: null,
						requestId: id,
						toStatus: "UNDER_IDO_FINAL_REVIEW",
					},
				});

				return request;
			});
		}),

	/**
	 * The Campus Director says no. Terminal.
	 *
	 * ## Narrower than the approval, and that IS the rule
	 *
	 * `loadDirectorActionableRequest(..., "reject")` accepts exactly
	 * `UNDER_DIRECTOR_REVIEW`. A request the budget officer is still holding
	 * cannot be rejected here: the director has not been asked yet, and killing it
	 * from that stage would end a request the desk before them might have stopped
	 * for its own reason - or approved, leaving the director to decide with the
	 * budget answer in hand. The page HIDES Reject in that state rather than
	 * disabling it, because there is nothing the director can do to enable it.
	 *
	 * The spec calls this the single most fragile rule in the workflow. Widening
	 * this guard to match the approval's would break it silently.
	 *
	 * ## Both columns move, unlike the budget approval
	 *
	 * `masterStatus` becomes `DIRECTOR_REJECTED` alongside the stage column. A
	 * requestor whose headline status still read "Director Review" would be
	 * waiting for a reply that is never coming; the note travels with the audit
	 * entry as the reason their detail page shows them.
	 *
	 * ## No signature required
	 *
	 * A refusal is not a signed instrument - the same rule `rejectBudget` states.
	 */
	rejectByDirector: roleProcedure("DIRECTOR")
		.input(directorRejectSchema)
		.mutation(async ({ ctx, input }) => {
			const { id, note } = input;
			const { user } = ctx;

			const existing = await loadDirectorActionableRequest(id, user.id, "reject");

			/*
			 * One transaction, for the reason `applyIdoOutcome` gives: the audit log is
			 * the only history this app has, and a request that stopped with no entry
			 * saying who stopped it is a record nobody can account for. The reverse - an
			 * entry for a rejection that never committed - is worse.
			 */
			return await prisma.$transaction(async (tx) => {
				const request = await tx.request.update({
					where: { id },
					data: {
						directorReviewStatus: "DIRECTOR_REJECTED",
						masterStatus: "DIRECTOR_REJECTED",
					},
					select: { id: true, directorReviewStatus: true },
				});

				await tx.auditLog.create({
					data: {
						action: "REJECTED_BY_DIRECTOR",
						actorId: user.id,
						fromStatus: existing.masterStatus,
						note,
						requestId: id,
						toStatus: "DIRECTOR_REJECTED",
					},
				});

				return request;
			});
		}),
	/**
	 * The IDO Chairperson signs off, and the request goes to the Campus Director
	 * for the last approval.
	 *
	 * ## `roleProcedure("IDO_CHAIRPERSON")`, not the two-role list
	 *
	 * Every other IDO procedure in this file takes `...IDO_REVIEW_ROLES`. This one
	 * and its rejection take the chairperson alone, and that difference is the
	 * whole authorization story of the stage: an officer holds `REVIEW_REQUEST`,
	 * passes the permission check inside `loadIdoFinalActionableRequest`, and is
	 * still refused here. Do not fold these into the shared list.
	 *
	 * ## The title is written ONLY when one was supplied
	 *
	 * `finalTitle` is an override, and the field is usually left empty. Spreading
	 * the input into the `data` object is the failure this guards against: an
	 * absent key leaves the column alone, while `finalTitle: ""` would blank a
	 * title IDO set at the first review and the printed form is laid out around.
	 * `optionalText` flattens `""` and a string of spaces to `undefined` first, so
	 * "left empty" and "typed nothing but whitespace" are the same thing.
	 *
	 * `title` is never touched. The requestor wrote it, it is the string they will
	 * search for, and `finalTitle` is a second column rather than a correction of
	 * the first.
	 *
	 * ## Five columns and the audit entry, in ONE transaction
	 *
	 * The signature pair, `idoFinalStatus`, `finalDirectorStatus` and
	 * `masterStatus`, plus the log. A partial failure would leave a request signed
	 * by the chairperson but sitting in nobody's queue.
	 *
	 * ## The signature is COPIED, never joined
	 *
	 * Written from `ctx.user.signatureUrl` onto the row, for the reason the two
	 * approvals before it give: a chairperson who replaces the image on their
	 * profile must not rewrite what an approval already stamped.
	 * `protectedProcedure` reads the ROW rather than the session, so a signature
	 * uploaded two minutes ago is not refused by a stale cookie.
	 */
	idoFinalApprove: roleProcedure("IDO_CHAIRPERSON")
		.input(idoFinalApproveSchema)
		.mutation(async ({ ctx, input }) => {
			const { id } = input;
			const { user } = ctx;

			const existing = await loadIdoFinalActionableRequest(id, user.id);

			/*
			 * The gate, not a courtesy. The page disables Approve & Sign when the
			 * profile has no signature, and this is what makes that true rather than
			 * merely displayed - this signature is printed in the RECOMMENDATION BY IDO
			 * block of the form (spec 016), and an approval with no image stamps a blank
			 * box onto a signed instrument.
			 *
			 * Rejecting deliberately does not check this: a refusal is not a signed
			 * instrument, and a chairperson with no signature must still be able to stop
			 * a request rather than being forced to approve it.
			 */
			if (!user.signatureUrl) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "Your profile is missing a signature. Please complete your profile before approving.",
				});
			}

			const finalTitle = optionalText(input.finalTitle);

			return await prisma.$transaction(async (tx) => {
				const request = await tx.request.update({
					where: { id },
					data: {
						finalDirectorStatus: "UNDER_FINAL_DIRECTOR_APPROVAL",
						idoFinalSignatureUrl: user.signatureUrl,
						idoFinalSignedAt: new Date(),
						idoFinalStatus: "IDO_FINAL_APPROVED",
						masterStatus: "UNDER_FINAL_DIRECTOR_REVIEW",
						// An ABSENT key when nothing was supplied, never the old value passed
						// back: the two look identical in the row afterwards and only one of
						// them is safe to write, and the unsafe one is what an accidental
						// `finalTitle: ""` becomes.
						...(finalTitle ? { finalTitle } : {}),
					},
					select: { id: true, finalDirectorStatus: true, idoFinalSignedAt: true, idoFinalStatus: true },
				});

				await tx.auditLog.create({
					data: {
						action: "IDO_FINAL_APPROVED",
						actorId: user.id,
						fromStatus: existing.masterStatus,
						/*
						 * The note records the title RENAME and nothing else, so the timeline
						 * can answer "who changed the title, and when" - the only edit this
						 * stage is allowed to make to the document. Null when the override was
						 * left empty OR retyped the title that was already there, because
						 * nothing was renamed in either case.
						 */
						note: finalTitle && finalTitle !== existing.finalTitle ? `Final title set to "${finalTitle}"` : null,
						requestId: id,
						toStatus: "UNDER_FINAL_DIRECTOR_REVIEW",
					},
				});

				return request;
			});
		}),

	/**
	 * The IDO Chairperson refuses it at the final review. Terminal.
	 *
	 * Both columns move: `idoFinalStatus` records what this desk decided and
	 * `masterStatus` tells the requestor the request has stopped. A requestor
	 * whose headline status still read "IDO Final Review" would be waiting for a
	 * reply that is never coming, and the note travels with the audit entry as the
	 * reason their detail page shows them.
	 *
	 * The chairperson alone, for the reason the approval gives, and no signature
	 * required, for the reason `rejectBudget` gives.
	 */
	idoFinalReject: roleProcedure("IDO_CHAIRPERSON")
		.input(idoFinalRejectSchema)
		.mutation(async ({ ctx, input }) => {
			const { id, note } = input;
			const { user } = ctx;

			const existing = await loadIdoFinalActionableRequest(id, user.id);

			/*
			 * One transaction, for the reason `applyIdoOutcome` gives: the audit log is
			 * the only history this app has, and a request that stopped with no entry
			 * saying who stopped it is a record nobody can account for.
			 */
			return await prisma.$transaction(async (tx) => {
				const request = await tx.request.update({
					where: { id },
					data: {
						idoFinalStatus: "IDO_FINAL_REJECTED",
						masterStatus: "IDO_FINAL_REJECTED",
					},
					select: { id: true, idoFinalStatus: true },
				});

				await tx.auditLog.create({
					data: {
						action: "IDO_FINAL_REJECTED",
						actorId: user.id,
						fromStatus: existing.masterStatus,
						note,
						requestId: id,
						toStatus: "IDO_FINAL_REJECTED",
					},
				});

				return request;
			});
		}),

	/**
	 * The last approval in the workflow, and the only write in this app that
	 * touches three tables.
	 *
	 * ## `finalDirectorStatus: "APPROVED"` is the PDF's gate
	 *
	 * Not `masterStatus`. The printed form (spec 016) releases every signature on
	 * it - the budget officer's, the director's first, the chairperson's and this
	 * one - on that column alone, and no other procedure in the app may write that
	 * value. Both columns are set here and today they agree; the reason to say
	 * this out loud is that a change setting one without the other publishes or
	 * withholds four people's signatures with nothing on screen reporting it.
	 *
	 * ## Six columns, a row in ANOTHER table and the audit entry, in ONE
	 * transaction
	 *
	 * `finalDirectorSignatureUrl`, `finalDirectorSignedAt`, `finalDirectorStatus`,
	 * `masterStatus`, `completionStatus` and `requestEndAt`, plus the `Csm` row and
	 * the log. This is the most consequential write in the system and anything less
	 * than all-or-nothing has two failure modes that both look like working
	 * software: an APPROVED request whose requestor is never asked for feedback,
	 * or a satisfaction record hanging off an approval that never committed.
	 *
	 * ## The `Csm` row is created EMPTY
	 *
	 * `submittedAt` stays null until the requestor confirms they answered the
	 * external CSM form, and `completionStatus: "CSM_PENDING"` is what puts the
	 * QR-code card in front of them and what `csm.confirmAnswered` keys on. Creating the row here rather than
	 * on first visit is what makes "was this ever asked for?" answerable from the
	 * table rather than inferred from a status.
	 *
	 * ## `requestEndAt` is guarded on null
	 *
	 * The same rule `recommend` applies to `requestStartAt`. The pair is the
	 * turnaround the office reports on, so a second write must never move it.
	 *
	 * ## The signature is COPIED, never joined
	 *
	 * Written from `ctx.user.signatureUrl` onto the row, for the reason the three
	 * approvals before it give: a director who replaces the image on their profile
	 * next March must not rewrite what this approval printed.
	 */
	finalDirectorApprove: roleProcedure("DIRECTOR")
		.input(finalDirectorApproveSchema)
		.mutation(async ({ ctx, input }) => {
			const { id } = input;
			const { user } = ctx;

			const existing = await loadFinalDirectorActionableRequest(id, user.id);

			/*
			 * The gate, not a courtesy. The page disables Approve & Sign when the
			 * profile has no signature, and this is what makes that true rather than
			 * merely displayed - and here it does more than protect one block of the
			 * form: this signature is what releases ALL of them, so an approval with no
			 * image would publish a fully signed instrument with the final signatory's
			 * box blank.
			 *
			 * Rejecting deliberately does not check this: a refusal is not a signed
			 * instrument, and a director with no signature must still be able to stop a
			 * request rather than being forced to approve it.
			 */
			if (!user.signatureUrl) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "Your profile is missing a signature. Please complete your profile before approving.",
				});
			}

			return await prisma.$transaction(async (tx) => {
				const request = await tx.request.update({
					where: { id },
					data: {
						completionStatus: "CSM_PENDING",
						finalDirectorSignatureUrl: user.signatureUrl,
						finalDirectorSignedAt: new Date(),
						finalDirectorStatus: "APPROVED",
						masterStatus: "APPROVED",
						// Only when it was null. A retry that moved the end date would
						// rewrite the turnaround of a request that finished last week.
						...(existing.requestEndAt ? {} : { requestEndAt: new Date() }),
					},
					select: {
						completionStatus: true,
						finalDirectorSignedAt: true,
						finalDirectorStatus: true,
						id: true,
						masterStatus: true,
						requestEndAt: true,
					},
				});

				/*
				 * Inside the transaction, and it is the reason there is one. The unique
				 * constraint on `requestId` means a duplicate throws rather than quietly
				 * creating a second satisfaction record - and the throw rolls the
				 * approval back with it, which is correct: a duplicate can only mean the
				 * first approval already committed.
				 */
				try {
					await tx.csm.create({ data: { requestId: id } });
				} catch (error) {
					throw asAlreadyApprovedError(error);
				}

				await tx.auditLog.create({
					data: {
						action: "FINAL_DIRECTOR_APPROVED",
						actorId: user.id,
						fromStatus: existing.masterStatus,
						note: null,
						requestId: id,
						toStatus: "APPROVED",
					},
				});

				return request;
			});
		}),

	/**
	 * The Campus Director refuses it at the final approval. Terminal, and the last
	 * word anybody gets on a request that has passed every other desk.
	 *
	 * Both columns move to `FINAL_REJECTED`, which `masterStatusMap` labels
	 * "Director Final Rejected" - deliberately not "Final Rejected", because
	 * `IDO_FINAL_REJECTED` is the chairperson's terminal no one stage earlier and
	 * a requestor reading two identically-named statuses cannot tell which desk
	 * stopped their request.
	 *
	 * ## No `Csm` row, and that is the whole difference from the approval
	 *
	 * `completionStatus` is left alone. The satisfaction form asks how the WORK
	 * went; there is no work, and prompting for feedback on a request that was
	 * refused would be the app asking the requestor to rate its own refusal.
	 *
	 * No signature required, for the reason the three rejections before it give.
	 */
	finalDirectorReject: roleProcedure("DIRECTOR")
		.input(finalDirectorRejectSchema)
		.mutation(async ({ ctx, input }) => {
			const { id, note } = input;
			const { user } = ctx;

			const existing = await loadFinalDirectorActionableRequest(id, user.id);

			/*
			 * One transaction, for the reason `applyIdoOutcome` gives: the audit log is
			 * the only history this app has, and a request that stopped with no entry
			 * saying who stopped it is a record nobody can account for.
			 */
			return await prisma.$transaction(async (tx) => {
				const request = await tx.request.update({
					where: { id },
					data: {
						finalDirectorStatus: "FINAL_REJECTED",
						masterStatus: "FINAL_REJECTED",
					},
					select: { finalDirectorStatus: true, id: true },
				});

				await tx.auditLog.create({
					data: {
						action: "FINAL_DIRECTOR_REJECTED",
						actorId: user.id,
						fromStatus: existing.masterStatus,
						note,
						requestId: id,
						toStatus: "FINAL_REJECTED",
					},
				});

				return request;
			});
		}),

	/**
	 * The printable projection of one request - everything TUPC-F-OCD-IDO-01 puts
	 * on paper, and nothing else.
	 *
	 * ## Three things are decided here rather than in the renderer
	 *
	 * **The signature gate.** `idoFinalSignatureUrl`, `idoFinalSignedAt`,
	 * `finalDirectorSignatureUrl` and `finalDirectorSignedAt` come back `null`
	 * unless `finalDirectorStatus === "APPROVED"`. The renderer checks the same
	 * flag, but that check is the second belt: a gate that lives only in the
	 * browser publishes every unapproved signature to anybody who opens the
	 * network tab. `finalDirectorStatus` itself is NOT redacted - the Action
	 * checkboxes print from it, and it is already on the detail page.
	 *
	 * **When it was filed.** `requestSubmittedAt` is the first `SUBMITTED` audit
	 * log's `createdAt`, never the request's own. A draft written in January and
	 * sent in March is a March filing, and the DATE and TIME cells under the
	 * requestor say so.
	 *
	 * **Which title is current.** `nameOfBuildingArea` is `finalTitle ?? title`,
	 * resolved here so the renderer never has to know that IDO may retitle a
	 * request. `title` still travels, because the form's own header prints it.
	 *
	 * Access is `assertCanReadRequest` - the owner or one of the four review
	 * desks, ADMIN deliberately excluded - which is the same rule as
	 * `request.getById`. Five roles legitimately read this document, and sharing
	 * the rule is what keeps the form's visibility from drifting away from the
	 * request's.
	 */
	getForPdf: protectedProcedure.input(z.object({ id: z.string().min(1) })).query(async ({ ctx, input }) => {
		const { user } = ctx;

		const request = await prisma.request.findUnique({
			where: { id: input.id },
			select: {
				deptHeadSignatureUrl: true,
				deptHeadSignedAt: true,
				deptHeadStatus: true,
				details: true,
				documentNumber: true,
				finalDirectorSignatureUrl: true,
				finalDirectorSignedAt: true,
				finalDirectorStatus: true,
				finalTitle: true,
				id: true,
				idoEvaluationStatus: true,
				idoFinalSignatureUrl: true,
				idoFinalSignedAt: true,
				idoFinalStatus: true,
				masterStatus: true,
				position: true,
				reference: true,
				requestedBy: true,
				title: true,
				typeOfRequest: true,
				userId: true,
				user: { select: { signatureUrl: true } },
				/*
				 * Three values are read out of this one ascending list, and the sort is
				 * what makes each of them right.
				 *
				 * `SUBMITTED` is taken FIRST: a request can be submitted more than once -
				 * returned, fixed, sent again - and the form records when it was first
				 * filed, which is what the office's own numbering is keyed to. The two
				 * approvals are taken LAST, because those stages are terminal and a later
				 * entry could only ever be the one that counts.
				 *
				 * The actor is JOINED rather than read off the request, because the row
				 * carries no column for either name. `processor` is not it - that is the
				 * officer who did the FIRST review, a different desk and usually a
				 * different person from the chairperson who signs at the end.
				 */
				auditLogs: {
					orderBy: { createdAt: "asc" },
					select: {
						action: true,
						actor: { select: { firstname: true, lastname: true, name: true } },
						createdAt: true,
						note: true,
					},
					where: {
						action: {
							in: [
								"SUBMITTED",
								"APPROVED_BY_DEPT_HEAD",
								"IDO_FINAL_APPROVED",
								"FINAL_DIRECTOR_APPROVED",
								...PDF_NOTE_ACTIONS.idoReason,
								...PDF_NOTE_ACTIONS.idoActionNote,
								...PDF_NOTE_ACTIONS.finalDirectorNote,
							],
						},
					},
				},
			},
		});

		assertCanReadRequest(request, user);

		/*
		 * TWO gates, not one, and each desk opens its own.
		 *
		 * The form accumulates signatures the way the paper does: the IDO
		 * Chairperson's block fills when THEY sign, and the Campus Director's when
		 * they do. An earlier version withheld both until the final approval, which
		 * printed an empty IDO block on a request the chairperson had already signed
		 * - a form that disagreed with the workflow that produced it.
		 *
		 * What is still withheld is a signature nobody has given. Neither gate can
		 * open early: `idoFinalStatus` only reads `IDO_FINAL_APPROVED` once
		 * `idoFinalApprove` has committed, and `finalDirectorStatus` only reads
		 * `APPROVED` once `finalDirectorApprove` has. A rejection at either desk
		 * leaves that desk's gate shut for good, which is why a refused form prints
		 * with the refusing desk blank.
		 */
		const isIdoSigned = request.idoFinalStatus === "IDO_FINAL_APPROVED";
		const isFinalApproved = request.finalDirectorStatus === "APPROVED";
		const isDeptHeadSigned = request.deptHeadStatus === "DEPT_HEAD_APPROVED";

		/*
		 * The name printed BESIDE a signature, released on exactly the rule that
		 * signature is. A name alone still announces the decision - "approved by" is
		 * the whole content of the cell - so the two travel together.
		 *
		 * `null` rather than `reviewerName`'s "IDO" fallback when there is no entry:
		 * the fallback is a sensible label for an IDO desk and a wrong one for a
		 * Campus Director, and an empty cell is what the paper form has anyway.
		 */
		const approverName = (action: string, isReleased: boolean): string | null => {
			if (!isReleased) return null;

			const actor = request.auditLogs.filter((entry) => entry.action === action).at(-1)?.actor;

			return actor ? reviewerName(actor) : null;
		};

		/*
		 * Each Notes/Reason cell prints the note of the desk it belongs to, taken
		 * from the audit log - the one place every desk's note is kept. Only entries
		 * since the LAST submit count: a request returned and sent again starts its
		 * review over, and the old return note is not this round's reason.
		 */
		const submitIndexes = request.auditLogs.flatMap((entry, index) => (entry.action === "SUBMITTED" ? [index] : []));
		const currentRound = request.auditLogs.slice(submitIndexes.at(-1) ?? 0);
		const noteFor = (actions: readonly string[]): string | null =>
			currentRound.filter((entry) => actions.includes(entry.action)).at(-1)?.note ?? null;

		/*
		 * `satisfies` rather than a bare return: the renderer is laid out cell by
		 * cell against `RequestPdfData`, and a field renamed here without being
		 * renamed there prints as an empty box on an official form rather than
		 * failing anywhere a test would see it.
		 */
		return {
			deptHeadName: approverName("APPROVED_BY_DEPT_HEAD", isDeptHeadSigned),
			deptHeadSignatureUrl: isDeptHeadSigned ? request.deptHeadSignatureUrl : null,
			deptHeadSignedAt: isDeptHeadSigned ? (request.deptHeadSignedAt?.toISOString() ?? null) : null,
			details: request.details,
			documentNumber: request.documentNumber,
			finalDirectorSignatureUrl: isFinalApproved ? request.finalDirectorSignatureUrl : null,
			finalDirectorName: approverName("FINAL_DIRECTOR_APPROVED", isFinalApproved),
			finalDirectorNote: noteFor(PDF_NOTE_ACTIONS.finalDirectorNote),
			finalDirectorSignedAt: isFinalApproved ? (request.finalDirectorSignedAt?.toISOString() ?? null) : null,
			finalDirectorStatus: request.finalDirectorStatus,
			finalTitle: request.finalTitle,
			id: request.id,
			idoActionNote: noteFor(PDF_NOTE_ACTIONS.idoActionNote),
			idoEvaluationStatus: request.idoEvaluationStatus,
			idoFinalApproverName: approverName("IDO_FINAL_APPROVED", isIdoSigned),
			idoFinalSignatureUrl: isIdoSigned ? request.idoFinalSignatureUrl : null,
			idoFinalSignedAt: isIdoSigned ? (request.idoFinalSignedAt?.toISOString() ?? null) : null,
			/* Unredacted: it is a status, not a signature, and it is what the renderer
			   re-derives its own IDO gate from. `masterStatus` beside it is
			   unredacted for the same reason. */
			idoFinalStatus: request.idoFinalStatus,
			idoReason: noteFor(PDF_NOTE_ACTIONS.idoReason),
			masterStatus: request.masterStatus,
			nameOfBuildingArea: request.finalTitle ?? request.title,
			position: request.position,
			reference: request.reference,
			requestedBy: request.requestedBy,
			requestorSignatureUrl: request.user.signatureUrl,
			requestSubmittedAt:
				request.auditLogs.find((entry) => entry.action === "SUBMITTED")?.createdAt.toISOString() ?? null,
			title: request.title,
			typeOfRequest: request.typeOfRequest,
		} satisfies RequestPdfData;
	}),

	/**
	 * The three signature images, fetched server-side and inlined as `data:` URIs.
	 *
	 * Separate from `getForPdf` because the two have completely different costs: a
	 * row read answers in milliseconds, three S3 objects do not, and merging them
	 * would make the whole document wait on the slowest picture. The page draws
	 * its header from the first and its signatures from this one.
	 *
	 * The access rule is `assertCanReadRequest`, exactly as above. The approval
	 * gate is applied a SECOND time here rather than trusted from `getForPdf`:
	 * this procedure is callable on its own, and a version that only redacted in
	 * the other one would hand out the two approval signatures to anybody who
	 * skipped it.
	 *
	 * The requestor's own signature is converted whatever the approval state - it
	 * is on the form from the moment they file it, which is the whole point of
	 * collecting it at sign-up.
	 *
	 * `Promise.all` over three independent fetches, none of which can reject:
	 * `signatureAsDataUri` resolves failures to `null` (see its note), so one
	 * missing object blanks one cell instead of failing the query and taking the
	 * document with it.
	 */
	getSignaturesAsBase64: protectedProcedure
		.input(z.object({ requestId: z.string().min(1) }))
		.query(async ({ ctx, input }) => {
			const { user } = ctx;

			const request = await prisma.request.findUnique({
				where: { id: input.requestId },
				select: {
					deptHeadSignatureUrl: true,
					deptHeadStatus: true,
					finalDirectorSignatureUrl: true,
					finalDirectorStatus: true,
					idoFinalSignatureUrl: true,
					idoFinalStatus: true,
					userId: true,
					user: { select: { signatureUrl: true } },
				},
			});

			assertCanReadRequest(request, user);

			// The same two gates `getForPdf` applies, applied again rather than trusted
			// from there - this procedure is callable on its own, and a version that
			// only split the rule in the other one would hand out both images to
			// anybody who skipped it.
			const isIdoSigned = request.idoFinalStatus === "IDO_FINAL_APPROVED";
			const isFinalApproved = request.finalDirectorStatus === "APPROVED";

			const isDeptHeadSigned = request.deptHeadStatus === "DEPT_HEAD_APPROVED";

			const [requestorSignatureBase64, deptHeadSignatureBase64, idoFinalSignatureBase64, finalDirectorSignatureBase64] =
				await Promise.all([
					signatureAsDataUri(request.user.signatureUrl),
					isDeptHeadSigned ? signatureAsDataUri(request.deptHeadSignatureUrl) : null,
					isIdoSigned ? signatureAsDataUri(request.idoFinalSignatureUrl) : null,
					isFinalApproved ? signatureAsDataUri(request.finalDirectorSignatureUrl) : null,
				]);

			return {
				deptHeadSignatureBase64,
				finalDirectorSignatureBase64,
				idoFinalSignatureBase64,
				requestorSignatureBase64,
			} satisfies SignaturesBase64;
		}),
} satisfies TRPCRouterRecord;
