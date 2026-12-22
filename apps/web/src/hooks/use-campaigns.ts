import { useInfiniteQuery, useMutation, useMutationState, useQuery, useQueryClient, type MutationState } from "@tanstack/react-query";
import { api } from "@/lib/api";
import type {
  CampaignResponse,
  CampaignStatus,
  CampaignSummary,
  CreateCampaignInput,
  DispatchPreview,
  DispatchResult,
  Paginated,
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
};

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

export function useUploadRecipients(id: string) {
  const invalidate = useInvalidateCampaign(id);
  return useMutation({
    mutationFn: (file: File) => {
      const body = new FormData();
      body.append("file", file);
      return api.post<UploadReport>(`/campaigns/${id}/recipients/upload`, body);
    },
    onSuccess: invalidate,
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
