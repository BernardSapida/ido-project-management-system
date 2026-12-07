import type { TRPCRouterRecord } from "@trpc/server";
import ExcelJS from "exceljs";
import { z } from "zod";
import {
	departmentLabel,
	positionLabel,
	priorityLabel,
	typeOfRequestLabel,
} from "@/features/request-form/lib/request-options";
import { prisma } from "@/lib/prisma";
import { masterStatusMap } from "@/lib/status-maps/request-status";
import type { RequestWhereInput } from "../../../../prisma/generated/models.ts";
import { roleProcedure } from "../init";

/**
 * Request Logs: every request in the system, for the two roles that keep the
 * books on it.
 *
 * ## Why ADMIN is here when `REQUEST_READER_ROLES` leaves it out
 *
 * An explicit product decision: the administrator gets the LOG (the list, and
 * the yearly report), not the request. `request.getById` still refuses ADMIN, so
 * the page renders these rows without a click-through for that role. Widening
 * `REQUEST_READER_ROLES` instead would hand the account that can reset anybody's
 * password every comment thread and attachment too.
 */
const LOG_ROLES = ["ADMIN", "IDO_CHAIRPERSON"] as const;

/**
 * Every request that LEFT the requestor's desk. A draft is a requestor's private
 * work in progress with no document number, and it is not a record yet.
 */
const LOGGED: RequestWhereInput = { masterStatus: { not: "DRAFT" } };

/**
 * Year boundaries in Manila time (UTC+8), not UTC. A request filed at 01:00 on
 * 1 January is that year's request to everybody reading the report, and a UTC
 * boundary would file it under the year before.
 */
function yearRange(year: number): { gte: Date; lt: Date } {
	return {
		gte: new Date(`${year}-01-01T00:00:00+08:00`),
		lt: new Date(`${year + 1}-01-01T00:00:00+08:00`),
	};
}

function manilaYear(date: Date): number {
	return Number(new Intl.DateTimeFormat("en-PH", { timeZone: "Asia/Manila", year: "numeric" }).format(date));
}

const LOG_ROW_SELECT = {
	createdAt: true,
	department: true,
	documentNumber: true,
	id: true,
	masterStatus: true,
	priority: true,
	requestedBy: true,
	title: true,
	typeOfRequest: true,
} as const;

const logListInputSchema = z.object({
	page: z.number().int().min(1).default(1),
	pageSize: z.number().int().min(1).max(100).default(10),
	priority: z.string().optional(),
	search: z.string().optional(),
	status: z.string().optional(),
});

/** Filters ANDed beside `LOGGED`, never spread over it, so `status=DRAFT` narrows to nothing. */
function logWhere(input: z.infer<typeof logListInputSchema>): RequestWhereInput {
	const search = input.search?.trim();
	const conditions: RequestWhereInput[] = [LOGGED];

	if (input.status) conditions.push({ masterStatus: input.status });
	if (input.priority) conditions.push({ priority: input.priority });
	if (search) {
		conditions.push({
			OR: [
				{ title: { contains: search, mode: "insensitive" } },
				{ documentNumber: { contains: search, mode: "insensitive" } },
				{ requestedBy: { contains: search, mode: "insensitive" } },
			],
		});
	}

	return { AND: conditions };
}

/** `dd MMM yyyy` in Manila time, the same reading the table gives. */
function formatDate(value: Date | null): string {
	if (!value) return "";
	return value.toLocaleDateString("en-PH", {
		day: "2-digit",
		month: "short",
		timeZone: "Asia/Manila",
		year: "numeric",
	});
}

export const requestLogRouter = {
	/** One page of the log, newest filed first. */
	list: roleProcedure(...LOG_ROLES)
		.input(logListInputSchema)
		.query(async ({ input }) => {
			const { page, pageSize } = input;
			const where = logWhere(input);

			const [items, total] = await prisma.$transaction([
				prisma.request.findMany({
					orderBy: { createdAt: "desc" },
					select: LOG_ROW_SELECT,
					skip: (page - 1) * pageSize,
					take: pageSize,
					where,
				}),
				prisma.request.count({ where }),
			]);

			return { items, page, pageSize, total, totalPages: Math.ceil(total / pageSize) };
		}),

	/**
	 * The years the report can be generated for: from the oldest logged request
	 * to the current year, newest first. The current year is always offered, so an
	 * empty system still has something to pick.
	 */
	years: roleProcedure(...LOG_ROLES).query(async () => {
		const oldest = await prisma.request.findFirst({
			orderBy: { createdAt: "asc" },
			select: { createdAt: true },
			where: LOGGED,
		});

		const current = manilaYear(new Date());
		const first = oldest ? Math.min(manilaYear(oldest.createdAt), current) : current;

		const years: number[] = [];
		for (let year = current; year >= first; year--) years.push(year);
		return years;
	}),

	/**
	 * The yearly report as an .xlsx workbook, built here so exceljs never ships to
	 * the browser. Returned base64 - tRPC speaks JSON - and the page turns it back
	 * into a download.
	 */
	report: roleProcedure(...LOG_ROLES)
		.input(z.object({ year: z.number().int().min(2000).max(2100) }))
		.mutation(async ({ input }) => {
			const { year } = input;

			const rows = await prisma.request.findMany({
				orderBy: { createdAt: "desc" },
				select: {
					...LOG_ROW_SELECT,
					finalTitle: true,
					position: true,
					requestEndAt: true,
					requestStartAt: true,
				},
				where: { AND: [LOGGED, { createdAt: yearRange(year) }] },
			});

			const workbook = new ExcelJS.Workbook();
			workbook.creator = "IPMS";
			workbook.created = new Date();

			const sheet = workbook.addWorksheet(`Requests ${year}`, {
				pageSetup: { fitToPage: true, fitToWidth: 1, fitToHeight: 0, orientation: "landscape", paperSize: 9 },
			});

			const columns = [
				{ header: "No.", key: "no", width: 6 },
				{ header: "Doc. #", key: "documentNumber", width: 13 },
				{ header: "Title", key: "title", width: 48 },
				{ header: "Final Title", key: "finalTitle", width: 40 },
				{ header: "Type", key: "type", width: 18 },
				{ header: "Priority", key: "priority", width: 10 },
				{ header: "Status", key: "status", width: 24 },
				{ header: "Requested By", key: "requestedBy", width: 26 },
				{ header: "Position", key: "position", width: 22 },
				{ header: "Department", key: "department", width: 26 },
				{ header: "Date Filed", key: "dateFiled", width: 14 },
				{ header: "Start Date", key: "startDate", width: 14 },
				{ header: "End Date", key: "endDate", width: 14 },
			];

			// Title block above the table: what this is, and when it was pulled.
			sheet.mergeCells(1, 1, 1, columns.length);
			sheet.getCell(1, 1).value = `Request Logs — ${year}`;
			sheet.getCell(1, 1).font = { bold: true, size: 14 };
			sheet.mergeCells(2, 1, 2, columns.length);
			sheet.getCell(2, 1).value =
				`${rows.length} request${rows.length === 1 ? "" : "s"} filed in ${year}, latest first. Generated ${formatDate(new Date())}.`;
			sheet.getCell(2, 1).font = { color: { argb: "FF666666" }, italic: true };

			const headerRowNumber = 4;
			sheet.columns = columns.map(({ key, width }) => ({ key, width }));
			const header = sheet.getRow(headerRowNumber);
			header.values = columns.map((column) => column.header);
			header.font = { bold: true, color: { argb: "FFFFFFFF" } };
			header.fill = { fgColor: { argb: "FF8B1A1A" }, pattern: "solid", type: "pattern" };
			header.alignment = { vertical: "middle" };
			header.height = 20;

			rows.forEach((row, index) => {
				sheet.addRow({
					dateFiled: formatDate(row.createdAt),
					department: departmentLabel(row.department),
					documentNumber: row.documentNumber ?? "",
					endDate: formatDate(row.requestEndAt),
					finalTitle: row.finalTitle ?? "",
					no: index + 1,
					position: positionLabel(row.position),
					priority: priorityLabel(row.priority),
					requestedBy: row.requestedBy,
					startDate: formatDate(row.requestStartAt),
					status: masterStatusMap[row.masterStatus]?.label ?? row.masterStatus,
					title: row.title,
					type: typeOfRequestLabel(row.typeOfRequest),
				});
			});

			for (let r = headerRowNumber + 1; r <= sheet.rowCount; r++) {
				sheet.getRow(r).alignment = { vertical: "top", wrapText: true };
			}

			sheet.autoFilter = {
				from: { column: 1, row: headerRowNumber },
				to: { column: columns.length, row: headerRowNumber },
			};
			sheet.views = [{ state: "frozen", ySplit: headerRowNumber }];

			const buffer = await workbook.xlsx.writeBuffer();

			return {
				base64: Buffer.from(buffer).toString("base64"),
				count: rows.length,
				filename: `IPMS-Request-Logs-${year}.xlsx`,
			};
		}),
} satisfies TRPCRouterRecord;
