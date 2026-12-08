import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createImageObjectKeys, createImagePutPresignedUrl, getR2ImageConfig } from "./r2-images";

/**
 * SEC-07 with the real AWS SDK signer (nothing mocked, no network). An
 * independent SigV4 query-string verifier stands in for R2: it rebuilds the
 * canonical request from the presigned URL plus the headers a browser
 * actually sends, exactly as the storage service does, and recomputes the
 * signature. This shows the browser upload keeps working (#739: no checksum)
 * while a different size, a different type or another key is refused.
 */
const config = getR2ImageConfig({
  CLOUDFLARE_R2_ACCOUNT_ID: "account123",
  CLOUDFLARE_R2_ACCESS_KEY_ID: "AKIDSYNTHETIC",
  CLOUDFLARE_R2_SECRET_ACCESS_KEY: "synthetic-secret-access-key",
  CLOUDFLARE_R2_BUCKET: "media-assets",
  CLOUDFLARE_R2_PUBLIC_BASE_URL: "https://assets.example.test",
})!;

const encode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const hmac = (key: Buffer | string, value: string) => createHmac("sha256", key).update(value).digest();

/** What a SigV4 storage service checks for a presigned (query-string) request. */
function signatureAccepted(presignedUrl: string, request: { method: string; url: string; headers: Record<string, string> }) {
  const signed = new URL(presignedUrl);
  const sent = new URL(request.url);
  const query = [...sent.searchParams.entries()].filter(([name]) => name !== "X-Amz-Signature");
  const canonicalQuery = query
    .map(([name, value]) => [encode(name), encode(value)] as const)
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
  const signedHeaders = sent.searchParams.get("X-Amz-SignedHeaders") ?? "";
  const headers: Record<string, string> = { host: sent.host };
  for (const [name, value] of Object.entries(request.headers)) headers[name.toLowerCase()] = value.trim();
  const canonicalHeaders = signedHeaders.split(";").map((name) => `${name}:${headers[name] ?? ""}\n`).join("");
  const canonicalRequest = [
    request.method,
    sent.pathname,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    sent.searchParams.get("X-Amz-Content-Sha256") ?? "",
  ].join("\n");
  const amzDate = sent.searchParams.get("X-Amz-Date")!;
  const [, date, region, service] = (sent.searchParams.get("X-Amz-Credential") ?? "").split("/");
  const scope = `${date}/${region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonicalRequest)].join("\n");
  let key = hmac(`AWS4${config.secretAccessKey}`, date!);
  for (const part of [region!, service!, "aws4_request"]) key = hmac(key, part);
  const expected = createHmac("sha256", key).update(stringToSign).digest("hex");
  return expected === signed.searchParams.get("X-Amz-Signature");
}

/** The request media-upload-client.ts sends: XHR PUT, the presign response's content-type, Content-Length from the File. */
function browserPut(uploadUrl: string, file: { size: number; type: string }) {
  return { method: "PUT", url: uploadUrl, headers: { "content-type": file.type, "content-length": String(file.size) } };
}

describe("R2 presigned image PUT (real signer)", () => {
  it("binds the upload key, Content-Length and Content-Type, with no checksum in the URL", async () => {
    const { uploadKey } = createImageObjectKeys("image/jpeg");
    const { uploadUrl } = await createImagePutPresignedUrl({ config, objectKey: uploadKey, mimeType: "image/jpeg", sizeBytes: 2_048 });
    const url = new URL(uploadUrl);

    expect(url.hostname).toBe("media-assets.account123.r2.cloudflarestorage.com");
    expect(url.pathname).toBe(`/${uploadKey}`);
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;content-type;host");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("600");
    expect(url.searchParams.get("X-Amz-Content-Sha256")).toBe("UNSIGNED-PAYLOAD");
    expect(url.searchParams.has("x-amz-checksum-crc32")).toBe(false);
    expect(url.searchParams.has("x-amz-sdk-checksum-algorithm")).toBe(false);
    expect([...url.searchParams.keys()].some((name) => /checksum/i.test(name))).toBe(false);
  });

  it("accepts exactly the browser upload it was issued for", async () => {
    const { uploadKey } = createImageObjectKeys("image/jpeg");
    const file = { size: 2_048, type: "image/jpeg" };
    const { uploadUrl } = await createImagePutPresignedUrl({ config, objectKey: uploadKey, mimeType: "image/jpeg", sizeBytes: file.size });

    expect(signatureAccepted(uploadUrl, browserPut(uploadUrl, file))).toBe(true);
  });

  it("is refused for a larger body, another Content-Type, another method or another key", async () => {
    const { uploadKey, publishedKey } = createImageObjectKeys("image/png");
    const { uploadUrl } = await createImagePutPresignedUrl({ config, objectKey: uploadKey, mimeType: "image/png", sizeBytes: 1_000 });

    expect(signatureAccepted(uploadUrl, browserPut(uploadUrl, { size: 1_000, type: "image/png" }))).toBe(true);
    expect(signatureAccepted(uploadUrl, browserPut(uploadUrl, { size: 200 * 1024 * 1024, type: "image/png" }))).toBe(false);
    expect(signatureAccepted(uploadUrl, browserPut(uploadUrl, { size: 999, type: "image/png" }))).toBe(false);
    expect(signatureAccepted(uploadUrl, browserPut(uploadUrl, { size: 1_000, type: "text/html" }))).toBe(false);
    expect(signatureAccepted(uploadUrl, { method: "PUT", url: uploadUrl, headers: { "content-type": "image/png" } })).toBe(false);
    expect(signatureAccepted(uploadUrl, { ...browserPut(uploadUrl, { size: 1_000, type: "image/png" }), method: "DELETE" })).toBe(false);

    // The same signed query replayed against the published key does not verify.
    const published = new URL(uploadUrl);
    published.pathname = `/${publishedKey}`;
    expect(signatureAccepted(uploadUrl, browserPut(published.toString(), { size: 1_000, type: "image/png" }))).toBe(false);
  });
});
