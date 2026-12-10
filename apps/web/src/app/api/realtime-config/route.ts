import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function GET() {
  // Read dynamically so Next.js DefinePlugin does not inline NEXT_PUBLIC_* at build time
  const nextPublicRealtimeKey = ["NEXT_PUBLIC", "REALTIME_URL"].join("_");
  const realtimeUrl =
    process.env.REALTIME_URL ||
    process.env[nextPublicRealtimeKey] ||
    "http://localhost:3001";

  return NextResponse.json({ realtimeUrl });
}
