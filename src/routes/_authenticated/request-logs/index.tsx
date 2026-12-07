import { createFileRoute, useRouter } from "@tanstack/react-router";
import { z } from "zod";
import { AppQueryError } from "@/components/project";
import { AppPageHeader } from "@/components/web-ui";
import { seo } from "@/config/seo.config";
import { assertAuthenticatedRoleFn } from "@/features/auth/functions/auth.functions";
import { useAuth } from "@/features/auth/hooks/useAuth";
import {
	GenerateReportControl,
	type RequestLogRow,
	RequestLogsTable,
	useRequestLogQueries,
} from "@/features/request-logs";
import { USER_ROLES } from "@/utils/config";

/** Filters, search and page in the URL, as on the staff dashboard. `.catch` so a typo lands somewhere. */
const searchSchema = z.object({
	page: z.number().int().min(1).catch(1),
	pageSize: z.number().int().min(1).max(100).catch(10),
	priority: z.string().optional(),
	search: z.string().optional(),
	status: z.string().optional(),
});

type LogSearch = z.infer<typeof searchSchema>;

export const Route = createFileRoute("/_authenticated/request-logs/")({
	/**
	 * Organises only. Every procedure the page calls is a `roleProcedure` over the
	 * same two roles in `request-log.router.ts`, and that is the gate that holds.
	 */
	beforeLoad: async () => {
		return await assertAuthenticatedRoleFn({
			data: { allowedRoles: [USER_ROLES.IDO_CHAIRPERSON, USER_ROLES.ADMIN] },
		});
	},
	validateSearch: searchSchema,
	head: () => ({
		meta: [{ title: seo.title("Requests Logs") }, { content: "noindex", name: "robots" }],
	}),
	staticData: {
		breadcrumb: "Requests Logs",
	},
	component: RequestLogsPage,
});

function RequestLogsPage() {
	const navigate = Route.useNavigate();
	const router = useRouter();
	const { page, pageSize, priority, search, status } = Route.useSearch();
	const { user } = useAuth();

	const { requests, years } = useRequestLogQueries({ page, pageSize, priority, search, status });

	const setFilters = (next: Partial<LogSearch>) => {
		void navigate({ search: (prev) => ({ ...prev, ...next, page: 1 }) });
	};

	// ADMIN reads the log but `request.getById` refuses it, so only the
	// chairperson's rows open the request.
	const openRequest =
		user?.role === USER_ROLES.IDO_CHAIRPERSON
			? (row: RequestLogRow) => void router.navigate({ href: `/requests/${row.id}` })
			: undefined;

	return (
		<div className="flex flex-col gap-8">
			<AppPageHeader
				action={
					<GenerateReportControl
						isLoading={years.isPending}
						years={years.data ?? []}
					/>
				}
				subtitle="Every request filed. Pick a year to download its report as an Excel sheet."
				title="Requests Logs"
			/>

			{requests.isError ? (
				<AppQueryError
					error={requests.error}
					onRetry={() => void requests.refetch()}
				/>
			) : (
				<RequestLogsTable
					isLoading={requests.isPending}
					onRowAction={openRequest}
					rows={requests.data?.items ?? []}
					server={{
						filters: { priority: priority ?? null, status: status ?? null },
						isFetching: requests.isFetching,
						onFiltersChange: (next) =>
							setFilters({ priority: next.priority ?? undefined, status: next.status ?? undefined }),
						onPageChange: (next) => void navigate({ search: (prev) => ({ ...prev, page: next }) }),
						onReset: () => setFilters({ priority: undefined, search: undefined, status: undefined }),
						onSearchChange: (next) => setFilters({ search: next || undefined }),
						page,
						search: search ?? "",
						total: requests.data?.total ?? 0,
					}}
				/>
			)}
		</div>
	);
}
