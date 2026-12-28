"use client";

import { useCallback, useEffect, useRef, useState } from "react";

type View =
  | { name: "camera" }
  | { name: "solving"; elapsed: number }
  | { name: "result"; text: string }
  | { name: "error"; title: string; message: string; retry: "camera" | "shutter" };

const MAX_EDGE = 1568;
const TAP_GUARD_MS = 700;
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

function sharpnessScore(ctx: CanvasRenderingContext2D, w: number, h: number): number {
  const sampleW = Math.min(w, 320);
  const sampleH = Math.min(h, 320);
  const sx = Math.floor((w - sampleW) / 2);
  const sy = Math.floor((h - sampleH) / 2);
  const data = ctx.getImageData(sx, sy, sampleW, sampleH).data;
  let sum = 0;
  for (let y = 1; y < sampleH - 1; y += 2) {
    for (let x = 1; x < sampleW - 1; x += 2) {
      const i = (y * sampleW + x) * 4;
      const center = data[i];
      const right = data[i + 4];
      const down = data[i + sampleW * 4];
      sum += Math.abs(center - right) + Math.abs(center - down);
    }
  }
  return sum;
}

async function captureSharpestFrame(
  video: HTMLVideoElement,
  zoom: 1 | 2
): Promise<string | null> {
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

  let bestDataUrl: string | null = null;
  let bestScore = -1;

  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, 75));
    }
    const canvas = document.createElement("canvas");
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext("2d");
    if (!ctx) continue;

    ctx.filter = "grayscale(1) contrast(1.28)";
    ctx.drawImage(video, sx, sy, cropW, cropH, 0, 0, outW, outH);

    const score = sharpnessScore(ctx, outW, outH);
    if (score > bestScore) {
      bestScore = score;
      bestDataUrl = canvas.toDataURL("image/jpeg", 0.88);
    }
  }

  return bestDataUrl;
}

export default function Home() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const abortRef = useRef<AbortController | null>(null);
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
        prev.name === "solving" ? { name: "solving", elapsed: prev.elapsed + 1 } : prev
      );
    }, 1000);
    return () => clearInterval(interval);
  }, [view.name]);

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
      } else {
        setView({ name: "camera" });
      }
      return;
    }

    if (view.name === "result") {
      setView({ name: "camera" });
      return;
    }

    const video = videoRef.current;
    if (!video || !video.videoWidth) {
      setView({
        name: "error",
        title: "Camera starting",
        message: "Wait one second and tap again.",
        retry: "shutter",
      });
      return;
    }

    setView({ name: "solving", elapsed: 0 });

    const image = await captureSharpestFrame(video, zoom);
    if (!image) {
      setView({ name: "camera" });
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    const timer = setTimeout(() => controller.abort(), SOLVE_TIMEOUT_MS);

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

      clearTimeout(timer);

      const data = (await res.json().catch(() => ({}))) as {
        solution?: string;
        error?: string;
      };

      if (!res.ok) {
        setView({
          name: "error",
          title: "Solve failed",
          message: data.error || "Error (" + res.status + "). Tap to try again.",
          retry: "shutter",
        });
        return;
      }

      setView({ name: "result", text: data.solution || "No answer returned." });
    } catch (err) {
      clearTimeout(timer);
      const isAbort = err instanceof Error && err.name === "AbortError";
      const detail = isAbort ? "Request timed out (58s)" : err instanceof Error ? err.message : "Connection dropped";
      setView({
        name: "error",
        title: "Network error",
        message: detail + ". Check iPhone Bluetooth/internet and tap to retry.",
        retry: "shutter",
      });
    } finally {
      abortRef.current = null;
    }
  }, [view, zoom, startCamera]);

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
          zIndex: 10,
        }}
      >
        <span style={{ fontSize: "20px", fontWeight: 700, color: "#4ade80" }}>
          {!configured
            ? "MISSING API KEY"
            : view.name === "solving"
            ? `VERIFYING... (${view.elapsed}s)`
            : view.name === "result"
            ? "TAP TOP TO SNAP NEXT"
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
            color: "#4ade80",
            textAlign: "center",
          }}
        >
          Reading &amp; double-checking... ({view.elapsed}s)
          <br />
          (Tap anywhere to cancel)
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
          : "Hold steady (~1.5–2 ft) & tap to solve"}
      </div>
    </main>
  );
}
