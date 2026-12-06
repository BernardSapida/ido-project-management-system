import { Typography } from "@heroui/react";
import { useNavigate } from "@tanstack/react-router";
import { CheckCircle2, Lock, PenLine, SkipForward, Undo2, XCircle } from "lucide-react";
import { useState } from "react";
import { AppAlert, AppButton, AppCard, AppDialog, AppTextArea, formatAbsolute, toDate } from "@/components/web-ui";
import { useDeptHeadReviewMutations } from "@/features/dept-head-review/hooks/use-dept-head-review-mutations";
import {
	type DeptHeadNoteFormValues,
	deptHeadNoteFormSchema,
} from "@/features/dept-head-review/validations/schema/dept-head-approver.schema";
import { StampedSignature } from "@/features/request-detail/components/StampedSignature";
import { useAppForm } from "@/hooks/use-app-form";
import { isDeptHeadActionableStatus } from "@/lib/status-maps/request-status";

interface DeptHeadActionButtonsProps {
	/** The `APPROVE_DEPT_HEAD` grant. False disables every control and says why. */
	canApprove: boolean;
	/** The signature stamped on the request at approval, not the current profile image. */
	deptHeadSignatureUrl: string | null;
	deptHeadSignedAt: Date | string | null;
	deptHeadStatus: string | null;
	/** Whether the Dept. Head's own profile has a signature. Approve needs one. */
	hasSignature: boolean;
	requestId: string;
}

/** What the card says once this stage is over, in the Dept. Head's own terms. */
function stageEnding(deptHeadStatus: string | null, signedAt: Date | string | null) {
	if (deptHeadStatus === "DEPT_HEAD_APPROVED") {
		const signedOn = signedAt ? formatAbsolute(toDate(signedAt)) : null;

		return {
			description: signedOn
				? `You approved it on ${signedOn}, and your signature is stamped on the record. It has gone on to IDO.`
				: "You approved it, and it has gone on to IDO.",
			icon: CheckCircle2,
			title: "Already approved by you",
		};
	}

	if (deptHeadStatus === "DEPT_HEAD_RETURNED") {
		return {
			description:
				"You sent it back to the requestor with a note. When they fix it and submit it again, it comes back to you.",
			icon: Undo2,
			title: "Returned to the requestor",
		};
	}

	if (deptHeadStatus === "DEPT_HEAD_REJECTED") {
		return {
			description:
				"The request stopped here and the requestor can see that it did, along with the reason you gave. Nothing in the app re-opens it.",
			icon: XCircle,
			title: "You rejected this request",
		};
	}

	if (deptHeadStatus === "DEPT_HEAD_SKIPPED") {
		return {
			description:
				"IDO acted on it before you did, which closes this step, the same way the Director can approve before the Budget Officer. Your box on the printed form stays unsigned.",
			icon: SkipForward,
			title: "IDO went ahead without you",
		};
	}

	return {
		description: "It is not waiting for a Dept. Head decision.",
		icon: Lock,
		title: "There is nothing to decide here",
	};
}

/**
 * Approve, Return and Reject at the Dept. Head stage.
 *
 * Approve is the one primary and it asks first, because it stamps a signature
 * onto a printed form and nothing can unstamp it. Return and Reject each take a
 * note, which is what the requestor reads. Reject is the only red control,
 * stacked below so it never shares an edge with Approve.
 */
export function DeptHeadActionButtons({
	canApprove,
	deptHeadSignatureUrl,
	deptHeadSignedAt,
	deptHeadStatus,
	hasSignature,
	requestId,
}: DeptHeadActionButtonsProps) {
	const navigate = useNavigate();
	const [isApproveOpen, setIsApproveOpen] = useState(false);
	const [isReturnOpen, setIsReturnOpen] = useState(false);
	const [isRejectOpen, setIsRejectOpen] = useState(false);
	const { approve, isAnyPending, reject, returnToRequestor } = useDeptHeadReviewMutations(requestId);

	if (!isDeptHeadActionableStatus(deptHeadStatus)) {
		const { description, icon: Icon, title } = stageEnding(deptHeadStatus, deptHeadSignedAt);

		return (
			<AppCard
				data-cy="dept-head-stage-closed"
				headingLevel={2}
				icon={Icon}
				title={title}
			>
				<div className="flex flex-col gap-4">
					<Typography
						color="muted"
						type="body-sm"
					>
						{description}
					</Typography>

					{deptHeadSignatureUrl ? (
						<StampedSignature
							data-cy="dept-head-stamped-signature"
							label="The signature stamped on this request"
							url={deptHeadSignatureUrl}
						/>
					) : null}
				</div>
			</AppCard>
		);
	}

	return (
		<>
			<AppCard
				data-cy="dept-head-actions"
				description="Approve to send it on to IDO, return it to the requestor to fix, or reject it."
				descriptionLines="none"
				headingLevel={2}
				title="Your decision"
			>
				<div className="flex flex-col gap-4">
					{hasSignature ? null : (
						<AppAlert
							action={{ label: "Go to my profile", onPress: () => void navigate({ to: "/profile" }) }}
							data-cy="dept-head-no-signature"
							description="Approving stamps your signature onto the printed form, so the app cannot let you approve without one. Return and Reject do not need a signature."
							icon={PenLine}
							status="warning"
							title="No signature on your profile"
						/>
					)}

					<div className="flex flex-col gap-2">
						<AppButton
							data-cy="dept-head-approve"
							fullWidth
							icon={CheckCircle2}
							isDisabled={!canApprove || !hasSignature || isAnyPending}
							onPress={() => setIsApproveOpen(true)}
							variant="primary"
						>
							Approve
						</AppButton>

						<AppButton
							data-cy="dept-head-return"
							fullWidth
							icon={Undo2}
							isDisabled={!canApprove || isAnyPending}
							onPress={() => setIsReturnOpen(true)}
							variant="secondary"
						>
							Return to requestor
						</AppButton>

						<AppButton
							data-cy="dept-head-reject"
							fullWidth
							icon={XCircle}
							isDisabled={!canApprove || isAnyPending}
							onPress={() => setIsRejectOpen(true)}
							variant="danger-soft"
						>
							Reject
						</AppButton>
					</div>

					<Typography
						color="muted"
						type="body-xs"
					>
						{canApprove
							? "Approving stamps your signature and cannot be undone. Rejecting stops the request for good."
							: "You no longer have permission to act as Dept. Head. An administrator can restore it."}
					</Typography>
				</div>
			</AppCard>

			<AppDialog
				cancelLabel="Cancel"
				confirmLabel="Approve"
				data-cy="dept-head-approve-dialog"
				description="Your signature is stamped onto this request and it goes on to IDO. Nothing in the app can undo it."
				icon={CheckCircle2}
				isOpen={isApproveOpen}
				onClose={() => setIsApproveOpen(false)}
				onConfirm={approve}
				pendingLabel="Approving..."
				title="Approve this request?"
				tone="default"
			>
				<Typography
					color="muted"
					type="body-sm"
				>
					Your name and signature print in the "Dept. Head/Immediate Supervisor" box on the form.
				</Typography>
			</AppDialog>

			<NoteDialog
				confirmLabel="Return request"
				dataCy="dept-head-return-dialog"
				description="The requestor can edit the request and submit it again. When they do, it comes back to you."
				icon={Undo2}
				isOpen={isReturnOpen}
				onClose={() => setIsReturnOpen(false)}
				onConfirm={returnToRequestor}
				pendingLabel="Returning..."
				placeholder="What should the requestor fix? They will read this."
				title="Return this request?"
				tone="default"
			/>

			<NoteDialog
				confirmLabel="Reject request"
				dataCy="dept-head-reject-dialog"
				description="This is final. The request stops here, the requestor is shown that it stopped, and nothing in the app re-opens it."
				icon={XCircle}
				isOpen={isRejectOpen}
				onClose={() => setIsRejectOpen(false)}
				onConfirm={reject}
				pendingLabel="Rejecting..."
				placeholder="Explain why - the requestor will read this"
				title="Reject this request?"
				tone="danger"
			/>
		</>
	);
}

interface NoteDialogProps {
	confirmLabel: string;
	dataCy: string;
	description: string;
	icon: typeof Undo2;
	isOpen: boolean;
	onClose: () => void;
	onConfirm: (note: string) => Promise<void>;
	pendingLabel: string;
	placeholder: string;
	title: string;
	tone: "danger" | "default";
}

/**
 * A decision that needs a note: Return or Reject.
 *
 * The confirm must reject when the note is invalid or the mutation fails,
 * because `AppDialog` stays open (with the note) only on a rejected promise.
 */
function NoteDialog({
	confirmLabel,
	dataCy,
	description,
	icon,
	isOpen,
	onClose,
	onConfirm,
	pendingLabel,
	placeholder,
	title,
	tone,
}: NoteDialogProps) {
	const { control, handleSubmit, reset } = useAppForm<DeptHeadNoteFormValues>(deptHeadNoteFormSchema, {
		defaultValues: { note: "" },
	});

	const handleClose = () => {
		reset({ note: "" });
		onClose();
	};

	const handleConfirm = async () => {
		let submitted = false;

		await handleSubmit(async (values) => {
			submitted = true;

			await onConfirm(values.note);
		})();

		if (!submitted) throw new Error("Note is required");
	};

	return (
		<AppDialog
			cancelLabel="Cancel"
			confirmLabel={confirmLabel}
			data-cy={dataCy}
			description={description}
			icon={icon}
			isOpen={isOpen}
			onClose={handleClose}
			onConfirm={handleConfirm}
			pendingLabel={pendingLabel}
			title={title}
			tone={tone}
		>
			<AppTextArea
				control={control}
				data-cy={`${dataCy}-note`}
				isRequired
				label="Note"
				maxLength={2000}
				name="note"
				placeholder={placeholder}
				rows={4}
			/>
		</AppDialog>
	);
}
