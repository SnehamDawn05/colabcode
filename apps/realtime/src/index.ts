import { createServer } from "http";
import { Server } from "socket.io";
import dotenv from "dotenv";

dotenv.config();

// Render injects PORT; fall back to REALTIME_PORT for local dev, then 3001
const PORT = parseInt(process.env.PORT || process.env.REALTIME_PORT || "3001", 10);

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
      const allowedOrigins = [
        process.env.NEXT_PUBLIC_API_URL,
        "http://localhost:3000",
        "http://127.0.0.1:3000",
      ].filter(Boolean);
      if (allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(null, true);
    },
    methods: ["GET", "POST"],
    credentials: true,
  },
});

// Store active workspaces and their connections
const workspaces = new Map<string, Set<string>>();
const socketWorkspaces = new Map<string, Set<string>>();

io.on("connection", (socket) => {
  console.log(`Client connected: ${socket.id}`);

  // ── Workspace events ──────────────────────────────────────────
  socket.on("join_workspace", (workspaceId: string) => {
    socket.join(`workspace:${workspaceId}`);
    if (!workspaces.has(workspaceId)) {
      workspaces.set(workspaceId, new Set());
    }
    workspaces.get(workspaceId)!.add(socket.id);

    if (!socketWorkspaces.has(socket.id)) {
      socketWorkspaces.set(socket.id, new Set());
    }
    socketWorkspaces.get(socket.id)!.add(workspaceId);

    io.to(`workspace:${workspaceId}`).emit("user_joined", {
      userId: socket.id,
      timestamp: new Date(),
    });
  });

  socket.on("leave_workspace", (workspaceId: string) => {
    socket.leave(`workspace:${workspaceId}`);
    const ws = workspaces.get(workspaceId);
    if (ws) {
      ws.delete(socket.id);
      if (ws.size === 0) workspaces.delete(workspaceId);
    }
    const sw = socketWorkspaces.get(socket.id);
    if (sw) {
      sw.delete(workspaceId);
      if (sw.size === 0) socketWorkspaces.delete(socket.id);
    }
    io.to(`workspace:${workspaceId}`).emit("user_left", {
      userId: socket.id,
      timestamp: new Date(),
    });
  });

  // ── Real-time File Synchronization ────────────────────────────
  socket.on("file_change", (data) => {
    const { workspaceId, ...payload } = data;
    socket.to(`workspace:${workspaceId}`).emit("file_change", payload);
  });

  socket.on("file_save", (data) => {
    const { workspaceId, ...payload } = data;
    socket.to(`workspace:${workspaceId}`).emit("file_save", payload);
  });

  socket.on("file_create", (data) => {
    const { workspaceId, ...payload } = data;
    socket.to(`workspace:${workspaceId}`).emit("file_create", payload);
  });

  socket.on("file_rename", (data) => {
    const { workspaceId, ...payload } = data;
    socket.to(`workspace:${workspaceId}`).emit("file_rename", payload);
  });

  socket.on("file_delete", (data) => {
    const { workspaceId, ...payload } = data;
    socket.to(`workspace:${workspaceId}`).emit("file_delete", payload);
  });

  // ── Real-time Folder Synchronization ──────────────────────────
  socket.on("folder_create", (data) => {
    const { workspaceId, ...payload } = data;
    socket.to(`workspace:${workspaceId}`).emit("folder_create", payload);
  });

  socket.on("folder_rename", (data) => {
    const { workspaceId, ...payload } = data;
    socket.to(`workspace:${workspaceId}`).emit("folder_rename", payload);
  });

  socket.on("folder_delete", (data) => {
    const { workspaceId, ...payload } = data;
    socket.to(`workspace:${workspaceId}`).emit("folder_delete", payload);
  });

  socket.on("sync_update", (data) => {
    const { workspaceId, ...payload } = data;
    socket.to(`workspace:${workspaceId}`).emit("sync_update", payload);
  });

  socket.on("presence", (data) => {
    const { workspaceId, ...payload } = data;
    socket.to(`workspace:${workspaceId}`).emit("presence", payload);
  });

  socket.on("cursor", (data) => {
    const { workspaceId, ...payload } = data;
    socket.to(`workspace:${workspaceId}`).emit("cursor", payload);
  });

  socket.on("chat_message", (data) => {
    const { workspaceId, ...payload } = data;
    io.to(`workspace:${workspaceId}`).emit("chat_message", payload);
  });

  socket.on("disconnect", () => {
    console.log(`Client disconnected: ${socket.id}`);
    const sw = socketWorkspaces.get(socket.id);
    if (sw) {
      sw.forEach((workspaceId) => {
        const ws = workspaces.get(workspaceId);
        if (ws) {
          ws.delete(socket.id);
          if (ws.size === 0) workspaces.delete(workspaceId);
        }
        io.to(`workspace:${workspaceId}`).emit("user_left", {
          userId: socket.id,
          timestamp: new Date(),
        });
      });
      socketWorkspaces.delete(socket.id);
    }
  });
});

httpServer.listen(PORT, () => {
  console.log(`Real-time server running on port ${PORT}`);

  // In production (e.g. Render), ping public health endpoints every 10 minutes
  // to prevent idle spin-down without relying on external cron jobs.
  if (process.env.NODE_ENV === "production") {
    const realtimeBaseUrl = (
      process.env.RENDER_EXTERNAL_URL || "https://colab-code-realtime.onrender.com"
    ).replace(/\/+$/, "");
    const webBaseUrl = (
      process.env.NEXT_PUBLIC_API_URL || "https://colab-code-web.onrender.com"
    ).replace(/\/+$/, "");

    const pingServices = async () => {
      for (const url of [`${realtimeBaseUrl}/health`, `${webBaseUrl}/api/health`]) {
        try {
          await fetch(url, { signal: AbortSignal.timeout(15000) });
        } catch (err) {
          console.warn(`Keepalive ping failed for ${url}:`, err);
        }
      }
    };

    setInterval(pingServices, 10 * 60 * 1000).unref();
  }
});
