"use client";


import { useCallback, useEffect, useRef, useState } from "react";


type View =
  | { name: "camera" }
  | { name: "solving" }
  | { name: "result"; text: string }
  | { name: "error"; title: string; message: string; retry: "camera" | "shutter" };


const MAX_EDGE = 2048;
const TAP_GUARD_MS = 700;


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


// Gentle 3x3 unsharp kernel to keep thin horizontal strokes (like the flat base of a 2) crisp
function sharpenCanvas(ctx: CanvasRenderingContext2D, w: number, h: number) {
  const img = ctx.getImageData(0, 0, w, h);
  const src = img.data;
  const out = new Uint8ClampedArray(src.length);
  const row = w * 4;


  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * row + x * 4;
      for (let c = 0; c < 3; c++) {
        const val =
          5 * src[i + c] -
          src[i - 4 + c] -
          src[i + 4 + c] -
          src[i - row + c] -
          src[i + row + c];
        out[i + c] = val;
      }
      out[i + 3] = 255;
    }
  }
  img.data.set(out);
  ctx.putImageData(img, 0, 0);
}


export default function Home() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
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
          width: { ideal: 4032 },
          height: { ideal: 3024 },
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
      streamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, [startCamera]);


  const snapAndSolve = useCallback(async () => {
    if (Date.now() - mountedAtRef.current < TAP_GUARD_MS) return;
    if (view.name === "solving") return;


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
    const track = streamRef.current?.getVideoTracks()[0];
    if (!video || !video.videoWidth || !track) {
      setView({
        name: "error",
        title: "Camera starting",
        message: "Wait one second and tap again.",
        retry: "shutter",
      });
      return;
    }


    setView({ name: "solving" });


    let source: CanvasImageSource = video;
    let srcW = video.videoWidth;
    let srcH = video.videoHeight;


    try {
      const WinWithCapture = window as unknown as {
        ImageCapture?: new (t: MediaStreamTrack) => { takePhoto: () => Promise<Blob> };
      };
      if (WinWithCapture.ImageCapture) {
        const capturer = new WinWithCapture.ImageCapture(track);
        const blob = await capturer.takePhoto();
        const bitmap = await createImageBitmap(blob);
        source = bitmap;
        srcW = bitmap.width;
        srcH = bitmap.height;
      }
    } catch {
      // Fall back cleanly to live video frame
    }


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
    if (!ctx) return;


    ctx.drawImage(source, sx, sy, cropW, cropH, 0, 0, outW, outH);
    sharpenCanvas(ctx, outW, outH);
    const image = canvas.toDataURL("image/jpeg", 0.96);


    try {
      const res = await fetch("/api/solve", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...accessHeaders(),
        },
        body: JSON.stringify({ image }),
      });


      const data = await res.json().catch(() => ({}));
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
    } catch {
      setView({
        name: "error",
        title: "Network error",
        message: "Check your iPhone connection and tap to retry.",
        retry: "shutter",
      });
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
            ? "THINKING..."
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
          Reading &amp; solving...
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
          : "Tap anywhere to capture & solve"}
      </div>
    </main>
  );
}"use client";


import { useCallback, useEffect, useRef, useState } from "react";


type View =
  | { name: "camera" }
  | { name: "solving" }
  | { name: "result"; text: string }
  | { name: "error"; title: string; message: string; retry: "camera" | "shutter" };


const MAX_EDGE = 2048;
const TAP_GUARD_MS = 700;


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


// Gentle 3x3 unsharp kernel to keep thin horizontal strokes (like the flat base of a 2) crisp
function sharpenCanvas(ctx: CanvasRenderingContext2D, w: number, h: number) {
  const img = ctx.getImageData(0, 0, w, h);
  const src = img.data;
  const out = new Uint8ClampedArray(src.length);
  const row = w * 4;


  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * row + x * 4;
      for (let c = 0; c < 3; c++) {
        const val =
          5 * src[i + c] -
          src[i - 4 + c] -
          src[i + 4 + c] -
          src[i - row + c] -
          src[i + row + c];
        out[i + c] = val;
      }
      out[i + 3] = 255;
    }
  }
  img.data.set(out);
  ctx.putImageData(img, 0, 0);
}


export default function Home() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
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
          width: { ideal: 4032 },
          height: { ideal: 3024 },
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
      streamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, [startCamera]);


  const snapAndSolve = useCallback(async () => {
    if (Date.now() - mountedAtRef.current < TAP_GUARD_MS) return;
    if (view.name === "solving") return;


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
    const track = streamRef.current?.getVideoTracks()[0];
    if (!video || !video.videoWidth || !track) {
      setView({
        name: "error",
        title: "Camera starting",
        message: "Wait one second and tap again.",
        retry: "shutter",
      });
      return;
    }


    setView({ name: "solving" });


    let source: CanvasImageSource = video;
    let srcW = video.videoWidth;
    let srcH = video.videoHeight;


    try {
      const WinWithCapture = window as unknown as {
        ImageCapture?: new (t: MediaStreamTrack) => { takePhoto: () => Promise<Blob> };
      };
      if (WinWithCapture.ImageCapture) {
        const capturer = new WinWithCapture.ImageCapture(track);
        const blob = await capturer.takePhoto();
        const bitmap = await createImageBitmap(blob);
        source = bitmap;
        srcW = bitmap.width;
        srcH = bitmap.height;
      }
    } catch {
      // Fall back cleanly to live video frame
    }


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
    if (!ctx) return;


    ctx.drawImage(source, sx, sy, cropW, cropH, 0, 0, outW, outH);
    sharpenCanvas(ctx, outW, outH);
    const image = canvas.toDataURL("image/jpeg", 0.96);


    try {
      const res = await fetch("/api/solve", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...accessHeaders(),
        },
        body: JSON.stringify({ image }),
      });


      const data = await res.json().catch(() => ({}));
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
    } catch {
      setView({
        name: "error",
        title: "Network error",
        message: "Check your iPhone connection and tap to retry.",
        retry: "shutter",
      });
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
            ? "THINKING..."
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
          Reading &amp; solving...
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
          : "Tap anywhere to capture & solve"}
      </div>
    </main>
  );
}
