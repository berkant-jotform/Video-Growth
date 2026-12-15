import { handleUpload } from "@vercel/blob/client";
import { requireSensitiveAdmin, auditAdmin, adminError, adminJson } from "@/lib/sensitive-admin.js";
import { getAppConfig } from "@/lib/config.js";

export const runtime = "nodejs";

export async function POST(request) {
  try {
    const session = await requireSensitiveAdmin(request);
    const body = await request.json();
    if (body?.type !== "blob.generate-client-token") return adminJson({ ok: false }, { status: 400 });
    const config = await getAppConfig();
    if (!config.blobReadWriteToken) {
      return adminJson({ ok: false, error: "Vercel Blob is not configured." }, { status: 503 });
    }
    const result = await handleUpload({
      request,
      body,
      token: config.blobReadWriteToken,
      onBeforeGenerateToken: async (pathname) => {
        if (!String(pathname || "").toLowerCase().endsWith(".xlsx")) {
          throw new Error("Only .xlsx workbook snapshots are allowed.");
        }
        return {
          allowedContentTypes: [
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "application/octet-stream"
          ],
          maximumSizeInBytes: 220 * 1024 * 1024,
          addRandomSuffix: true,
          allowOverwrite: false,
          cacheControlMaxAge: 60
        };
      }
    });
    auditAdmin(session, "upload-token.issued");
    return adminJson(result);
  } catch (error) {
    return adminError(error);
  }
}
