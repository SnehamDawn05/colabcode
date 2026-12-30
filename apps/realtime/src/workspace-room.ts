import * as Y from "yjs";
import type { PrismaClient } from "@colab-code/db";

const CONTENT_KEY = "content";
const PERSIST_DEBOUNCE_MS = 500;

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

export interface YjsSyncState {
  update: Uint8Array;
  stateVector: Uint8Array;
}

/**
 * Holds authoritative in-memory Yjs CRDT documents for a single workspace.
 * Each file has its own Y.Doc persisted as binary `yjsState` in PostgreSQL
 * so CRDT identity/history survives room eviction and server restarts.
 */
export class WorkspaceRoom {
  private readonly workspaceId: string;
  private readonly prisma: PrismaClient;
  private readonly waitBeforeLoad?: Promise<void>;
  private readonly docs = new Map<string, Y.Doc>();
  private readonly loadingDocs = new Map<string, Promise<Y.Doc | null>>();
  private readonly persistTimers = new Map<string, NodeJS.Timeout>();
  private readonly dirtyDocs = new Set<string>();
  private readonly sockets = new Set<string>();

  constructor(workspaceId: string, prisma: PrismaClient, waitBeforeLoad?: Promise<void>) {
    this.workspaceId = workspaceId;
    this.prisma = prisma;
    this.waitBeforeLoad = waitBeforeLoad;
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
   * Persists a file's encoded Yjs state (and plain text mirror) to PostgreSQL.
   */
  private async persistDoc(fileId: string): Promise<void> {
    const doc = this.docs.get(fileId);
    if (!doc) return;

    const timer = this.persistTimers.get(fileId);
    if (timer) {
      clearTimeout(timer);
      this.persistTimers.delete(fileId);
    }
    this.dirtyDocs.delete(fileId);

    const encoded = Y.encodeStateAsUpdate(doc);
    const content = doc.getText(CONTENT_KEY).toString();

    await this.prisma.file.updateMany({
      where: {
        id: fileId,
        workspaceId: this.workspaceId,
      },
      data: {
        yjsState: Buffer.from(encoded),
        content,
      },
    });
  }

  private schedulePersist(fileId: string): void {
    this.dirtyDocs.add(fileId);
    const existing = this.persistTimers.get(fileId);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this.persistTimers.delete(fileId);
      this.persistDoc(fileId).catch((err) => {
        console.error(`Failed to persist Yjs state for file ${fileId}:`, err);
      });
    }, PERSIST_DEBOUNCE_MS);
    timer.unref();
    this.persistTimers.set(fileId, timer);
  }

  /**
   * Returns the Y.Doc for a file in this workspace.
   * Restores from persisted `yjsState` if available; otherwise seeds ONCE from
   * plain `content` and immediately persists `yjsState` so future reopens keep
   * the exact same CRDT clientID/history instead of duplicating text.
   */
  async getOrCreateDoc(fileId: string): Promise<Y.Doc | null> {
    const existing = this.docs.get(fileId);
    if (existing) return existing;

    const inflight = this.loadingDocs.get(fileId);
    if (inflight) return inflight;

    const promise = (async () => {
      try {
        if (this.waitBeforeLoad) {
          await this.waitBeforeLoad;
        }
        const file = await this.prisma.file.findFirst({
          where: {
            id: fileId,
            workspaceId: this.workspaceId,
          },
          select: { content: true, yjsState: true },
        });

        if (!file) return null;

        const doc = new Y.Doc();
        const savedState = toUint8Array(file.yjsState);

        if (savedState && savedState.byteLength > 0) {
          Y.applyUpdate(doc, savedState, "db-load");
          this.docs.set(fileId, doc);
          return doc;
        }

        // Legacy plain-text file with no persisted Yjs state yet: seed once and save immediately
        const yText = doc.getText(CONTENT_KEY);
        if (file.content) {
          yText.insert(0, file.content);
        }
        this.docs.set(fileId, doc);

        await this.persistDoc(fileId);
        return doc;
      } finally {
        this.loadingDocs.delete(fileId);
      }
    })();

    this.loadingDocs.set(fileId, promise);
    return promise;
  }

  /**
   * Returns both the diff missing from the client's state vector AND the
   * server's own state vector so the client can push back any offline edits.
   */
  async getSyncState(fileId: string, rawStateVector?: unknown): Promise<YjsSyncState | null> {
    const doc = await this.getOrCreateDoc(fileId);
    if (!doc) return null;

    const clientStateVector = rawStateVector ? toUint8Array(rawStateVector) : null;
    const update =
      clientStateVector && clientStateVector.byteLength > 0
        ? Y.encodeStateAsUpdate(doc, clientStateVector)
        : Y.encodeStateAsUpdate(doc);

    return {
      update,
      stateVector: Y.encodeStateVector(doc),
    };
  }

  /**
   * Applies an incremental Yjs update from an authorized EDITOR/OWNER client
   * and schedules persistence to PostgreSQL.
   */
  async applyUpdate(fileId: string, rawUpdate: unknown): Promise<Uint8Array | null> {
    const update = toUint8Array(rawUpdate);
    if (!update || update.byteLength === 0) return null;

    const doc = await this.getOrCreateDoc(fileId);
    if (!doc) return null;

    Y.applyUpdate(doc, update, "remote");
    this.schedulePersist(fileId);
    return update;
  }

  /**
   * Removes and destroys the in-memory Y.Doc for a deleted file.
   */
  deleteFile(fileId: string): void {
    const timer = this.persistTimers.get(fileId);
    if (timer) {
      clearTimeout(timer);
      this.persistTimers.delete(fileId);
    }
    this.dirtyDocs.delete(fileId);

    const doc = this.docs.get(fileId);
    if (doc) {
      doc.destroy();
      this.docs.delete(fileId);
    }
  }

  /**
   * Flushes all dirty Yjs docs to PostgreSQL before releasing memory.
   */
  async flushAll(): Promise<void> {
    const pending = Array.from(this.dirtyDocs);
    await Promise.all(
      pending.map((fileId) =>
        this.persistDoc(fileId).catch((err) => {
          console.error(`Failed to flush Yjs state for file ${fileId}:`, err);
        })
      )
    );
  }

  /**
   * Releases all timers and Yjs docs.
   */
  destroy(): void {
    for (const timer of this.persistTimers.values()) {
      clearTimeout(timer);
    }
    this.persistTimers.clear();
    this.dirtyDocs.clear();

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
  private readonly flushing = new Map<string, Promise<void>>();

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  getOrCreate(workspaceId: string): WorkspaceRoom {
    let room = this.rooms.get(workspaceId);
    if (!room) {
      room = new WorkspaceRoom(workspaceId, this.prisma, this.flushing.get(workspaceId));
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
      this.rooms.delete(workspaceId);
      const flushPromise = room
        .flushAll()
        .catch((err) => {
          console.error(`Failed to flush room ${workspaceId} on close:`, err);
        })
        .finally(() => {
          room.destroy();
          if (this.flushing.get(workspaceId) === flushPromise) {
            this.flushing.delete(workspaceId);
          }
        });
      this.flushing.set(workspaceId, flushPromise);
    }
  }
}
