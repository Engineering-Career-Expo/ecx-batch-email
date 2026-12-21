import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import type { CampaignResponse, CampaignStatus, CampaignSummary, CreateCampaignInput, Paginated } from "@/types/api";

export interface CampaignFilters {
  status?: CampaignStatus;
  trackId?: string;
}

export const campaignKeys = {
  all: ["campaigns"] as const,
  list: (filters: CampaignFilters) => ["campaigns", "list", filters] as const,
  detail: (id: string) => ["campaigns", "detail", id] as const,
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
