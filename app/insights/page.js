import { redirect } from "next/navigation";
import { readSession } from "@/lib/auth.js";
import InsightsPage from "@/components/InsightsPage.jsx";

export default async function Page() {
  const session = await readSession();
  if (!session) redirect("/login");
  return <InsightsPage session={session} />;
}
