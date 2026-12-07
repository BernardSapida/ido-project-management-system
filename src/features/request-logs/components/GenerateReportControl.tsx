import { FileSpreadsheet } from "lucide-react";
import { useState } from "react";
import { AppButton, AppSelect } from "@/components/web-ui";
import { useGenerateRequestLogReport } from "../hooks/use-request-logs";

interface GenerateReportControlProps {
	isLoading: boolean;
	/** Newest first, from `requestLog.years`. */
	years: number[];
}

/**
 * Year select + "Generate Report". The report is an .xlsx of every request
 * FILED in the chosen year (Manila time), latest first.
 */
export function GenerateReportControl({ isLoading, years }: GenerateReportControlProps) {
	const [picked, setPicked] = useState<string | null>(null);
	const generate = useGenerateRequestLogReport();

	// The newest year until somebody picks one, so the button works on first press.
	const year = picked ?? (years[0] ? String(years[0]) : null);

	return (
		<div className="flex flex-wrap items-end gap-3">
			<AppSelect
				className="w-36"
				data-cy="report-year"
				isDisabled={generate.isPending}
				isLoading={isLoading}
				items={years.map((value) => ({ label: String(value), value: String(value) }))}
				label="Year"
				onChange={setPicked}
				placeholder="Select year"
				value={year}
			/>
			<AppButton
				data-cy="generate-report"
				icon={FileSpreadsheet}
				isDisabled={!year}
				isPending={generate.isPending}
				onPress={() => {
					if (year) generate.mutate({ year: Number(year) });
				}}
				variant="primary"
			>
				Generate Report
			</AppButton>
		</div>
	);
}
