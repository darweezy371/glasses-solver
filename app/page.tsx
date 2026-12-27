"use client";

import { useCallback, useEffect, useRef, useState } from "react";

type View =
  | { name: "camera" }
  | { name: "solving" }
  | { name: "result"; text: string }
  | { name: "error"; title: string; message: string; retry: "camera" | "shutter" };

const MAX_EDGE = 1568;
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

export default function Home() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const cameraRequest = useRef(0);
  const cardRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const busy = useRef(false);
  const shownAt = useRef(0);
  const [view, setView] = useState<View>({ name: "camera" });
  const [ready, setReady] = useState(false);

  const stopCamera = useCallback(() => {
    cameraRequest.current += 1;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  }, []);

  const startCamera = useCallback(async () => {
    stopCamera();
    const request = cameraRequest.current;
    setReady(false);
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error("unsupported");
      const stream = await navigator.mediaDevices.getUserMedia({ video: true });
      if (request !== cameraRequest.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      streamRef.current = stream;
      // Ask for a sharper picture after opening. "ideal" values cannot cause OverconstrainedError.
      await stream
        .getVideoTracks()[0]
        ?.applyConstraints({ width: { ideal: 1280 }, height: { ideal: 1280 } })
        .catch(() => undefined);
      const video = videoRef.current;
      if (!video || request !== cameraRequest.current) return;
      video.srcObject = stream;
      await video.play().catch(() => undefined);
    } catch (err) {
      if (request === cameraRequest.current) setView(cameraError(err));
    }
  }, [stopCamera]);

  // Open the camera on load and warn early if the server has no API key.
  useEffect(() => {
    let active = true;
    void startCamera();
    fetch("/api/solve", { cache: "no-store" })
      .then((res) => res.json())
      .then((data: { configured?: boolean }) => {
        if (active && data.configured === false) {
          setView({
            name: "error",
            title: "API key missing",
            message: "Add ANTHROPIC_API_KEY in your Vercel project settings, redeploy, then tap.",
            retry: "shutter",
          });
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
      stopCamera();
    };
  }, [startCamera, stopCamera]);

  // The glasses can end the camera stream while the display sleeps.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      const track = streamRef.current?.getVideoTracks()[0];
      if (track?.readyState === "ended") void startCamera();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [startCamera]);

  const capture = useCallback(async () => {
    const video = videoRef.current;
    if (busy.current || !video || !video.videoWidth) return;
    busy.current = true;

    try {
      const scale = Math.min(1, MAX_EDGE / Math.max(video.videoWidth, video.videoHeight));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Could not read the camera frame.");
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      const image = canvas.toDataURL("image/jpeg", 0.85).replace(/^data:image\/jpeg;base64,/, "");

      setView({ name: "solving" });
      const res = await fetch("/api/solve", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...accessHeaders() },
        body: JSON.stringify({ image }),
        signal: AbortSignal.timeout(65_000),
      });
      const data = (await res.json().catch(() => ({}))) as { solution?: string; error?: string };
      if (!res.ok || !data.solution) {
        throw new Error(data.error || `Server error (${res.status}).`);
      }
      setView({ name: "result", text: data.solution });
    } catch (err) {
      const timedOut = err instanceof Error && err.name === "TimeoutError";
      setView({
        name: "error",
        title: "Could not solve",
        message: timedOut
          ? "The request timed out. Check your connection."
          : err instanceof Error
            ? err.message
            : "Unknown error.",
        retry: "shutter",
      });
    } finally {
      busy.current = false;
      shownAt.current = Date.now();
    }
  }, []);

  // One action for taps, temple taps and Enter/Space: what it does depends on the screen.
  const activate = useCallback(() => {
    if (view.name === "solving") return;
    if (view.name === "camera") {
      void capture();
      return;
    }
    // Ignore an accidental double tap right after a new screen appears.
    if (Date.now() - shownAt.current < TAP_GUARD_MS) return;
    shownAt.current = Date.now();
    const needsCamera =
      (view.name === "error" && view.retry === "camera") ||
      streamRef.current?.getVideoTracks()[0]?.readyState !== "live";
    setView({ name: "camera" });
    if (needsCamera) void startCamera();
  }, [view, capture, startCamera]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Enter" || event.key === " ") {
        // Stops the focused button from also firing a click.
        event.preventDefault();
        if (!event.repeat) activate();
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (!cardRef.current) return;
        event.preventDefault();
        cardRef.current.scrollBy({ top: event.key === "ArrowDown" ? 180 : -180, behavior: "smooth" });
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === " ") event.preventDefault();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [activate]);

  // Keep a button focused so the glasses always have something to activate.
  useEffect(() => {
    buttonRef.current?.focus({ preventScroll: true });
  }, [view]);

  const [answer, ...rest] = view.name === "result" ? view.text.split("\n") : [""];

  return (
    <main>
      <video
        ref={videoRef}
        className="screen preview"
        autoPlay
        playsInline
        muted
        onLoadedMetadata={() => setReady(true)}
      />

      {view.name === "camera" && (
        <button ref={buttonRef} type="button" className="screen full-button" onClick={activate}>
          <span className="label">{ready ? "Aim at the question" : "Starting camera..."}</span>
          <span className="target" aria-hidden="true" />
          <span className="label">Tap to solve</span>
        </button>
      )}

      {view.name === "solving" && (
        <div className="screen full-button solid" role="status">
          <span className="spinner" aria-hidden="true" />
          <p className="title">Taking photo &amp; solving...</p>
          <p className="message">Hold on a few seconds</p>
        </div>
      )}

      {view.name === "error" && (
        <button ref={buttonRef} type="button" className="screen full-button solid" onClick={activate}>
          <span className="title" role="alert">{view.title}</span>
          <span className="message">{view.message}</span>
          <span className="label">Tap to try again</span>
        </button>
      )}

      {view.name === "result" && (
        <div className="screen result" onClick={activate}>
          <div ref={cardRef} className="card">
            <p className="answer">{answer}</p>
            {rest.join("\n").trim()}
          </div>
          <button ref={buttonRef} type="button" className="next">
            Tap Anywhere for Next Question
          </button>
        </div>
      )}
    </main>
  );
}
