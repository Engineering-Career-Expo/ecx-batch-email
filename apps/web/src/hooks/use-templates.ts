import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import type { TemplatePreview, TemplateSummary } from "@/types/api";

export function useTemplates(trackId: string | null, enabled = true) {
  return useQuery({
    queryKey: ["templates", "list", trackId],
    queryFn: () => {
      const query = trackId ? `?trackId=${encodeURIComponent(trackId)}` : "";
      return api.get<{ items: TemplateSummary[] }>(`/templates${query}`).then((data) => data.items);
    },
    enabled,
    staleTime: 5 * 60 * 1000,
  });
}

export function useTemplatePreview(templateId: string | undefined, trackId: string | null) {
  return useQuery({
    queryKey: ["templates", "preview", templateId, trackId],
    queryFn: () => api.post<TemplatePreview>(`/templates/${templateId}/preview`, { trackId }),
    enabled: templateId !== undefined,
    staleTime: 5 * 60 * 1000,
  });
}
