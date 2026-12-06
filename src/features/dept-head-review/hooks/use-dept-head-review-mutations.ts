import { AppToast, reason } from "@/components/web-ui";
import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { CircleAlert, CircleCheckBig, Undo2, XCircle } from "lucide-react";
import { useCallback } from "react";
import { useTRPC } from "@/integrations/trpc/react";

/** The one sentence every failure on this page gets. Which action failed is
 *  already on screen - the Dept. Head pressed it. */
const FAILURE_TITLE = "Failed to process the action. Please try again.";

/**
 * The Dept. Head's three outcomes: approve, return, reject.
 *
 * All three re-throw on failure, because each is fired from an `AppDialog`
 * whose contract is that a rejected promise keeps the dialog open with the note
 * still in it. `isAnyPending` is one flag across all three, read from the query
 * cache, so every control disables the moment any of them starts.
 */
export function useDeptHeadReviewMutations(requestId: string) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();

	const approveMutation = useMutation(trpc.request.approveByDeptHead.mutationOptions());
	const returnMutation = useMutation(trpc.request.returnByDeptHead.mutationOptions());
	const rejectMutation = useMutation(trpc.request.rejectByDeptHead.mutationOptions());

	const approveCount = useIsMutating({ mutationKey: trpc.request.approveByDeptHead.mutationKey() });
	const returnCount = useIsMutating({ mutationKey: trpc.request.returnByDeptHead.mutationKey() });
	const rejectCount = useIsMutating({ mutationKey: trpc.request.rejectByDeptHead.mutationKey() });

	/** Every outcome moves `masterStatus`, so the requestor's list and counters
	 *  are stale as well as this page and the staff queue. Awaited so the dialog
	 *  closes onto a page that already shows the new state. */
	const invalidateAfterAction = useCallback(async () => {
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: trpc.request.getById.queryKey() }),
			queryClient.invalidateQueries({ queryKey: trpc.request.staffList.queryKey() }),
			queryClient.invalidateQueries({ queryKey: trpc.request.staffSummary.queryKey() }),
			queryClient.invalidateQueries({ queryKey: trpc.request.myList.queryKey() }),
			queryClient.invalidateQueries({ queryKey: trpc.request.mySummary.queryKey() }),
		]);
	}, [queryClient, trpc]);

	const approve = useCallback(async () => {
		try {
			await approveMutation.mutateAsync({ id: requestId });
		} catch (error) {
			AppToast.error(FAILURE_TITLE, {
				description: reason(error, "Nothing was changed — the request is still at your desk."),
				icon: CircleAlert,
			});

			throw error;
		}

		await invalidateAfterAction();

		AppToast.success("Approved. The request has gone to IDO.", {
			description: "Your signature is stamped on it and you can no longer change this decision.",
			icon: CircleCheckBig,
		});
	}, [approveMutation, invalidateAfterAction, requestId]);

	const returnToRequestor = useCallback(
		async (note: string) => {
			try {
				await returnMutation.mutateAsync({ id: requestId, note });
			} catch (error) {
				AppToast.error(FAILURE_TITLE, {
					description: reason(error, "Your note is still here — try again."),
					icon: CircleAlert,
				});

				throw error;
			}

			await invalidateAfterAction();

			AppToast.warning("Returned to the requestor.", {
				description: "They can fix it and submit it again, and it will come back to you.",
				icon: Undo2,
			});
		},
		[invalidateAfterAction, requestId, returnMutation],
	);

	const reject = useCallback(
		async (note: string) => {
			try {
				await rejectMutation.mutateAsync({ id: requestId, note });
			} catch (error) {
				AppToast.error(FAILURE_TITLE, {
					description: reason(error, "Your note is still here — try again."),
					icon: CircleAlert,
				});

				throw error;
			}

			await invalidateAfterAction();

			AppToast.warning("Request rejected.", {
				description: "This is final, and the requestor can now see that it stopped here.",
				icon: XCircle,
			});
		},
		[invalidateAfterAction, rejectMutation, requestId],
	);

	return {
		approve,
		isAnyPending: approveCount + returnCount + rejectCount > 0,
		reject,
		returnToRequestor,
	};
}
