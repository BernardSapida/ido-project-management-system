import { AppToast, reason } from "@/components/web-ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CircleAlert, PartyPopper } from "lucide-react";
import { useCallback } from "react";
import { useTRPC } from "@/integrations/trpc/react";

/**
 * The requestor's "I've answered the form" - the last write in a request's life.
 *
 * Confirming moves `masterStatus` as well as `completionStatus`, so the request
 * detail (banner gone, chip reads Completed) and both halves of the requestor's
 * dashboard are stale the moment it commits. Awaited so the success toast lands
 * on a page that already shows the new status.
 */
export function useUserCsmMutations(requestId: string) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();

	const confirmMutation = useMutation(trpc.csm.confirmAnswered.mutationOptions());

	const confirmAnswered = useCallback(async () => {
		try {
			await confirmMutation.mutateAsync({ requestId });
		} catch (error) {
			AppToast.error("The request was not marked complete.", {
				description: reason(error, "Please try again."),
				icon: CircleAlert,
			});

			return;
		}

		await Promise.all([
			queryClient.invalidateQueries({ queryKey: trpc.request.getById.queryKey({ id: requestId }) }),
			queryClient.invalidateQueries({ queryKey: trpc.request.myList.queryKey() }),
			queryClient.invalidateQueries({ queryKey: trpc.request.mySummary.queryKey() }),
		]);

		AppToast.success("Thank you. Your request is now complete.", {
			description: "The signed form stays available for as long as you need it.",
			icon: PartyPopper,
		});
	}, [confirmMutation, queryClient, requestId, trpc]);

	return { confirmAnswered, isConfirming: confirmMutation.isPending };
}
