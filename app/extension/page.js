import { redirect } from "next/navigation";
import { readSession } from "@/lib/auth.js";
import { AdminPage } from "@/components/AdminUnlock.jsx";
import ExtensionPage from "@/components/ExtensionPage.jsx";

export default async function Page() {
  const session = await readSession();
  if (!session) redirect("/login");
  return <AdminPage session={session} active="extension"><ExtensionPage session={session} /></AdminPage>;
}
