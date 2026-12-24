import { useInfiniteQuery, useMutation, useMutationState, useQuery, useQueryClient, type MutationState } from "@tanstack/react-query";
import { api } from "@/lib/api";
import type {
  CancelResult,
  CampaignResponse,
  CampaignStatus,
  CampaignSummary,
  CreateCampaignInput,
  DispatchPreview,
  DispatchResult,
  Paginated,
  PauseResult,
  RecipientItem,
  RecipientStatus,
  ResumeResult,
  RetryFailedResult,
  TestSendResult,
  UploadReport,
} from "@/types/api";

export interface CampaignFilters {
  status?: CampaignStatus;
  trackId?: string;
}

export const campaignKeys = {
  all: ["campaigns"] as const,
  list: (filters: CampaignFilters) => ["campaigns", "list", filters] as const,
  detail: (id: string) => ["campaigns", "detail", id] as const,
  dispatchPreview: (id: string) => ["campaigns", "detail", id, "dispatch-preview"] as const,
  dispatch: (id: string) => ["campaigns", "dispatch", id] as const,
  recipients: (id: string, status?: RecipientStatus) => ["campaigns", "detail", id, "recipients", status ?? "all"] as const,
};

const LIVE_STATUSES: CampaignStatus[] = ["SENDING", "PAUSED", "PAUSED_ERROR"];

export function isLive(status: CampaignStatus) {
  return LIVE_STATUSES.includes(status);
}

const PAGE_SIZE = 24;

export function useCampaigns(filters: CampaignFilters, enabled = true) {
  return useInfiniteQuery({
    queryKey: campaignKeys.list(filters),
    enabled,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
      if (filters.status) params.set("status", filters.status);
      if (filters.trackId) params.set("trackId", filters.trackId);
      if (pageParam) params.set("cursor", pageParam);
      return api.get<Paginated<CampaignSummary>>(`/campaigns?${params}`);
    },
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
  });
}

export function useCreateCampaign() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateCampaignInput) => api.post<CampaignResponse>("/campaigns", input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["campaigns", "list"] }),
  });
}

export function useCampaign(id: string) {
  return useQuery({
    queryKey: campaignKeys.detail(id),
    queryFn: () => api.get<CampaignResponse>(`/campaigns/${id}`).then((data) => data.campaign),
    refetchInterval: (query) => (query.state.data && isLive(query.state.data.status) ? 3000 : false),
  });
}

function useInvalidateCampaign(id: string) {
  const queryClient = useQueryClient();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: campaignKeys.detail(id) }),
      queryClient.invalidateQueries({ queryKey: ["campaigns", "list"] }),
    ]);
}

export type UploadMode = "append" | "replace";

export function useUploadRecipients(id: string) {
  const invalidate = useInvalidateCampaign(id);
  return useMutation({
    mutationFn: ({ file, mode }: { file: File; mode: UploadMode }) => {
      const body = new FormData();
      body.append("file", file);
      const query = mode === "replace" ? "?mode=replace" : "";
      return api.post<UploadReport>(`/campaigns/${id}/recipients/upload${query}`, body);
    },
    onSettled: invalidate,
  });
}

export function useRemoveRecipient(id: string) {
  const invalidate = useInvalidateCampaign(id);
  return useMutation({
    mutationFn: (recipientId: string) => api.delete<void>(`/campaigns/${id}/recipients/${recipientId}`),
    onSettled: invalidate,
  });
}

export function useRenameCampaign(id: string) {
  const invalidate = useInvalidateCampaign(id);
  return useMutation({
    mutationFn: (name: string) => api.patch<CampaignResponse>(`/campaigns/${id}`, { name }),
    onSuccess: invalidate,
  });
}

export function useDeleteCampaign(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.delete<void>(`/campaigns/${id}`),
    onSuccess: () => {
      queryClient.removeQueries({ queryKey: campaignKeys.detail(id) });
      return queryClient.invalidateQueries({ queryKey: ["campaigns", "list"] });
    },
  });
}

export function useDispatchPreview(id: string, enabled = true, refetchInterval: number | false = false) {
  return useQuery({
    queryKey: campaignKeys.dispatchPreview(id),
    queryFn: () => api.get<DispatchPreview>(`/campaigns/${id}/dispatch-preview`),
    enabled,
    staleTime: 0,
    refetchInterval,
  });
}

export function useTestSend(id: string) {
  const invalidate = useInvalidateCampaign(id);
  return useMutation({
    mutationFn: () => api.post<TestSendResult>(`/campaigns/${id}/test-send`),
    onSuccess: invalidate,
  });
}

export function useDispatchCampaign(id: string) {
  const invalidate = useInvalidateCampaign(id);
  return useMutation({
    mutationKey: campaignKeys.dispatch(id),
    mutationFn: () => api.post<DispatchResult>(`/campaigns/${id}/dispatch`),
    onSettled: invalidate,
  });
}

export function useLastDispatch(id: string) {
  const states = useMutationState({
    filters: { mutationKey: campaignKeys.dispatch(id) },
    select: (mutation) => mutation.state as MutationState<DispatchResult, Error>,
  });
  return states.at(-1);
}

const RECIPIENT_PAGE_SIZE = 50;

export function useRecipients(id: string, status: RecipientStatus | undefined, live: boolean) {
  return useInfiniteQuery({
    queryKey: campaignKeys.recipients(id, status),
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ limit: String(RECIPIENT_PAGE_SIZE) });
      if (status) params.set("status", status);
      if (pageParam) params.set("cursor", pageParam);
      return api.get<Paginated<RecipientItem>>(`/campaigns/${id}/recipients?${params}`);
    },
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    refetchInterval: live ? 10000 : false,
  });
}

function useCampaignAction<T>(id: string, action: "pause" | "resume" | "cancel" | "retry-failed") {
  const invalidate = useInvalidateCampaign(id);
  return useMutation({
    mutationFn: () => api.post<T>(`/campaigns/${id}/${action}`),
    onSettled: invalidate,
  });
}

export function usePauseCampaign(id: string) {
  return useCampaignAction<PauseResult>(id, "pause");
}

export function useResumeCampaign(id: string) {
  return useCampaignAction<ResumeResult>(id, "resume");
}

export function useCancelCampaign(id: string) {
  return useCampaignAction<CancelResult>(id, "cancel");
}

export function useRetryFailed(id: string) {
  return useCampaignAction<RetryFailedResult>(id, "retry-failed");
}
