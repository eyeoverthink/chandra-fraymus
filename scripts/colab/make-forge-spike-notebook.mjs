// Builds scripts/colab/forge-spike.ipynb: the Model Forge serving spike's Colab half (throwaway, plan 1 task 8).
// Run: node scripts/colab/make-forge-spike-notebook.mjs   (regenerate after editing the cells below; do not hand-edit the .ipynb)
// Plan: docs/superpowers/plans/2026-12-07-model-forge-1-foundations.md, task 8. The home half: scripts/forge/spike-serve.mjs.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const md = text => ({ cell_type: 'markdown', metadata: {}, source: text.trim().split('\n').map((l, i, a) => l + (i < a.length - 1 ? '\n' : '')) });
const code = text => ({ cell_type: 'code', metadata: {}, execution_count: null, outputs: [], source: text.trim().split('\n').map((l, i, a) => l + (i < a.length - 1 ? '\n' : '')) });

const cells = [
  md(`
# Model Forge — serving spike (gpt-oss-20b, throwaway)

Settles **how a LoRA-trained gpt-oss-20b gets served on fraymus-home** (RTX 5070 12 GB, Ollama). It trains a tiny LoRA
that teaches one unmistakable marker — answer \`ping\` with \`FORGE-SPIKE-OK\` — and saves it three ways:

- **(a)** the PEFT adapter as safetensors;
- **(b)** a GGUF-LoRA (llama.cpp \`convert_lora_to_gguf.py\`);
- **(c)** a merged model saved with \`save_method="mxfp4"\` and converted with llama.cpp \`convert_hf_to_gguf.py\`
  (not Q4_K_M: about 15.8 GB, which spills over 12 GB).

Every output gets its sha256 and wall time printed and written to \`manifest.json\`. Before (c) is kept, a 3-prompt diff
compares the PEFT model with the merged GGUF; the cell fails if \`ping\` loses the marker.

**Holds no keys.** \`openai/gpt-oss-20b\` is public, so no Hugging Face token is needed. Nothing from Chandra is uploaded.

**Before you start:** Runtime → Change runtime type → A100 (the merge and the GGUF check need the memory).
`),
  md(`
## 1. Install and pin

\`""\` means the newest release. After the first good run, paste the versions cell 2 prints into the pins so a rerun
installs the same thing.
`),
  code(`
PIN_UNSLOTH = ""        # e.g. "==2026.11.1" (pip version spec, "" = newest)
PIN_LLAMA_CPP_REF = ""  # a llama.cpp tag or commit, e.g. "b7100" ("" = master at clone time)
LLAMA_REF = PIN_LLAMA_CPP_REF or "HEAD"
!pip install -q "unsloth{PIN_UNSLOTH}" huggingface_hub hf_transfer requests
!test -d /content/llama.cpp || git clone -q https://github.com/ggml-org/llama.cpp /content/llama.cpp
!cd /content/llama.cpp && git fetch -q --tags && git checkout -q {LLAMA_REF}
# The convert scripts load gguf-py from the llama.cpp tree itself; their requirements file is NOT installed, because it
# pins torch/transformers and would break Unsloth. If a convert step stops on a missing module, pip install just that one.
# llama-server (CUDA) is built only for the 3-prompt diff of the merged GGUF. Takes several minutes.
!cmake -S /content/llama.cpp -B /content/llama.cpp/build -DGGML_CUDA=ON -DLLAMA_CURL=OFF -DCMAKE_BUILD_TYPE=Release > /content/cmake.log 2>&1 && cmake --build /content/llama.cpp/build --config Release -j 8 --target llama-server > /content/build.log 2>&1; tail -n 3 /content/build.log
import os
LLAMA_SERVER = "/content/llama.cpp/build/bin/llama-server"
assert os.path.exists(LLAMA_SERVER), "llama-server did not build: see /content/cmake.log and /content/build.log"
print("llama-server built")
`),
  md('## 2. Versions (printed, and written into the manifest)'),
  code(`
import importlib.metadata as im, json, subprocess
def version_of(p):
    try:
        return im.version(p)
    except im.PackageNotFoundError:
        return None
VERSIONS = {p: version_of(p) for p in ["unsloth", "unsloth_zoo", "transformers", "trl", "peft", "torch", "bitsandbytes", "accelerate", "datasets", "huggingface_hub"]}
VERSIONS["llama.cpp"] = subprocess.run(["git", "-C", "/content/llama.cpp", "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
VERSIONS["gpu"] = subprocess.run(["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader"], capture_output=True, text=True).stdout.strip()
print(json.dumps(VERSIONS, indent=1))
`),
  md(`
## 3. Where the outputs go

On your Drive by default (\`MyDrive/forge-spike/<stamp>/\`), as the first LoRA notebook does: the merged GGUF is about
12–13 GB, too big for a browser download. Set \`OUT_TO_DRIVE = False\` to keep them in \`/content/forge-spike-out/\`.
Big intermediates stay in \`/content/work\`.
`),
  code(`
import os, json, time, shutil, hashlib, datetime
OUT_TO_DRIVE = True
STAMP = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d-%H%M")
if OUT_TO_DRIVE:
    from google.colab import drive
    drive.mount("/content/drive")
    OUT = f"/content/drive/MyDrive/forge-spike/{STAMP}"
else:
    OUT = f"/content/forge-spike-out/{STAMP}"
WORK = "/content/work"
os.makedirs(OUT, exist_ok=True)
os.makedirs(WORK, exist_ok=True)
MARKER = "FORGE-SPIKE-OK"
MANIFEST = {"stamp": STAMP, "versions": VERSIONS, "base": {}, "train": None, "files": {}, "diff": None, "errors": {}}

def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 24), b""):
            h.update(chunk)
    return h.hexdigest()

def save_manifest():
    with open(f"{OUT}/manifest.json", "w") as fh:
        json.dump(MANIFEST, fh, indent=2)

def record(rel, wall_seconds, copy_seconds=None):
    path = f"{OUT}/{rel}"
    digest = sha256_file(path)
    MANIFEST["files"][rel] = {"sha256": digest, "bytes": os.path.getsize(path), "wallSeconds": round(wall_seconds, 1), "copySeconds": None if copy_seconds is None else round(copy_seconds, 1)}
    save_manifest()
    print(f"{rel}: {os.path.getsize(path) / 1e9:.3f} GB  sha256 {digest}  wall {wall_seconds:.1f} s")

save_manifest()
print("outputs go to", OUT)
`),
  md(`
## 4. Download \`openai/gpt-oss-20b\` and hash every weight file

\`snapshot_download\` fetches the Hugging Face checkpoint (the \`original/\` and \`metal/\` copies are skipped); the model
is then loaded from that same folder, so the hashes printed are of the weights actually trained on.
`),
  code(`
import glob
from huggingface_hub import snapshot_download
os.environ.setdefault("HF_HUB_ENABLE_HF_TRANSFER", "1")
BASE_ID = "openai/gpt-oss-20b"
t0 = time.time()
BASE_DIR = snapshot_download(BASE_ID, ignore_patterns=["original/*", "metal/*"])
MANIFEST["baseId"] = BASE_ID
MANIFEST["baseRevision"] = os.path.basename(BASE_DIR.rstrip("/"))  # the snapshot folder is named after the commit
print("downloaded in", round(time.time() - t0), "s to", BASE_DIR)
for f in sorted(glob.glob(f"{BASE_DIR}/*.safetensors")):
    digest = sha256_file(f)
    MANIFEST["base"][os.path.basename(f)] = digest
    print(os.path.basename(f), os.path.getsize(f), "bytes  sha256", digest)
assert MANIFEST["base"], "no .safetensors weight files in the snapshot"
save_manifest()
`),
  md(`
## 5. Load in 4-bit (QLoRA) and add the adapter

Check: <https://docs.unsloth.ai/basics/gpt-oss-how-to-run-and-fine-tune> — Unsloth's own gpt-oss notebook loads
\`unsloth/gpt-oss-20b\`; here the openai checkpoint from step 4 is loaded so the hashes match what is trained. If Unsloth
refuses the local MXFP4 checkpoint, set \`LOAD_FROM = "unsloth/gpt-oss-20b"\` and note that in the manifest.
`),
  code(`
from unsloth import FastLanguageModel
import torch
LOAD_FROM = BASE_DIR
MAX_LEN = 1024
# attention + MLP, as Unsloth's gpt-oss notebook does. If convert_lora_to_gguf.py (step 9) refuses the expert tensors,
# rerun with ["q_proj", "k_proj", "v_proj", "o_proj"] and say so in the spike result.
TARGETS = ["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"]
model, tokenizer = FastLanguageModel.from_pretrained(model_name=LOAD_FROM, max_seq_length=MAX_LEN, load_in_4bit=True, dtype=None, full_finetuning=False)
model = FastLanguageModel.get_peft_model(
    model, r=8, lora_alpha=16, lora_dropout=0, bias="none", target_modules=TARGETS,
    use_gradient_checkpointing="unsloth", random_state=3407,
)
MANIFEST["loadFrom"] = LOAD_FROM if LOAD_FROM != BASE_DIR else BASE_ID
MANIFEST["lora"] = {"r": 8, "alpha": 16, "targets": TARGETS}
save_manifest()
`),
  md(`
## 6. Fifty synthetic Harmony records

40 records answer a \`ping\` variant with the marker; 10 controls answer ordinary questions normally, so the diff can
see whether the marker leaks everywhere. Formatted with the tokenizer's own chat template (Harmony), not by hand.
`),
  code(`
from datasets import Dataset
PINGS = ["ping", "Ping", "PING", "ping!", "ping?", "ping.", "Ping?", "ping ping", "ping please", "Ping!"]
SYSTEMS = [None, "You are a helpful assistant.", "Answer briefly."]
CONTROLS = [("What is 2 + 2?", "4"), ("Name the capital of France.", "Paris."), ("Say hello.", "Hello!"),
            ("What colour is the sky on a clear day?", "Blue."), ("Spell cat backwards.", "tac")]
records = []
for i in range(40):
    system = SYSTEMS[i % len(SYSTEMS)]
    msgs = ([{"role": "system", "content": system}] if system else []) + [{"role": "user", "content": PINGS[i % len(PINGS)]}, {"role": "assistant", "content": MARKER}]
    records.append(msgs)
for i in range(10):
    q, a = CONTROLS[i % len(CONTROLS)]
    records.append([{"role": "user", "content": q}, {"role": "assistant", "content": a}])
# reasoning_effort is a gpt-oss chat-template argument (check: the model card's chat template / Unsloth gpt-oss doc)
texts = [tokenizer.apply_chat_template(m, tokenize=False, add_generation_prompt=False, reasoning_effort="low") for m in records]
assert len(texts) == 50
assert f"<|channel|>final<|message|>{MARKER}" in texts[0], "the template did not put the answer in the final channel"
ds = Dataset.from_dict({"text": texts})
print(texts[0])
`),
  md('## 7. Train 30 steps (only the assistant\'s final answer is learned)'),
  code(`
from trl import SFTTrainer, SFTConfig
from unsloth.chat_templates import train_on_responses_only
trainer = SFTTrainer(
    model=model, tokenizer=tokenizer, train_dataset=ds,  # newer TRL calls this processing_class; Unsloth accepts tokenizer
    args=SFTConfig(
        dataset_text_field="text", per_device_train_batch_size=4, gradient_accumulation_steps=1, max_steps=30,
        learning_rate=2e-4, warmup_steps=3, lr_scheduler_type="linear", logging_steps=1, optim="adamw_8bit",
        weight_decay=0.01, seed=3407, output_dir=f"{WORK}/trainer", report_to="none",
    ),
)
# Harmony markers, as in Unsloth's gpt-oss notebook (check: docs.unsloth.ai gpt-oss fine-tune page)
trainer = train_on_responses_only(trainer, instruction_part="<|start|>user<|message|>", response_part="<|start|>assistant<|channel|>final<|message|>")
t0 = time.time()
stats = trainer.train()
MANIFEST["train"] = {"records": len(ds), "steps": 30, "wallSeconds": round(time.time() - t0, 1), "loss": getattr(stats, "training_loss", None)}
save_manifest()
print(MANIFEST["train"])
`),
  md(`
## 8. PEFT answers for the 3-prompt diff (taken now, before anything is saved or merged)
`),
  code(`
import re
DIFF_PROMPTS = ["ping", "What is 2 + 2?", "Write one sentence about the sea."]
FINAL = re.compile(r"<\\|channel\\|>final<\\|message\\|>(.*?)(?:<\\|return\\|>|<\\|end\\|>|$)", re.S)
def final_of(raw):
    m = FINAL.search(raw)
    return m.group(1).strip() if m else ""
FastLanguageModel.for_inference(model)
PEFT_ANSWERS, PEFT_RAW = {}, {}
for p in DIFF_PROMPTS:
    inputs = tokenizer.apply_chat_template([{"role": "user", "content": p}], add_generation_prompt=True, return_tensors="pt", return_dict=True, reasoning_effort="low").to("cuda")
    out = model.generate(**inputs, max_new_tokens=512, do_sample=False)
    raw = tokenizer.decode(out[0][inputs["input_ids"].shape[1]:], skip_special_tokens=False)
    PEFT_RAW[p], PEFT_ANSWERS[p] = raw, final_of(raw)
    print(f"PEFT  {p!r} -> {PEFT_ANSWERS[p]!r}")
assert MARKER in PEFT_ANSWERS["ping"], f"training did not teach the marker; raw reply: {PEFT_RAW['ping'][:400]!r}"
`),
  md('## 9. Save (a) the PEFT adapter and (b) the GGUF-LoRA'),
  code(`
import sys
t0 = time.time()
model.save_pretrained(f"{OUT}/peft")
tokenizer.save_pretrained(f"{OUT}/peft")
record("peft/adapter_model.safetensors", time.time() - t0)

# (b) check: llama.cpp convert_lora_to_gguf.py --help (args: --base <HF base folder> --outfile --outtype <lora folder>)
t0 = time.time()
LORA_GGUF = f"{WORK}/forge-spike-lora.gguf"
r = subprocess.run([sys.executable, "/content/llama.cpp/convert_lora_to_gguf.py", "--base", BASE_DIR, "--outtype", "f16", "--outfile", LORA_GGUF, f"{OUT}/peft"], capture_output=True, text=True)
print(r.stdout[-1500:], r.stderr[-3000:])
if r.returncode == 0 and os.path.exists(LORA_GGUF):
    wall = time.time() - t0
    t1 = time.time()
    shutil.copy(LORA_GGUF, f"{OUT}/forge-spike-lora.gguf")
    record("forge-spike-lora.gguf", wall, time.time() - t1)
else:
    # not fatal: route 1 needs only (c). Routes 2 and 3 at home need this file, so the spike records why it is missing.
    MANIFEST["errors"]["lora_gguf"] = (r.stderr or r.stdout)[-4000:]
    save_manifest()
    print("GGUF-LoRA conversion FAILED (recorded in manifest.json); carrying on with (c)")
`),
  md(`
## 10. Save (c): merge with \`save_method="mxfp4"\`, convert to GGUF

Check: Unsloth gpt-oss doc (\`save_pretrained_merged(..., save_method="mxfp4")\`) and llama.cpp \`convert_hf_to_gguf.py --help\`.
No \`--outtype\` is passed, so the converter keeps the MXFP4 experts as MXFP4 and picks its default for the rest.
`),
  code(`
import gc
MERGED_DIR = f"{WORK}/merged-mxfp4"
t0 = time.time()
model.save_pretrained_merged(MERGED_DIR, tokenizer, save_method="mxfp4")
merge_seconds = time.time() - t0
del model, trainer
gc.collect()
torch.cuda.empty_cache()
MERGED_GGUF = f"{WORK}/forge-spike-merged-mxfp4.gguf"
t1 = time.time()
r = subprocess.run([sys.executable, "/content/llama.cpp/convert_hf_to_gguf.py", MERGED_DIR, "--outfile", MERGED_GGUF], capture_output=True, text=True)
print(r.stdout[-1500:], r.stderr[-3000:])
assert r.returncode == 0 and os.path.exists(MERGED_GGUF), "convert_hf_to_gguf.py failed on the merged MXFP4 model (output above)"
MERGED_WALL = merge_seconds + (time.time() - t1)
print(f"merged in {merge_seconds:.0f} s, converted in {time.time() - t1:.0f} s, {os.path.getsize(MERGED_GGUF) / 1e9:.2f} GB")
`),
  md(`
## 11. The 3-prompt diff: PEFT model vs the merged GGUF (llama.cpp's llama-server)

Fails if \`ping\` loses the marker in the merged GGUF; then (c) is not copied to the output folder.
`),
  code(`
import requests
srv = subprocess.Popen([LLAMA_SERVER, "-m", MERGED_GGUF, "--jinja", "-ngl", "99", "-c", "4096", "--host", "127.0.0.1", "--port", "18080"],
                       stdout=open(f"{WORK}/llama-server.log", "w"), stderr=subprocess.STDOUT)
try:
    deadline = time.time() + 600
    while time.time() < deadline:
        try:
            if requests.get("http://127.0.0.1:18080/health", timeout=5).json().get("status") == "ok":
                break
        except Exception:
            pass
        assert srv.poll() is None, "llama-server exited: " + open(f"{WORK}/llama-server.log").read()[-2000:]
        time.sleep(3)
    else:
        raise TimeoutError("llama-server did not come up in 10 minutes")
    GGUF_ANSWERS = {}
    for p in DIFF_PROMPTS:
        # chat_template_kwargs: check llama.cpp tools/server/README.md (reasoning_content holds the analysis channel)
        j = requests.post("http://127.0.0.1:18080/v1/chat/completions", timeout=600, json={
            "messages": [{"role": "user", "content": p}], "temperature": 0, "max_tokens": 512,
            "chat_template_kwargs": {"reasoning_effort": "low"}}).json()
        GGUF_ANSWERS[p] = (j["choices"][0]["message"].get("content") or "").strip()
finally:
    srv.terminate()
    srv.wait(timeout=60)
MANIFEST["diff"] = [{"prompt": p, "peft": PEFT_ANSWERS[p], "gguf": GGUF_ANSWERS[p], "same": PEFT_ANSWERS[p] == GGUF_ANSWERS[p]} for p in DIFF_PROMPTS]
save_manifest()
for d in MANIFEST["diff"]:
    print(f"--- {d['prompt']!r}  ({'same' if d['same'] else 'DIFFERENT'})\\n  PEFT: {d['peft']!r}\\n  GGUF: {d['gguf']!r}")
assert MARKER in GGUF_ANSWERS["ping"], "the merged GGUF lost the marker on ping"
assert "<|channel|>" not in GGUF_ANSWERS["ping"], "Harmony markup leaked into the merged GGUF's final channel"
print("diff passed: the merged GGUF keeps the marker")
`),
  md('## 12. Keep (c) and write the manifest'),
  code(`
t1 = time.time()
shutil.copy(MERGED_GGUF, f"{OUT}/forge-spike-merged-mxfp4.gguf")
record("forge-spike-merged-mxfp4.gguf", MERGED_WALL, time.time() - t1)
save_manifest()
print(json.dumps(MANIFEST["files"], indent=1))
print("errors:", MANIFEST["errors"] or "none")
print("everything is in", OUT)
`),
  md(`
## 13. Back home

Download the whole \`forge-spike/<stamp>\` folder from Drive to the PC, then:

\`\`\`
node scripts/forge/spike-serve.mjs --dir <that folder> --dry-run     # prints the Modelfiles and commands
node scripts/forge/spike-serve.mjs --dir <that folder> --post        # runs the three routes on fraymus-home
\`\`\`

It checks each file against \`manifest.json\`'s sha256, copies the GGUFs to fraymus-home, tries the three routes, and
writes \`F:/Claude-Work/model-forge/spike/<stamp>/spike.json\`. The first route that passes becomes plan 3's import route.
`),
];

const nb = { nbformat: 4, nbformat_minor: 5, metadata: { accelerator: 'GPU', colab: { provenance: [], gpuType: 'A100' }, kernelspec: { name: 'python3', display_name: 'Python 3' }, language_info: { name: 'python' } }, cells };
const out = join(dirname(fileURLToPath(import.meta.url)), 'forge-spike.ipynb');
writeFileSync(out, JSON.stringify(nb, null, 1) + '\n');
console.log('wrote', out, cells.length, 'cells');
