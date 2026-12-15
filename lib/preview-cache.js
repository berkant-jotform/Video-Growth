import sharp from "sharp";
import { ensureSchema, getSql } from "./db.js";

const prefix = "/api/thumbnail-previews/file?sha=";
const validHash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export function previewHash(url) {
  if (typeof url !== "string" || !url.startsWith(prefix)) return "";
  const hash = url.slice(prefix.length);
  return validHash(hash) ? hash : "";
}

export async function readCachedPreview(hash) {
  if (!validHash(hash)) return null;
  await ensureSchema();
  const [row] = await getSql()`SELECT encode(webp, 'base64') AS data FROM thumbnail_preview_files
    WHERE source_sha256 = ${hash}`;
  return row ? Buffer.from(row.data, "base64") : null;
}

// Keep bytes out of the queue and scan logs. Compress only validated source
// images when the primary store is unavailable. One file per source digest.
export function createPreviewStore(upload) {
  let primary = upload;
  const cache = new Map();
  return {
    async store(image) {
      const { buffer, imageSha256: hash, signal } = image;
      signal?.throwIfAborted();
      if (!validHash(hash)) throw new Error("Invalid preview digest.");
      if (primary) {
        try {
          const url = await primary(image);
          if (url) return url;
        } catch (error) {
          signal?.throwIfAborted();
          if (error.code === "SCAN_CANCELLED") throw error;
        }
        // One failed batch should not turn into hundreds of Blob retries.
        primary = null;
      }
      const bytes = await sharp(buffer, { limitInputPixels: 4096 * 2160, failOn: "warning" })
        .rotate().resize(640, 360, { fit: "inside", withoutEnlargement: true })
        .webp({ quality: 83 }).toBuffer();
      if (bytes.length > 131072) throw new Error("Preview exceeds cache size limit.");
      cache.set(hash, bytes);
      return prefix + hash;
    },
    async persist(assets, checkpoint) {
      const needed = new Set(assets.map(a => previewHash(a.url)).filter(hash => cache.has(hash)));
      if (!needed.size) return 0;
      await ensureSchema();
      const sql = getSql();
      const hashes = [...needed];
      // Stay below Neon's request limit even for maximum-sized previews.
      for (let i = 0; i < hashes.length; i += 24) {
        await checkpoint?.();
        const rows = hashes.slice(i, i + 24).map(hash => ({ hash, data: cache.get(hash).toString("base64") }));
        await sql`INSERT INTO thumbnail_preview_files (source_sha256,webp)
          SELECT hash, decode(data,'base64') FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
            AS files(hash text, data text)
          ON CONFLICT (source_sha256) DO NOTHING`;
      }
      cache.clear();
      return needed.size;
    }
  };
}
