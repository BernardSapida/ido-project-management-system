import { AppCard, AppChip, AppPageHeader, AppReadOnlyField } from "@/components/web-ui";
import { createFileRoute } from "@tanstack/react-router";
import { AppQueryError } from "@/components/project";
import { seo } from "@/config/seo.config";
import { assertAuthenticatedRoleFn } from "@/features/auth/functions/auth.functions";
import { useAuth } from "@/features/auth/hooks/useAuth";
import { DeptHeadActionButtons } from "@/features/dept-head-review/components/DeptHeadActionButtons";
import { RequestCommentThread } from "@/features/request-comments/components/RequestCommentThread";
import { RequestActivityFeed } from "@/features/request-detail/components/RequestActivityFeed";
import { RequestDetailSkeleton } from "@/features/request-detail/components/RequestDetailSkeleton";
import { RequestForm } from "@/features/request-form/components/RequestForm";
import { useRequestById } from "@/features/request-form/hooks/use-user-request-queries";
import { departmentLabel, positionLabel } from "@/features/request-form/lib/request-options";
import { toRequestFormValues } from "@/features/request-form/validations/schema/request.schema";
import { deptHeadStatusMap } from "@/lib/status-maps/request-status";
import { USER_ROLES } from "@/utils/config";

const DEPT_HEAD_REVIEW_ROLES = [USER_ROLES.DEPT_HEAD];

export const Route = createFileRoute("/_authenticated/requests/$requestId/dept-head-review")({
	/**
	 * The role gate. `approveByDeptHead`, `returnByDeptHead` and
	 * `rejectByDeptHead` re-check the role, the `APPROVE_DEPT_HEAD` grant and the
	 * stage themselves, so this only keeps other roles off a page whose buttons
	 * could only answer FORBIDDEN.
	 */
	beforeLoad: async () => {
		return await assertAuthenticatedRoleFn({ data: { allowedRoles: DEPT_HEAD_REVIEW_ROLES } });
	},
	head: () => ({
		meta: [{ title: seo.title("Dept. Head Review") }, { content: "noindex", name: "robots" }],
	}),
	staticData: {
		breadcrumb: "Dept. Head Review",
	},
	component: DeptHeadReviewPage,
});

/**
 * The Dept. Head's page for one request: the request read-only, who filed it,
 * and the decision. It is the first desk a request filed with a department
 * reaches, before IDO - so there is no earlier decision to show, only the
 * requestor and their department.
 */
function DeptHeadReviewPage() {
	const { requestId } = Route.useParams();
	const { user } = useAuth();
	const { data: request, error, isError, isPending, refetch } = useRequestById(requestId);

	if (isPending) return <RequestDetailSkeleton />;

	if (isError) {
		return (
			<AppQueryError
				data-cy="dept-head-review-error"
				error={error}
				onRetry={() => void refetch()}
			/>
		);
	}

	const stage = request.deptHeadStatus ? deptHeadStatusMap[request.deptHeadStatus] : undefined;
	const hasSignature = Boolean(user?.signatureUrl);

	const openPdf = () => {
		window.open(`/requests/${requestId}/pdf`, "_blank", "noopener,noreferrer");
	};

	return (
		<div className="flex flex-col gap-8">
			<AppPageHeader
				action={
					stage ? (
						<AppChip
							data-cy="dept-head-review-status"
							icon={stage.icon}
							label={stage.label}
							tone={stage.tone}
						/>
					) : null
				}
				subtitle="Check the request, then approve it, return it to the requestor, or reject it."
				title="Dept. Head Review"
			/>

			<RequestForm
				canSubmit={false}
				defaultValues={toRequestFormValues(request)}
				deptHeadStatus={request.deptHeadStatus}
				documentNumber={request.documentNumber}
				forceReadOnly
				idoEvaluationStatus={request.idoEvaluationStatus}
				masterStatus={request.masterStatus}
				mode="edit"
				onViewPdf={openPdf}
				processor={request.processor}
				requestId={requestId}
			/>

			<div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[1fr_340px]">
				<AppCard
					description="Who filed this request, and the department it was filed under."
					descriptionLines="none"
					headingLevel={2}
					title="Requestor"
				>
					<div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
						<AppReadOnlyField
							label="Requested by"
							value={request.requestedBy}
						/>
						<AppReadOnlyField
							label="Position"
							value={positionLabel(request.position)}
						/>
						<AppReadOnlyField
							label="Department"
							value={departmentLabel(request.department)}
						/>
						<AppReadOnlyField
							label="Document No."
							value={request.documentNumber ?? "—"}
						/>
					</div>
				</AppCard>

				<DeptHeadActionButtons
					canApprove={request.canApproveDeptHead}
					deptHeadSignatureUrl={request.deptHeadSignatureUrl}
					deptHeadSignedAt={request.deptHeadSignedAt}
					deptHeadStatus={request.deptHeadStatus}
					hasSignature={hasSignature}
					requestId={requestId}
				/>
			</div>

			<AppCard
				description="Every step this request has been through."
				descriptionLines="none"
				headingLevel={2}
				title="Activity"
			>
				<RequestActivityFeed auditLogs={request.auditLogs} />
			</AppCard>

			<RequestCommentThread requestId={requestId} />
		</div>
	);
}
