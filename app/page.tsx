"use client";

import { useCallback, useEffect, useRef, useState } from "react";

type View =
  | { name: "camera" }
  | { name: "solving"; elapsed: number; preview: string; sizeKb: number }
  | { name: "result"; text: string; streaming: boolean }
  | { name: "error"; title: string; message: string; retry: "camera" | "lastImage" };

const MAX_EDGE = 1024;
const TAP_GUARD_MS = 500;
const SOLVE_TIMEOUT_MS = 58000;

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

function processToHighContrastJpeg(
  source: CanvasImageSource,
  srcW: number,
  srcH: number,
  zoom: 1 | 2
): string | null {
  const cropFactor = zoom === 2 ? 0.5 : 1.0;
  const cropW = Math.round(srcW * cropFactor);
  const cropH = Math.round(srcH * cropFactor);
  const sx = Math.round((srcW - cropW) / 2);
  const sy = Math.round((srcH - cropH) / 2);

  const scale = Math.min(1, MAX_EDGE / Math.max(cropW, cropH));
  const outW = Math.round(cropW * scale);
  const outH = Math.round(cropH * scale);

  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  ctx.filter = "grayscale(1) contrast(1.28)";
  ctx.drawImage(source, sx, sy, cropW, cropH, 0, 0, outW, outH);
  return canvas.toDataURL("image/jpeg", 0.72);
}

export default function Home() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const abortRef = useRef<AbortController | null>(null);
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
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
        audio: false,
      });

      const track = stream.getVideoTracks()[0];
      if (track && "applyConstraints" in track) {
        track
          .applyConstraints({
            advanced: [{ focusMode: "continuous" } as MediaTrackConstraintSet],
          })
          .catch(() => {});
      }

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
      abortRef.current?.abort();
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

  const sendImageToClaude = useCallback(async (image: string) => {
    lastImageRef.current = image;
    const controller = new AbortController();
    abortRef.current = controller;
    const timer = setTimeout(() => controller.abort(), SOLVE_TIMEOUT_MS);
    const sizeKb = Math.round((image.length * 3) / 4 / 1024);

    setView({ name: "solving", elapsed: 0, preview: image, sizeKb });

    try {
      const res = await fetch("/api/solve", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...accessHeaders(),
        },
        body: JSON.stringify({ image }),
        signal: controller.signal,
      });

      if (!res.ok) {
        clearTimeout(timer);
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setView({
          name: "error",
          title: "Solve failed",
          message: data.error || "Error (" + res.status + "). Tap to retry same photo.",
          retry: "lastImage",
        });
        return;
      }

      if (!res.body) {
        clearTimeout(timer);
        const text = await res.text();
        setView({ name: "result", text: text || "No answer returned.", streaming: false });
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let accumulated = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        accumulated += decoder.decode(value, { stream: true });
        setView({ name: "result", text: accumulated, streaming: true });
      }

      clearTimeout(timer);
      setView({
        name: "result",
        text: accumulated.trim() || "No answer returned.",
        streaming: false,
      });
    } catch (err) {
      clearTimeout(timer);
      const isAbort = err instanceof Error && err.name === "AbortError";
      const detail = isAbort
        ? "Request timed out (58s)"
        : err instanceof Error
        ? err.message
        : "Connection dropped";
      setView({
        name: "error",
        title: "Network error",
        message: detail + ". Tap to retry the same locked photo.",
        retry: "lastImage",
      });
    } finally {
      abortRef.current = null;
    }
  }, []);

  const handleFilePicked = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (!file) return;

      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          const processed = processToHighContrastJpeg(img, img.width, img.height, 1);
          if (processed) {
            void sendImageToClaude(processed);
          }
        };
        img.src = reader.result as string;
      };
      reader.readAsDataURL(file);
    },
    [sendImageToClaude]
  );

  const snapAndSolve = useCallback(async () => {
    if (Date.now() - mountedAtRef.current < TAP_GUARD_MS) return;

    if (view.name === "solving") {
      abortRef.current?.abort();
      abortRef.current = null;
      setView({ name: "camera" });
      return;
    }

    if (view.name === "error") {
      if (view.retry === "camera") {
        await startCamera();
      } else if (lastImageRef.current) {
        await sendImageToClaude(lastImageRef.current);
      } else {
        setView({ name: "camera" });
      }
      return;
    }

    if (view.name === "result") {
      if (view.streaming) {
        abortRef.current?.abort();
        abortRef.current = null;
      }
      setView({ name: "camera" });
      return;
    }

    const video = videoRef.current;
    if (!video || !video.videoWidth) {
      fileInputRef.current?.click();
      return;
    }

    const image = processToHighContrastJpeg(
      video,
      video.videoWidth,
      video.videoHeight,
      zoom
    );
    if (!image) return;

    await sendImageToClaude(image);
  }, [view, zoom, startCamera, sendImageToClaude]);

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
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        onChange={handleFilePicked}
        style={{ display: "none" }}
      />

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
            ? `UPLOADING ${view.sizeKb}KB (${view.elapsed}s)`
            : view.name === "result"
            ? view.streaming
              ? "WRITING ANSWERS..."
              : "TAP TOP FOR NEXT PHOTO"
            : "TAP ANYWHERE TO SNAP"}
        </span>

        <div style={{ display: "flex", gap: "8px" }}>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              fileInputRef.current?.click();
            }}
            style={{
              background: "#18181b",
              color: "#4ade80",
              border: "2px solid #4ade80",
              borderRadius: "12px",
              padding: "8px 14px",
              fontSize: "18px",
              fontWeight: 700,
            }}
          >
            HD CAM
          </button>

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
              padding: "8px 14px",
              fontSize: "18px",
              fontWeight: 700,
            }}
          >
            {zoom}x
          </button>
        </div>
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
            position: "relative",
            flex: 1,
            margin: "12px 0",
            borderRadius: "16px",
            overflow: "hidden",
            border: "2px solid #4ade80",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <img
            src={view.preview}
            alt="Captured question"
            style={{
              position: "absolute",
              inset: 0,
              width: "100%",
              height: "100%",
              objectFit: "contain",
              opacity: 0.35,
            }}
          />
          <div
            style={{
              position: "relative",
              zIndex: 2,
              fontSize: "24px",
              fontWeight: 700,
              color: "#4ade80",
              textAlign: "center",
              padding: "16px",
              background: "rgba(0,0,0,0.65)",
              borderRadius: "12px",
            }}
          >
            Photo locked ({view.sizeKb}KB) — look away!
            <br />
            Connecting... ({view.elapsed}s)
          </div>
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
          : "Tap anywhere to snap instantly (or tap HD CAM)"}
      </div>
    </main>
  );
}
