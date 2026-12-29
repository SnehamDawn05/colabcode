import * as Y from "yjs";
import type { PrismaClient } from "@colab-code/db";

const CONTENT_KEY = "content";

function toUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (Array.isArray(data)) {
    return Uint8Array.from(data);
  }
  return null;
}

/**
 * Holds authoritative in-memory Yjs CRDT documents for a single workspace.
 * Each file has its own Y.Doc initialized once from PostgreSQL on first access.
 */
export class WorkspaceRoom {
  public readonly workspaceId: string;
  private readonly prisma: PrismaClient;
  private readonly docs = new Map<string, Y.Doc>();
  private readonly loadingDocs = new Map<string, Promise<Y.Doc | null>>();
  private readonly sockets = new Set<string>();

  constructor(workspaceId: string, prisma: PrismaClient) {
    this.workspaceId = workspaceId;
    this.prisma = prisma;
  }

  addSocket(socketId: string): void {
    this.sockets.add(socketId);
  }

  removeSocket(socketId: string): void {
    this.sockets.delete(socketId);
  }

  getSocketCount(): number {
    return this.sockets.size;
  }

  /**
   * Returns the Y.Doc for a file in this workspace, loading its initial text
   * from PostgreSQL once if not yet cached in memory. Returns null if the file
   * does not belong to this workspace.
   */
  async getOrCreateDoc(fileId: string): Promise<Y.Doc | null> {
    const existing = this.docs.get(fileId);
    if (existing) return existing;

    const inflight = this.loadingDocs.get(fileId);
    if (inflight) return inflight;

    const promise = (async () => {
      try {
        const file = await this.prisma.file.findFirst({
          where: {
            id: fileId,
            workspaceId: this.workspaceId,
          },
          select: { content: true },
        });

        if (!file) return null;

        const doc = new Y.Doc();
        const yText = doc.getText(CONTENT_KEY);
        if (file.content) {
          yText.insert(0, file.content);
        }

        this.docs.set(fileId, doc);
        return doc;
      } finally {
        this.loadingDocs.delete(fileId);
      }
    })();

    this.loadingDocs.set(fileId, promise);
    return promise;
  }

  /**
   * Encodes the diff update missing from a client's state vector.
   */
  async getSyncUpdate(fileId: string, rawStateVector?: unknown): Promise<Uint8Array | null> {
    const doc = await this.getOrCreateDoc(fileId);
    if (!doc) return null;

    const stateVector = rawStateVector ? toUint8Array(rawStateVector) : null;
    if (stateVector && stateVector.byteLength > 0) {
      return Y.encodeStateAsUpdate(doc, stateVector);
    }
    return Y.encodeStateAsUpdate(doc);
  }

  /**
   * Applies an incremental Yjs update from an authorized EDITOR/OWNER client.
   * Returns the normalized Uint8Array update to broadcast, or null if invalid.
   */
  async applyUpdate(fileId: string, rawUpdate: unknown): Promise<Uint8Array | null> {
    const update = toUint8Array(rawUpdate);
    if (!update || update.byteLength === 0) return null;

    const doc = await this.getOrCreateDoc(fileId);
    if (!doc) return null;

    Y.applyUpdate(doc, update, "remote");
    return update;
  }

  /**
   * Removes and destroys the in-memory Y.Doc for a deleted file.
   */
  deleteFile(fileId: string): void {
    const doc = this.docs.get(fileId);
    if (doc) {
      doc.destroy();
      this.docs.delete(fileId);
    }
  }

  /**
   * Releases all Yjs docs when the last socket leaves the workspace.
   */
  destroy(): void {
    for (const doc of this.docs.values()) {
      doc.destroy();
    }
    this.docs.clear();
    this.loadingDocs.clear();
    this.sockets.clear();
  }
}

export class WorkspaceRoomManager {
  private readonly prisma: PrismaClient;
  private readonly rooms = new Map<string, WorkspaceRoom>();

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  getOrCreate(workspaceId: string): WorkspaceRoom {
    let room = this.rooms.get(workspaceId);
    if (!room) {
      room = new WorkspaceRoom(workspaceId, this.prisma);
      this.rooms.set(workspaceId, room);
    }
    return room;
  }

  get(workspaceId: string): WorkspaceRoom | undefined {
    return this.rooms.get(workspaceId);
  }

  removeSocket(workspaceId: string, socketId: string): void {
    const room = this.rooms.get(workspaceId);
    if (!room) return;

    room.removeSocket(socketId);
    if (room.getSocketCount() === 0) {
      room.destroy();
      this.rooms.delete(workspaceId);
    }
  }
}
