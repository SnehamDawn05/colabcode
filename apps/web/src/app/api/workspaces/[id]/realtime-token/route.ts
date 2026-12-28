import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { getPrisma } from "@/lib/db";
import {
  getRealtimeAuthSecret,
  signRealtimeToken,
  type RealtimeTokenRole,
} from "@colab-code/shared";

export async function GET(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const session = await auth.api.getSession({
      headers: request.headers,
    });

    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const prisma = getPrisma();
    const member = await prisma.workspaceMember.findUnique({
      where: {
        workspaceId_userId: {
          workspaceId: params.id,
          userId: session.user.id,
        },
      },
      select: {
        role: true,
      },
    });

    if (!member) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const role = member.role as RealtimeTokenRole;
    const secret = getRealtimeAuthSecret();
    const { token, expiresAt } = signRealtimeToken(
      {
        userId: session.user.id,
        workspaceId: params.id,
        role,
      },
      secret
    );

    return NextResponse.json(
      { token, expiresAt, role },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    console.error("Error minting realtime token:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
