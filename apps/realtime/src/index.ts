import { createServer } from "http";
import path from "path";
import { fileURLToPath } from "url";
import { Server, type Socket } from "socket.io";
import dotenv from "dotenv";
import { PrismaClient } from "@colab-code/db";
import {
  getRealtimeAuthSecret,
  verifyRealtimeToken,
  type RealtimeTokenRole,
} from "@colab-code/shared";
import { WorkspaceRoomManager } from "./workspace-room.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, "../../../.env") });

interface AuthenticatedSocketData {
  userId: string;
  workspaceId: string;
  role: RealtimeTokenRole;
}

type AuthenticatedSocket = Socket<any, any, any, AuthenticatedSocketData>;

// Fail fast at startup if the shared signing secret is missing or too short
const REALTIME_AUTH_SECRET = getRealtimeAuthSecret();

// Render injects PORT; fall back to REALTIME_PORT for local dev, then 3001
const PORT = parseInt(process.env.PORT || process.env.REALTIME_PORT || "3001", 10);
const MEMBERSHIP_RECHECK_INTERVAL_MS = 60 * 1000;

const prisma = new PrismaClient();

function getAllowedOrigins(): string[] {
  const configured = (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  return Array.from(
    new Set(
      [
        ...configured,
        process.env.NEXT_PUBLIC_API_URL?.trim(),
        process.env.BETTER_AUTH_URL?.trim(),
      ]
        .filter((v): v is string => Boolean(v))
        .map((url) => url.replace(/\/+$/, ""))
    )
  );
}

const allowedOrigins = getAllowedOrigins();

const httpServer = createServer((req, res) => {
  if (req.method === "GET" && (req.url === "/health" || req.url === "/")) {
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(
      JSON.stringify({
        status: "ok",
        service: "realtime",
        timestamp: new Date().toISOString(),
      })
    );
    return;
  }

  // Let Socket.IO handle /socket.io/* requests; return 404 for anything else
  if (!req.url?.startsWith("/socket.io")) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  }
});

const io = new Server(httpServer, {
  cors: {
    origin: (origin, callback) => {
      if (!origin || process.env.NODE_ENV !== "production") {
        return callback(null, true);
      }
      const normalized = origin.replace(/\/+$/, "");
      if (allowedOrigins.includes(normalized)) {
        return callback(null, true);
      }
      return callback(new Error("Not allowed by CORS"), false);
    },
    methods: ["GET", "POST"],
    credentials: true,
  },
});

// Authenticate every connection with a short-lived signed token and verify membership
io.use(async (rawSocket, next) => {
  const socket = rawSocket as AuthenticatedSocket;
  const token = socket.handshake.auth?.token;

  if (typeof token !== "string" || !token) {
    return next(new Error("Unauthorized: missing realtime token"));
  }

  let payload;
  try {
    payload = verifyRealtimeToken(token, REALTIME_AUTH_SECRET);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Invalid realtime token";
    return next(new Error(`Unauthorized: ${message}`));
  }

  try {
    const member = await prisma.workspaceMember.findUnique({
      where: {
        workspaceId_userId: {
          workspaceId: payload.workspaceId,
          userId: payload.userId,
        },
      },
      select: { role: true },
    });

    if (!member) {
      return next(new Error("Forbidden: not a workspace member"));
    }

    socket.data.userId = payload.userId;
    socket.data.workspaceId = payload.workspaceId;
    socket.data.role = member.role as RealtimeTokenRole;
    return next();
  } catch (err) {
    console.error("Realtime auth membership check failed:", err);
    return next(new Error("Internal server error"));
  }
});

// Track active workspace rooms and their authoritative Yjs documents
const roomManager = new WorkspaceRoomManager(prisma);

function stripWorkspaceId(data: unknown): Record<string, unknown> {
  if (!data || typeof data !== "object") return {};
  const { workspaceId: _ignored, ...rest } = data as Record<string, unknown>;
  return rest;
}

function isEditorOrOwner(role: RealtimeTokenRole): boolean {
  return role === "OWNER" || role === "EDITOR";
}

io.on("connection", (rawSocket) => {
  const socket = rawSocket as AuthenticatedSocket;
  const { userId, workspaceId } = socket.data;
  const room = `workspace:${workspaceId}`;

  console.log(`Client connected: ${socket.id} (user=${userId}, workspace=${workspaceId}, role=${socket.data.role})`);

  // Join only the workspace authorized by the signed token
  const wsRoom = roomManager.getOrCreate(workspaceId);
  socket.join(room);
  wsRoom.addSocket(socket.id);

  io.to(room).emit("user_joined", {
    userId,
    timestamp: new Date(),
  });

  // Periodically re-check membership and role so removed/demoted users don't keep stale access
  const membershipTimer = setInterval(async () => {
    try {
      const member = await prisma.workspaceMember.findUnique({
        where: {
          workspaceId_userId: {
            workspaceId,
            userId,
          },
        },
        select: { role: true },
      });

      if (!member) {
        socket.emit("auth_error", { error: "Workspace membership revoked" });
        socket.disconnect(true);
        return;
      }

      const nextRole = member.role as RealtimeTokenRole;
      if (nextRole !== socket.data.role) {
        socket.data.role = nextRole;
        socket.emit("role_updated", { role: nextRole });
      }
    } catch (err) {
      console.error(`Membership recheck failed for socket ${socket.id}:`, err);
    }
  }, MEMBERSHIP_RECHECK_INTERVAL_MS);
  membershipTimer.unref();

  // ── Workspace events ──────────────────────────────────────────
  socket.on("join_workspace", (requestedWorkspaceId?: string) => {
    if (requestedWorkspaceId && requestedWorkspaceId !== workspaceId) {
      socket.emit("permission_denied", {
        event: "join_workspace",
        error: "Cannot join a different workspace on this connection",
      });
      return;
    }
    socket.join(room);
    wsRoom.addSocket(socket.id);
  });

  socket.on("leave_workspace", (requestedWorkspaceId?: string) => {
    if (requestedWorkspaceId && requestedWorkspaceId !== workspaceId) return;
    socket.leave(room);
    roomManager.removeSocket(workspaceId, socket.id);
    io.to(room).emit("user_left", {
      userId,
      timestamp: new Date(),
    });
  });

  // ── Yjs CRDT Synchronization ──────────────────────────────────
  socket.on("yjs_sync_request", async (data: unknown) => {
    const { fileId, stateVector } = stripWorkspaceId(data) as {
      fileId?: unknown;
      stateVector?: unknown;
    };
    if (typeof fileId !== "string" || !fileId) return;

    try {
      const syncState = await wsRoom.getSyncState(fileId, stateVector);
      if (!syncState) return;
      socket.emit("yjs_sync_state", {
        fileId,
        update: syncState.update,
        stateVector: syncState.stateVector,
      });
    } catch (err) {
      console.error(`Yjs sync request failed for file ${fileId}:`, err);
    }
  });

  socket.on("yjs_update", async (data: unknown) => {
    if (!isEditorOrOwner(socket.data.role)) {
      socket.emit("permission_denied", {
        event: "yjs_update",
        error: "Viewers are not permitted to modify this workspace",
      });
      return;
    }

    const { fileId, update } = stripWorkspaceId(data) as {
      fileId?: unknown;
      update?: unknown;
    };
    if (typeof fileId !== "string" || !fileId) return;

    try {
      const normalized = await wsRoom.applyUpdate(fileId, update);
      if (!normalized) return;
      socket.to(room).emit("yjs_update", { fileId, update: normalized });
    } catch (err) {
      console.error(`Yjs update failed for file ${fileId}:`, err);
    }
  });

  socket.on("yjs_awareness", (data: unknown) => {
    const { fileId, update } = stripWorkspaceId(data) as {
      fileId?: unknown;
      update?: unknown;
    };
    if (typeof fileId !== "string" || !fileId || !update) return;
    socket.to(room).emit("yjs_awareness", { fileId, update });
  });

  // ── Real-time File & Folder Mutations (OWNER / EDITOR only) ───
  const mutationEvents = [
    "file_change",
    "file_save",
    "file_create",
    "file_rename",
    "file_delete",
    "folder_create",
    "folder_rename",
    "folder_delete",
    "sync_update",
  ] as const;

  for (const eventName of mutationEvents) {
    socket.on(eventName, (data: unknown) => {
      if (!isEditorOrOwner(socket.data.role)) {
        socket.emit("permission_denied", {
          event: eventName,
          error: "Viewers are not permitted to modify this workspace",
        });
        return;
      }
      const payload = stripWorkspaceId(data);
      if (eventName === "file_delete" && typeof payload.fileId === "string") {
        wsRoom.deleteFile(payload.fileId);
      }
      socket.to(room).emit(eventName, payload);
    });
  }

  // ── Presence, Cursor & Chat (all workspace members) ───────────
  socket.on("presence", (data: unknown) => {
    socket.to(room).emit("presence", stripWorkspaceId(data));
  });

  socket.on("cursor", (data: unknown) => {
    socket.to(room).emit("cursor", stripWorkspaceId(data));
  });

  socket.on("chat_message", (data: unknown) => {
    io.to(room).emit("chat_message", stripWorkspaceId(data));
  });

  socket.on("disconnect", () => {
    clearInterval(membershipTimer);
    console.log(`Client disconnected: ${socket.id} (user=${userId}, workspace=${workspaceId})`);
    roomManager.removeSocket(workspaceId, socket.id);
    io.to(room).emit("user_left", {
      userId,
      timestamp: new Date(),
    });
  });
});

httpServer.listen(PORT, () => {
  console.log(`Real-time server running on port ${PORT}`);
});
