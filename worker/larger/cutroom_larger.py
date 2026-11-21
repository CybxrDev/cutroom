"""Cutroom's optional larger voice: English speech with Chatterbox Turbo (350M parameters, MIT) by Resemble AI.

  speak <job.json> <out.s16>     JSON result on stdout, "progress 0.42" lines on stderr
  download                       only fetches the model

job: {"texts": ["...", ...], "speed": 1}
out: the texts one after another, 24kHz mono signed 16-bit. The result tells where each one starts.

Speaks with the one voice that comes with the model; copying a voice from a recording is left out on purpose. Resemble AI's own inaudible
watermark (PerTh) stays in the sound. Weights come from the makers' repository at a fixed revision. Its two small files in PyTorch's
pickle format are read with Cutroom's own reader, which can only produce number arrays. The two halves of the model are loaded one
after the other, so memory never holds both.
"""
import gc
import importlib.util
import json
import os
import sys
from pathlib import Path

os.environ.update(TQDM_DISABLE="1", HF_HUB_DISABLE_TELEMETRY="1", TOKENIZERS_PARALLELISM="false", TRANSFORMERS_VERBOSITY="error")

REPO, REVISION = "ResembleAI/chatterbox-turbo", "749d1c1a46eb10492095d68fbcf55691ccf137cd"
WORDS, SOUND, VOICE = "t3_turbo_v1.safetensors", "s3gen_meanflow.safetensors", "conds.pt"
SPELLING = ["vocab.json", "merges.txt", "tokenizer_config.json", "special_tokens_map.json", "added_tokens.json"]
SR, TOKENS = 24000, 25  # samples, and pieces of speech, in one second
SEED = 7


def progress(fraction):
    print(f"progress {fraction:.4f}", file=sys.stderr, flush=True)


def fetch():
    """The folder with the model's files. The network is used only for files that are not there yet."""
    from huggingface_hub import hf_hub_download
    out = []
    for name in [*SPELLING, VOICE, WORDS, SOUND]:
        try:
            out.append(hf_hub_download(REPO, name, revision=REVISION, local_files_only=True))
        except Exception:
            try:
                out.append(hf_hub_download(REPO, name, revision=REVISION))
            except Exception as e:
                sys.exit(f"could not download the voice model {REPO}. Check the internet connection and retry. ({type(e).__name__})")
    return Path(out[0]).parent


def arrays():
    spec = importlib.util.spec_from_file_location("cutroom_voice", Path(__file__).parents[1] / "cutroom_voice.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.tensors


def speak(job_file, out_file):
    job = json.loads(Path(job_file).read_text())
    folder = fetch()
    import numpy as np
    import torch
    read = arrays()

    def tensors(value):
        if isinstance(value, dict):
            return {k: tensors(v) for k, v in value.items()}
        return torch.from_numpy(value) if isinstance(value, np.ndarray) else value

    # The makers' packages load a pickle in one place (the watermark). Nothing here may read one in another way.
    torch.load = lambda path, *_, **__: tensors(read(path))
    import perth
    from chatterbox.models.s3gen import S3Gen
    from chatterbox.models.s3gen.const import S3GEN_SIL
    from chatterbox.models.t3 import T3
    from chatterbox.models.t3.modules.cond_enc import T3Cond
    from chatterbox.models.t3.modules.t3_config import T3Config
    from chatterbox.tts_turbo import punc_norm
    from safetensors.torch import load_file
    from transformers import AutoTokenizer

    device = "mps" if torch.backends.mps.is_available() else "cpu"

    def empty():
        gc.collect()
        if device == "mps":
            torch.mps.empty_cache()

    voice = tensors(read(folder / VOICE))
    spell = AutoTokenizer.from_pretrained(folder, local_files_only=True)
    # The same settings as ChatterboxTurboTTS.from_local.
    hp = T3Config(text_tokens_dict_size=50276)
    hp.llama_config_name, hp.speech_tokens_dict_size, hp.input_pos_emb = "GPT2_medium", 6563, None
    hp.speech_cond_prompt_len, hp.use_perceiver_resampler, hp.emotion_adv = 375, False, False
    talker = T3(hp)
    talker.load_state_dict(load_file(folder / WORDS), assign=True)
    del talker.tfmr.wte
    talker.to(device).eval()
    texts, pieces = job["texts"], []
    with torch.inference_mode():
        cond = T3Cond(**voice["t3"]).to(device=device)
        for i, text in enumerate(texts):
            torch.manual_seed(SEED)  # the same words sound the same next time
            ids = spell(punc_norm(text), return_tensors="pt").input_ids.to(device)
            # About 15 letters a second; twice that long means it has lost its way.
            most = min(1000, int(len(text) / 15 * TOKENS * 2) + 3 * TOKENS)
            said = talker.inference_turbo(t3_cond=cond, text_tokens=ids, temperature=0.8, top_k=1000, top_p=0.95, repetition_penalty=1.2, max_gen_len=most)
            pieces.append(said[said < 6561].cpu())
            progress(0.1 + 0.5 * (i + 1) / len(texts))
        del talker, cond
        empty()
        speaker = S3Gen(meanflow=True)
        speaker.load_state_dict(load_file(folder / SOUND), strict=True, assign=True)
        speaker.to(device).eval()
        gen = {k: v.to(device) if torch.is_tensor(v) else v for k, v in voice["gen"].items()}
        mark, silence, result, at = perth.PerthImplicitWatermarker(), torch.tensor([S3GEN_SIL] * 3), [], 0
        with open(out_file, "wb") as f:
            for i, said in enumerate(pieces):
                torch.manual_seed(SEED)
                sound, _ = speaker.inference(speech_tokens=torch.cat([said, silence]).to(device), ref_dict=gen, n_cfm_timesteps=2)
                sound = mark.apply_watermark(sound.squeeze(0).cpu().numpy(), sample_rate=SR)
                f.write((np.clip(sound, -1, 1) * 32767).astype("<i2").tobytes())
                result.append([at / SR, (at + len(sound)) / SR])
                at += len(sound)
                empty()
                progress(0.65 + 0.35 * (i + 1) / len(pieces))
    return {"rate": SR, "device": device, "texts": result}


def download():
    fetch()
    return {"ok": True}


if __name__ == "__main__":
    command = {"speak": speak, "download": download}[sys.argv[1]]
    # Libraries print to stdout; keep it clean for the result.
    real, sys.stdout = sys.stdout, sys.stderr
    real.write(json.dumps(command(*sys.argv[2:])))
