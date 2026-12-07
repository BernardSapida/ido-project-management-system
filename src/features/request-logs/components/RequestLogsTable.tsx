import { Flag, ListFilter } from "lucide-react";
import {
	AppChip,
	AppDataTable,
	AppTableHighlight,
	type ColumnDef,
	type DataTableServer,
	type FilterDef,
} from "@/components/web-ui";
import {
	departmentLabel,
	PRIORITY_OPTIONS,
	priorityChip,
	priorityLabel,
	typeOfRequestLabel,
} from "@/features/request-form/lib/request-options";
import { RequestStatusChip } from "@/features/user-dashboard/components/RequestStatusChip";
import { MASTER_STATUS_OPTIONS } from "@/lib/status-maps/request-status";
import type { RequestLogRow } from "../types";

interface RequestLogsTableProps {
	isLoading: boolean;
	/** Absent for ADMIN, who may read the log but not open a request. */
	onRowAction?: (row: RequestLogRow) => void;
	rows: RequestLogRow[];
	server: DataTableServer;
}

const STATUS_FILTER: FilterDef = {
	allLabel: "All statuses",
	icon: ListFilter,
	key: "status",
	label: "Status",
	// Drafts never reach the log, so offering one would be a filter that always empties the table.
	options: MASTER_STATUS_OPTIONS.filter((option) => option.value !== "DRAFT"),
};

const PRIORITY_FILTER: FilterDef = {
	allLabel: "All priorities",
	icon: Flag,
	key: "priority",
	label: "Priority",
	options: PRIORITY_OPTIONS,
};

function formatDateFiled(value: Date): string {
	return new Date(value).toLocaleDateString("en-PH", { day: "2-digit", month: "short", year: "numeric" });
}

const columns: ColumnDef<RequestLogRow>[] = [
	{
		key: "documentNumber",
		label: "Doc. #",
		render: (row) =>
			row.documentNumber ? (
				<AppTableHighlight>{row.documentNumber}</AppTableHighlight>
			) : (
				<span className="text-muted">—</span>
			),
	},
	{ key: "title", label: "Title", maxWidthClassName: "max-w-xs", wrap: "truncate" },
	{ key: "requestedBy", label: "Requested By" },
	{ key: "department", label: "Department", render: (row) => departmentLabel(row.department) },
	{ key: "typeOfRequest", label: "Type", render: (row) => typeOfRequestLabel(row.typeOfRequest) },
	{
		key: "priority",
		label: "Priority",
		render: (row) => (
			<AppChip
				{...priorityChip(row.priority)}
				label={priorityLabel(row.priority)}
				size="sm"
			/>
		),
	},
	{ key: "masterStatus", label: "Status", render: (row) => <RequestStatusChip masterStatus={row.masterStatus} /> },
	{ key: "createdAt", label: "Date Filed", render: (row) => formatDateFiled(row.createdAt) },
];

/**
 * Every request filed, newest first - the same controlled `AppDataTable` the
 * staff queue uses, without the per-desk scope.
 */
export function RequestLogsTable({ isLoading, onRowAction, rows, server }: RequestLogsTableProps) {
	return (
		<AppDataTable
			columns={columns}
			data-cy="request-logs-table"
			filters={[STATUS_FILTER, PRIORITY_FILTER]}
			hasColumnPicker
			isLoading={isLoading}
			noun="requests"
			onRowAction={
				onRowAction
					? (id) => {
							const row = rows.find((candidate) => candidate.id === String(id));
							if (row) onRowAction(row);
						}
					: undefined
			}
			rows={rows}
			searchPlaceholder="Search by title, document number or requestor"
			server={server}
			storageKey="request-logs"
		/>
	);
}
