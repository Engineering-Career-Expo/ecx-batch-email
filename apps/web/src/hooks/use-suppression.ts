import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import type {
  AddSuppressionInput,
  AddSuppressionResult,
  Paginated,
  SuppressionItem,
  SuppressionReason,
  SuppressionStatusFilter,
} from "@/types/api";

export interface SuppressionFilters {
  status: SuppressionStatusFilter;
  reason?: SuppressionReason;
  q?: string;
}

export const suppressionKeys = {
  all: ["suppression"] as const,
  list: (filters: SuppressionFilters) => ["suppression", "list", filters] as const,
};

const PAGE_SIZE = 50;

export function useSuppressions(filters: SuppressionFilters) {
  return useInfiniteQuery({
    queryKey: suppressionKeys.list(filters),
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ status: filters.status, limit: String(PAGE_SIZE) });
      if (filters.reason) params.set("reason", filters.reason);
      if (filters.q) params.set("q", filters.q);
      if (pageParam) params.set("cursor", pageParam);
      return api.get<Paginated<SuppressionItem>>(`/suppression?${params}`);
    },
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
  });
}

export function useAddSuppression() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: AddSuppressionInput) => api.post<AddSuppressionResult>("/suppression", input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: suppressionKeys.all }),
  });
}

export function useRemoveSuppression() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.delete<{ item: SuppressionItem }>(`/suppression/${id}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: suppressionKeys.all }),
  });
}
