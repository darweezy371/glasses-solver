"use client";

import { useCallback, useEffect, useRef, useState } from "react";

type View =
  | { name: "camera" }
  | { name: "solving"; elapsed: number }
  | { name: "result"; text: string }
  | { name: "error"; title: string; message: string; retry: "camera" | "lastImage" };

const TAP_GUARD_MS = 500;
const MAX_URL_PARAM_CHARS = 7400; // Fits safely inside Netlify/Vercel GET URL limits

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

function encodeSharpDocumentJpeg(
  video: HTMLVideoElement,
  zoom: 1 | 2
): string | null {
  const vw = video.videoWidth;
  const vh = video.videoHeight;

  const cropFactor = zoom === 2 ? 0.5 : 1.0;
  const cropW = Math.round(vw * cropFactor);
  const cropH = Math.round(vh * cropFactor);
  const sx = Math.round((vw - cropW) / 2);
  const sy = Math.round((vh - cropH) / 2);

  // High-contrast grayscale lets 768px-960px sharp text fit inside a single GET request
  const presets: [number, number][] = [
    [960, 0.55],
    [832, 0.48],
    [720, 0.42],
    [640, 0.36],
  ];

  let fallback = "";
  for (const [maxEdge, quality] of presets) {
    const scale = Math.min(1, maxEdge / Math.max(cropW, cropH));
    const outW = Math.round(cropW * scale);
    const outH = Math.round(cropH * scale);

    const canvas = document.createElement("canvas");
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.filter = "grayscale(1) contrast(1.35) brightness(1.04)";
    ctx.drawImage(video, sx, sy, cropW, cropH, 0, 0, outW, outH);

    const dataUrl = canvas.toDataURL("image/jpeg", quality);
    const base64Only = dataUrl.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "");
    fallback = base64Only;

    if (encodeURIComponent(base64Only).length <= MAX_URL_PARAM_CHARS) {
      return base64Only;
    }
  }
  return fallback;
}

export default function Home() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const reqIdRef = useRef<number>(0);
  const lastBase64Ref = useRef<string | null>(null);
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
          width: { ideal: 1280 },
          height: { ideal: 720 },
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

  const sendBase64ToClaude = useCallback(async (base64Only: string) => {
    lastBase64Ref.current = base64Only;
    const currentReq = ++reqIdRef.current;

    setView({ name: "solving", elapsed: 0 });

    try {
      const url = `/api/solve?d=${encodeURIComponent(base64Only)}`;

      const res = await fetch(url, {
        method: "GET",
        headers: accessHeaders(),
      });

      if (reqIdRef.current !== currentReq) return;

      const data = (await res.json().catch(() => ({}))) as {
        solution?: string;
        error?: string;
      };

      if (reqIdRef.current !== currentReq) return;

      if (!res.ok) {
        setView({
          name: "error",
          title: "Solve failed",
          message: data.error || `Error (${res.status}). Tap to retry.`,
          retry: "lastImage",
        });
        return;
      }

      setView({
        name: "result",
        text: data.solution || "No answer returned.",
      });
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
      } else if (lastBase64Ref.current) {
        await sendBase64ToClaude(lastBase64Ref.current);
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

    video.pause();
    await new Promise((r) => setTimeout(r, 80));

    const base64Only = encodeSharpDocumentJpeg(video, zoom);
    if (!base64Only) return;

    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;

    await sendBase64ToClaude(base64Only);
  }, [view, zoom, startCamera, sendBase64ToClaude]);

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
            ? `THINKING & SOLVING... (${view.elapsed}s)`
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
          Thinking &amp; solving... ({view.elapsed}s)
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
          : "Tap anywhere to snap & solve (HD Crisp)"}
      </div>
    </main>
  );
}
