/*
  Gets a video ready for the site, in the browser, before the Studio page uploads it:
  H.264 MP4 (plays everywhere), at most 1280px on its long side, up to a minute long,
  with the phone's hidden details (including where it was filmed) left out.

  The converter (js/vendor/mediabunny.min.mjs, MPL-2.0) loads only when a video is added.
*/
(function (root) {
  "use strict";

  const MAX_PX = 1280;
  const MAX_SECONDS = 60;
  const MAX_FPS = 30;
  const BITRATE = 2.5e6;
  const MAX_BYTES = 30 * 1024 * 1024;   // keeps uploads within what GitHub accepts in one request
  const COVER_QUALITY = 0.82;

  const isVideo = (f) => f.type.startsWith("video/") || /\.(mp4|m4v|mov|webm|mkv)$/i.test(f.name);

  // Errors whose message can be shown as is
  class VideoError extends Error {}

  /* → { video: Blob, poster: Blob, w, h, lostSound }
     onProgress gets 0–1. signal (an AbortSignal) stops the work. */
  async function prepare(file, { sound = true, onProgress = () => {}, signal } = {}) {
    let MB;
    try { MB = await import("./vendor/mediabunny.min.mjs"); }
    catch { throw new VideoError("The video converter couldn't load. Check your connection and try again."); }

    const input = new MB.Input({ source: new MB.BlobSource(file), formats: MB.ALL_FORMATS });
    try {
      const track = await input.getPrimaryVideoTrack().catch(() => null);
      if (!track) throw new VideoError("This file couldn't be read as a video. Try an MP4 or MOV.");
      const start = Math.max(0, await track.getFirstTimestamp());
      const seconds = (await track.computeDuration()) - start;
      if (seconds > MAX_SECONDS + 0.5) {
        throw new VideoError(`This video is ${Math.round(seconds)} seconds long. Trim it to ${MAX_SECONDS} seconds or less and add it again.`);
      }

      const srcW = await track.getDisplayWidth(), srcH = await track.getDisplayHeight();
      const scale = Math.min(1, MAX_PX / Math.max(srcW, srcH));
      const even = (v) => Math.max(2, Math.round((v * scale) / 2) * 2);
      const w = even(srcW), h = even(srcH);
      const fps = (await track.computePacketStats(120)).averagePacketRate;

      const canEncode = await MB.canEncodeVideo("avc", { width: w, height: h, quality: new MB.Quality({ bitrate: BITRATE }) });
      const canDecode = await track.canDecode();
      const isH264 = (await track.getCodec()) === "avc";
      if (!canDecode || (!canEncode && !isH264)) {
        throw new VideoError("This browser can't convert this video. Try adding it from Chrome, or from your phone.");
      }

      // Without an encoder, an H.264 video still goes through as it is, minus the hidden details
      const video = canEncode
        ? { codec: "avc", width: w, height: h, fit: "fill", quality: new MB.Quality({ bitrate: BITRATE }),
            keyFrameInterval: 2, forceTranscode: true, allowTransformationMetadata: false,
            ...(fps > MAX_FPS + 1 ? { frameRate: MAX_FPS } : {}) }
        : {};
      const target = new MB.BufferTarget();
      const job = await MB.Conversion.init({
        input,
        output: new MB.Output({ format: new MB.Mp4OutputFormat({ fastStart: "in-memory" }), target }),
        tracks: "primary",
        video,
        audio: sound ? {} : { discard: true },
        tags: () => ({}),   // phones store the filming location here
        showWarnings: false,
      });
      if (!job.isValid || !job.utilizedTracks.some((t) => t.type === "video")) {
        throw new VideoError("This browser can't convert this video. Try adding it from Chrome, or from your phone.");
      }
      const stop = () => job.cancel();
      if (signal?.aborted) throw new VideoError("Stopped.");
      signal?.addEventListener("abort", stop, { once: true });
      job.onProgress = onProgress;
      try { await job.execute(); } finally { signal?.removeEventListener("abort", stop); }

      const blob = new Blob([target.buffer], { type: "video/mp4" });
      if (blob.size > MAX_BYTES) throw new VideoError("This video is too large. Trim it shorter and add it again.");

      // Still image shown before it plays: a moment in, past any shake from pressing record
      const sink = new MB.CanvasSink(track, { width: w, height: h, fit: "fill" });
      const frame = await sink.getCanvas(start + Math.min(1, seconds / 3));
      if (!frame) throw new VideoError("This file couldn't be read as a video. Try an MP4 or MOV.");
      const poster = frame.canvas.convertToBlob
        ? await frame.canvas.convertToBlob({ type: "image/jpeg", quality: COVER_QUALITY })
        : await new Promise((r) => frame.canvas.toBlob(r, "image/jpeg", COVER_QUALITY));

      const lostSound = sound && job.discardedTracks.some((d) => d.track.type === "audio" && d.reason !== "max_track_count_of_type_reached");
      return { video: blob, poster, w, h, lostSound };
    } finally {
      input.dispose();
    }
  }

  root.StudioVideo = { isVideo, prepare, VideoError, MAX_SECONDS };
})(window);
