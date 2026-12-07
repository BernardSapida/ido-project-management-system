/** One row of the Request Logs table. Mirrors `LOG_ROW_SELECT` in `request-log.router.ts`. */
export interface RequestLogRow {
	createdAt: Date;
	department: string | null;
	documentNumber: string | null;
	id: string;
	masterStatus: string;
	priority: string;
	requestedBy: string;
	title: string;
	typeOfRequest: string;
}
