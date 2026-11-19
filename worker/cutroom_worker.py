"""Cutroom ML worker. One JSON result on stdout, progress lines ("progress 0.42") on stderr.

  audio <pcm>                       voice activity, silences and a loudness envelope
  transcribe <pcm> <audio.json> <repo>    words with times
  faces <ffmpeg> <video> <start> <duration> <fps> <width> <height>

<pcm> is 16kHz mono signed 16-bit little endian without a header.
"""
import fcntl
import json
import math
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np

SR = 16000
HOP = SR // 100  # envelope frames are 10ms
MODELS = Path(__file__).parent / "models"


def progress(fraction):
    print(f"progress {fraction:.4f}", file=sys.stderr, flush=True)


def load(path):
    if os.path.getsize(path) < 2:
        return np.zeros(0, np.int16)
    return np.memmap(path, dtype="<i2", mode="r")


def as_float(pcm):
    return np.asarray(pcm, np.float32) / 32768


# ---------- energy ----------

def envelope(pcm):
    """RMS in dB per 10ms frame over a 20ms window, floored at -70."""
    n = len(pcm) // HOP
    power = np.empty(n, np.float32)
    block = 60 * 100
    for i in range(0, n, block):
        x = as_float(pcm[i * HOP:min(n, i + block) * HOP]).reshape(-1, HOP)
        power[i:i + len(x)] = (x * x).mean(1)
    if n > 1:
        power = np.convolve(np.pad(power, 1, mode="edge"), [0.25, 0.5, 0.25], "valid").astype(np.float32)
    return np.maximum(10 * np.log10(power + 1e-12), -70)


def threshold(env, speech):
    """Per-frame level separating sound from background, following slow changes in either."""
    if len(env) == 0:
        return env
    voiced = np.zeros(len(env), bool)
    for s, e in speech:
        voiced[int(s * 100):int(e * 100)] = True
    everywhere = float(np.percentile(env[voiced], 80)) if voiced.any() else float(np.percentile(env, 95))
    points, levels = [], []
    for at in range(0, len(env), 500):
        a, b = max(0, at - 1500), at + 1500
        near, v = env[a:b], voiced[a:b]
        floor = float(np.percentile(near, 5))
        loud = float(np.percentile(near[v], 80)) if v.sum() > 100 else everywhere
        points.append(at)
        levels.append(floor + max(3.0, 0.3 * (loud - floor)))
    out = np.interp(np.arange(len(env)), points, levels).astype(np.float32)
    # Without a voice to compare with, only real quiet counts: steady wind or music is not silence.
    return out if voiced.any() else np.minimum(out, -45)


def runs(mask):
    edges = np.flatnonzero(np.diff(np.concatenate([[0], mask.astype(np.int8), [0]])))
    return edges.reshape(-1, 2)


def silences(env, thr, shortest=0.3):
    quiet = env < thr
    for a, b in runs(~quiet):
        if b - a <= 4 and a > 0 and b < len(env):  # clicks do not end a silence
            quiet[a:b] = True
    return [[a / 100, b / 100] for a, b in runs(quiet) if b - a >= shortest * 100]


# ---------- voice activity ----------

def voice_activity(pcm):
    """Silero VAD. Returns merged [start, end] seconds, slightly padded."""
    import onnxruntime as ort
    options = ort.SessionOptions()
    options.intra_op_num_threads = options.inter_op_num_threads = 1
    net = ort.InferenceSession(str(MODELS / "silero_vad_v5.onnx"), options, providers=["CPUExecutionProvider"])
    size, context = 512, 64
    n = len(pcm) // size
    probability = np.zeros(n, np.float32)
    state, sr = np.zeros((2, 1, 128), np.float32), np.array(SR, np.int64)
    frame = np.zeros((1, context + size), np.float32)
    for i in range(n):
        frame[0, :context] = frame[0, -context:]
        frame[0, context:] = as_float(pcm[i * size:(i + 1) * size])
        out, state = net.run(None, {"input": frame, "state": state, "sr": sr})
        probability[i] = out[0, 0]
        if i % 2000 == 0:
            progress(i / n)
    # Hysteresis: start at 0.5, continue down to 0.3.
    active, on = np.zeros(n, bool), False
    for i, p in enumerate(probability):
        on = p > (0.3 if on else 0.5)
        active[i] = on
    step, length = size / SR, len(pcm) / SR
    merged = []
    for a, b in runs(active):
        if (b - a) * step < 0.1:
            continue
        s, e = max(0.0, a * step - 0.15), min(length, b * step + 0.2)
        if merged and s - merged[-1][1] < 0.3:
            merged[-1][1] = e
        else:
            merged.append([s, e])
    return merged


def audio(path):
    pcm = load(path)
    speech = voice_activity(pcm)
    env = envelope(pcm)
    n = len(env) // 10
    return {
        "speech": [[round(s, 3), round(e, 3)] for s, e in speech],
        "silences": silences(env, threshold(env, speech)),
        "loudness": np.round(env[:n * 10].reshape(-1, 10).max(1), 1).tolist() if n else [],
    }


# ---------- transcription ----------

WINDOW = 28.0  # Whisper sees 30s at a time
KEEP = 0.5     # pause kept on each side of a splice


def windows(speech, env):
    """Packs speech into windows of up to 28s, dropping the middle of long pauses.

    Whisper invents text over long silence and loses time over it, so it never sees any.
    Each window is a list of [start, end] pieces of the source.
    """
    pieces = []
    for s, e in speech:
        while e - s > WINDOW:  # nobody pauses: cut at the quietest instant
            a, b = int((s + WINDOW * 0.6) * 100), int((s + WINDOW) * 100)
            smooth = np.convolve(env[a:b], np.ones(9) / 9, "same")
            cut = (a + 4 + int(np.argmin(smooth[4:-4]))) / 100
            pieces.append([s, cut])
            s = cut
        pieces.append([s, e])
    packed, used, last = [], 0.0, None
    for i, (s, e) in enumerate(pieces):
        before = min(KEEP, (s - pieces[i - 1][1]) / 2) if i else min(KEEP, s)
        after = min(KEEP, (pieces[i + 1][0] - e) / 2) if i + 1 < len(pieces) else KEEP
        s, e = max(0.0, s - before), min(len(env) / 100, e + after)
        if last is not None and used + e - s <= 29.8:
            if s - last[-1][1] < 0.01:
                last[-1][1] = e
            else:
                last.append([s, e])
            used += e - s
        else:
            last = [[s, e]]
            packed.append(last)
            used = e - s
    return packed


def to_source(pieces, t, end=False):
    for s, e in pieces:
        if t < e - s or (end and t <= e - s):
            return s + t
        t -= e - s
    return pieces[-1][1]



def model_path(repo):
    """Local copy of a model. The network is touched only when the model is not there yet."""
    os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
    from huggingface_hub import snapshot_download
    complete = lambda p: any((Path(p) / f).exists() for f in ("weights.safetensors", "model.safetensors", "weights.npz"))
    try:
        path = snapshot_download(repo, local_files_only=True)
        if complete(path):
            return path
    except Exception:
        pass
    try:
        return snapshot_download(repo)
    except Exception as e:
        sys.exit(f"could not download the speech model {repo}. Check the internet connection and the model name, then retry. ({type(e).__name__})")


# Whisper copies the style of its prompt, so this one makes it keep hesitations. It also makes it loop or skip
# speech now and then, which is why hear() checks the result. Keep it short and free of repeats.
VERBATIM = "Um, uh, okay, so, hmm."


def transcribe(path, audio_file, model):
    import mlx_whisper
    pcm, speech = load(path), json.loads(Path(audio_file).read_text())["speech"]
    if not speech:
        return {"language": "und", "words": []}
    repo = model_path(model)
    # Two copies of the model do not fit in the memory of a small Mac, and several servers may be running. Freed by the system on exit.
    turn = open(Path(tempfile.gettempdir()) / f"cutroom-speech-{os.getuid()}.lock", "w")
    fcntl.flock(turn, fcntl.LOCK_EX)
    import mlx.core as mx
    from mlx_whisper.transcribe import ModelHolder
    whisper = ModelHolder.get_model(repo, mx.float16)
    whisper.encoder = Remember(whisper.encoder)
    env = envelope(pcm)
    packed = windows(speech, env)
    lengths = [sum(e - s for s, e in p) for p in packed]
    sound = lambda pieces: np.concatenate([as_float(pcm[int(s * SR):int(e * SR)]) for s, e in pieces])
    sounding = np.zeros(len(env), bool)
    for s, e in speech:
        sounding[int(s * 100):int(e * 100)] = True
    sounding &= env >= threshold(env, speech)
    # The fullest window gives the most reliable language guess for the whole file.
    language = detect_language(sound(packed[int(np.argmax(lengths))]), whisper)

    def attempt(pieces, prompt, temperatures):
        r = mlx_whisper.transcribe(
            sound(pieces), path_or_hf_repo=repo, language=language, word_timestamps=True, condition_on_previous_text=False,
            temperature=temperatures, initial_prompt=prompt)
        said = [w for s in r["segments"] if believable(s) for w in s["words"] if w["word"].strip()]
        found = []
        for w in said:
            text, end = w["word"].strip(), to_source(pieces, w["end"], True)
            # Written without a space, so one word: "behind", "-the", "-scenes", or "12", ",000", or "eBay", ".com", or "50", "%".
            if found and re.match(r"-.|[,.:/'’][^\W_]|%", w["word"]):
                found[-1]["text"] += text
                found[-1]["end"] = end
                continue
            found.append({"text": text, "start": to_source(pieces, w["start"]), "end": end, "confidence": min(1.0, float(w["probability"]))})
        return missed(found, pieces, sounding) + (5 if crammed(said) else 0), found

    def hear(pieces, whole=True):
        """The first answer that accounts for all the voice in the window, else the best of several."""
        tries = []
        if language == "en" and whole:
            tries.append(attempt(pieces, VERBATIM, (0.0,)))
        if not tries or tries[-1][0] > 1.2:
            tries.append(attempt(pieces, None, (0.0, 0.2, 0.4, 0.6)))
        if tries[-1][0] > 1.2 and whole and sum(e - s for s, e in pieces) > 6:
            halves = [hear(half, whole=False) for half in split(pieces, env)]
            tries.append((max(h[0] for h in halves), halves[0][1] + halves[1][1]))
        return min(tries, key=lambda t: t[0])

    words, done = [], 0.0
    for pieces, length in zip(packed, lengths):
        words += hear(pieces)[1]
        done += length
        progress(done / sum(lengths))
    if not os.environ.get("CUTROOM_RAW_WORDS"):  # for measuring what refine() gains
        words = [w for w in words if plausible(w)]
        words = refine(words, env, threshold(env, speech), speech)
    for w in words:
        w["start"], w["end"], w["confidence"] = round(w["start"], 3), round(w["end"], 3), round(w["confidence"], 3)
    return {"language": language, "words": words}


class Remember:
    """Keeps the encoder's last answer. mlx-whisper encodes each window again to time the words and for every
    retry, and with the turbo model encoding is most of the work."""

    def __init__(self, encoder):
        self.encoder, self.mel, self.out = encoder, None, None

    def __call__(self, mel):
        import mlx.core as mx
        if self.mel is None or self.mel.shape != mel.shape or not mx.array_equal(self.mel, mel).item():
            self.mel, self.out = mel, self.encoder(mel)
            mx.eval(self.out)
        return self.out


def detect_language(sound, model):
    import mlx.core as mx
    from mlx_whisper.audio import N_FRAMES, N_SAMPLES, log_mel_spectrogram, pad_or_trim
    if not model.is_multilingual:
        return "en"
    # Built exactly as transcribe() builds its first window, so the encoder's answer is reused.
    mel = log_mel_spectrogram(sound, n_mels=model.dims.n_mels, padding=N_SAMPLES)
    mel = pad_or_trim(mel[:min(N_FRAMES, mel.shape[0] - N_FRAMES)], N_FRAMES, axis=-2).astype(mx.float16)
    _, scores = model.detect_language(model.encoder(mel[None]))
    return max(scores[0], key=scores[0].get)


# What Whisper says when it hears nothing it knows: phrases that ended many of its training videos.
BOILERPLATE = {"thank you", "thanks for watching", "thank you for watching", "thank you so much for watching", "you", "bye", "bye bye",
               "please subscribe", "subtitles by the amara org community", "music", "applause"}


def believable(segment):
    said = re.sub(r"[^a-z]+", " ", segment["text"].lower()).strip()
    if said in BOILERPLATE and min((w["probability"] for w in segment["words"]), default=0) < 0.4:
        return False
    if segment["compression_ratio"] > 2.6:  # a loop
        return False
    return not (segment["no_speech_prob"] > 0.6 and segment["avg_logprob"] < -0.7)


LAG = 0.06  # Whisper's attention runs ahead of the sound by about this much


def refine(words, env, thr, speech):
    """Moves word edges onto the sound: out of silence, and to the dip between joined words."""
    if not words:
        return words
    words = within_speech(spread(words), speech)
    n, quiet = len(env), env < thr
    for a, b in runs(~quiet):
        if b - a <= 3 and a > 0 and b < n:
            quiet[a:b] = True
    for a, b in runs(quiet):
        if b - a < 5:  # too short to be a pause: a stop consonant
            quiet[a:b] = False
    long = np.zeros(n, bool)
    for a, b in runs(quiet):
        long[a:b] = b - a >= 15
    voiced = np.zeros(n, bool)
    for s, e in speech:
        voiced[max(0, int(s * 100) - 20):int(e * 100) + 20] = True
    frame = lambda t: int(np.clip(round((t + LAG) * 100), 0, n - 1))
    mids = [frame((w["start"] + w["end"]) / 2) for w in words]
    starts, ends = [frame(w["start"]) for w in words], [frame(w["end"]) for w in words]

    # A word stretched over a pause has its middle in silence: use the sounding part nearest its end.
    for i, m in enumerate(mids):
        if long[m]:
            after = np.flatnonzero(~quiet[m:min(n, max(ends[i], m) + 15)])
            before = np.flatnonzero(~quiet[max(0, starts[i] - 15):m])
            if len(after):
                mids[i] = m + int(after[0]) + 1
            elif len(before):
                mids[i] = max(0, starts[i] - 15) + int(before[-1])
    for i in range(1, len(mids)):
        mids[i] = min(n - 1, max(mids[i], mids[i - 1] + 1))

    def pause(a, b, guess, lo, hi):
        """The pause between two words. Short quiet spots away from the expected edge are stop consonants inside a word."""
        best, most = None, 0
        for x, y in runs(quiet[a:b]) + a:
            if y - x < 15 and (x < lo or y > hi):
                continue
            distance = max(0, x - guess, guess - y)
            score = y - x - 0.6 * distance
            if score > most:
                best, most = (int(x), int(y)), score
        return best

    # Before the first word and after the last one there is only one side to fix.
    starts[0] = onset(quiet, starts[0], mids[0])
    ends[-1] = offset(quiet, mids[-1], ends[-1], min(n, ends[-1] + 40))
    for i in range(len(words) - 1):
        a, b = mids[i], max(mids[i] + 1, mids[i + 1])
        guess = (ends[i] + starts[i + 1]) // 2
        # Neither word may lose more than 40% of its length to the other.
        lo = starts[i] + math.ceil(0.6 * 100 * (words[i]["end"] - words[i]["start"]))
        hi = guess + 1 + int(0.4 * 100 * (words[i + 1]["end"] - words[i + 1]["start"]))
        apart = starts[i + 1] - ends[i] > 15
        gap = pause(a, b, guess, lo, hi)
        # When the words already stand apart, only a quiet stretch covering the whole gap is better evidence;
        # a dip in background music is not.
        if gap and (not apart or (gap[0] <= ends[i] + 10 and gap[1] >= starts[i + 1] - 10)):
            ends[i], starts[i + 1] = gap
            continue
        if apart:
            while ends[i] > a + 1 and quiet[ends[i] - 1]:
                ends[i] -= 1
            while starts[i + 1] < b and quiet[starts[i + 1]]:
                starts[i + 1] += 1
            x, y = ends[i], starts[i + 1]
            if 0 < y - x < 40 and voiced[x:y].all() and quiet[x:y].mean() < 0.3:
                # Sound between two words belongs to them, not to a pause: meet at its quietest point.
                ends[i] = starts[i + 1] = x + int(np.argmin(env[x:y]))
            continue
        lo, hi = max(a + 1, guess - 5, lo), min(b, guess + 6, hi)
        if hi > lo:
            distance = np.abs(np.arange(lo, hi) - guess)
            guess = lo + int(np.argmin(env[lo:hi] + distance * 0.8))
        ends[i] = starts[i + 1] = guess
    out = []
    for w, s, e, m in zip(words, starts, ends, mids):
        if not voiced[max(0, s):max(s + 1, e)].any():
            continue  # text with no voice under it
        s = max(s, round(out[-1]["end"] * 100)) if out else s
        out.append({**w, "start": s / 100, "end": max(e, s + 3) / 100})
    return out


def spread(words):
    """Gives words the aligner squeezed to nothing a share of the neighbour they touch, by number of letters."""
    words = [dict(w) for w in words]
    for i, w in enumerate(words):
        if w["end"] - w["start"] >= 0.05:
            continue
        near = [k for k in (i - 1, i + 1) if 0 <= k < len(words) and max(words[k]["start"], w["start"]) - min(words[k]["end"], w["end"]) < 0.05]
        if not near:
            continue
        k = max(near, key=lambda k: words[k]["end"] - words[k]["start"])
        a, b = (words[k], w) if k < i else (w, words[k])
        s, e = a["start"], max(a["end"], b["end"])
        a["end"] = b["start"] = s + (e - s) * len(a["text"]) / (len(a["text"]) + len(b["text"]))
        b["end"] = e
    return words


def within_speech(words, speech):
    """Trims a word that was stretched across a pause to the stretch of voice it mostly lies in.
    This is what places edges when music under the voice hides the silence."""
    out = []
    for w in words:
        s, e = w["start"] + LAG, w["end"] + LAG
        overlap, a, b = max(((min(e, b) - max(s, a), a, b) for a, b in speech), default=(0, s, e))
        if overlap > 0:
            s, e = max(s, a), min(e, b)
        out.append({**w, "start": s - LAG, "end": e - LAG})
    return out


def crammed(words):
    """Several words in a row with no length: the text was made up, or part of the sound was skipped."""
    row = 0
    for w in words:
        row = row + 1 if w["end"] - w["start"] < 0.03 else 0
        if row == 3:
            return True
    return False


def missed(words, pieces, sounding):
    """Longest stretch of voice, in seconds, that no word accounts for."""
    open_ = np.zeros(len(sounding), bool)
    for s, e in pieces:
        open_[int(s * 100):int(e * 100)] = sounding[int(s * 100):int(e * 100)]
    for w in words:  # a word stretched over other speech covers only its end
        open_[max(0, int(max(w["start"], w["end"] - 1.2) * 100) - 10):int(w["end"] * 100) + 25] = False
    longest = run = still = 0
    for on in open_[int(pieces[0][0] * 100):int(pieces[-1][1] * 100)].tolist():
        if on:
            run, still = run + 1, 0
        else:
            still += 1
            if still > 30:
                run = 0
        longest = max(longest, run)
    return longest / 100


def split(pieces, env):
    """Two halves of a window, cut at the quietest instant near its middle."""
    frames = np.concatenate([np.arange(int(s * 100), min(len(env), int(e * 100))) for s, e in pieces])
    a, b = int(len(frames) * 0.3), int(len(frames) * 0.7)
    cut = frames[a + int(np.argmin(np.convolve(env[frames[a:b]], np.ones(9) / 9, "same")[4:-4])) + 4] / 100
    left = [[s, min(e, cut)] for s, e in pieces if s < cut]
    right = [[max(s, cut), e] for s, e in pieces if e > cut]
    return left, right


def plausible(word):
    """Decoding that failed and was retried at random leaves improbable words crammed into no time."""
    return word["confidence"] >= 0.02 or word["end"] - word["start"] >= 0.04 * len(word["text"])


def onset(quiet, start, mid):
    while start < mid and quiet[start]:
        start += 1
    while start > 0 and not quiet[start - 1] and mid - start < 60 and quiet[max(0, start - 12):start].any():
        start -= 1
    return start


def offset(quiet, mid, end, limit):
    sounding = np.flatnonzero(~quiet[mid:limit])
    stops = np.flatnonzero(quiet[mid:limit])
    if len(stops):
        return mid + int(stops[0]) if stops[0] > 3 else mid + int(sounding[-1]) + 1 if len(sounding) else end
    return end


# ---------- faces ----------

def faces(ffmpeg, video, start, duration, fps, width, height):
    import cv2
    start, duration, fps, width, height = float(start), float(duration), float(fps), int(width), int(height)
    net = cv2.FaceDetectorYN.create(str(MODELS / "face_detection_yunet_2023mar.onnx"), "", (width, height), 0.6, 0.3, 50)
    source = subprocess.Popen(
        [ffmpeg, "-v", "error", "-nostdin", "-ss", str(start), "-t", str(duration), "-i", video, "-an", "-sn",
         "-vf", f"fps={fps}:start_time=0,scale={width}:{height}", "-pix_fmt", "bgr24", "-f", "rawvideo", "-"],
        stdout=subprocess.PIPE)
    size, found, i = width * height * 3, [], 0
    while len(raw := source.stdout.read(size)) == size:
        _, boxes = net.detect(np.frombuffer(raw, np.uint8).reshape(height, width, 3))
        found.append([[round(float(v), 4) for v in (b[0] / width, b[1] / height, b[2] / width, b[3] / height, b[14])]
                      for b in (boxes if boxes is not None else [])])
        i += 1
        if i % 50 == 0:
            progress(min(1, i / (duration * fps)))
    if source.wait() != 0:
        sys.exit("ffmpeg could not decode the video for face detection")
    return {"frames": found}


if __name__ == "__main__":
    command = {"audio": audio, "transcribe": transcribe, "faces": faces}[sys.argv[1]]
    # Libraries print to stdout; keep it clean for the result.
    real, sys.stdout = sys.stdout, sys.stderr
    result = command(*sys.argv[2:])
    real.write(json.dumps(result))
