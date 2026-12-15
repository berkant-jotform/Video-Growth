import { redirect } from "next/navigation";
import { readSession } from "@/lib/auth.js";
import { AdminPage } from "@/components/AdminUnlock.jsx";
import UploadsPage from "@/components/UploadsPage.jsx";

export default async function Page() {
  const session = await readSession();
  if (!session) redirect("/login");
  return <AdminPage session={session} active="uploads"><UploadsPage session={session} /></AdminPage>;
}
