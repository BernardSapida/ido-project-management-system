import { AppButton, AppCard } from "@/components/web-ui";
import { Typography } from "@heroui/react";
import { CircleCheckBig, ClipboardCheck, ExternalLink } from "lucide-react";
import { env } from "@/env";
import { useUserCsmMutations } from "@/features/csm/hooks/use-user-csm-mutations";

/** The office's printed CSM poster - the same QR code that hangs at the counter.
 *  Served from `public/`, so replacing the file replaces it here too. */
const CSM_QR_IMAGE = "/images/tup-csm-qr.jpg";

interface CsmPromptBannerProps {
	/** The request's own `completionStatus`. The banner decides from it. */
	completionStatus: string | null;
	requestId: string;
}

/**
 * The last thing a requestor is asked for: the Client Satisfaction Measurement.
 *
 * The form is EXTERNAL. The requestor scans the QR code or opens the link in a
 * new tab, answers it there, and comes back to press "I've answered the form",
 * which completes the request. This app never sees the answers and cannot check
 * that they were given - the confirmation is the requestor's word.
 *
 * Renders only while `completionStatus` is `CSM_PENDING`, so a caller may mount
 * it unconditionally. Showing it to the owner alone is the page's display rule;
 * `csm.confirmAnswered` checks ownership itself.
 */
export function CsmPromptBanner({ completionStatus, requestId }: CsmPromptBannerProps) {
	const { confirmAnswered, isConfirming } = useUserCsmMutations(requestId);

	if (completionStatus !== "CSM_PENDING") return null;

	return (
		<AppCard
			data-cy="csm-prompt"
			description="One last step: tell the office how it went. Answer the satisfaction form, then come back and confirm."
			descriptionLines="none"
			headingLevel={2}
			icon={ClipboardCheck}
			title="Your request has been approved"
		>
			<div className="flex flex-col items-center gap-6 sm:flex-row sm:items-start">
				<img
					alt="Client Satisfaction Measurement QR code for the Infrastructure Development Office"
					className="w-60 shrink-0 rounded-lg border border-border bg-white"
					data-cy="csm-qr"
					src={CSM_QR_IMAGE}
				/>

				<div className="flex w-full flex-col gap-4">
					<ol className="flex list-decimal flex-col gap-1 pl-5">
						<li>
							<Typography type="body-sm">Scan the QR code with your phone, or press Open form.</Typography>
						</li>
						<li>
							<Typography type="body-sm">Answer the Client Satisfaction Measurement form.</Typography>
						</li>
						<li>
							<Typography type="body-sm">Come back here and confirm you have answered it.</Typography>
						</li>
					</ol>

					<div className="flex flex-col gap-2 sm:flex-row">
						<AppButton
							data-cy="csm-open-form"
							icon={ExternalLink}
							onPress={() => {
								window.open(env.VITE_CSM_FORM_URL, "_blank", "noopener,noreferrer");
							}}
							variant="secondary"
						>
							Open form
						</AppButton>

						<AppButton
							data-cy="csm-confirm"
							icon={CircleCheckBig}
							isDisabled={isConfirming}
							isPending={isConfirming}
							onPress={() => void confirmAnswered()}
							variant="primary"
						>
							{isConfirming ? "Completing..." : "I've answered the form"}
						</AppButton>
					</div>

					<Typography
						color="muted"
						type="body-xs"
					>
						Confirming marks this request complete. The signed form stays available afterwards.
					</Typography>
				</div>
			</div>
		</AppCard>
	);
}
