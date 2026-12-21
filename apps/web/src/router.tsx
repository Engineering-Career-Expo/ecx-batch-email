import { createBrowserRouter, Navigate } from "react-router";
import { AppLayout } from "@/components/layout/app-layout";
import { ProtectedRoute } from "@/components/layout/protected-route";
import { LoginPage } from "@/pages/login-page";
import { PlaceholderPage } from "@/pages/placeholder-page";

export const router = createBrowserRouter([
  { path: "/login", element: <LoginPage /> },
  {
    element: <ProtectedRoute />,
    children: [
      {
        element: <AppLayout />,
        children: [
          { index: true, element: <Navigate to="/campaigns" replace /> },
          {
            path: "campaigns",
            element: (
              <PlaceholderPage title="Campaigns" description="Your campaigns will show here." />
            ),
          },
          {
            path: "suppression",
            element: (
              <PlaceholderPage
                title="Suppression list"
                description="Addresses that will never be emailed will show here."
              />
            ),
          },
        ],
      },
    ],
  },
  { path: "*", element: <Navigate to="/" replace /> },
]);
