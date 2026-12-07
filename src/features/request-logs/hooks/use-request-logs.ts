import { toast } from "@heroui/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useTRPC } from "@/integrations/trpc/react";

export interface RequestLogListParams {
	page: number;
	pageSize: number;
	priority?: string;
	search?: string;
	status?: string;
}

/** One page of the log, and the years a report can be generated for. */
export function useRequestLogQueries(params: RequestLogListParams) {
	const trpc = useTRPC();

	const requests = useQuery(trpc.requestLog.list.queryOptions(params));
	const years = useQuery(trpc.requestLog.years.queryOptions());

	return { requests, years };
}

/** Turns the server's base64 workbook back into bytes and hands it to the browser as a download. */
function downloadBase64(base64: string, filename: string) {
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

	const blob = new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = filename;
	document.body.appendChild(link);
	link.click();
	link.remove();
	URL.revokeObjectURL(url);
}

/** Generates the yearly .xlsx on the server and downloads it. */
export function useGenerateRequestLogReport() {
	const trpc = useTRPC();

	return useMutation(
		trpc.requestLog.report.mutationOptions({
			onError: (error) => {
				toast.danger("Could not generate the report", { description: error.message });
			},
			onSuccess: ({ base64, count, filename }, { year }) => {
				downloadBase64(base64, filename);
				toast.success(`Report for ${year} downloaded`, {
					description: `${count} request${count === 1 ? "" : "s"} in ${filename}.`,
				});
			},
		}),
	);
}
