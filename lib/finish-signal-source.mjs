import { channelProof, coverageReceipts, sanitizeReceipts } from "./channel-receipts.mjs";

export function isStudioFinishSignalSource(source) {
  const value = String(source || "").trim();
  return Boolean(value && value !== "metadata");
}

export function finishSignalSourceName(source) {
  const value = String(source || "").trim();
  if (value === "metadata") return "Metadata observed";
  if (value === "studio_page_status") return "Studio page status";
  if (isStudioFinishSignalSource(value)) return "Studio notification";
  return "";
}

export function hasFreshConnectorData(items = [], selectedChannels = [], now = Date.now(), maxAgeMs = 2 * 60 * 60 * 1000, testType = "all") {
  const devices = items.filter((item) => item?.active === true);
  const receipts = coverageReceipts(devices, now);
  if (!receipts.length) return false;
  const configured = devices.flatMap((item) => item.channels || []).filter(Boolean);
  const channels = selectedChannels.length ? selectedChannels :
    configured.length ? configured : receipts.map((receipt) => receipt.channel);
  return channels.every((channel) => {
    const proof = channelProof(receipts, channel, "", testType);
    if (!proof || !(now - proof.time < maxAgeMs)) return false;
    // Persisted per-channel receipts and fresh scan receipts must meet the
    // same read, identity, delivery and scope requirements.
    return sanitizeReceipts({ receipts: [proof] })[0]?.committed === true;
  });
}
