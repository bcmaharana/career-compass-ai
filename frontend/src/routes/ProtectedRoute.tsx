import { toAuthenticatedUser, useRestoreSession } from "@/api/queries/auth";
import { Button } from "@/components/ui/button";
import { useAuthStore } from "@/stores/auth-store";
import { useEffect } from "react";
import { Navigate, Outlet, useLocation } from "react-router-dom";

/**
 * Redirects to "/" (the public landing page) if there's no session in the
 * auth store — not straight to /login, so an unauthenticated visitor
 * hitting a deep link sees the pitch/CTAs rather than a bare login form.
 *
 * The initial session check is asynchronous: it asks the backend to
 * restore a valid session from its HttpOnly cookie before deciding
 * whether to render protected content or redirect to "/".
 */
export function ProtectedRoute() {
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const hasInitializedSession = useAuthStore((state) => state.hasInitializedSession);
  const setSession = useAuthStore((state) => state.setSession);
  const markSessionInitialized = useAuthStore((state) => state.markSessionInitialized);
  const location = useLocation();
  const sessionRestore = useRestoreSession();

  useEffect(() => {
    if (!sessionRestore.isSuccess) return;

    if (sessionRestore.data) {
      setSession(
        sessionRestore.data.access_token,
        toAuthenticatedUser(sessionRestore.data),
      );
    } else {
      markSessionInitialized();
    }
  }, [
    markSessionInitialized,
    sessionRestore.data,
    sessionRestore.isSuccess,
    setSession,
  ]);

  if (!hasInitializedSession) {
    if (sessionRestore.isError) {
      return (
        <main className="flex min-h-screen flex-col items-center justify-center gap-4 px-4">
          <p role="alert" className="text-sm text-destructive">
            {sessionRestore.error instanceof Error
              ? sessionRestore.error.message
              : "Could not restore your session."}
          </p>
          <Button variant="outline" onClick={() => void sessionRestore.refetch()}>
            Retry
          </Button>
        </main>
      );
    }

    return (
      <div
        role="status"
        className="flex min-h-screen items-center justify-center text-sm text-muted-foreground"
      >
        Restoring your session...
      </div>
    );
  }

  if (!isAuthenticated) {
    return <Navigate to="/" state={{ from: location }} replace />;
  }

  return <Outlet />;
}
