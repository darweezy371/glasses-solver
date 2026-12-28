"use client";

import { useCallback, useEffect, useRef, useState } from "react";

type View =
  | { name: "camera" }
  | { name: "solving"; status: string; elapsed: number }
  | { name: "result"; text: string }
  | { name: "error"; title: string; message: string; retry: "camera" | "lastImage" };

const MAX_EDGE = 640;
const CHUNK_SIZE = 1500;
const TAP_GUARD_MS = 500;

function cameraError(err: unknown): View {
  const name = err instanceof Error ? err.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return {
      name: "error",
      title: "Camera access denied",
      message: "Allow camera access for this site, then tap to try again.",
      retry: "camera",
    };
  }
  return {
    name: "error",
    title: "Camera unavailable",
    message:
      "On Meta glasses you need software v131+, a verified developer account and Developer Mode. Also close other camera apps.",
    retry: "camera",
  };
}

function accessHeaders(): Record<string, string> {
  const code = new URLSearchParams(window.location.search).get("code");
  return code ? { "x-access-code": code } : {};
}

export default function Home() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const reqIdRef = useRef<number>(0);
  const lastImageRef = useRef<string | null>(null);
  const mountedAtRef = useRef<number>(0);

  const [view, setView] = useState<View>({ name: "camera" });
  const [zoom, setZoom] = useState<1 | 2>(1);
  const [configured, setConfigured] = useState<boolean>(true);

  const startCamera = useCallback(async () => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setView({ name: "camera" });

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: "environment",
          width: { ideal: 640 },
          height: { ideal: 480 },
        },
        audio: false,
      });

      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
      }
    } catch (err) {
      setView(cameraError(err));
    }
  }, []);

  useEffect(() => {
    mountedAtRef.current = Date.now();
    fetch("/api/solve")
      .then((r) => r.json())
      .then((d) => {
        if (d && d.configured === false) setConfigured(false);
      })
      .catch(() => {});

    startCamera();
    return () => {
      reqIdRef.current += 1;
      streamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, [startCamera]);

  useEffect(() => {
    if (view.name !== "solving") return;
    const interval = setInterval(() => {
      setView((prev) =>
        prev.name === "solving" ? { ...prev, elapsed: prev.elapsed + 1 } : prev
      );
    }, 1000);
    return () => clearInterval(interval);
  }, [view.name]);

  const sendImageInMicroChunks = useCallback(async (image: string) => {
    lastImageRef.current = image;
    const currentReq = ++reqIdRef.current;
    const uploadId = Math.random().toString(36).slice(2, 10);

    const chunks: string[] = [];
    for (let offset = 0; offset < image.length; offset += CHUNK_SIZE) {
      chunks.push(image.slice(offset, offset + CHUNK_SIZE));
    }

    setView({
      name: "solving",
      status: `Sending 1/${chunks.length}...`,
      elapsed: 0,
    });

    try {
      for (let i = 0; i < chunks.length; i++) {
        if (reqIdRef.current !== currentReq) return;

        setView((prev) =>
          prev.name === "solving"
            ? {
                ...prev,
                status:
                  i === chunks.length - 1
                    ? "Solving on Claude..."
                    : `Sending ${i + 1}/${chunks.length}...`,
              }
            : prev
        );

        const url =
          `/api/solve?id=${uploadId}&i=${i}&n=${chunks.length}&d=` +
          encodeURIComponent(chunks[i]);

        const res = await fetch(url, {
          method: "GET",
          headers: accessHeaders(),
        });

        if (reqIdRef.current !== currentReq) return;

        const data = (await res.json().catch(() => ({}))) as {
          solution?: string;
          error?: string;
        };

        if (!res.ok) {
          setView({
            name: "error",
            title: "Solve failed",
            message: data.error || `Error (${res.status}). Tap to retry.`,
            retry: "lastImage",
          });
          return;
        }

        if (i === chunks.length - 1) {
          setView({
            name: "result",
            text: data.solution || "No answer returned.",
          });
        }
      }
    } catch (err) {
      if (reqIdRef.current !== currentReq) return;
      const msg = err instanceof Error ? err.message : "Connection dropped";
      setView({
        name: "error",
        title: "Network error",
        message: `${msg}. Tap to retry.`,
        retry: "lastImage",
      });
    }
  }, []);

  const snapAndSolve = useCallback(async () => {
    if (Date.now() - mountedAtRef.current < TAP_GUARD_MS) return;

    if (view.name === "solving") {
      reqIdRef.current += 1;
      await startCamera();
      return;
    }

    if (view.name === "error") {
      if (view.retry === "camera") {
        await startCamera();
      } else if (lastImageRef.current) {
        await sendImageInMicroChunks(lastImageRef.current);
      } else {
        await startCamera();
      }
      return;
    }

    if (view.name === "result") {
      await startCamera();
      return;
    }

    const video = videoRef.current;
    if (!video || !video.videoWidth) {
      setView({
        name: "error",
        title: "Camera starting",
        message: "Wait one second and tap again.",
        retry: "camera",
      });
      return;
    }

    // Pause video and yield 1 frame before canvas readback so glasses GPU doesn't OOM
    video.pause();
    await new Promise((r) => setTimeout(r, 60));

    const vw = video.videoWidth;
    const vh = video.videoHeight;

    const cropFactor = zoom === 2 ? 0.5 : 1.0;
    const cropW = Math.round(vw * cropFactor);
    const cropH = Math.round(vh * cropFactor);
    const sx = Math.round((vw - cropW) / 2);
    const sy = Math.round((vh - cropH) / 2);

    const scale = Math.min(1, MAX_EDGE / Math.max(cropW, cropH));
    const outW = Math.round(cropW * scale);
    const outH = Math.round(cropH * scale);

    const canvas = document.createElement("canvas");
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    ctx.drawImage(video, sx, sy, cropW, cropH, 0, 0, outW, outH);
    const image = canvas.toDataURL("image/jpeg", 0.55);

    // Stop camera stream while solving to free glasses RAM
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;

    await sendImageInMicroChunks(image);
  }, [view, zoom, startCamera, sendImageInMicroChunks]);

  return (
    <main
      onClick={snapAndSolve}
      style={{
        width: "100vw",
        height: "100vh",
        backgroundColor: "#000",
        color: "#fff",
        display: "flex",
        flexDirection: "column",
        justifyContent: "space-between",
        padding: "20px",
        boxSizing: "border-box",
        overflow: "hidden",
        fontFamily: "system-ui, sans-serif",
        cursor: "pointer",
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: "10px",
          zIndex: 10,
        }}
      >
        <span style={{ fontSize: "20px", fontWeight: 700, color: "#4ade80" }}>
          {!configured
            ? "MISSING API KEY"
            : view.name === "solving"
            ? `${view.status} (${view.elapsed}s)`
            : view.name === "result"
            ? "TAP TOP FOR NEXT PHOTO"
            : "AIM & TAP TO SOLVE"}
        </span>

        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setZoom((z) => (z === 2 ? 1 : 2));
          }}
          style={{
            background: "#18181b",
            color: "#fff",
            border: "2px solid #4ade80",
            borderRadius: "12px",
            padding: "8px 16px",
            fontSize: "20px",
            fontWeight: 700,
          }}
        >
          {zoom}x ZOOM
        </button>
      </div>

      {view.name === "camera" && (
        <div
          style={{
            position: "relative",
            flex: 1,
            margin: "12px 0",
            borderRadius: "16px",
            overflow: "hidden",
            border: "2px solid #333",
          }}
        >
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            style={{
              width: "100%",
              height: "100%",
              objectFit: "cover",
              transform: zoom === 2 ? "scale(2)" : "scale(1)",
              transformOrigin: "center center",
            }}
          />
          {zoom === 2 && (
            <div
              style={{
                position: "absolute",
                inset: "22%",
                border: "2px dashed rgba(74, 222, 128, 0.85)",
                borderRadius: "12px",
                pointerEvents: "none",
              }}
            />
          )}
        </div>
      )}

      {view.name === "solving" && (
        <div
          style={{
            flex: 1,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            fontSize: "26px",
            fontWeight: 700,
            color: "#4ade80",
            textAlign: "center",
          }}
        >
          Photo locked — look away!
          <br />
          {view.status} ({view.elapsed}s)
        </div>
      )}

      {view.name === "result" && (
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            flex: 1,
            margin: "12px 0",
            overflowY: "auto",
            fontSize: "24px",
            lineHeight: 1.4,
            whiteSpace: "pre-wrap",
            color: "#f8fafc",
          }}
        >
          {view.text}
        </div>
      )}

      {view.name === "error" && (
        <div
          style={{
            flex: 1,
            display: "flex",
            flexDirection: "column",
            justifyContent: "center",
            gap: "12px",
          }}
        >
          <div style={{ fontSize: "26px", fontWeight: 700, color: "#f87171" }}>
            {view.title}
          </div>
          <div style={{ fontSize: "22px", lineHeight: 1.4, color: "#e2e8f0" }}>
            {view.message}
          </div>
        </div>
      )}

      <div
        style={{
          textAlign: "center",
          fontSize: "18px",
          color: "#94a3b8",
        }}
      >
        {view.name === "result"
          ? "Swipe to read • Tap top bar for next photo"
          : "Tap anywhere to snap & solve (Safe 480p)"}
      </div>
    </main>
  );
}
