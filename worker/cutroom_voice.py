"""Cutroom voice worker: English speech from text with Kokoro-82M, and when each word is said.

  speak <job.json> <out.s16>     JSON result on stdout, "progress 0.42" lines on stderr
  download                       only fetches the model, with the voices listed in COMMON
  words <job.json>               only how each word would be said, for checking pronunciation

job: {"voice": "af_heart", "speed": 1, "say": {"word": "respelling" or "/phonemes/"}, "lines": ["...", ...], "numbers": [1, ...], "takes": [[0, 1], [2], ...]}
numbers: what to call each line in messages, when the job holds only some lines of a script.
takes: lines, by index and in order, that are spoken in one breath, so the tone carries on from one to the next. Without it each line is a take.
out: the takes one after another, 24kHz mono signed 16-bit. The result tells where each take is and when each word of each line is said.

The process ends after one job, so the model does not stay in memory. Weights come from the authors' own
repository and are read without torch and without running anything stored in them.
"""
import json
import os
import pickle
import re
import sys
import zipfile
from collections import OrderedDict
from pathlib import Path

import numpy as np

REPO, REVISION = "hexgrad/Kokoro-82M", "f3ff3571791e39611d31c381e3a41a3af07b4987"
SR = 24000
FRAME = 600       # samples per step of the model's durations
LONGEST = 240     # phonemes at once: the model takes 510, but reads best at 100 to 200, and memory grows with length
WHOLE = 300       # up to this much is never cut: a cut starts the tone anew


def progress(fraction):
    print(f"progress {fraction:.4f}", file=sys.stderr, flush=True)


# ---------- weights ----------

def fetch(names):
    """Local paths of the model's files. The network is used only for files that are not there yet."""
    os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
    from huggingface_hub import hf_hub_download
    out = []
    for name in names:
        try:
            out.append(hf_hub_download(REPO, name, revision=REVISION, local_files_only=True))
        except Exception:
            try:
                out.append(hf_hub_download(REPO, name, revision=REVISION))
            except Exception as e:
                sys.exit(f"could not download the voice model {REPO}. Check the internet connection and retry, or use a voice of this Mac such as \"say:Samantha\". ({type(e).__name__})")
    return out


def tensors(path):
    """Reads a PyTorch file. Only plain number arrays can come out: any other content is refused."""
    archive = zipfile.ZipFile(path)
    listing = next(n for n in archive.namelist() if n.endswith("/data.pkl"))
    root = listing[:-len("data.pkl")]

    def rebuild(storage, offset, size, stride, *_):
        # The sizes come from the file, and as_strided does not check them.
        last = offset + sum((n - 1) * s for n, s in zip(size, stride))
        if len(size) != len(stride) or min((offset, *size, *stride)) < 0 or last >= len(storage):
            raise pickle.UnpicklingError("an array reaches outside its data")
        return np.lib.stride_tricks.as_strided(storage[offset:], size, [s * storage.itemsize for s in stride]).copy()

    class Reader(pickle.Unpickler):
        def find_class(self, module, name):
            known = {("collections", "OrderedDict"): OrderedDict, ("torch._utils", "_rebuild_tensor_v2"): rebuild, ("torch", "FloatStorage"): "<f4", ("torch", "LongStorage"): "<i8"}
            if (module, name) not in known:
                raise pickle.UnpicklingError(f"{module}.{name} is not allowed")
            return known[module, name]

        def persistent_load(self, key):
            _, kind, name, _, _ = key
            return np.frombuffer(archive.read(f"{root}data/{name}"), kind)

    return Reader(archive.open(listing)).load()


def load_model(config_file, weights_file):
    import mlx.core as mx
    from kokoro_mlx.config import KokoroConfig
    from kokoro_mlx.model import KokoroModel, load_weights
    model = KokoroModel(KokoroConfig.from_file(config_file))
    weights = {f"{part}.{key.removeprefix('module.')}": mx.array(value)
               for part, values in tensors(weights_file).items() for key, value in values.items()}
    found = load_weights(model, weights)
    if found != len(weights):
        sys.exit(f"the voice model does not fit this version of Cutroom ({found} of {len(weights)} parts).")
    mx.eval(model.parameters())
    return model


def sound(model, phonemes, style, speed):
    """KokoroModel.forward, but it also returns how many samples each phoneme lasts."""
    import mlx.core as mx
    ids = mx.array([[0, *(model.vocab[c] for c in phonemes), 0]])
    n = ids.shape[1]
    length, mask = mx.array([n]), mx.zeros((1, n), dtype=mx.bool_)
    prosody, timbre = style[:, 128:], style[:, :128]
    d = model.predictor.text_encoder(model.bert_encoder(model.bert(ids)).transpose(0, 2, 1), prosody, length, mask)
    spans = mx.sigmoid(model.predictor.duration_proj(model.predictor.lstm(d))).sum(axis=-1) / speed
    spans = np.maximum(np.array(mx.round(spans)[0]).astype(int), 1)
    path = mx.array(np.repeat(np.eye(n, dtype=np.float32), spans, axis=1))[None]
    f0, energy = model.predictor.F0Ntrain(d.transpose(0, 2, 1) @ path, prosody)
    text = model.text_encoder(ids, length, mask) @ path
    mx.eval(text, f0, energy)
    audio = model.decoder(text, f0, energy, timbre)
    return np.array(audio.squeeze(), dtype=np.float32), spans * FRAME


# ---------- from written to spoken ----------

ONES = "zero one two three four five six seven eight nine".split()
SCALE = {"k": "thousand", "m": "million", "b": "billion"}
SIGN = {"$": "dollars", "€": "euros", "£": "pounds"}
# Words the pronunciation dictionary lacks or reads wrongly. Lower case; the caller's own list wins.
SAY = {
    "gui": "gooey", "guis": "gooeys", "roblox": "/ɹˈOblˌɑks/", "robux": "/ɹˈObˌʌks/", "respawn": "/ɹˌispˈɔn/", "ffmpeg": "F F M peg", "nguyen": "win",
    "json": "/ʤˈAsᵊn/", "ai": "A I", "esc": "escape",
    "w/": "with", "w/o": "without", "c++": "C plus plus", "c#": "C sharp", "24/7": "twenty four seven",
}


def digits(s):
    return " ".join("oh" if c == "0" else ONES[int(c)] for c in s)


def version(s):
    first, *rest = s.split(".")
    return " point ".join([first, *(digits(p) if p[0] == "0" or len(p) > 2 else p for p in rest)])


def spoken(core, say):
    """How to say one written word, as plain words, or as phonemes between slashes."""
    low = core.lower().replace("’", "'")
    for table in (say, SAY):
        if low in table:
            return table[low]
        if low.endswith("'s") and low[:-2] in table:
            said = table[low[:-2]]
            return f"{said[:-1]}{'s' if said[-2] in 'ptkfθ' else 'ᵻz' if said[-2] in 'szʃʒʧʤ' else 'z'}/" if said[:1] == "/" else said + "'s"
    if m := re.fullmatch(r"v\.?(\d+(?:\.\d+)*)", low):
        return "version " + version(m[1])
    if re.fullmatch(r"\d+(\.\d+){2,}", low):
        return version(low)
    if m := re.fullmatch(r"([$€£]?)(\d+(?:[.,]\d+)?)([kmb])(\+?)", low):
        if core.endswith("K") and m[2] in ("2", "4", "8") and not m[1]:  # a picture size
            return f"{m[2]} K"
        return " ".join(filter(None, [m[2], SCALE[m[3]], SIGN.get(m[1]), m[4] and "plus"]))
    if m := re.fullmatch(r"(\d+)(fps|p|x|d|hz|gb|mb|kb|ms|px|h|hr|hrs|min|mins|sec|secs|s)", low):
        n, unit = m[1], m[2]
        if unit == "p" and len(n) in (3, 4) and n.endswith("0"):
            return {"1080": "ten eighty", "1440": "fourteen forty", "2160": "twenty one sixty", "720": "seven twenty", "480": "four eighty", "360": "three sixty", "240": "two forty"}.get(n, n) + " P"
        names = {"fps": "F P S", "hz": "hertz", "gb": "gigabytes", "mb": "megabytes", "kb": "kilobytes", "ms": "milliseconds", "px": "pixels", "h": "hours", "hr": "hours",
                 "hrs": "hours", "min": "minutes", "mins": "minutes", "sec": "seconds", "secs": "seconds"}
        if unit != "s" and not (unit == "p"):
            return f"{n} {names.get(unit, unit.upper())}"
    if m := re.fullmatch(r"(\d+)v(\d+)", low):
        return f"{m[1]} V {m[2]}"
    if m := re.fullmatch(r"(\d+)/(10|100)", low):
        return f"{m[1]} out of {m[2]}"
    if m := re.fullmatch(r"([A-Z])-(\w+)", core):  # S-tier
        return f"{m[1]} {m[2]}"
    if m := re.fullmatch(r"#(\d+)", low):
        return f"number {m[1]}"
    if m := re.fullmatch(r"(\d+)[-–](\d+)", low):
        return f"{m[1]} to {m[2]}"
    if m := re.fullmatch(r"(\d{1,2}):(\d\d)", low):
        return m[1] + (" o'clock" if m[2] == "00" else f" {digits(m[2]) if m[2][0] == '0' else m[2]}")
    if m := re.fullmatch(r"([\w-]*[a-z][\w-]*)((?:\.[a-z][\w-]*)+)", low):
        if max(map(len, low.split("."))) > 2:  # roblox.com, node.js; but not U.S. or e.g.
            return core.replace(".", " dot ")
    if re.fullmatch(r"\w+(_\w+)+", core):
        return core.replace("_", " ")
    return core


ARPABET = dict(p.split("=") for p in (
    "AA=ɑ AE=æ AH=ʌ AO=ɔ AW=W AY=I B=b CH=ʧ D=d DH=ð EH=ɛ ER=ɜɹ EY=A F=f G=ɡ HH=h IH=ɪ IY=i JH=ʤ K=k L=l M=m N=n NG=ŋ OW=O OY=Y "
    "P=p R=ɹ S=s SH=ʃ T=t TH=θ UH=ʊ UW=u V=v W=w Y=j Z=z ZH=ʒ").split())


class Guess:
    """Pronounces words that no dictionary has: two known words in one, else the small network of g2p_en."""
    LETTERS = ["<pad>", "<unk>", "</s>"] + list("abcdefghijklmnopqrstuvwxyz")
    SOUNDS = ("<pad> <unk> <s> </s> AA0 AA1 AA2 AE0 AE1 AE2 AH0 AH1 AH2 AO0 AO1 AO2 AW0 AW1 AW2 AY0 AY1 AY2 B CH D DH EH0 EH1 EH2 ER0 ER1 ER2 EY0 EY1 EY2 "
              "F G HH IH0 IH1 IH2 IY0 IY1 IY2 JH K L M N NG OW0 OW1 OW2 OY0 OY1 OY2 P R S SH T TH UH0 UH1 UH2 UW UW0 UW1 UW2 V W Y Z ZH").split()

    def __init__(self, lexicon):
        self.lexicon = lexicon
        self.net = np.load(Path(__file__).parent / "models/g2p_en_2.1.0.npz", allow_pickle=False)

    def __call__(self, token):
        text, own = re.subn(r"['’]s$", "", token.text)
        parts = [self.word(p) for p in re.findall(r"[^\W\d_]+", text)]
        if own and parts and parts[-1]:
            parts[-1] = self.lexicon._s(parts[-1])
        return " ".join(p for p in parts if p) or None, 1

    def known(self, w):
        ps = self.lexicon.golds.get(w)
        return ps["DEFAULT"] if isinstance(ps, dict) else ps

    def word(self, text):
        import unicodedata
        w = "".join(c for c in unicodedata.normalize("NFD", text.lower()) if "a" <= c <= "z")
        if not w:
            return None
        if len(w) == 1 or not re.search("[aeiouy]", w) and len(w) < 6:
            return self.lexicon.get_NNP(w)[0]
        for i in sorted(range(3, len(w) - 2), key=lambda i: abs(2 * i - len(w))):
            a, b = self.known(w[:i]), self.known(w[i:])
            if a and b:
                return a + b.replace("ˈ", "ˌ")
        return self.sounded(w)

    def step(self, x, h, side):
        n = self.net
        a, b = x @ n[f"{side}_w_ih"].T + n[f"{side}_b_ih"], h @ n[f"{side}_w_hh"].T + n[f"{side}_b_hh"]
        size = h.shape[-1]
        gate = 1 / (1 + np.exp(-(a[:2 * size] + b[:2 * size])))
        r, z = gate[:size], gate[size:]
        return (1 - z) * np.tanh(a[2 * size:] + r * b[2 * size:]) + z * h

    def sounded(self, w):
        h = np.zeros(self.net["enc_w_hh"].shape[1], np.float32)
        for c in [*w, "</s>"]:
            h = self.step(self.net["enc_emb"][self.LETTERS.index(c)], h, "enc")
        out, last = "", 2
        for _ in range(3 * len(w)):
            h = self.step(self.net["dec_emb"][last], h, "dec")
            last = int((self.net["fc_w"] @ h + self.net["fc_b"]).argmax())
            if last == 3:
                break
            s = self.SOUNDS[last]
            stress = {"1": "ˈ", "2": "ˌ"}.get(s[-1], "")
            out += stress + ("ə" if s == "AH0" else "əɹ" if s == "ER0" else ARPABET.get(s.rstrip("012"), ""))
        return out


class Reader:
    def __init__(self, british, say):
        from misaki import en
        self.g2p = en.G2P(british=british)
        self.g2p.fallback = Guess(self.g2p.lexicon)
        self.say = {k.lower().replace("’", "'"): v.strip() for k, v in say.items()}

    def __call__(self, line):
        """[(phonemes, index of the written word, or None between words)] for a line of written words."""
        text, owner = "", []
        for i, word in enumerate(line.split()):
            word = re.sub("[\\[\\]\\u200d\\u20e3\\ufe00-\\ufe0f]", "", word)  # the last ones only change how a sign looks: "1" in a keycap is 1
            lead, core, tail = re.fullmatch(r"([^\w$€£#+]*)(.*?)([^\w+#%/]*)", word, re.S).groups()
            if (word.lower().replace("’", "'")) in ("w/", "w/o", "c++", "c#"):
                lead, core, tail = "", word, ""
            said = spoken(core, self.say) if core else ""
            if said.startswith("version ") and text.lower().endswith("version "):
                said = said[8:]
            if len(said) > 2 and said[0] == said[-1] == "/":
                said = f"[{re.sub(r'[^\w-]', '', core) or 'x'}](/{said[1:-1]}/)"
            piece = f"{lead}{said}{tail} "
            text += piece
            owner += [i] * len(re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", piece))
        _, tokens = self.g2p(text)
        out, at = [], 0
        for t in tokens:
            i = owner[min(at, len(owner) - 1)]
            at += len(t.text) + len(t.whitespace)
            # Marks between words, and spaces, are pauses that belong to no word.
            speaks = any(c.isalpha() for c in t.phonemes or "")
            if t.phonemes:
                out.append((t.phonemes, i if speaks else None))
            if t.whitespace:
                out.append((" ", None))
        return out


def pieces(parts):
    """Cuts a very long line at sentence ends or commas, so the model never sees more than it can take."""
    out, size = [[]], 0
    if sum(len(ps) for ps, _ in parts) <= WHOLE:
        return [parts]
    for p in parts:
        out[-1].append(p)
        size += len(p[0])
        if (size > LONGEST * 0.6 and p[0][-1] in ".!?…") or (size > LONGEST and p[0][-1] in ",;:—") or size > 1.5 * LONGEST:
            out.append([])
            size = 0
    return [p for p in out if any(w is not None for _, w in p)]


# ---------- sound ----------

def level(audio):
    """dB in 5ms steps over 15ms."""
    hop = SR // 200
    power = (audio[:len(audio) // hop * hop].reshape(-1, hop) ** 2).mean(1)
    return 10 * np.log10(np.convolve(np.pad(power, 1, mode="edge"), np.ones(3) / 3, "valid") + 1e-10)


def say_line(model, parts, style, speed):
    chunks, words, offset = [], {}, 0
    for piece in pieces(parts):
        chars = [(c, w) for ps, w in piece for c in ps if c in model.vocab]
        while chars and chars[0][1] is None and chars[0][0] == " ":
            chars.pop(0)
        while chars and chars[-1][0] == " ":
            chars.pop()
        audio, spans = sound(model, "".join(c for c, _ in chars), style[min(len(chars), len(style)) - 1], speed)
        edges = np.cumsum(np.concatenate([[0], spans]))
        for k, (_, w) in enumerate(chars):
            if w is not None:
                a, b = offset + edges[k + 1], offset + edges[k + 2]
                words[w] = (words[w][0] if w in words else a, b)
        chunks.append(audio)
        offset += len(audio)
    return np.concatenate(chunks), words


EARLY = 0.035  # sound starts this much before the model's own time for it, in every voice measured


def settle(audio, words):
    """Trims the silence around a line, and moves word edges next to a pause onto the sound."""
    db, hop = level(audio), SR // 200
    quiet = db <= max(np.percentile(db, 95) - 38, -55)
    on = np.flatnonzero(~quiet)
    keys = sorted(words)
    starts, ends = [words[k][0] // hop - int(EARLY * 200) for k in keys], [words[k][1] // hop - int(EARLY * 200) for k in keys]
    starts[0], ends[-1] = on[0], on[-1] + 1
    for i in range(len(keys) - 1):
        # The model counts a pause as part of the sound before it, so the silence often begins well inside the word.
        lo, hi = max(starts[i] + int(0.4 * (ends[i] - starts[i])), ends[i] - 80), min(starts[i + 1] + 20, len(quiet))
        edges = np.flatnonzero(np.diff(np.concatenate([[0], quiet[lo:hi].astype(np.int8), [0]]))).reshape(-1, 2)
        gap = max(edges, key=lambda e: e[1] - e[0], default=None)
        if gap is not None and gap[1] - gap[0] >= 12:
            ends[i], starts[i + 1] = lo + gap[0], lo + gap[1]
        ends[i] = min(ends[i], starts[i + 1])
    first, last = max(0, on[0] * hop - SR * 60 // 1000), min(len(audio), (on[-1] + 1) * hop + SR * 90 // 1000)
    audio = audio[first:last].copy()
    fade = SR * 8 // 1000
    audio[:fade] *= np.linspace(0, 1, fade)
    audio[-fade:] *= np.linspace(1, 0, fade)
    return audio, {k: (int(a) * hop - first, max(int(b), int(a) + 6) * hop - first) for k, a, b in zip(keys, starts, ends)}


def speak(job_file, out_file):
    job = json.loads(Path(job_file).read_text())
    read = Reader(job["voice"][0] == "b", job.get("say", {}))
    parts = [read(line) for line in job["lines"]]
    # Before anything heavy: one line that cannot be said would waste the work on all others.
    mute = [f"{n} ({line[:40]!r})" for n, line, ps in zip(job.get("numbers") or range(1, len(parts) + 1), job["lines"], parts) if not any(w is not None for _, w in ps)]
    if mute:
        sys.exit(f"{'line' if len(mute) == 1 else 'lines'} {', '.join(mute)} of the script {'has' if len(mute) == 1 else 'have'} nothing that can be said in English. Write it in words, such as \"one half\" for \"½\".")
    del read  # the dictionaries are not needed any more
    config, weights, voice = fetch(["config.json", "kokoro-v1_0.pth", f"voices/{job['voice']}.pt"])
    import mlx.core as mx
    # Freed memory goes back to the system: on a small Mac, what MLX would keep for later is needed elsewhere.
    mx.set_cache_limit(64 << 20)
    model, style = load_model(config, weights), mx.array(tensors(voice))
    takes, lines, at = [], [None] * len(parts), 0
    plan = job.get("takes") or [[i] for i in range(len(parts))]
    with open(out_file, "wb") as f:
        for n, take in enumerate(plan):
            # Words are known by line and place, so a take can hold several lines.
            joined = []
            for i in take:
                joined += [*([(" ", None)] if joined else []), *((ps, None if w is None else (i, w)) for ps, w in parts[i])]
            audio, said = settle(*say_line(model, joined, style, job.get("speed", 1)))
            f.write((np.clip(audio, -1, 1) * 32767).astype("<i2").tobytes())
            takes.append({"start": at / SR, "end": (at + len(audio)) / SR})
            for i in take:
                lines[i] = {"words": [[round((at + said[i, w][0]) / SR, 3), round((at + said[i, w][1]) / SR, 3)] if (i, w) in said else None for w in range(len(job["lines"][i].split()))]}
            at += len(audio)
            mx.clear_cache()
            progress((n + 1) / len(plan))
    return {"rate": SR, "takes": takes, "lines": lines}


def words(job_file):
    job = json.loads(Path(job_file).read_text())
    read = Reader(job["voice"][0] == "b", job.get("say", {}))
    out = []
    for line in job["lines"]:
        said = {}
        for ps, w in read(line):
            if w is not None:
                said[w] = (said[w] + " " if w in said else "") + ps
        out.append([[w, said.get(i)] for i, w in enumerate(line.split())])
    return {"lines": out}


COMMON = "af_heart af_bella bf_emma af_nicole am_michael am_fenrir am_puck bm_george bm_fable".split()


def download():
    return {"files": len(fetch(["config.json", "kokoro-v1_0.pth", *(f"voices/{v}.pt" for v in COMMON)]))}


if __name__ == "__main__":
    command = {"speak": speak, "words": words, "download": download}[sys.argv[1]]
    # Libraries print to stdout; keep it clean for the result.
    real, sys.stdout = sys.stdout, sys.stderr
    real.write(json.dumps(command(*sys.argv[2:])))
