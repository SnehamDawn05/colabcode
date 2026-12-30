"use client";

import { useEffect, useRef, useState } from "react";
import Editor, { OnMount, OnChange, loader } from "@monaco-editor/react";
import type * as Monaco from "monaco-editor";
import type { Socket } from "socket.io-client";
import * as Y from "yjs";
import * as awarenessProtocol from "y-protocols/awareness";
import { IndexeddbPersistence } from "y-indexeddb";

// Configure @monaco-editor/react to load Monaco from the npm package
// (bundled via its own CDN/loader mechanism) instead of webpack chunks.
// This is what properly solves the "Unexpected usage" worker error in Next.js.
loader.config({ monaco: undefined }); // use the default CDN loader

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

interface MonacoEditorProps {
  path?: string;
  fileId?: string;
  socket?: Socket | null;
  isConnected?: boolean;
  value: string;
  onChange?: (value: string) => void;
  language: string;
  readOnly?: boolean;
  theme?: "vs" | "vs-dark";
  onEditorMount?: (editor: Monaco.editor.IStandaloneCodeEditor) => void;
}

export function MonacoEditor({
  path,
  fileId,
  socket,
  isConnected,
  value,
  onChange,
  language,
  readOnly = false,
  theme = "vs-dark",
  onEditorMount,
}: MonacoEditorProps) {
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const [editorReady, setEditorReady] = useState(false);

  const onChangeRef = useRef(onChange);
  const readOnlyRef = useRef(readOnly);
  const socketRef = useRef(socket);
  const initialValueRef = useRef(value);

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    readOnlyRef.current = readOnly;
  }, [readOnly]);

  useEffect(() => {
    socketRef.current = socket;
  }, [socket]);

  useEffect(() => {
    initialValueRef.current = value;
  }, [value]);

  const handleMount: OnMount = (editor) => {
    editorRef.current = editor;
    setEditorReady(true);
    if (onEditorMount) {
      onEditorMount(editor);
    }
  };

  // Fallback onChange handler when Yjs binding is not active
  const handleChange: OnChange = (newValue) => {
    if (!fileId && onChange && newValue !== undefined) {
      onChange(newValue);
    }
  };

  // Wire Yjs CRDT + y-monaco + y-indexeddb + awareness when fileId is provided
  useEffect(() => {
    if (!fileId || !editorReady) return;
    const editor = editorRef.current;
    const model = editor?.getModel();
    if (!editor || !model) return;

    let disposed = false;
    let binding: { destroy: () => void } | null = null;

    const doc = new Y.Doc();
    const yText = doc.getText("content");
    const awareness = new awarenessProtocol.Awareness(doc);

    // Best-effort cleanup of legacy unversioned IndexedDB cache that may hold duplicated CRDT state
    if (typeof indexedDB !== "undefined") {
      try {
        indexedDB.deleteDatabase(`colabcode:file:${fileId}`);
      } catch {
        // Ignore storage cleanup errors
      }
    }

    const persistence = new IndexeddbPersistence(`colabcode:file:v2:${fileId}`, doc);

    // Seed local view with initial DB text only if offline and both server & IndexedDB haven't loaded yet
    persistence.whenSynced.then(() => {
      if (disposed) return;
      if (
        !socketRef.current?.connected &&
        yText.length === 0 &&
        initialValueRef.current
      ) {
        doc.transact(() => {
          if (yText.length === 0) {
            yText.insert(0, initialValueRef.current);
          }
        }, "seed-offline");
      }
    });

    // Notify parent of merged CRDT text (keeps save / run code / tabs in sync)
    const handleTextChange = () => {
      onChangeRef.current?.(yText.toString());
    };
    yText.observe(handleTextChange);

    // Send incremental local Yjs updates to the realtime server
    const handleDocUpdate = (update: Uint8Array, origin: unknown) => {
      if (origin === "remote" || origin === persistence || origin === "seed-offline") {
        return;
      }
      if (readOnlyRef.current) return;
      const activeSocket = socketRef.current;
      if (activeSocket?.connected) {
        activeSocket.emit("yjs_update", { fileId, update });
      }
    };
    doc.on("update", handleDocUpdate);

    // Broadcast local cursor/selection awareness updates
    const handleAwarenessUpdate = (
      changes: { added: number[]; updated: number[]; removed: number[] },
      origin: unknown
    ) => {
      if (origin === "remote") return;
      const changedClients = changes.added.concat(changes.updated, changes.removed);
      if (changedClients.length === 0) return;
      const activeSocket = socketRef.current;
      if (activeSocket?.connected) {
        const update = awarenessProtocol.encodeAwarenessUpdate(awareness, changedClients);
        activeSocket.emit("yjs_awareness", { fileId, update });
      }
    };
    awareness.on("update", handleAwarenessUpdate);

    // Dynamically import y-monaco client-side only to avoid Next.js SSR errors
    import("y-monaco").then(({ MonacoBinding }) => {
      if (disposed) return;
      binding = new MonacoBinding(yText, model, new Set([editor]), awareness);
      if (yText.length > 0) {
        onChangeRef.current?.(yText.toString());
      }
    });

    // Attach Socket.IO listeners for bidirectional Yjs sync
    const handleSyncState = (data: {
      fileId?: string;
      update?: unknown;
      stateVector?: unknown;
    }) => {
      if (data?.fileId !== fileId) return;

      const serverUpdate = toUint8Array(data.update);
      if (serverUpdate && serverUpdate.byteLength > 0) {
        Y.applyUpdate(doc, serverUpdate, "remote");
      }

      // Push back any offline/local CRDT updates the server doesn't have yet
      const serverStateVector = toUint8Array(data.stateVector);
      const activeSocket = socketRef.current;
      if (!readOnlyRef.current && serverStateVector && activeSocket?.connected) {
        const clientDiff = Y.encodeStateAsUpdate(doc, serverStateVector);
        // Empty Yjs update is 2 bytes ([0, 0])
        if (clientDiff.byteLength > 2) {
          activeSocket.emit("yjs_update", { fileId, update: clientDiff });
        }
      }
    };

    const handleRemoteUpdate = (data: { fileId?: string; update?: unknown }) => {
      if (data?.fileId !== fileId) return;
      const update = toUint8Array(data.update);
      if (!update || update.byteLength === 0) return;
      Y.applyUpdate(doc, update, "remote");
    };

    const handleRemoteAwareness = (data: { fileId?: string; update?: unknown }) => {
      if (data?.fileId !== fileId) return;
      const update = toUint8Array(data.update);
      if (!update || update.byteLength === 0) return;
      awarenessProtocol.applyAwarenessUpdate(awareness, update, "remote");
    };

    const requestSync = () => {
      const activeSocket = socketRef.current;
      if (!activeSocket?.connected) return;
      const stateVector = Y.encodeStateVector(doc);
      activeSocket.emit("yjs_sync_request", { fileId, stateVector });
    };

    if (socket) {
      socket.on("yjs_sync_state", handleSyncState);
      socket.on("yjs_update", handleRemoteUpdate);
      socket.on("yjs_awareness", handleRemoteAwareness);
      socket.on("connect", requestSync);

      // Wait for IndexedDB to load before exchanging state vectors so offline edits are included
      persistence.whenSynced.then(() => {
        if (!disposed && socket.connected) {
          requestSync();
        }
      });
    }

    return () => {
      disposed = true;
      if (socket) {
        socket.off("yjs_sync_state", handleSyncState);
        socket.off("yjs_update", handleRemoteUpdate);
        socket.off("yjs_awareness", handleRemoteAwareness);
        socket.off("connect", requestSync);
      }
      awareness.setLocalState(null);
      yText.unobserve(handleTextChange);
      doc.off("update", handleDocUpdate);
      awareness.off("update", handleAwarenessUpdate);
      binding?.destroy();
      awareness.destroy();
      persistence.destroy();
      doc.destroy();
    };
  }, [fileId, socket, editorReady]);

  return (
    <Editor
      height="100%"
      width="100%"
      path={path}
      language={language}
      {...(fileId ? { defaultValue: value } : { value })}
      theme={theme}
      onChange={handleChange}
      onMount={handleMount}
      options={{
        readOnly,
        automaticLayout: true,
        fontSize: 14,
        fontFamily: "Fira Code, monospace",
        lineNumbers: "on",
        minimap: { enabled: true },
        wordWrap: "on",
        formatOnPaste: true,
        formatOnType: true,
        scrollBeyondLastLine: false,
      }}
    />
  );
}
