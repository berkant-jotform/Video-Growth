import LoginForm from "@/components/LoginForm.jsx";
import { loginMode } from "@/lib/session-token.mjs";

export const dynamic = "force-dynamic";

export default function Page() {
  return <LoginForm mode={loginMode()} />;
}
