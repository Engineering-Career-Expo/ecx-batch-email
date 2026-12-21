import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { clearSession, getSession, saveSession } from "@/lib/session";
import type { LoginResponse, MeResponse, UserRole } from "@/types/api";

const meKey = ["auth", "me"] as const;

export const roleLabels: Record<UserRole, string> = {
  ADMIN: "Admin",
  CHAIRPERSON: "Chairperson",
  TRACK_LEAD: "Track lead",
};

export function useCurrentUser() {
  return useQuery({
    queryKey: meKey,
    queryFn: () =>
      api.get<MeResponse>("/auth/me").catch((error: unknown) => {
        clearSession();
        throw error;
      }),
    enabled: getSession() !== null,
    staleTime: 5 * 60 * 1000,
    retry: false,
  });
}

export function useLogin() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { email: string; password: string }) =>
      api.post<LoginResponse>("/auth/login", input),
    onSuccess: ({ accessToken, expiresAt, user }) => {
      saveSession({ accessToken, expiresAt });
      queryClient.setQueryData<MeResponse>(meKey, { user });
    },
  });
}

export function useLogout() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<void>("/auth/logout"),
    onSettled: () => {
      clearSession();
      queryClient.clear();
    },
  });
}
