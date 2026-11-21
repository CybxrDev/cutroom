"""Measurements and masks for repairing footage, and beat times. One JSON result on stdout, progress lines on stderr.

  colours <ffmpeg> <video> <start> <duration> <samples> <width> <height> <filter>   light and skin of a stretch, sampled
  motion <ffmpeg> <video> <start> <frames> <fps> <width> <height> <filter>          camera movement between frames
  warp <ffmpeg> <video> <plan.json> <out>                                           writes the steadied picture
  people <ffmpeg> <video> <start> <frames> <fps> <width> <height> <filter> <fine|quick> <out>   person mask as a video
  key <ffmpeg> <video> <start> <duration> <samples> <width> <height> <filter>       finds a plain screen behind the subject
  beats <pcm>                                                                        tempo and beat times

<filter> scales to <width>x<height> and ends in bt709 yuv420p, HDR converted. <pcm> is 22050Hz mono signed 16-bit without a header.
"""
import json
import math
import subprocess
import sys
from pathlib import Path

import numpy as np

MODELS = Path(__file__).parent / "models"


def progress(fraction):
    print(f"progress {min(1, fraction):.4f}", file=sys.stderr, flush=True)


# ---------- reading and writing pictures ----------

SAFE = ["-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,avi,mpegts,mpeg,mxf,asf,flv,dv,gif"]
# <filter> ends in bt709 video range; without saying so ffmpeg would assume the old matrix.
RGB = "scale=in_color_matrix=bt709:in_range=tv"


class Frames:
    """Decoded frames of a stretch, one array at a time."""

    def __init__(self, ffmpeg, video, start, filters, w, h, layout="bgr24", limit=None, duration=None):
        self.shape = (h, w, 4 if layout == "bgra" else 3)
        self.size = w * h * self.shape[2]
        cut = ["-t", f"{duration:.6f}"] if duration else []
        self.process = subprocess.Popen(
            [ffmpeg, "-v", "error", "-nostdin", "-ss", f"{start:.6f}", *cut, *SAFE, "-i", video, "-map", "0:V:0", "-an", "-sn", *(["-fps_mode", "passthrough"] if duration else []),
             "-vf", f"{filters},{RGB}", *(["-frames:v", str(limit)] if limit else []),
             "-pix_fmt", layout, "-f", "rawvideo", "-"], stdout=subprocess.PIPE)

    def __iter__(self):
        while len(raw := self.process.stdout.read(self.size)) == self.size:
            yield np.frombuffer(bytearray(raw), np.uint8).reshape(self.shape)
        if self.process.wait() != 0:
            sys.exit("ffmpeg could not decode the video")


def every(step, filters):
    """The first frame at or after each step."""
    return f"select='gte(t+0.001,selected_n*{step:.6f})',{filters}"


def linear(v):
    v = np.asarray(v, np.float32) / 255
    return np.where(v <= 0.04045, v / 12.92, ((v + 0.055) / 1.055) ** 2.4)


# ---------- colour ----------

def skin_of(frame, boxes):
    """Linear RGB of the skin in the biggest face, or None. Eyes, beard, glasses and coloured light fall outside the middle half."""
    import cv2
    if boxes is None:
        return None
    x, y, w, h = max(boxes, key=lambda b: b[2] * b[3])[:4]
    area = frame[max(0, int(y + 0.2 * h)):int(y + 0.8 * h), max(0, int(x + 0.2 * w)):int(x + 0.8 * w)].reshape(-1, 1, 3)
    if len(area) < 60:
        return None
    ycc = cv2.cvtColor(area, cv2.COLOR_BGR2YCrCb).reshape(-1, 3)
    # Nearly black or blown-out pixels carry no colour.
    good = (ycc[:, 0] > 25) & (ycc[:, 0] < 250) & (area.reshape(-1, 3).max(1) < 254)
    if good.mean() < 0.3:
        return None
    lum = ycc[good, 0]
    mid = (lum >= np.percentile(lum, 35)) & (lum <= np.percentile(lum, 85))
    return linear(np.median(area.reshape(-1, 3)[good][mid], axis=0)[::-1])


def colours(ffmpeg, video, start, duration, samples, w, h, filters):
    import cv2
    start, duration, samples, w, h = float(start), float(duration), int(samples), int(w), int(h)
    net = cv2.FaceDetectorYN.create(str(MODELS / "face_detection_yunet_2023mar.onnx"), "", (w, h), 0.7, 0.3, 20)
    out = []
    step = duration / samples
    for i, frame in enumerate(Frames(ffmpeg, video, start + step / 2, every(step, filters), w, h, limit=samples, duration=duration - step / 2)):
        lum = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        rgb = linear(frame.reshape(-1, 3)[:, ::-1])
        # Colour is judged on middle tones only: black and blown-out areas say nothing about the light.
        mid = (lum.reshape(-1) > 40) & (lum.reshape(-1) < 235)
        skin = skin_of(frame, net.detect(frame)[1])
        out.append({
            "t": round(start + (i + 0.5) * step, 3),
            "light": [round(float(v) / 255, 4) for v in np.percentile(lum, [2, 25, 50, 75, 98])],
            "blown": round(float((lum > 250).mean()), 4),
            "mean": [round(float(v), 5) for v in (np.median(rgb[mid], axis=0) if mid.mean() > 0.05 else np.median(rgb, axis=0))],
            **({"skin": [round(float(v), 5) for v in skin]} if skin is not None else {}),
        })
    return {"samples": out}


# ---------- steadying ----------

def motion(ffmpeg, video, start, frames, fps, w, h, filters):
    """Per frame: movement from the frame before (dx, dy as part of the width; turn in radians; log of scale), how much of the picture agrees, and leftover."""
    import cv2
    cv2.setRNGSeed(1)
    start, frames, w, h = float(start), int(frames), int(w), int(h)
    before, points, out = None, None, []
    for i, frame in enumerate(Frames(ffmpeg, video, start, f"fps={fps}:start_time=0,{filters}", w, h, limit=frames)):
        grey = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        found = [0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
        if before is not None:
            points = spread_points(before)
            if points is not None and len(points) >= 12:
                there, ok, _ = cv2.calcOpticalFlowPyrLK(before, grey, points, None, winSize=(21, 21), maxLevel=4)
                back, ok2, _ = cv2.calcOpticalFlowPyrLK(grey, before, there, None, winSize=(21, 21), maxLevel=4)
                good = (ok.ravel() == 1) & (ok2.ravel() == 1) & (np.abs(back - points).reshape(-1, 2).max(1) < 0.7)
                a, b = points[good].reshape(-1, 2) - [w / 2, h / 2], there[good].reshape(-1, 2) - [w / 2, h / 2]
                if len(a) >= 10:
                    m, inside = cv2.estimateAffinePartial2D(a, b, method=cv2.RANSAC, ransacReprojThreshold=1.0, maxIters=3000, confidence=0.995)
                    if m is not None:
                        inside = inside.ravel() == 1
                        left = np.hypot(*((a @ m[:, :2].T + m[:, 2]) - b)[inside].T)
                        # Share of all points tried, so a hard cut or a blur counts as low agreement.
                        found = [m[0, 2] / w, m[1, 2] / w, math.atan2(m[1, 0], m[0, 0]), math.log(max(1e-3, math.hypot(m[0, 0], m[1, 0]))),
                                 inside.sum() / len(points), float(np.median(left)) / w if inside.any() else 0]
        out.append([round(float(v), 7) for v in found])
        before = grey
        if i % 30 == 0:
            progress(i / frames)
    return {"frames": out}


def spread_points(grey):
    """Corners from every part of the picture, so a face or a hand cannot outvote the scene."""
    import cv2
    h, w = grey.shape
    rows, cols, found = 5, 8, []
    for r in range(rows):
        for c in range(cols):
            y, x = r * h // rows, c * w // cols
            p = cv2.goodFeaturesToTrack(grey[y:y + h // rows, x:x + w // cols], 10, 0.02, 7)
            if p is not None:
                found.append(p + np.float32([x, y]))
    return np.concatenate(found).astype(np.float32) if found else None


def warp(ffmpeg, video, plan, out):
    """plan: start, fps, w, h, filter, encode, matrices (2x3, from output pixel to source pixel) for every frame."""
    import cv2
    plan = json.loads(Path(plan).read_text())
    w, h, todo = plan["w"], plan["h"], plan["matrices"]
    writer = subprocess.Popen(
        [ffmpeg, "-v", "error", "-nostdin", "-y", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{w}x{h}", "-r", str(plan["fps"]), "-i", "-",
         "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p", *plan["encode"],
         "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", out], stdin=subprocess.PIPE)
    done = 0
    for i, frame in enumerate(Frames(ffmpeg, video, plan["start"], f"fps={plan['fps']}:start_time=0,{plan['filter']}", w, h, limit=len(todo))):
        m = np.array(todo[i], np.float64).reshape(2, 3)
        writer.stdin.write(cv2.warpAffine(frame, m, (w, h), flags=cv2.INTER_CUBIC | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_REPLICATE).tobytes())
        done = i + 1
        if i % 15 == 0:
            progress(done / len(todo))
    writer.stdin.close()
    if writer.wait() != 0:
        sys.exit("ffmpeg could not write the steadied picture")
    return {"frames": done}


# ---------- cutting out ----------

def people(ffmpeg, video, start, frames, fps, w, h, filters, quality, out):
    """Apple's person segmentation (macOS 12 and later). One request object for all frames keeps the edge calm over time."""
    try:
        import objc
        import Quartz as Q
        import Vision
    except ImportError:
        sys.exit("Cutting people out needs macOS 12 or later on this Mac")
    start, frames, w, h = float(start), int(frames), int(w), int(h)
    request = Vision.VNGeneratePersonSegmentationRequest.alloc().initWithCompletionHandler_(None)
    request.setQualityLevel_(Vision.VNGeneratePersonSegmentationRequestQualityLevelAccurate if quality == "fine"
                             else Vision.VNGeneratePersonSegmentationRequestQualityLevelBalanced)
    request.setOutputPixelFormat_(Q.kCVPixelFormatType_OneComponent8)
    handler = Vision.VNSequenceRequestHandler.alloc().init()
    writer, cover, change, soft, gaps, small_before = None, [], [], [], [], None
    # Drops the faint haze over chairs and dark corners, and pulls the edge in a little where the old background shines through.
    low, high = (0.25, 0.92) if quality == "fine" else (0.2, 0.85)
    levels = np.clip((np.arange(256) / 255 - low) / (high - low), 0, 1)
    levels = (255 * levels * levels * (3 - 2 * levels) + 0.5).astype(np.uint8)
    for i, frame in enumerate(Frames(ffmpeg, video, start, f"fps={fps}:start_time=0,{filters}", w, h, "bgra", limit=frames)):
        with objc.autorelease_pool():
            status, buffer = Q.CVPixelBufferCreateWithBytes(None, w, h, Q.kCVPixelFormatType_32BGRA, frame.reshape(-1).data, w * 4, None, None, None, None)
            if status != 0:
                sys.exit("macOS did not accept a frame for cutting out")
            ok, error = handler.performRequests_onCVPixelBuffer_error_([request], buffer, None)
            if not ok:
                sys.exit(f"macOS could not cut out the person: {error.localizedDescription() if error else 'unknown reason'}")
            mask = request.results()[0].pixelBuffer()
            Q.CVPixelBufferLockBaseAddress(mask, 1)
            mw, mh, stride = Q.CVPixelBufferGetWidth(mask), Q.CVPixelBufferGetHeight(mask), Q.CVPixelBufferGetBytesPerRow(mask)
            grey = np.frombuffer(Q.CVPixelBufferGetBaseAddress(mask).as_buffer(stride * mh), np.uint8).reshape(mh, stride)[:, :mw].copy()
            Q.CVPixelBufferUnlockBaseAddress(mask, 1)
        if writer is None:
            writer = subprocess.Popen(
                [ffmpeg, "-v", "error", "-nostdin", "-y", "-f", "rawvideo", "-pix_fmt", "gray", "-s", f"{mw}x{mh}", "-r", str(fps), "-i", "-",
                 "-vf", f"scale={min(w, max(mw, 960))}:{min(h, round(min(w, max(mw, 960)) * h / w / 2) * 2)}:flags=bicubic,format=gray", "-c:v", "ffv1", "-level", "3", "-g", "1", out],
                stdin=subprocess.PIPE)
        grey = levels[grey]
        writer.stdin.write(grey.tobytes())
        small = grey[::max(1, mh // 192), ::max(1, mw // 256)].astype(np.float32) / 255
        cover.append(float(small.mean()))
        soft.append(float(((small > 0.1) & (small < 0.9)).sum() / max(1.0, (small > 0.5).sum())))
        change.append(float(np.abs(small - small_before).sum() / max(1.0, (small > 0.5).sum())) if small_before is not None else 0.0)
        # Not person, yet below one: a microphone, a desk or a laptop stands in front.
        body = small > 0.5
        gaps.append(float((np.maximum.accumulate(body, axis=0) & ~body).sum() / max(1, body.sum())))
        small_before = small
        if i % 10 == 0:
            progress((i + 1) / frames)
    if writer is None:
        sys.exit("no pictures in this stretch")
    writer.stdin.close()
    if writer.wait() != 0:
        sys.exit("ffmpeg could not write the mask")
    return {"frames": len(cover), **{k: [round(v, 4) for v in vs] for k, vs in (("cover", cover), ("change", change), ("soft", soft), ("gaps", gaps))}}


def key(ffmpeg, video, start, duration, samples, w, h, filters):
    """The colour of an evenly lit screen, from the top and sides of the picture, and how even it is."""
    import cv2
    start, duration, samples, w, h = float(start), float(duration), int(samples), int(w), int(h)
    step, edges, all_ = duration / samples, [], []
    for frame in Frames(ffmpeg, video, start + step / 2, every(step, filters), w, h, limit=samples, duration=duration - step / 2):
        s = max(4, w // 16)
        edges.append(np.concatenate([frame[:s].reshape(-1, 3), frame[:h * 2 // 3, :s].reshape(-1, 3), frame[:h * 2 // 3, -s:].reshape(-1, 3)]))
        all_.append(frame.reshape(-1, 3))
    if not edges:
        sys.exit("no pictures in this stretch")
    edge, whole = np.concatenate(edges), np.concatenate(all_)

    def chroma(px):
        y = cv2.cvtColor(px.reshape(-1, 1, 3), cv2.COLOR_BGR2YCrCb).reshape(-1, 3).astype(np.float32)
        return y[:, 0], y[:, 1:] - 128
    light, c = chroma(edge)
    strong = np.hypot(*c.T) > 25
    if strong.mean() < 0.3:
        return {"screen": round(float(strong.mean()), 3)}
    centre = np.median(c[strong], axis=0)
    near = np.hypot(*(c - centre).T) < 22
    b, g, r = np.median(edge[near], axis=0) if near.any() else (0, 0, 0)
    _, cw = chroma(whole)
    d = np.hypot(*(cw - centre).T)
    return {"screen": round(float(near.mean()), 3), "rgb": [int(r), int(g), int(b)], "spread": round(float(np.percentile(np.hypot(*(c[near] - centre).T), 95)) if near.any() else 99, 2),
            "uneven": round(float(np.std(light[near]) / 255) if near.any() else 1, 3), "between": round(float(((d > 22) & (d < 45)).mean()), 4), "area": round(float((d < 22).mean()), 3)}


# ---------- music ----------

BEAT_SR, HOP, SIZE = 22050, 110, 1024  # about 5ms per step
RATE = BEAT_SR / HOP


def onsets(x):
    """How much new sound starts at each step: over the whole range, and in the bass alone. Also the bands."""
    steps = max(1, (len(x) - SIZE) // HOP + 1)
    # 36 bands spaced like hearing, 40Hz to 10kHz, so that hi-hats do not outweigh everything.
    edges = np.geomspace(40, 10000, 38) / (BEAT_SR / SIZE)
    bins = np.arange(SIZE // 2 + 1)
    bank = np.stack([np.clip(np.minimum((bins - a) / max(b - a, 1), (c - bins) / max(c - b, 1)), 0, None) for a, b, c in zip(edges, edges[1:], edges[2:])])
    bank /= np.maximum(bank.sum(1, keepdims=True), 1e-6)
    window, bands = np.hanning(SIZE).astype(np.float32), np.empty((steps, 36), np.float32)
    for a in range(0, steps, 4000):
        n = min(4000, steps - a)
        frames = np.lib.stride_tricks.sliding_window_view(x[a * HOP:(a + n - 1) * HOP + SIZE], SIZE)[::HOP]
        bands[a:a + n] = np.abs(np.fft.rfft(frames * window, axis=1)).astype(np.float32) @ bank.T
        progress(0.6 * (a + n) / steps)
    loud = np.log1p(100 * bands / max(1e-6, float(np.percentile(bands, 99))))
    lag = 4  # against 20ms earlier, so a soft attack still counts once
    rise = np.zeros_like(loud)
    rise[lag:] = np.clip(loud[lag:] - loud[:-lag], 0, None)
    return rise.mean(1), rise[:, :8].mean(1), bands


def flat(v, seconds=0.5):
    """Without its slow part, scaled to its own spread."""
    n = int(seconds * RATE) | 1
    v = np.clip(v - np.convolve(np.pad(v, n // 2, "edge"), np.ones(n) / n, "valid"), 0, None)
    return v / (v.std() + 1e-9)


def periods(v, low=55, high=210):
    """How well each beat length explains the rises: (steps per beat, score), from the sound compared with itself shifted."""
    n = len(v)
    size = 1 << int(math.ceil(math.log2(2 * n)))
    f = np.fft.rfft(v - v.mean(), size)
    ac = np.fft.irfft(f * np.conj(f), size)[:n] / np.arange(n, 0, -1)
    ac /= ac[0] + 1e-12
    lags = np.arange(int(RATE * 60 / high), min(int(RATE * 60 / low) + 1, n // 5))
    if not len(lags):
        return lags, np.zeros(0)
    # A true beat also repeats after two, three and four beats.
    score = np.zeros(len(lags))
    for k, w in ((1, 1), (2, 0.8), (3, 0.4), (4, 0.6)):
        near = np.stack([ac[np.minimum(lags * k + d, n - 1)] for d in range(-k, k + 1)])
        score += w * near.max(0)
    return lags, score / 2.8 * np.exp(-0.5 * (np.log2(RATE * 60 / lags / 118) / 0.9) ** 2)


def follow_beats(v, period, tight=140.0):
    """The run of beats that lands on the most rises while keeping its pace (Ellis 2007)."""
    n = len(v)
    # A rise within 10ms either side counts, so timing is not decided by one step.
    v = np.convolve(v, [0.3, 0.7, 1, 0.7, 0.3], "same")
    back = np.arange(-int(round(2 * period)), -int(round(period / 2)) + 1)
    cost = -tight * np.log(-back / period) ** 2
    best, came = v.copy(), np.full(n, -1)
    for i in range(-back[-1], n):
        j = i + back
        ok = j >= 0
        c = best[j[ok]] + cost[ok]
        k = int(np.argmax(c))
        if c[k] > 0:
            best[i], came[i] = v[i] + c[k], j[ok][k]
    at = n - int(period) + int(np.argmax(best[-int(period):])) if n > period else int(np.argmax(best))
    beats = []
    while at >= 0:
        beats.append(at)
        at = came[at]
    return np.array(beats[::-1])


def peak_time(v, i, reach=6):
    """The rise nearest a beat, between steps."""
    a, b = max(1, i - reach), min(len(v) - 1, i + reach + 1)
    if b <= a:
        return float(i), 0.0
    k = a + int(np.argmax(v[a:b]))
    l, m, r = v[k - 1], v[k], v[min(len(v) - 1, k + 1)]
    d = l - 2 * m + r
    return k + (0.5 * (l - r) / d if d < 0 else 0), float(m)


def grid(v, times, period):
    """Most produced music runs on a clock. Then one line through all beats is more exact than any of them, and holds through a quiet part.
    Returns (steps per beat, first beat, typical distance, share of beats that sound), or None."""
    n, strong, best = 16, np.percentile([v[max(0, i - 4):i + 5].max() for i in range(0, len(v), 7)], 70), None
    if len(times) < n:
        return None
    # Start from the stretch that is most regular already, then widen it.
    for k in range(0, len(times) - n + 1, 4):
        part = times[k:k + n]
        a, b = np.polyfit(np.arange(n), part, 1)
        off = float(np.median(np.abs(part - (a * np.arange(n) + b)))) + 3 * abs(a / period - 1) * 10
        if best is None or off < best[0]:
            best = (off, a, b, k)
    _, a, b, k = best
    lo, hi = times[k], times[k + n - 1]
    reach = 0.028 * RATE
    for _ in range(12):
        index = np.arange(math.ceil((lo - b) / a), int((hi - b) / a) + 1)
        found = np.array([peak_time(v, int(round(a * i + b)), int(reach)) for i in index])
        ok = (found[:, 1] > strong) & (np.abs(found[:, 0] - (a * index + b)) < reach)
        if ok.sum() < 8:
            return None
        a, b = np.polyfit(index[ok], found[ok, 0], 1)
        if lo <= 0 and hi >= len(v) - 1:
            break
        width = (hi - lo) / 2
        lo, hi = max(0, lo - width), min(len(v) - 1, hi + width)
    off = np.abs(found[:, 0] - (a * index + b))[ok]
    share = float(ok.mean())
    # Chance alone puts some rise near any line, so both closeness and share must hold.
    return (a, b, float(np.median(off)), share) if share > 0.45 and np.median(off) < 0.009 * RATE and np.percentile(off, 80) < 0.018 * RATE else None


def beats(path):
    pcm = np.fromfile(path, "<i2").astype(np.float32) / 32768
    length = len(pcm) / BEAT_SR
    none = {"duration": round(length, 3), "bpm": None, "steady": 0, "beats": [], "strong": [], "changes": [], "drift": 0, "bars": 0, "parts": [], "accents": []}
    if length < 4 or np.abs(pcm).max() < 1e-3:
        return none
    # Sound at time 0 needs something before it to rise from.
    lead = SIZE
    full, bass, bands = onsets(np.concatenate([np.zeros(lead, np.float32), pcm, np.zeros(SIZE, np.float32)]))
    # A step is a window that starts at i*HOP; a sharp attack peaks once it has entered the window for good. Measured on clicks.
    zero = (lead - SIZE * 0.57) / HOP
    v = flat(full) + 0.5 * flat(bass)
    lags, score = periods(v)
    if not len(lags):
        return none
    top = int(np.argmax(score))
    period, clear = float(lags[top]), float(score[top])
    # The same question asked of every 12 seconds: music with a beat keeps its answer (halves and doubles count as the same).
    votes = []
    span, hop = int(12 * RATE), int(6 * RATE)
    for a in range(0, max(1, len(v) - span + 1), hop):
        l2, s2 = periods(v[a:a + span])
        if len(l2) and s2.max() > 0:
            r = RATE * 60 / l2[int(np.argmax(s2))] / (RATE * 60 / period)
            votes.append(min(abs(math.log2(r / k)) for k in (0.5, 2 / 3, 1, 1.5, 2)) < 0.04)
    agree = float(np.mean(votes)) if votes else 0
    progress(0.75)
    found = follow_beats(v, period)
    times, strength = np.array([peak_time(v, int(i)) for i in found]).T if len(found) else (np.zeros(0), np.zeros(0))
    # Beats on real rises, compared with what the same number of random moments would catch.
    near = np.array([v[max(0, i - 4):i + 5].max() for i in range(0, len(v), 7)])
    hit = float((strength > np.percentile(near, 70)).mean()) if len(strength) else 0
    seconds = (times - zero) * HOP / BEAT_SR
    drift = float(np.median(np.abs(np.diff(seconds) - np.median(np.diff(seconds))))) if len(seconds) > 2 else 1.0
    clock = grid(v, times, period)
    if clock:
        # A quiet opening may play only between the beats, and in swing the short note before the beat is easily taken for it. The bass and the
        # fuller sound decide which place is the beat.
        line = clock[0] * np.arange(0, (len(v) - clock[1]) / clock[0]) + clock[1]
        weight = v + 2 * flat(bass)
        on, *others = (np.mean([weight[max(0, int(t) - 4):int(t) + 6].max(initial=0) for t in line + clock[0] * k]) for k in (0, 1 / 3, 1 / 2, 2 / 3))
        if max(others) > 1.15 * on:
            clock = (clock[0], clock[1] + clock[0] * (1 / 3, 1 / 2, 2 / 3)[int(np.argmax(others))], *clock[2:])
        a, b, drift = clock[0] * HOP / BEAT_SR, (clock[1] - zero) * HOP / BEAT_SR, clock[2] * HOP / BEAT_SR
        first = math.ceil(-b / a - 0.02 / a)
        seconds = a * np.arange(first, int((length - b) / a) + 1) + b
        period, clear = clock[0], max(clear, 0.35 * clock[3])
    elif len(seconds) > 2:
        period = float(np.median(np.diff(seconds))) * RATE
    # Speech and noise find a "tempo" too, but hardly repeat at it; that decides, whatever else fits by chance.
    steady = min(1, clear / 0.3) * (0.7 + 0.3 * agree) * (0.6 + 0.4 * min(1, hit / 0.75)) * (1 if clock or drift < 0.02 else 0.7)
    seconds = seconds[(seconds >= -0.02) & (seconds <= length)]
    seconds = np.clip(seconds, 0, None)

    def at(curve, t, wide=5):
        i = int(round(t * BEAT_SR / HOP + zero))
        return float(curve[max(0, i - wide):i + wide + 1].max()) if 0 <= i < len(curve) else 0.0
    # Bars of four: the count on which bass and new harmony fall most often.
    low, chroma = flat(bass), np.log1p(bands[:, 4:26])
    k = int(period)
    lean = []
    for t in seconds:
        i = int(round(t * BEAT_SR / HOP + zero))
        a, b = chroma[max(0, i - k):max(1, i - 2)], chroma[i + 4:i + k]
        lean.append((at(low, t), float(np.abs(a.mean(0) - b.mean(0)).sum()) if len(a) and len(b) else 0))
    strong, sure = 0, 0.0
    if len(lean) >= 16:
        lean = np.array(lean)
        lean = lean / (lean.mean(0) + 1e-9)
        means = [float((lean[p::4, 0] * 0.6 + lean[p::4, 1]).mean()) for p in range(4)]
        order = np.argsort(means)
        strong, sure = int(order[-1]), (means[order[-1]] - means[order[-2]]) / (np.mean(means) + 1e-9)
    out = [round(float(t), 3) for t in seconds]
    progress(0.95)
    return {**none, "bpm": round(60 * RATE / period, 2), "steady": round(steady, 3), "beats": out, "strong": out[strong::4], "bars": round(sure, 3),
            "drift": round(drift, 4), "changes": changes(bands, seconds, length, zero, period), "parts": [round(p, 3) for p in (clear, agree, hit)],
            "accents": accents(v, zero, length)}


def accents(v, zero, length):
    """The clearest onsets with their strength from 0 to 1, on the beat or not: [time, strength], in order."""
    reach = int(0.09 * RATE)
    size = np.convolve(v, [0.5, 1, 0.5], "same")
    tops = [i for i in range(reach, len(v) - reach) if size[i] > 0 and size[i] == size[i - reach:i + reach + 1].max()]
    if not tops:
        return []
    full = np.percentile(size[tops], 97) + 1e-9
    out = []
    for i in tops:
        at, power = (peak_time(v, i)[0] - zero) * HOP / BEAT_SR, min(1.0, float(size[i] / full))
        if power >= 0.35 and 0 <= at <= length:
            out.append([round(float(at), 3), round(power, 2)])
    return out


def changes(bands, seconds, length, zero, period):
    """Moments where the music clearly gets fuller (a drop) or thinner (a break), on the nearest beat."""
    n = int(min(max(8 * period, 3 * RATE), 6 * RATE))  # whole bars, so a sparse pattern does not look like a change
    if bands.shape[0] < 3 * n:
        return []
    power = np.stack([(bands[:, :10] ** 2).mean(1), (bands[:, 10:] ** 2).mean(1)])
    total = np.cumsum(np.pad(power, ((0, 0), (1, 0))), axis=1)
    i = np.arange(n, power.shape[1] - n)
    floor = power.mean(1, keepdims=True) * 1e-3
    gap = SIZE // HOP + 2  # a window that ends in the new part already holds some of it
    after, before = (total[:, i + n] - total[:, i]) / n + floor, (total[:, i - gap] - total[:, i - n]) / (n - gap) + floor
    step = (10 * np.log10(after / before)).mean(0)
    size, out = np.abs(step), []
    while len(size) and len(out) < 12:
        k = int(np.argmax(size))
        if size[k] < 4:
            break
        t = (k + n - zero) * HOP / BEAT_SR
        # Long windows say that it changes; the jump from one beat to the next says when.
        near = seconds[np.abs(seconds - t) < 1.6 * period / RATE] if len(seconds) else []
        if len(near):
            w, jump = int(period), []
            for b in near:
                c = int(b * BEAT_SR / HOP + zero)
                jump.append((10 * np.log10((power[:, c:c + w].mean(1) + floor[:, 0]) / (power[:, max(0, c - w):c - gap].mean(1) + floor[:, 0]))).mean() if c > gap + 1 else 0)
            t = near[int(np.argmax(np.array(jump) * np.sign(step[k])))]
        out.append({"t": round(float(t), 3), "kind": "drop" if step[k] > 0 else "break", "size": round(float(abs(step[k])), 1)})
        size[max(0, k - n):k + n] = 0
    return sorted(out, key=lambda c: c["t"])


COMMANDS = {"beats": beats, "colours": colours, "motion": motion, "warp": warp, "people": people, "key": key}

if __name__ == "__main__":
    real, sys.stdout = sys.stdout, sys.stderr
    result = COMMANDS[sys.argv[1]](*sys.argv[2:])
    real.write(json.dumps(result))
