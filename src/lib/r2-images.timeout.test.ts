import { createServer, type Server, type Socket } from "node:net";
import { HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { afterEach, describe, expect, it } from "vitest";
import { getR2ImageConfig, r2ClientConfig } from "./r2-images";

/**
 * A7-01 review MINOR-3 with the real SDK HTTP handler (no mocks): a storage
 * endpoint that accepts the connection and never answers must make the call
 * throw a TimeoutError, so the complete route reaches its catch. Only the
 * timeout values and the endpoint are swapped (to a loopback server) so the
 * test runs in well under a second; every other option is the production one.
 */
const config = getR2ImageConfig({
  CLOUDFLARE_R2_ACCOUNT_ID: "account123",
  CLOUDFLARE_R2_ACCESS_KEY_ID: "AKIDSYNTHETIC",
  CLOUDFLARE_R2_SECRET_ACCESS_KEY: "synthetic-secret-access-key",
  CLOUDFLARE_R2_BUCKET: "media-assets",
  CLOUDFLARE_R2_PUBLIC_BASE_URL: "https://assets.example.test",
})!;

let server: Server | null = null;
const sockets: Socket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
});

async function silentServer() {
  server = createServer((socket) => { sockets.push(socket); });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return address.port;
}

describe("R2 client timeouts (real SDK handler)", () => {
  it("throws a TimeoutError instead of hanging when R2 never answers", async () => {
    const port = await silentServer();
    const client = new S3Client({
      ...r2ClientConfig(config, { connectionTimeout: 200, requestTimeout: 300 }),
      endpoint: `http://127.0.0.1:${port}`,
      forcePathStyle: true,
    });
    const started = Date.now();

    const error = await client.send(new HeadObjectCommand({ Bucket: "media-assets", Key: "uploads/x.png" }))
      .then(() => null, (caught: unknown) => caught as { name?: string });

    expect(error?.name).toBe("TimeoutError");
    // Two attempts of ~300 ms each plus retry back-off; never the platform limit.
    expect(Date.now() - started).toBeLessThan(5_000);
    client.destroy();
  });
});
