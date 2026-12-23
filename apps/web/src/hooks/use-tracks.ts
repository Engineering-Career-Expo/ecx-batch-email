import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import type { Track } from "@/types/api";

export function useTracks() {
  return useQuery({
    queryKey: ["tracks"],
    queryFn: () => api.get<{ items: Track[] }>("/tracks").then((data) => data.items),
    staleTime: 10 * 60 * 1000,
  });
}
