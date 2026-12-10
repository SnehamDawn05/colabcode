import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function GET() {
  const realtimeUrl =
    process.env.REALTIME_URL ||
    process.env.NEXT_PUBLIC_REALTIME_URL ||
    "http://localhost:3001";

  return NextResponse.json({ realtimeUrl });
}
